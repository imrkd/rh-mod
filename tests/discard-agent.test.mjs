import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from '../plugins/rh/hooks/register.js';
import { registerTools } from '../plugins/rh/hooks/tools.js';
import { installFixtureHarnesses } from './fixture-harnesses.mjs';

test('discard_agent removes a finished agent through the real gateway', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rh-mod-discard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  const bin = join(dir, 'bin');
  await mkdir(root);
  await installFixtureHarnesses(bin);
  const env = {
    HOME: dir, TMPDIR: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), RH_MOD_HOME: join(dir, 'rh-mod'),
    PATH: bin + ':/usr/bin:/bin', RH_MOD_TEST_LOG: join(dir, 'calls.jsonl'),
  };
  execFileSync('git', ['init', '-q'], { cwd: root, env });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid',
    'commit', '--allow-empty', '-qm', 'Fixture'], { cwd: root, env });

  const plugin = fileURLToPath(new URL('../plugins/rh', import.meta.url));
  const runNode = (argv, input) => execFileSync(process.execPath, argv,
    { cwd: root, env, input, encoding: 'utf8', timeout: 12000, stdio: 'pipe' });
  const gateway = (action, body) =>
    JSON.parse(runNode(['--no-warnings', join(plugin, 'gateway/agents.mjs'), action], JSON.stringify(body)));

  let session = 'owner';
  const tools = new Map();
  let command;
  register((event, filter, handler) => {
    if (event === 'tool.run') tools.set(filter.tool, handler);
    if (event === 'command.run') command = handler;
    return { catch() {} };
  });
  const host = {
    plugin: { root: plugin }, session: { root: async () => root, id: async () => session },
    store: { keys: async () => [], get: async () => undefined },
    process: { run: (argv, options) => {
      try {
        return { stdout: runNode(argv.slice(1), options.stdin), exitCode: 0 };
      } catch (error) {
        return { stdout: '', stderr: String(error.stderr || error.message), exitCode: 1 };
      }
    } },
    ui: { invalidate() {} },
  };
  async function callTool(name, input) {
    const tool = 'mcp__rh__' + name;
    assert.ok(tools.has(tool), name + ' is not registered');
    const response = await tools.get(tool)(host, { tool, ...input });
    return { ...JSON.parse(response.result), isError: Boolean(response.isError) };
  }
  const writer = { harness: 'Codex', model: 'test', workspace: 'worktree' };
  const start = (requestId, message, waitMs = 6000) =>
    gateway('start', { session: 'owner', requestId, message, route: writer, waitMs })[0];

  const first = start('first', 'fixture:partial');
  assert.equal(first.state, 'done', first.error);
  assert.deepEqual(first.work.files, ['partial.txt']);
  assert.equal((await lstat(first.work.worktreePath)).isDirectory(), true);

  // The gateway's refusals reach Claude as tool errors, and nothing is removed.
  assert.match((await callTool('discard_agent', {})).error, /Supply agent_id/);
  session = 'another chat';
  const foreign = await callTool('discard_agent', { agent_id: first.id });
  assert.equal(foreign.isError, true);
  assert.match(foreign.error, /conversation that assigned it/);
  session = 'owner';
  const held = start('held', 'fixture:partial keep waiting', 100);
  try {
    const running = await callTool('discard_agent', { agent_id: held.id });
    assert.equal(running.isError, true);
    assert.match(running.error, /Stop it or wait for it to finish before discarding it/);
  } finally {
    gateway('stop', { session: 'owner', agentId: held.id });
  }
  assert.equal(gateway('status', { session: 'owner', agentId: held.id, waitMs: 6000 }).state, 'stopped');
  assert.equal((await lstat(first.work.worktreePath)).isDirectory(), true);

  const discarded = await callTool('discard_agent', { agent_id: first.id });
  assert.deepEqual(discarded, { agent_id: first.id, removed: true, isError: false });
  await assert.rejects(lstat(first.work.worktreePath), { code: 'ENOENT' });
  assert.ok(gateway('status', { session: 'owner', agentId: first.id }).removalRequestedAt);

  // The outcome and the removal are separate in both activity routes.
  const activity = await callTool('activity', { agent_id: first.id });
  assert.equal(activity.state, 'done');
  assert.match(activity.gateway_revision, /^sha256:[a-f0-9]{64}$/);
  const history = await callTool('activity', { agent_id: first.id, show:'turns' });
  assert.equal(history.turns[0].gateway_revision, activity.gateway_revision);
  assert.ok(activity.removalRequestedAt);
  assert.ok(activity.workspaceRemovedAt);
  assert.equal(activity.editDisposition, undefined);
  const listed = (await callTool('activity', { show: 'agents' })).agents;
  assert.deepEqual(listed.map(w => [w.agent_id, w.state]).sort(),
    [[first.id, 'done'], [held.id, 'stopped']].sort());
  const follow = await callTool('message_agent', { agent_id: first.id, message: 'Continue' });
  assert.match(follow.error, /worktree and branch were removed/);

  // The destructive path is no longer a typed command.
  const typed = await command(host, { command: 'rh', args: 'discard ' + held.id.slice(0, 8) });
  assert.equal(typed.text, 'Unknown command "discard". /rh help lists the commands.');
  assert.equal(gateway('status', {session:'owner', agentId:held.id}).removalRequestedAt, undefined);
  const agentsText = (await command(host, {command:'rh', args:'agents'})).text;
  assert.match(agentsText, /Done/);
  assert.doesNotMatch(agentsText, /edits not used|not landed|worktree|kept/i);
});

test('discard_agent is registered like stop_agent, accepts expected_turn, and apply_edits is not registered', async () => {
  const registered = new Map();
  await registerTools({ tool: { register: async (definition) => registered.set(definition.name, definition) } });
  const discard = registered.get('discard_agent'), stop = registered.get('stop_agent');
  assert.ok(discard, 'discard_agent is not registered');
  assert.equal(registered.get('apply_edits'), undefined);
  assert.deepEqual(discard.inputSchema, stop.inputSchema);
  assert.equal(stop.inputSchema.properties.expected_turn.type, 'integer');
  assert.equal(discard.inputSchema.properties.expected_turn.type, 'integer');
  assert.match(discard.description, /permanently removes/i);
  assert.match(discard.description, /cannot be undone/i);
  for (const flag of ['isReadOnly', 'isConcurrencySafe', 'runsCode'])
    assert.equal(discard[flag], stop[flag], flag);
  assert.equal(discard.isReadOnly, undefined);
  assert.ok(registered.get('activity').isReadOnly, 'the read-only list is still what marks a tool read-only');
});

test('stop_agent and discard_agent refuse subagents and guard against stale expected_turn', async t => {
  const { service } = await import('../plugins/rh/hooks/tools.js');
  const { gatewayProject } = await import('./support/gateway-project.mjs');
  const project = await gatewayProject(t);
  const host = {
    plugin: { root: '/fixture' },
    session: { id: async () => 'owner', root: async () => project.root },
    store: { keys: async () => [], get: async () => undefined },
    clock: { after: () => ({ cancel() {} }) },
    process: { run: async (argv, { stdin }) => {
      try { return { exitCode: 0, stdout: JSON.stringify(await project.call(argv.at(-1), JSON.parse(stdin))) }; }
      catch (error) { return { exitCode: 1, stderr: error.message }; }
    } },
    ui: { invalidate() {} },
  };
  const first = await project.start('fixture:partial', { session: 'owner' });
  assert.equal(first.state, 'done', first.error);

  for (const [tool, input] of [
    ['stop_agent', { agent_id: first.id, agentId: 'subagent-1' }],
    ['discard_agent', { agent_id: first.id, agentId: 'subagent-1' }],
  ]) {
    await assert.rejects(() => service(host, tool, input), /main conversation/);
  }

  // Follow up so turn 2 runs, then verify stale expected_turn=turn1 is refused by stop_agent.
  const second = (await project.call('followup', {
    session: 'owner', agentId: first.id, message: 'fixture:revise keep waiting', waitMs: 100,
  }))[0];
  assert.notEqual(second.turnId, first.turnId);
  try {
    await assert.rejects(
      () => service(host, 'stop_agent', { agent_id: first.id, expected_turn: first.turnId }),
      /does not own the current agent turn/,
    );
    assert.equal((await project.call('status', { session: 'owner', agentId: first.id })).state, 'running');
    const stopping = await service(host, 'stop_agent', { agent_id: first.id, expected_turn: second.turnId });
    assert.ok(['stopping', 'stopped'].includes(stopping.state), stopping.state);
  } finally {
    await project.call('stop', { session: 'owner', agentId: first.id });
  }
  assert.equal((await project.call('status', { session: 'owner', agentId: first.id, waitMs: 8000 })).state, 'stopped');

  // Stale expected_turn=turn1 is refused by discard_agent; current turnId succeeds.
  await assert.rejects(
    () => service(host, 'discard_agent', { agent_id: first.id, expected_turn: first.turnId }),
    /different turn/,
  );
  assert.equal((await lstat(first.work.worktreePath)).isDirectory(), true);
  const discarded = await service(host, 'discard_agent', { agent_id: first.id, expected_turn: second.turnId });
  assert.equal(discarded.removed, true);
  await assert.rejects(lstat(first.work.worktreePath), { code: 'ENOENT' });
});

test('the pane and chat summary retain the last outcome after removal', async t => {
  const { agentsView } = await import('../plugins/rh/hooks/screen-agents.js');
  const { agentView } = await import('../plugins/rh/hooks/screen-agent.js');
  const { runReading } = await import('../plugins/rh/hooks/run-reading.js');
  const { gatewayProject } = await import('./support/gateway-project.mjs');
  const project = await gatewayProject(t);
  const held = await project.startHeld('fixture:partial fixture:revise');
  await project.call('stop', {agentId:held.id});
  const agent = await project.call('status', {agentId:held.id, waitMs:8000});
  const row = (item) => agentsView([item]).finished[0];
  assert.equal(row(agent).status, 'Stopped');
  assert.deepEqual(row(agent).outcome, { lead: 'Stopped', reason: '', tail: ' · 2 edited files' });
  assert.ok(agentView(agent).facts.includes('Stopped'));
  assert.equal(agentView(agent).followUp, true);
  assert.match(runReading([agent]), / · Stopped$/m);
  // Its edits are gone, so the row no longer counts them and nothing can be sent to it.
  await project.call('discard', {agentId:held.id});
  const discarded = await project.call('status', {agentId:held.id});
  assert.equal(row(discarded).status, 'Stopped');
  assert.deepEqual(row(discarded).outcome, { lead: 'Stopped', reason: '', tail: '' });
  assert.ok(agentView(discarded).facts.includes('Stopped'));
  assert.equal(agentView(discarded).followUp, false);
  assert.match(runReading([discarded]), / · Stopped$/m);
  assert.doesNotMatch(runReading([discarded]), /edits not used|kept|worktree/i);
});

test('tidyMergedProject removes merged worktrees directly without a trash folder', async t => {
  const { gatewayProject } = await import('./support/gateway-project.mjs');
  const project = await gatewayProject(t);
  const merged = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  assert.equal(merged.state, 'done', merged.error);
  project.git('merge', '--no-edit', merged.work.worktreeBranch);

  const other = await project.start('fixture:revise', { session: 'owner' });
  assert.equal(other.state, 'done', other.error);

  const discarded = await project.call('discard', { session: 'owner', agentId: other.id });
  assert.equal(discarded.removed, true);
  await assert.rejects(lstat(merged.work.worktreePath), { code: 'ENOENT' });
  await assert.rejects(lstat(join(project.env.RH_MOD_HOME, 'removed')), { code: 'ENOENT' });
});
