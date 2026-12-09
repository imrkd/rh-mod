import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gatewayProject } from './support/gateway-project.mjs';
import { registerAgentTypes } from '../plugins/rh/hooks/agent-types.js';
import { interceptAgent } from '../plugins/rh/hooks/agent-launch.js';
import { toggleHarness } from '../plugins/rh/hooks/pane-navigation.js';
import { saveNamedAgent } from '../plugins/rh/hooks/named-agents.js';
import { agentView } from '../plugins/rh/hooks/screen-agent.js';
import { S } from '../plugins/rh/hooks/state.js';

const gateway = fileURLToPath(new URL('../plugins/rh/gateway/agents.mjs', import.meta.url));
const claudeFixture = fileURLToPath(new URL('./fixtures/claude-agent.mjs', import.meta.url));
const noNet = fileURLToPath(new URL('./support/no-network-fetch.mjs', import.meta.url));
const quote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";
const committer = ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid'];

async function probeFixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rh-mod-disabled-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const projectA = join(dir, 'project-a');
  const projectB = join(dir, 'project-b');
  const bin = join(dir, 'bin');
  const store = join(dir, 'rh-mod');
  const main = join(dir, 'primary');
  const work = join(dir, 'work');
  const probeLog = join(dir, 'probes.ndjson');
  await Promise.all([projectA, projectB, bin, main, work].map((p) => mkdir(p, { recursive: true })));
  await writeFile(probeLog, '');
  for (const repo of [projectA, projectB]) {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', [...committer, 'commit', '-qm', 'Initial', '--allow-empty'], { cwd: repo });
  }
  const recorder = join(dir, 'record-cli.mjs');
  await writeFile(recorder, `import { appendFileSync } from 'node:fs';
const [,, name, ...args] = process.argv;
appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ name, args, configDir: process.env.CLAUDE_CONFIG_DIR || '' }) + '\\n');
if (name === 'agy' && args[0] === 'models') {
  console.log('gemini-4-neon\\tGemini 4 Neon');
} else if (name === 'agy' && args[0] === 'usage') {
  console.log(JSON.stringify({ command: { data: { groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: 0.8 }] }] } } }));
} else if (name === 'opencode' && args[0] === 'models') {
  console.log('zai/glm-5.3');
} else if (name === 'opencode' && args[0] === 'api') {
  console.log(JSON.stringify({ data: [] }));
}
`);
  for (const cli of ['codex', 'opencode', 'agy']) {
    await writeFile(
      join(bin, cli),
      '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(recorder) + ' ' + cli + ' "$@"\n',
      { mode: 0o700 },
    );
  }
  await writeFile(
    join(bin, 'claude'),
    '#!/bin/sh\n' +
      quote(process.execPath) + ' ' + quote(recorder) + ' claude "$@"\n' +
      'exec ' + quote(process.execPath) + ' ' + quote(claudeFixture) + ' "$@"\n',
    { mode: 0o700 },
  );
  const writeLogin = (folder, orgId) => writeFile(
    join(folder, 'login.json'),
    JSON.stringify({ email: 'owner@fixture.invalid', orgId, authMethod: 'claude.ai', storedClaudeAiLogin: true, loggedIn: true }),
  );
  await Promise.all([writeLogin(main, 'personal'), writeLogin(work, 'personal')]);
  const resets_at = new Date(Date.now() + 3600000).toISOString();
  await Promise.all([main, work].map((folder) => writeFile(
    join(folder, 'usage-test.json'),
    JSON.stringify({ subscription_type: 'max', five_hour: { utilization: 15, resets_at } }),
  )));
  await writeFile(join(main, '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid: 'engine-acct', emailAddress: 'owner@fixture.invalid', organizationUuid: 'personal' },
  }));
  // Seed local caches for Codex and OpenCode so we can verify disabled harnesses don't even read local caches.
  const codexHome = join(dir, '.codex');
  await mkdir(codexHome, { recursive: true });
  await writeFile(join(codexHome, 'models_cache.json'), JSON.stringify({
    models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', supported_reasoning_levels: [{ effort: 'high' }] }],
  }));
  await writeFile(join(projectA, 'opencode.json'), JSON.stringify({
    provider: { zai: { models: { 'glm-5.3': { name: 'GLM 5.3' } } } },
  }));

  const env = {
    HOME: dir,
    CODEX_HOME: codexHome,
    CLAUDE_CONFIG_DIR: main,
    RH_MOD_HOME: store,
    RH_MOD_PROBE_LOG: probeLog,
    NODE_OPTIONS: '--import=' + noNet,
    PATH: bin + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
  };
  const call = (action, body = {}, cwd = projectA, extraEnv = {}) => new Promise((ok, fail) => {
    const child = execFile(process.execPath, ['--no-warnings', gateway, action], { env: { ...env, ...extraEnv }, cwd, timeout: 15000 },
      (error, stdout, stderr) => (error ? fail(Error((stderr || error.message).trim())) : ok(JSON.parse(stdout))));
    child.stdin.end(JSON.stringify(body));
  });
  const probes = async () => (await readFile(probeLog, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  const clearProbes = () => writeFile(probeLog, '');
  return { dir, projectA, projectB, bin, store, main, work, env, call, probes, clearProbes };
}

test('disabled harnesses and saved Claude accounts persist across sessions and projects and are never probed or listed', async (t) => {
  const f = await probeFixture(t);
  const sessionA = randomUUID(), sessionB = randomUUID();

  // Link a saved Claude account, then disable it alongside Codex, OpenCode and Antigravity.
  const { added: workId } = await f.call('claude-account', { action: 'add', directory: f.work, name: 'Work' });
  await f.call('claude-account', { action: 'check', id: workId });

  // Signed-in Claude session cannot be disabled.
  await assert.rejects(f.call('set-harness-disabled', { harness: 'Claude', disabled: true }), /current Claude session cannot be disabled/);

  await f.call('set-harness-disabled', { harness: 'Codex', disabled: true });
  await f.call('set-harness-disabled', { harness: 'OpenCode', disabled: true });
  await f.call('set-harness-disabled', { harness: 'Antigravity', disabled: true });
  await f.call('set-harness-disabled', { profileId: workId, disabled: true });

  // Persistence across a different project and a new session.
  const catalogB = await f.call('catalog', { session: sessionB, agyPicker: true }, f.projectB);
  for (const name of ['Codex', 'OpenCode', 'agy', 'Work']) {
    assert.equal(catalogB.harnesses.find((h) => h.name === name)?.disabled, true, `${name} stays disabled in project B`);
  }
  assert.equal(catalogB.harnesses.find((h) => h.name === 'Claude')?.disabled, undefined);
  assert.equal(catalogB.agyPicker, undefined);
  assert.equal(catalogB.models.some((m) => m.adapter !== 'Claude'), false);

  // Zero probing across quota-reading, list-models, agent-models, catalog and claude-session-allowance.
  await f.clearProbes();
  const quota = await f.call('quota-reading', { session: sessionA, refresh: true });
  assert.equal(quota.readings.some((r) => ['Codex', 'OpenCode', 'agy'].includes(r.harness) || r.profileId === workId), false);
  assert.equal(quota.samples.some((s) => ['Codex', 'OpenCode', 'agy'].includes(s.harness) || s.profileId === workId), false);
  assert.ok(quota.readings.some((r) => r.harness === 'Claude Code' && !r.profileId), 'current Claude session is still read');

  const listed = await f.call('list-models', { session: sessionA });
  assert.equal(listed.models.some((m) => m.harness !== 'Claude'), false);
  assert.deepEqual(Object.keys(listed.sources), ['Claude']);

  for (const harness of ['Codex', 'OpenCode', 'Antigravity', 'agy', 'Work']) {
    const filtered = await f.call('list-models', { session: sessionA, harness });
    assert.deepEqual(filtered, { models: [], total: 0, sources: {} }, `list_models omits ${harness}`);
    const label = harness === 'agy' ? 'Antigravity' : harness;
    await assert.rejects(
      f.call('list-models', { session: sessionA, harness, requireEnabled: true }),
      (error) => error.message === `${label} is disabled; enable it on the Harnesses tab.`,
    );
  }

  const agentModels = await f.call('agent-models', { session: sessionA, knownOnly: false });
  assert.equal(agentModels.models.some((m) => m.harness !== 'Claude'), false);
  assert.deepEqual(agentModels.disabled, ['account:' + workId, 'harness:Codex', 'harness:OpenCode', 'harness:agy']);

  const sessionBound = await f.call('claude-session-allowance', {
    action: 'bind', session: sessionA, publisher: 'pub-1', observedAt: Date.now(),
    identity: { kind: 'claude.ai', accountId: 'engine-acct' },
    limits: [{ kind: 'five_hour', percentUsed: 20, resetsAt: new Date(Date.now() + 3600000).toISOString() }],
  });
  assert.equal(sessionBound.accepted, true);
  assert.equal(sessionBound.readings.some((r) => r.profileId === workId), false);
  assert.equal(sessionBound.samples.some((s) => s.profileId === workId), false);

  const invoked = await f.probes();
  assert.deepEqual(invoked.filter((p) => ['codex', 'opencode', 'agy'].includes(p.name)), [], 'no disabled harness CLI started');
  assert.deepEqual(invoked.filter((p) => p.name === 'claude' && p.configDir === f.work), [], 'no disabled Claude account probed');

  // Launches on every disabled target are refused with one plain sentence and start zero CLI processes.
  await f.clearProbes();
  for (const [route, expected] of [
    [{ harness: 'Codex', model: 'gpt-6.2-sol' }, 'Codex is disabled; enable it on the Harnesses tab.'],
    [{ model: 'Sol' }, 'Codex is disabled; enable it on the Harnesses tab.'],
    [{ harness: 'OpenCode', model: 'zai/glm-5.3' }, 'OpenCode is disabled; enable it on the Harnesses tab.'],
    [{ model: 'GLM 5.3' }, 'OpenCode is disabled; enable it on the Harnesses tab.'],
    [{ harness: 'Antigravity', model: 'gemini-4-neon' }, 'Antigravity is disabled; enable it on the Harnesses tab.'],
    [{ model: 'Neon' }, 'Antigravity is disabled; enable it on the Harnesses tab.'],
    [{ harness: 'Work', model: 'sonnet' }, 'Work is disabled; enable it on the Harnesses tab.'],
    [{ harness: 'Work', profileId: workId, model: 'sonnet' }, 'Work is disabled; enable it on the Harnesses tab.'],
  ]) {
    await assert.rejects(
      f.call('start', { session: sessionA, message: 'Review', route }),
      (error) => error.message === expected,
      JSON.stringify(route),
    );
  }
  assert.deepEqual(await f.probes(), [], 'refused starts spawn zero CLI processes');

  // Renaming a disabled saved Claude account preserves its disabled state and updates the refusal label.
  await f.call('claude-account', { action: 'rename', id: workId, name: 'Studio' });
  assert.equal((await f.call('accounts')).profiles.find((p) => p.id === workId)?.disabled, true);
  await assert.rejects(
    f.call('start', { session: sessionA, message: 'Review', route: { harness: 'Studio', profileId: workId, model: 'sonnet' } }),
    (error) => error.message === 'Studio is disabled; enable it on the Harnesses tab.',
  );

  // Check and login on a disabled saved Claude account are refused without spawning any CLI processes.
  await f.clearProbes();
  for (const action of ['check', 'login']) {
    await assert.rejects(
      f.call('claude-account', { action, id: workId }),
      (error) => error.message === 'Studio is disabled; enable it on the Harnesses tab.',
      action,
    );
  }
  assert.deepEqual(await f.probes(), [], 'refused check/login spawns zero CLI processes');

  // Starting on the signed-in Claude session still succeeds while saved accounts and harnesses are disabled.
  const [primary] = await f.call('start', {
    session: sessionA, message: 'Review primary', route: { harness: 'Claude', model: 'sonnet', workspace: 'project' }, waitMs: 5000,
  });
  assert.equal(primary.state, 'done', primary.error);

  // Clearing project history preserves disabled harnesses.
  const history = await f.call('project-history', {});
  await f.call('project-history', { confirm: history.token });
  assert.equal((await f.call('accounts')).profiles.find((p) => p.id === workId)?.disabled, true);

  // Forgetting a disabled saved Claude account cleans up its disabled_harnesses row.
  await f.call('claude-account', { action: 'forget', id: workId });
  const afterForget = await f.call('agent-models', { session: sessionA, knownOnly: true });
  assert.equal(afterForget.disabled.includes('account:' + workId), false);
});

test('an already-running agent finishes normally after its harness is disabled, and follow-ups are refused until re-enabled', async (t) => {
  const project = await gatewayProject(t);
  const session = randomUUID();
  const open = await project.startOpen('Check while running', { session });
  assert.equal(open.state, 'running');

  // Disable Codex while the agent is actively running.
  await project.call('set-harness-disabled', { harness: 'Codex', disabled: true });

  // Release the running turn: it finishes normally.
  const done = await project.finish(open);
  assert.equal(done.state, 'done', done.error);
  assert.match(done.turns[0].reply, /Codex fixture answer/);

  // Finished agent detail view omits Follow up while its route is disabled.
  const disabledStatus = await project.call('status', { agentId: done.id, session });
  assert.equal(disabledStatus.canFollowUp, false, 'status reports canFollowUp=false while Codex is disabled');
  const detail = await project.call('activity', { run: done.run, agentId: done.id, session, includeStatus: true });
  assert.equal(detail.agent.canFollowUp, false, 'activity status reports canFollowUp=false while Codex is disabled');
  assert.equal(agentView(detail.agent).followUp, false, 'detail screen omits Follow up while Codex is disabled');

  // Follow-ups (both followup and message-agent on the finished agent) are refused like new launches.
  const before = (await project.events()).length;
  const expected = 'Codex is disabled; enable it on the Harnesses tab.';
  await assert.rejects(
    project.call('followup', { agentId: done.id, session, message: 'Follow up after disable' }),
    (error) => error.message.trim() === expected,
  );
  await assert.rejects(
    project.call('message-agent', { agentId: done.id, session, message: 'Message after disable' }),
    (error) => error.message.trim() === expected,
  );
  assert.equal((await project.events()).length, before, 'refused follow-up starts no harness process');

  // Re-enable Codex: Follow up returns and follow-up succeeds normally.
  await project.call('set-harness-disabled', { harness: 'Codex', disabled: false });
  const reenabled = await project.call('status', { agentId: done.id, session });
  assert.equal(reenabled.canFollowUp, true, 'status restores canFollowUp=true after re-enable');
  assert.equal(agentView(reenabled).followUp, true, 'detail screen restores Follow up after re-enable');
  const continued = await project.followUp(done, 'Follow up after re-enable', { session });
  assert.equal(continued.state, 'done', continued.error);
});

test('a queued turn disabled before its runner starts fails with the usual sentence without starting the harness', async (t) => {
  const project = await gatewayProject(t);
  // Seed the SQLite store by making one call so schema tables exist.
  await project.call('list', {});
  const db = project.database();

  const agentId = randomUUID();
  const batch = randomUUID();
  const route = { harness: 'Codex', adapter: 'Codex', argv: [], model: 'test', workspace: 'project' };
  const now = Date.now();
  db.prepare('INSERT INTO agents(id,root,brief,route) VALUES(?,?,?,?)')
    .run(agentId, project.root, 'Queued before disable', JSON.stringify(route));
  db.prepare("INSERT INTO turns(agent,batch,input,state,created) VALUES(?,?,?,'queued',?)")
    .run(agentId, batch, 'Queued before disable', now);
  db.prepare('INSERT INTO run_owners(batch,root,created) VALUES(?,?,?)')
    .run(batch, project.root, now);

  // Disable Codex while the turn is still queued.
  await project.call('set-harness-disabled', { harness: 'Codex', disabled: true });

  // Now let the detached runner process the queued batch.
  await new Promise((ok, fail) => {
    execFile(process.execPath, ['--no-warnings', gateway, 'work', batch],
      { env: project.env, cwd: project.root, timeout: 15000 },
      (error, _stdout, stderr) => (error ? fail(Error((stderr || error.message).trim())) : ok()));
  });

  const status = await project.call('status', { agentId });
  assert.equal(status.state, 'failed');
  assert.equal(status.error, 'Codex is disabled; enable it on the Harnesses tab.');
  assert.deepEqual(await project.events(), [], 'disabled queued turn starts zero harness processes');
});

test('a turn disabled during worktree preparation before the harness starts fails without starting the harness', async (t) => {
  const project = await gatewayProject(t);
  await project.write('.gitignore', '.env\n');
  await project.write('.worktreeinclude', '.env\n');
  project.commit('Add .worktreeinclude');
  await project.write('.env', 'TOKEN=1\n');

  // Wrap git in PATH: disables Codex while worktree preparation checks .worktreeinclude ignores, before runHarness starts.
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const prepBin = join(project.dir, 'prep-bin');
  const marker = join(project.dir, 'disabled-once');
  await mkdir(prepBin, { recursive: true });
  await writeFile(join(prepBin, 'git'), `#!/bin/sh
case " $* " in
  *" check-ignore "*)
    if [ ! -f ${quote(marker)} ]; then
      : > ${quote(marker)}
      echo '{"harness":"Codex","disabled":true}' | ${quote(process.execPath)} --no-warnings ${quote(gateway)} set-harness-disabled >/dev/null
    fi
    ;;
esac
exec ${quote(realGit)} "$@"
`, { mode: 0o700 });

  const [started] = await project.call('start', {
    message: 'Prepare worktree then disable',
    route: { harness: 'Codex', model: 'test', workspace: 'worktree' },
    waitMs: 8000,
  }, { PATH: prepBin + ':' + project.env.PATH });

  assert.equal(started.state, 'failed');
  assert.equal(started.error, 'Codex is disabled; enable it on the Harnesses tab.');
  assert.deepEqual(await project.events(), [], 'harness process never starts after disable during worktree preparation');
  assert.deepEqual((await project.leftovers()).worktrees, [], 'unedited worktree is cleaned up');
});

test('toggling a harness or saved account immediately retires and restores Agent types without a reload', async (t) => {
  const f = await probeFixture(t);
  const { added: workId } = await f.call('claude-account', { action: 'add', directory: f.work, name: 'Work' });
  await f.call('claude-account', { action: 'check', id: workId });

  const session = randomUUID();
  const registered = new Map();
  const storeData = new Map();
  let version = 0;
  const hooks = new Map();
  const $ = {
    plugin: { root: '/fixture' },
    session: { id: async () => session, root: async () => f.projectA },
    clock: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    ui: { invalidate() {}, log: async () => {} },
    store: {
      get: async (key) => storeData.get(key),
      set: async (key, value, opts) => {
        const current = storeData.get(key)?.version ?? 0;
        if (opts?.ifVersion !== undefined && opts.ifVersion !== current) return { isSet: false };
        storeData.set(key, { value, version: ++version });
        return { isSet: true };
      },
    },
    agent: {
      register: async (spec) => {
        const key = 'rh:' + spec.name;
        registered.set(key, spec);
        return { agent: key, dispose: async () => { registered.delete(key); } };
      },
      limits: async () => ({ isBackgroundEnabled: true }),
      list: async () => [],
    },
    process: {
      run: async (argv, { stdin }) => {
        try {
          const out = await f.call(argv.at(-1), JSON.parse(stdin || '{}'));
          return { exitCode: 0, stdout: JSON.stringify(out), stderr: '' };
        } catch (error) {
          return { exitCode: 1, stdout: '', stderr: error.message };
        }
      },
    },
  };
  interceptAgent((event, matcherOrFn, maybeFn) => {
    const fn = typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn;
    const key = typeof matcherOrFn === 'object' && matcherOrFn?.tool ? event + ':' + matcherOrFn.tool : event;
    hooks.set(key, fn);
    return { catch() {} };
  });

  await registerAgentTypes($);
  // Also create a named agent routing to Codex (gpt-6.2-sol from codexCache).
  await saveNamedAgent($, { name: 'reviewer', harness: 'Codex', model: 'gpt-6.2-sol', effort: 'high' });
  assert.ok(registered.has('rh:sol'), 'Codex model type registered initially');
  assert.ok(registered.has('rh:reviewer'), 'Codex named agent registered initially');
  assert.ok(registered.has('rh:work-sonnet'), 'saved Claude account type registered initially');

  S.installed = [{ name: 'Codex', found: true }, { name: 'OpenCode', found: true }, { name: 'agy', found: true }];
  S.claudeAccounts = [{ id: workId, name: 'Work', state: 'ready' }];

  // Disable Codex via toggleHarness: retires rh:sol and rh:reviewer immediately with zero CLI probes.
  await f.clearProbes();
  await toggleHarness($, { harness: 'Codex', name: 'Codex', disabled: false });
  assert.equal(registered.has('rh:sol'), false, 'Codex model type retired without reload');
  assert.equal(registered.has('rh:reviewer'), false, 'Codex named agent retired without reload');
  assert.equal(registered.has('rh:work-sonnet'), true, 'enabled saved account remains registered');
  assert.deepEqual(await f.probes(), [], 'disabling starts no CLI probe');

  // Stale Agent calls to retired Codex types or named agents are refused with one plain sentence.
  const agentCall = hooks.get('tool.call:Agent');
  for (const subagent_type of ['rh:sol', 'rh:reviewer']) {
    const denied = await agentCall($, { tool: 'Agent', tool_use_id: 'u-' + subagent_type, subagent_type, prompt: 'Review', description: 'Review' }, () => ({}));
    assert.equal(denied.deny, 'Codex is disabled; enable it on the Harnesses tab.');
  }

  // Disable saved Claude account Work: retires rh:work-sonnet immediately.
  await toggleHarness($, { id: workId, name: 'Work', disabled: false });
  assert.equal(registered.has('rh:work-sonnet'), false, 'disabled saved account type retired without reload');
  const deniedWork = await agentCall($, { tool: 'Agent', tool_use_id: 'u-work', subagent_type: 'rh:work-sonnet', prompt: 'Review', description: 'Review' }, () => ({}));
  assert.equal(deniedWork.deny, 'Work is disabled; enable it on the Harnesses tab.');

  // Re-enable Codex and Work: agent types return immediately without a reload.
  await toggleHarness($, { harness: 'Codex', name: 'Codex', disabled: true });
  await toggleHarness($, { id: workId, name: 'Work', disabled: true });
  assert.ok(registered.has('rh:sol'), 'Codex model type re-registered without reload');
  assert.ok(registered.has('rh:reviewer'), 'Codex named agent re-registered without reload');
  assert.ok(registered.has('rh:work-sonnet'), 'saved Claude account type re-registered without reload');
});

test('agent.offer hides routes disabled in another chat immediately without waiting for discovery', async (t) => {
  const f = await probeFixture(t);
  const { added: workId } = await f.call('claude-account', { action: 'add', directory: f.work, name: 'Work' });
  await f.call('claude-account', { action: 'check', id: workId });

  const session = randomUUID();
  const registered = new Map();
  const storeData = new Map();
  let version = 0;
  const hooks = new Map();
  let disabledReads = 0;
  const $ = {
    plugin: { root: '/fixture' },
    session: { id: async () => session, root: async () => f.projectA },
    clock: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    ui: { invalidate() {}, log: async () => {} },
    store: {
      get: async (key) => storeData.get(key),
      set: async (key, value, opts) => {
        const current = storeData.get(key)?.version ?? 0;
        if (opts?.ifVersion !== undefined && opts.ifVersion !== current) return { isSet: false };
        storeData.set(key, { value, version: ++version });
        return { isSet: true };
      },
    },
    agent: {
      register: async (spec) => {
        const key = 'rh:' + spec.name;
        registered.set(key, spec);
        return { agent: key, dispose: async () => { registered.delete(key); } };
      },
      limits: async () => ({ isBackgroundEnabled: true }),
      list: async () => [],
    },
    process: {
      run: async (argv, { stdin }) => {
        const action = argv.at(-1);
        if (action === 'disabled-harnesses') disabledReads++;
        try {
          const out = await f.call(action, JSON.parse(stdin || '{}'));
          return { exitCode: 0, stdout: JSON.stringify(out), stderr: '' };
        } catch (error) {
          return { exitCode: 1, stdout: '', stderr: error.message };
        }
      },
    },
  };
  interceptAgent((event, matcherOrFn, maybeFn) => {
    const fn = typeof matcherOrFn === 'function' ? matcherOrFn : maybeFn;
    const key = typeof matcherOrFn === 'object' && matcherOrFn?.tool ? event + ':' + matcherOrFn.tool : event;
    hooks.set(key, fn);
    return { catch() {} };
  });

  await registerAgentTypes($);
  await saveNamedAgent($, { name: 'reviewer', harness: 'Codex', model: 'gpt-6.2-sol', effort: 'high' });
  const workType = [...registered.keys()].find((key) => key.startsWith('rh:work-sonnet'));
  assert.ok(workType, 'saved Claude account type registered');
  assert.ok(registered.has('rh:sol'), 'Codex model type registered');
  assert.ok(registered.has('rh:reviewer'), 'Codex named agent registered');
  assert.ok(registered.has('rh:neon'), 'Antigravity model type registered');
  const offerHook = hooks.get('agent.offer');
  const offer = (agent) => offerHook($, { agent }, () => ({ isOffered: true }));

  // Non-rh types never read the disabled store.
  disabledReads = 0;
  assert.deepEqual(await offer('Explore'), { isOffered: true });
  assert.equal(disabledReads, 0, 'built-in types do not read disabled-harnesses');

  // One offer pass across several distinct rh types shares a single cheap store read.
  assert.deepEqual(await offer('rh:sol'), { isOffered: true });
  assert.deepEqual(await offer('rh:reviewer'), { isOffered: true });
  assert.deepEqual(await offer(workType), { isOffered: true });
  assert.deepEqual(await offer('rh:neon'), { isOffered: true });
  assert.equal(disabledReads, 1, 'distinct types in one offer pass share one store read');

  // Another chat disables Codex and Work directly in SQLite (this chat's process-local state is untouched).
  await f.call('set-harness-disabled', { harness: 'Codex', disabled: true });
  await f.call('set-harness-disabled', { profileId: workId, disabled: true });
  await f.clearProbes();

  // Immediately on the next offer check, disabled routes are withheld and enabled routes stay offered.
  assert.deepEqual(await offer('rh:sol'), { isOffered: false });
  assert.deepEqual(await offer('rh:reviewer'), { isOffered: false });
  assert.deepEqual(await offer(workType), { isOffered: false });
  assert.deepEqual(await offer('rh:neon'), { isOffered: true });
  assert.equal(disabledReads, 2, 'second offer pass performs one fresh store read');
  assert.deepEqual(await f.probes(), [], 'offer check spawns zero harness CLI probes');

  // Re-enabling in the other chat restores the offer on the next check.
  await f.call('set-harness-disabled', { harness: 'Codex', disabled: false });
  assert.deepEqual(await offer('rh:sol'), { isOffered: true });
  assert.deepEqual(await offer('rh:reviewer'), { isOffered: true });
});

test('allowance refresh skips a saved Claude account disabled while awaiting primary login', async (t) => {
  const f = await probeFixture(t);
  // Give the saved account its own payer org so it would be verified and sampled independently.
  await writeFile(
    join(f.work, 'login.json'),
    JSON.stringify({ email: 'work@fixture.invalid', orgId: 'work-org', authMethod: 'claude.ai', storedClaudeAiLogin: true, loggedIn: true }),
  );
  const { added: workId } = await f.call('claude-account', { action: 'add', directory: f.work, name: 'Work' });
  await f.call('claude-account', { action: 'check', id: workId });

  // Wrap claude so that the primary auth-status check disables Work before returning.
  const raceBin = join(f.dir, 'race-bin');
  await mkdir(raceBin, { recursive: true });
  const marker = join(f.dir, 'disabled-once');
  await writeFile(join(raceBin, 'claude'), `#!/bin/sh
if [ "$CLAUDE_CONFIG_DIR" = ${quote(f.main)} ] && [ "$1" = "auth" ] && [ ! -f ${quote(marker)} ]; then
  : > ${quote(marker)}
  echo ${quote(JSON.stringify({ profileId: workId, disabled: true }))} | RH_MOD_HOME=${quote(f.store)} ${quote(process.execPath)} --no-warnings ${quote(gateway)} set-harness-disabled >/dev/null
fi
exec ${quote(join(f.bin, 'claude'))} "$@"
`, { mode: 0o700 });

  await f.clearProbes();
  const quota = await f.call('quota-reading', { session: randomUUID(), refresh: true }, f.projectA,
    { PATH: raceBin + ':' + f.env.PATH });

  assert.equal((await f.call('accounts')).profiles.find((p) => p.id === workId)?.disabled, true,
    'race hook disabled Work during primary login');
  const invoked = await f.probes();
  assert.deepEqual(invoked.filter((p) => p.name === 'claude' && p.configDir === f.work), [],
    'account disabled during primary login wait is never probed');
  assert.equal(quota.readings.some((r) => r.profileId === workId), false);
  assert.equal(quota.samples.some((s) => s.profileId === workId), false);
});
