import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isSignedOutText, signInCommand, signedOutMessage, signedOutNote } from '../plugins/rh/signed-out.js';
import { recheckSignedOutHarness } from '../plugins/rh/gateway/model-list.mjs';
import { publishQuota } from '../plugins/rh/hooks/gateway.js';
import { registerAgentTypes } from '../plugins/rh/hooks/agent-types.js';
import { submitAccount, updateAccount } from '../plugins/rh/hooks/pane-navigation.js';
import { interceptAgent } from '../plugins/rh/hooks/agent-launch.js';
import { saveNamedAgent } from '../plugins/rh/hooks/named-agents.js';
import { harnessesSummary, harnessesView } from '../plugins/rh/hooks/harness-view.js';
import { harnessesPane } from '../plugins/rh/hooks/screen-harnesses.js';
import { renderText } from '../plugins/rh/test-render-text.js';

const gateway = fileURLToPath(new URL('../plugins/rh/gateway/agents.mjs', import.meta.url));
const claudeFixture = fileURLToPath(new URL('./fixtures/claude-agent.mjs', import.meta.url));
const noNet = fileURLToPath(new URL('./support/no-network-fetch.mjs', import.meta.url));
const quote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";
const committer = ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid'];

async function authFixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rh-mod-signed-out-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  const bin = join(dir, 'bin');
  const store = join(dir, 'rh-mod');
  const main = join(dir, 'primary');
  const work = join(dir, 'work');
  const codexHome = join(dir, '.codex');
  const xdgData = join(dir, 'xdg-data');
  const stateFile = join(dir, 'fixture-state.json');
  await Promise.all([root, bin, main, work, codexHome, xdgData].map((p) => mkdir(p, { recursive: true })));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', [...committer, 'commit', '-qm', 'Initial', '--allow-empty'], { cwd: root });

  // Seed a Codex local cache so we can verify signed-out Codex never falls back to it.
  await writeFile(join(codexHome, 'models_cache.json'), JSON.stringify({
    models: [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', supported_reasoning_levels: [{ effort: 'high' }] }],
  }));

  const state = {
    codex: 'signed-in',
    agy: 'signed-in',
    opencode: 'signed-in',
    claudePrimaryError: '',
  };
  const setState = (patch) => {
    Object.assign(state, patch);
    return writeFile(stateFile, JSON.stringify(state));
  };
  await setState({});

  const harnessScript = join(dir, 'fixture-bin.mjs');
  await writeFile(harnessScript, `
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [,, name, ...args] = process.argv;
const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));

if (name === 'codex') {
  const mode = state.codex;
  if (mode === 'stderr-signed-out') {
    process.stderr.write('Not signed in. Run codex login.\\n');
    process.exit(1);
  }
  if (mode === 'network-error') {
    process.stderr.write('Error: ETIMEDOUT connecting to api.openai.com\\n');
    process.exit(1);
  }
  const send = (m) => console.log(JSON.stringify(m));
  for await (const line of createInterface({ input: process.stdin })) {
    const m = JSON.parse(line);
    if (!m.method) continue;
    if (m.method === 'initialize') send({ id: m.id, result: { userAgent: 'fixture' } });
    else if (m.method === 'account/read') {
      if (mode === 'slow-recheck') continue;
      if (mode === 'signed-out') send({ id: m.id, result: { account: null, requiresOpenaiAuth: true } });
      else send({ id: m.id, result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: true, userId: 'u1', workspaceRouting: { chatgptAccountId: 'w1' } } });
    } else if (m.method === 'account/rateLimits/read') {
      if (mode === 'signed-out') send({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
      else send({ id: m.id, result: { rateLimits: { primary: { windowDurationMins: 300, usedPercent: 12, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } } });
    } else if (m.method === 'model/list') {
      send({ id: m.id, result: { data: [{ model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], nextCursor: null } });
    } else if (m.method === 'config/read') {
      send({ id: m.id, result: { config: {}, layers: [] } });
    } else if (m.method === 'thread/start') {
      send({ id: m.id, result: { thread: { id: 't1' }, model: m.params?.model || 'gpt-6.2-sol' } });
    } else if (m.method === 'turn/start') {
      send({ id: m.id, result: { turn: { id: 'turn-1' } } });
      send({ method: 'turn/started', params: { threadId: 't1', turn: { id: 'turn-1' } } });
      send({ method: 'item/completed', params: { threadId: 't1', turnId: 'turn-1', item: { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'Codex signed-in answer' } } });
      send({ method: 'turn/completed', params: { threadId: 't1', turn: { id: 'turn-1', status: 'completed' } } });
    }
  }
  process.exit(0);
}

if (name === 'agy') {
  const mode = state.agy;
  if (args[0] === 'usage') {
    if (mode === 'signed-out') {
      console.log(JSON.stringify({ status: 'ERROR', error: 'Not signed in' }));
      process.exit(0);
    }
    if (mode === 'network-error') {
      console.log(JSON.stringify({ status: 'ERROR', error: '503 Service Unavailable' }));
      process.exit(0);
    }
    console.log(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.7 }] }] } } }));
    process.exit(0);
  }
  if (args[0] === 'models') {
    if (mode === 'slow-recheck') {
      await new Promise((r) => setTimeout(r, 15000));
    }
    if (mode === 'signed-out') {
      process.stderr.write('Error: Not signed in. Run agy acp --login.\\n');
      process.exit(1);
    }
    if (mode === 'network-error') {
      process.stderr.write('Error: fetch failed (ECONNREFUSED)\\n');
      process.exit(1);
    }
    console.log('gemini-4-neon\\tGemini 4 Neon');
    process.exit(0);
  }
}

if (name === 'opencode') {
  const mode = state.opencode;
  if (args[0] === 'models') {
    if (mode === 'slow-recheck') {
      await new Promise((r) => setTimeout(r, 15000));
    }
    if (mode === 'signed-out-empty') {
      process.exit(0);
    }
    if (mode === 'signed-out-error') {
      process.stderr.write('Not logged in. Run opencode auth login.\\n');
      process.exit(1);
    }
    if (mode === 'network-error') {
      process.stderr.write('Error: network error (ENOTFOUND)\\n');
      process.exit(1);
    }
    console.log('zai/glm-5.3');
    process.exit(0);
  }
  if (args[0] === 'api' && args.includes('/api/model')) {
    console.log(JSON.stringify({ data: [] }));
    process.exit(0);
  }
  if (args[0] === 'api' && args.includes('/api/experimental/usage/limits')) {
    if (mode === 'signed-out-empty' || mode === 'console-only') {
      console.log(JSON.stringify({ location: { directory: process.cwd() }, data: null }));
      process.exit(0);
    }
    if (mode === 'signed-out-error') {
      process.stderr.write('Not logged in. Run opencode auth login.\\n');
      process.exit(1);
    }
    if (mode === 'network-error') {
      process.stderr.write('Error: ETIMEDOUT\\n');
      process.exit(1);
    }
    console.log(JSON.stringify({ location: { directory: process.cwd() }, data: { workspace: { id: 'ws1', name: 'Team' }, go: { rolling: { percent: 15, resetsAt: Date.now() + 3600000 } } } }));
    process.exit(0);
  }
}
`);

  for (const cli of ['codex', 'agy', 'opencode']) {
    await writeFile(
      join(bin, cli),
      '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(harnessScript) + ' ' + cli + ' "$@"\n',
      { mode: 0o700 },
    );
  }
  await writeFile(
    join(bin, 'claude'),
    `#!/bin/sh
if [ "$1" = "--print" ]; then
  err=$(${quote(process.execPath)} -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(s.claudePrimaryError || "");' ${quote(stateFile)})
  if [ -n "$err" ] && [ "\${CLAUDE_CONFIG_DIR:-}" = ${quote(main)} ]; then
    printf '%s\\n' "$err" >&2
    exit 1
  fi
fi
exec ${quote(process.execPath)} ${quote(claudeFixture)} "$@"
`,
    { mode: 0o700 },
  );

  const writeLogin = (folder, payload) => writeFile(join(folder, 'login.json'), JSON.stringify(payload));
  await writeLogin(main, { email: 'owner@fixture.invalid', orgId: 'personal', authMethod: 'claude.ai', storedClaudeAiLogin: true, loggedIn: true });
  await writeLogin(work, { email: 'work@fixture.invalid', orgId: 'work-org', authMethod: 'claude.ai', storedClaudeAiLogin: true, loggedIn: true });
  const resets_at = new Date(Date.now() + 3600000).toISOString();
  await Promise.all([main, work].map((folder) => writeFile(
    join(folder, 'usage-test.json'),
    JSON.stringify({ subscription_type: 'max', five_hour: { utilization: 15, resets_at } }),
  )));

  const env = {
    HOME: dir,
    CODEX_HOME: codexHome,
    XDG_DATA_HOME: xdgData,
    CLAUDE_CONFIG_DIR: main,
    RH_MOD_HOME: store,
    NODE_OPTIONS: '--import=' + noNet,
    PATH: bin + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
  };
  const call = (action, body = {}, extraEnv = {}) => new Promise((ok, fail) => {
    const child = execFile(process.execPath, ['--no-warnings', gateway, action], { env: { ...env, ...extraEnv }, cwd: root, timeout: 15000 },
      (error, stdout, stderr) => (error ? fail(Error((stderr || error.message).trim())) : ok(JSON.parse(stdout))));
    child.stdin.end(JSON.stringify(body));
  });
  return { dir, root, main, work, xdgData, env, call, setState, writeLogin };
}

test('signed-out detection per harness from fixture output flows through quota, model list and launch refusal', async (t) => {
  const f = await authFixture(t);
  const session = randomUUID();
  const { added: workId } = await f.call('claude-account', { action: 'add', directory: f.work, name: 'Work' });

  // Sign out Codex, Antigravity, OpenCode, primary Claude and the saved Work Claude account.
  await f.setState({
    codex: 'signed-out',
    agy: 'signed-out',
    opencode: 'signed-out-error',
    claudePrimaryError: 'Session expired. Run claude auth login.',
  });
  await f.writeLogin(f.main, { loggedIn: false, authMethod: 'none' });
  await f.writeLogin(f.work, { loggedIn: false, authMethod: 'none' });

  // 1. read_quota (quota-reading) reports signed out with the exact refusal text for every signed-out route.
  const quota = await f.call('quota-reading', { session, refresh: true, includeProfiles: true });
  assert.deepEqual(quota.readings, []);
  const byKey = new Map(quota.samples.map((s) => [s.profileId ? 'account:' + s.profileId : s.harness, s]));
  assert.deepEqual(byKey.get('Codex'), {
    harness: 'Codex', source: 'app-server', status: 'signed out',
    error: 'Codex is signed out; sign in with codex login and try again.',
  });
  assert.deepEqual(byKey.get('agy'), {
    harness: 'agy', source: 'usage-command', status: 'signed out',
    error: 'Antigravity is signed out; sign in with agy acp --login and try again.',
  });
  assert.deepEqual(byKey.get('OpenCode'), {
    harness: 'OpenCode', source: 'usage-limits', status: 'signed out',
    error: 'OpenCode is signed out; sign in with opencode auth login and try again.',
  });
  assert.deepEqual(byKey.get('Claude Code'), {
    harness: 'Claude Code', account: 'Current Claude subscription', source: 'plan', status: 'signed out',
    error: 'Claude is signed out; sign in with claude auth login and try again.',
  });
  assert.deepEqual(byKey.get('account:' + workId), {
    harness: 'Claude Code', account: 'Work', profileId: workId, source: 'plan', status: 'signed out',
    error: 'Work is signed out; sign in on the Harnesses tab and try again.',
  });
  assert.equal(quota.profiles.find((p) => p.id === workId)?.state, 'needs sign-in');

  // 2. list_models omits models (including Codex's local models_cache.json) and reports the same refusal text.
  const listed = await f.call('list-models', { session });
  assert.deepEqual(listed.models, []);
  assert.equal(listed.sources.Codex, 'signed out');
  assert.equal(listed.sources.agy, 'signed out');
  assert.equal(listed.sources.OpenCode, 'signed out');
  assert.equal(listed.sources.Claude, 'signed out');
  assert.equal(listed.sources.Work, 'signed out');
  assert.deepEqual(listed.signedOut, {
    Codex: 'Codex is signed out; sign in with codex login and try again.',
    agy: 'Antigravity is signed out; sign in with agy acp --login and try again.',
    OpenCode: 'OpenCode is signed out; sign in with opencode auth login and try again.',
    Claude: 'Claude is signed out; sign in with claude auth login and try again.',
    Work: 'Work is signed out; sign in on the Harnesses tab and try again.',
  });

  // Filtered list_models carries the refusal in error and signedOut; requireEnabled throws the refusal.
  for (const [harness, expected] of [
    ['Codex', 'Codex is signed out; sign in with codex login and try again.'],
    ['Antigravity', 'Antigravity is signed out; sign in with agy acp --login and try again.'],
    ['OpenCode', 'OpenCode is signed out; sign in with opencode auth login and try again.'],
    ['Claude', 'Claude is signed out; sign in with claude auth login and try again.'],
    ['Work', 'Work is signed out; sign in on the Harnesses tab and try again.'],
  ]) {
    const filtered = await f.call('list-models', { session, harness });
    assert.deepEqual(filtered.models, []);
    assert.equal(filtered.error, expected);
    await assert.rejects(
      f.call('list-models', { session, harness, requireEnabled: true }),
      (err) => err.message === expected,
    );
  }

  // 3. Launching any signed-out route is refused before any work starts.
  for (const [route, expected] of [
    [{ harness: 'Codex', model: 'gpt-6.2-sol' }, 'Codex is signed out; sign in with codex login and try again.'],
    [{ harness: 'Antigravity', model: 'gemini-4-neon' }, 'Antigravity is signed out; sign in with agy acp --login and try again.'],
    [{ harness: 'OpenCode', model: 'zai/glm-5.3' }, 'OpenCode is signed out; sign in with opencode auth login and try again.'],
    [{ harness: 'Claude', model: 'sonnet' }, 'Claude is signed out; sign in with claude auth login and try again.'],
    [{ harness: 'Work', profileId: workId, model: 'sonnet' }, 'Work is signed out; sign in on the Harnesses tab and try again.'],
  ]) {
    await assert.rejects(
      f.call('start', { session, message: 'Review', route }),
      (err) => err.message === expected,
      JSON.stringify(route),
    );
  }
  assert.deepEqual(await f.call('list', { session }), [], 'refused launches create no agent records');

  // 4. Signing Codex back in immediately clears the refusal on the next start without waiting for a refresh.
  await f.setState({ codex: 'signed-in' });
  const [launched] = await f.call('start', {
    session, message: 'Review after login', route: { harness: 'Codex', model: 'gpt-6.2-sol', workspace: 'project' }, waitMs: 5000,
  });
  assert.equal(launched.state, 'done', launched.error);
  assert.match(launched.turns[0].reply, /Codex signed-in answer/);
});

test('transient network failures stay failed or unavailable, never signed out', async (t) => {
  const f = await authFixture(t);
  const session = randomUUID();
  await f.setState({
    codex: 'network-error',
    agy: 'network-error',
    opencode: 'network-error',
    claudePrimaryError: 'Error: ECONNREFUSED 127.0.0.1:443',
  });

  const quota = await f.call('quota-reading', { session, refresh: true });
  for (const harness of ['Codex', 'agy', 'OpenCode']) {
    const sample = quota.samples.find((s) => s.harness === harness);
    assert.equal(sample?.status, 'failed', `${harness} network failure must stay failed`);
    assert.equal(sample?.error, undefined);
  }

  const listed = await f.call('list-models', { session });
  // Codex falls back to local cache on network failure; agy, OpenCode and Claude stay unavailable.
  assert.equal(listed.sources.Codex, 'local cache');
  assert.equal(listed.sources.agy, 'unavailable');
  assert.equal(listed.sources.OpenCode, 'unavailable');
  assert.equal(listed.sources.Claude, 'unavailable');
  assert.equal(listed.signedOut, undefined);
});

test('Codex stderr sign-out and OpenCode Console-only sign-out are classified accurately', async (t) => {
  const f = await authFixture(t);
  const session = randomUUID();
  await mkdir(join(f.xdgData, 'opencode'), { recursive: true });
  // OpenCode auth.json exists (existence check only, never read) and models work, while Console quota returns data:null.
  await writeFile(join(f.xdgData, 'opencode', 'auth.json'), 'not-read-by-detection');
  await f.setState({ codex: 'stderr-signed-out', opencode: 'console-only' });

  const quota = await f.call('quota-reading', { session, refresh: true });
  assert.equal(quota.samples.find((s) => s.harness === 'Codex')?.status, 'signed out');
  assert.equal(quota.samples.find((s) => s.harness === 'OpenCode')?.status, 'console-signed-out');

  const listed = await f.call('list-models', { session });
  assert.equal(listed.sources.Codex, 'signed out');
  assert.equal(listed.sources.OpenCode, 'picker');
  assert.ok(listed.models.some((m) => m.harness === 'OpenCode' && m.model === 'zai/glm-5.3'));
  assert.equal(listed.signedOut?.OpenCode, undefined);
});

test('signed-out routes are hidden from agent.offer and refused on Agent launch with the sign-in command', async (t) => {
  const f = await authFixture(t);
  const { added: workId } = await f.call('claude-account', { action: 'add', directory: f.work, name: 'Work' });
  const session = randomUUID();
  const registered = new Map();
  const storeData = new Map();
  let version = 0;
  const hooks = new Map();
  const $ = {
    plugin: { root: '/fixture' },
    session: { id: async () => session, root: async () => f.root },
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

  // Start signed in so Codex and Work types register, plus a Codex named agent.
  await registerAgentTypes($);
  await saveNamedAgent($, { name: 'reviewer', harness: 'Codex', model: 'gpt-6.2-sol', effort: 'high' });
  assert.ok(registered.has('rh:sol'), 'Codex type registered while signed in');
  assert.ok(registered.has('rh:reviewer'), 'Codex named agent registered while signed in');
  assert.ok(registered.has('rh:work-sonnet'), 'Work type registered while signed in');

  // Sign out Codex and Work, then let quota-reading observe it in SQLite (as in another process).
  await f.setState({ codex: 'signed-out' });
  await f.writeLogin(f.work, { loggedIn: false, authMethod: 'none' });
  await f.call('quota-reading', { session, refresh: true });

  // agent.offer immediately hides both signed-out routes without waiting for the 15-minute discovery timer.
  const offer = hooks.get('agent.offer');
  const next = async () => ({ isOffered: true });
  assert.deepEqual(await offer($, { agent: 'rh:sol' }, next), { isOffered: false });
  assert.deepEqual(await offer($, { agent: 'rh:reviewer' }, next), { isOffered: false });
  assert.deepEqual(await offer($, { agent: 'rh:work-sonnet' }, next), { isOffered: false });

  // Re-registering while signed out omits signed-out routes and refuses Agent launches with the exact refusal text.
  await registerAgentTypes($);
  assert.equal(registered.has('rh:sol'), false);
  assert.equal(registered.has('rh:reviewer'), false);
  assert.equal(registered.has('rh:work-sonnet'), false);

  const agentTool = hooks.get('tool.call:Agent');
  const codexDenied = await agentTool($, { subagent_type: 'rh:sol', prompt: 'Review', tool_use_id: 't1' }, next);
  assert.equal(codexDenied.deny, 'Codex is signed out; sign in with codex login and try again.');
  const namedDenied = await agentTool($, { subagent_type: 'rh:reviewer', prompt: 'Review', tool_use_id: 't2' }, next);
  assert.equal(namedDenied.deny, 'Codex is signed out; sign in with codex login and try again.');
  const workDenied = await agentTool($, { subagent_type: 'rh:work-sonnet', prompt: 'Review', tool_use_id: 't3' }, next);
  assert.equal(workDenied.deny, 'Work is signed out; sign in on the Harnesses tab and try again.');
});

test('Harnesses pane renders one plain signed-out line per harness on terminal and desktop with no login buttons', () => {
  const norm = (c) => (Array.isArray(c) ? c : c != null ? [c] : []);
  const ui = {
    Box: (props) => ({ type: 'Box', props, children: norm(props.children) }),
    Text: (props) => ({ type: 'Text', props, children: norm(props.children) }),
    Button: (props) => ({ type: 'Button', props, children: norm(props.children) }),
  };
  const view = harnessesView({
    installed: [
      { name: 'Claude', found: true },
      { name: 'Codex', found: true },
      { name: 'agy', found: true },
      { name: 'OpenCode', found: true },
    ],
    accounts: [{ id: 'work', name: 'Work', state: 'needs sign-in' }],
    samples: [
      { harness: 'Claude Code', source: 'plan', status: 'signed out' },
      { harness: 'Claude Code', source: 'plan', profileId: 'work', status: 'signed out' },
      { harness: 'Codex', source: 'app-server', status: 'signed out' },
      { harness: 'agy', source: 'usage-command', status: 'signed out' },
      { harness: 'OpenCode', source: 'usage-limits', status: 'signed out' },
    ],
    sampled: true,
  });
  const expectedLines = [
    'Signed out · run claude auth login',
    'Signed out · open account to sign in',
    'Signed out · run codex login',
    'Signed out · run agy acp --login',
    'Signed out · run opencode auth login',
  ];
  for (const surface of ['terminal', 'desktop']) {
    const drawn = harnessesPane(ui, view, {}, { width: 58, surface });
    const text = renderText(drawn, 58).join('\n');
    for (const line of expectedLines) {
      assert.ok(text.includes(line), `${surface} missing "${line}":\n${text}`);
    }
    assert.ok(!text.includes('Could not read its allowance.'));
    assert.ok(!text.includes('No allowance window.'));
    const buttons = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'Button') buttons.push(node.props?.key || '');
      for (const child of node.children || []) walk(child);
    };
    walk(drawn);
    assert.equal(buttons.some((key) => /login|sign-in/i.test(key)), false, `no login buttons on ${surface}`);
  }
  const summary = harnessesSummary(view);
  for (const line of expectedLines) assert.ok(summary.includes(line), `summary missing "${line}"`);
});

test('Antigravity sign-in command uses agy acp --login everywhere', () => {
  assert.equal(signInCommand('agy'), 'agy acp --login');
  assert.equal(signInCommand('Antigravity'), 'agy acp --login');
  assert.equal(signedOutMessage('agy'), 'Antigravity is signed out; sign in with agy acp --login and try again.');
  assert.equal(signedOutNote({ harness: 'agy' }), 'Signed out · run agy acp --login');
  assert.equal(isSignedOutText('Run agy acp --login to continue.'), true);
});

test('missing OpenCode Console quota reading does not mark non-Console OpenCode setups as signed out', async (t) => {
  const f = await authFixture(t);
  const session = randomUUID();
  // No auth.json and no opencode.json, but opencode models succeeds (e.g. env-var API key or free models).
  await f.setState({ opencode: 'console-only' });

  const quota = await f.call('quota-reading', { session, refresh: true });
  assert.deepEqual(quota.samples.find((s) => s.harness === 'OpenCode'), {
    harness: 'OpenCode', source: 'usage-limits', status: 'console-signed-out',
  });

  const disabled = await f.call('disabled-harnesses', {});
  assert.equal(disabled.signedOutTargets?.['harness:OpenCode'], undefined);

  const listed = await f.call('list-models', { session, harness: 'OpenCode', requireEnabled: true });
  assert.ok(listed.models.some((m) => m.harness === 'OpenCode' && m.model === 'zai/glm-5.3'));

  // When OpenCode genuinely has no models and no auth/config, list_models marks it signed out
  // and a subsequent Console-empty quota reading does not clear that signed-out state.
  await f.setState({ opencode: 'signed-out-empty' });
  const emptyList = await f.call('list-models', { session, harness: 'OpenCode' });
  assert.equal(emptyList.sources.OpenCode, 'signed out');
  const quotaAfter = await f.call('quota-reading', { session, refresh: true });
  assert.equal(quotaAfter.samples.find((s) => s.harness === 'OpenCode')?.status, 'console-signed-out');
  const disabledAfter = await f.call('disabled-harnesses', {});
  assert.equal(
    disabledAfter.signedOutTargets?.['harness:OpenCode'],
    'OpenCode is signed out; sign in with opencode auth login and try again.',
  );
});

test('signing back in refreshes registered Agent types when quota observes recovery', async (t) => {
  const f = await authFixture(t);
  const session = randomUUID();
  const registered = new Map();
  const storeData = new Map();
  let version = 0;
  const $ = {
    plugin: { root: '/fixture' },
    session: { id: async () => session, root: async () => f.root },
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

  // Start with Codex and OpenCode signed out.
  await f.setState({ codex: 'signed-out', opencode: 'signed-out-empty' });
  await registerAgentTypes($);
  assert.equal(registered.has('rh:sol'), false);
  assert.equal(registered.has('rh:glm-5-3'), false);

  // Sign Codex back in and publish a refreshed quota sample (as Harnesses Refresh does).
  await f.setState({ codex: 'signed-in' });
  const quota = await f.call('quota-reading', { session, refresh: true });
  publishQuota(quota.readings, undefined, quota.samples);

  const deadline = Date.now() + 5000;
  while (!registered.has('rh:sol') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(registered.has('rh:sol'), 'Codex Agent type should register after sign-in recovery');

  // Sign OpenCode back in (non-Console setup) and publish a console-signed-out sample.
  await f.setState({ opencode: 'console-only' });
  const ocQuota = await f.call('quota-reading', { session, refresh: true });
  publishQuota(ocQuota.readings, undefined, ocQuota.samples);

  const ocDeadline = Date.now() + 5000;
  while (!registered.has('rh:glm-5-3') && Date.now() < ocDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(registered.has('rh:glm-5-3'), 'OpenCode Agent type should register after non-Console sign-in recovery');
});

test('adding, renaming, re-verifying, and forgetting a saved Claude account refreshes registered Agent types', async (t) => {
  const f = await authFixture(t);
  const session = randomUUID();
  const registered = new Map();
  const storeData = new Map();
  let version = 0;
  const $ = {
    plugin: { root: '/fixture' },
    session: { id: async () => session, root: async () => f.root },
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

  await registerAgentTypes($);
  assert.equal(registered.has('rh:billing-sonnet'), false);

  // 1. Add account -> registers rh:billing-* immediately.
  const addDraft = { name: 'Billing', directory: f.work, linking: true };
  await submitAccount($, addDraft);
  assert.ok(registered.has('rh:billing-sonnet'), 'adding saved Claude account should register its Agent types');
  const { profiles: afterAdd } = await f.call('accounts', {});
  const billingProfile = afterAdd.find((p) => p.name === 'Billing');
  assert.ok(billingProfile);

  // 2. Rename account -> retires rh:billing-* and registers rh:studio-*.
  const draft = { account: billingProfile, name: 'Studio' };
  await updateAccount($, draft, 'rename');
  assert.equal(registered.has('rh:billing-sonnet'), false, 'renaming should retire old account Agent types');
  assert.ok(registered.has('rh:studio-sonnet'), 'renaming should register new account Agent types');

  // 3. Sign out account -> quota hides it; sign back in and Check again -> re-registers immediately.
  await f.writeLogin(f.work, { loggedIn: false, authMethod: 'none' });
  const signedOutQuota = await f.call('quota-reading', { session, refresh: true, includeProfiles: true });
  publishQuota(signedOutQuota.readings, undefined, signedOutQuota.samples);
  const waitRetire = Date.now() + 3000;
  while (registered.has('rh:studio-sonnet') && Date.now() < waitRetire) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(registered.has('rh:studio-sonnet'), false, 'signed-out account Agent type should retire');

  await f.writeLogin(f.work, { email: 'work@fixture.invalid', orgId: 'work-org', authMethod: 'claude.ai', storedClaudeAiLogin: true, loggedIn: true });
  await updateAccount($, draft, 'check');
  assert.ok(registered.has('rh:studio-sonnet'), 'checking re-signed-in account should re-register its Agent types');

  // 4. Forget account -> retires its Agent types immediately.
  await updateAccount($, draft, 'forget');
  assert.equal(registered.has('rh:studio-sonnet'), false, 'forgetting account should retire its Agent types');
});

test('a slow or errored sign-in recheck does not refuse launch and preserves recorded state, while positive sign-out still refuses', async (t) => {
  const f = await authFixture(t);
  const session = randomUUID();

  // Record Codex as signed out first.
  await f.setState({ codex: 'signed-out' });
  await f.call('quota-reading', { session, refresh: true });

  // Positive sign-out during recheck still refuses the launch.
  await assert.rejects(
    f.call('start', { session, message: 'Still signed out', route: { harness: 'Codex', model: 'gpt-6.2-sol', workspace: 'project' } }),
    (err) => err.message === 'Codex is signed out; sign in with codex login and try again.',
  );

  // Slow account/read recheck times out (> 2500ms), does NOT refuse the launch, and leaves recorded state intact.
  await f.setState({ codex: 'slow-recheck' });
  const [launched] = await f.call('start', {
    session,
    message: 'Launch during slow recheck',
    route: { harness: 'Codex', model: 'gpt-6.2-sol', workspace: 'project' },
    waitMs: 6000,
  });
  assert.equal(launched.state, 'done', launched.error);
  assert.match(launched.turns[0].reply, /Codex signed-in answer/);
  const disabledAfter = await f.call('disabled-harnesses', {});
  assert.equal(
    disabledAfter.signedOutTargets?.['harness:Codex'],
    'Codex is signed out; sign in with codex login and try again.',
    'timed-out recheck leaves the recorded signed-out state as is',
  );

  // Direct recheckSignedOutHarness checks for Codex, agy, OpenCode and Claude timeouts/errors vs positive sign-out.
  const origPath = process.env.PATH;
  const origXdg = process.env.XDG_DATA_HOME;
  process.env.PATH = f.env.PATH;
  process.env.XDG_DATA_HOME = f.env.XDG_DATA_HOME;
  t.after(() => {
    process.env.PATH = origPath;
    if (origXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = origXdg;
  });

  const makeAuth = () => {
    const calls = [];
    return { calls, set: (harness, status) => calls.push([harness, status]) };
  };

  // Timeout on Codex, agy, OpenCode, Claude returns false and does not mutate auth.
  await f.setState({ codex: 'slow-recheck', agy: 'slow-recheck', opencode: 'slow-recheck' });
  for (const adapter of ['Codex', 'agy', 'OpenCode']) {
    const auth = makeAuth();
    const stillSignedOut = await recheckSignedOutHarness(adapter, { root: f.root, auth, budget: 200 });
    assert.equal(stillSignedOut, false, `${adapter} timeout must not count as signed out`);
    assert.deepEqual(auth.calls, [], `${adapter} timeout must leave recorded auth state unchanged`);
  }
  {
    const auth = makeAuth();
    const accounts = {
      inspectPrimary: (signal) => new Promise((_, reject) => {
        const hold = setTimeout(() => reject(Error('expected abort')), 5000);
        signal.addEventListener('abort', () => { clearTimeout(hold); reject(signal.reason); }, { once: true });
      }),
    };
    const stillSignedOut = await recheckSignedOutHarness('Claude', { accounts, root: f.root, auth, budget: 100 });
    assert.equal(stillSignedOut, false, 'Claude timeout must not count as signed out');
    assert.deepEqual(auth.calls, [], 'Claude timeout must leave recorded auth state unchanged');
  }

  // Non-auth network errors also return false and leave recorded state unchanged.
  await f.setState({ codex: 'network-error', agy: 'network-error', opencode: 'network-error' });
  for (const adapter of ['Codex', 'agy', 'OpenCode']) {
    const auth = makeAuth();
    const stillSignedOut = await recheckSignedOutHarness(adapter, { root: f.root, auth, budget: 1000 });
    assert.equal(stillSignedOut, false, `${adapter} network error must not count as signed out`);
    assert.deepEqual(auth.calls, [], `${adapter} network error must leave recorded auth state unchanged`);
  }

  // Real signed-out responses still return true for every adapter.
  await f.setState({ codex: 'signed-out', agy: 'signed-out', opencode: 'signed-out-error' });
  for (const adapter of ['Codex', 'agy', 'OpenCode']) {
    const auth = makeAuth();
    const stillSignedOut = await recheckSignedOutHarness(adapter, { root: f.root, auth, budget: 1500 });
    assert.equal(stillSignedOut, true, `${adapter} real signed-out response must still return true`);
  }
  {
    const auth = makeAuth();
    const accounts = { inspectPrimary: async () => ({ status: 'signed-out', login: null }) };
    assert.equal(
      await recheckSignedOutHarness('Claude', { accounts, root: f.root, auth, budget: 500 }),
      true,
      'Claude real signed-out response must still return true',
    );
  }
});

test('saved Claude account marked signed out is rechecked before refusing launch or follow-up and refuses only on positive evidence', async (t) => {
  const f = await authFixture(t);
  const session = randomUUID();
  const signedInPayload = { email: 'work@fixture.invalid', orgId: 'work-org', authMethod: 'claude.ai', storedClaudeAiLogin: true, loggedIn: true };
  const signedOutPayload = { loggedIn: false, authMethod: 'none' };
  const { added: workId } = await f.call('claude-account', { action: 'add', directory: f.work, name: 'Work' });
  const route = { harness: 'Work', profileId: workId, model: 'sonnet', workspace: 'project' };

  // Start an initial agent so we can test both launch and follow-up.
  const [initial] = await f.call('start', { session, message: 'Initial check', route, waitMs: 5000 });
  assert.equal(initial.state, 'done', initial.error);

  const markSignedOut = async () => {
    await f.writeLogin(f.work, signedOutPayload);
    const checked = await f.call('claude-account', { action: 'check', id: workId });
    assert.equal(checked.profiles.find((p) => p.id === workId)?.state, 'needs sign-in');
  };

  // Positive sign-out evidence still refuses both launch and follow-up.
  await markSignedOut();
  await assert.rejects(
    f.call('start', { session, message: 'Still signed out', route }),
    (err) => err.message === 'Work is signed out; sign in on the Harnesses tab and try again.',
  );
  await assert.rejects(
    f.call('followup', { session, agentId: initial.id, message: 'Still signed out follow-up' }),
    (err) => err.message === 'Work is signed out; sign in on the Harnesses tab and try again.',
  );

  // Signing back in clears the stale mark on the very next launch without a manual refresh.
  await f.writeLogin(f.work, signedInPayload);
  const [relaunched] = await f.call('start', { session, message: 'Launch after sign-in', route, waitMs: 5000 });
  assert.equal(relaunched.state, 'done', relaunched.error);
  assert.equal((await f.call('accounts', {})).profiles.find((p) => p.id === workId)?.state, 'ready');

  // Same for follow-up on an existing agent with a stale signed-out mark.
  await markSignedOut();
  await f.writeLogin(f.work, signedInPayload);
  const [followed] = await f.call('followup', { session, agentId: initial.id, message: 'Follow-up after sign-in', waitMs: 5000 });
  assert.equal(followed.state, 'done', followed.error);
  assert.equal((await f.call('accounts', {})).profiles.find((p) => p.id === workId)?.state, 'ready');

  // Slow/timed-out recheck has no positive sign-out evidence: does not refuse launch and preserves the recorded mark until the runner verifies.
  await markSignedOut();
  await f.writeLogin(f.work, signedInPayload);
  const holdFile = join(f.work, 'auth-hold');
  await writeFile(holdFile, 'hold');
  try {
    const [duringHold] = await f.call('start', { session, message: 'Launch during slow recheck', route, waitMs: 0 });
    assert.equal((await f.call('accounts', {})).profiles.find((p) => p.id === workId)?.state, 'needs sign-in');
    await rm(holdFile, { force: true });
    const done = await f.call('status', { session, agentId: duringHold.id, waitMs: 6000 });
    assert.equal(done.state, 'done', done.error);
    assert.equal((await f.call('accounts', {})).profiles.find((p) => p.id === workId)?.state, 'ready');
  } finally {
    await rm(holdFile, { force: true });
  }
});
