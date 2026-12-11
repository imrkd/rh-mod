// What the gateway tells the activity screen about an agent's steps: one vocabulary of labels
// across harnesses, and the durations, files and line counts each harness reports.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { installFixtureHarnesses } from './fixture-harnesses.mjs';
import { gatewayProject } from './support/gateway-project.mjs';
import { permissionTarget } from '../plugins/rh/gateway/agent-permissions.mjs';
import {
  acpResult, antigravityResult, changedLines, claudeResult, codexResult, stepLog, unifiedCounts,
} from '../plugins/rh/gateway/agent-steps.mjs';
import { finishTurn, listNativeProgressObservations, setTurnActivity } from '../plugins/rh/gateway/turn-store.mjs';
import { activityPage } from '../plugins/rh/gateway/observations.mjs';
import { openDatabase } from '../plugins/rh/gateway/database.mjs';
import { antigravityStep, stepLabel } from '../plugins/rh/activity-labels.js';
import { compact } from '../plugins/rh/hooks/run-reading.js';

// The executable the pane calls.
const gateway = fileURLToPath(new URL('../plugins/rh/gateway/agents.mjs', import.meta.url));

// A disposable project and home with the protocol fixtures standing in for the harnesses.
async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rh-mod-steps-'));
  const bin = join(dir, 'bin'), root = join(dir, 'project');
  await mkdir(root);
  await installFixtureHarnesses(bin);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', 'commit', '-qm', 'Initial', '--allow-empty'], { cwd: root });
  const env = { HOME: dir, TMPDIR: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), RH_MOD_HOME: join(dir, 'rh-mod'), PATH: bin + ':' + dirname(process.execPath) + ':/usr/bin:/bin' };
  const call = (op, body = {}) => new Promise((ok, fail) => {
    const child = execFile(process.execPath, ['--no-warnings', gateway, op], { env, cwd: root, timeout: 9000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => (error ? fail(Error(stderr || error.message)) : ok(JSON.parse(stdout))));
    child.stdin.end(JSON.stringify({ session: 'steps-chat', ...body }));
  });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start = async (harness, message, waitMs = 4000) =>
    (await call('start', { requestId: harness + '-' + message, summary: 'Review export', message, route: { harness, model: 'test', workspace: 'project' }, waitMs }))[0];
  // The answer the pane's activity screen is drawn from.
  const screen = (agent) => call('activity', { run: agent.run, agentId: agent.id, kind: 'all', includeStatus: true });
  return { call, start, screen, dbFile: join(dir, 'rh-mod', 'activity.sqlite') };
}
const steps = (answer) => answer.events.filter((event) => event.kind === 'tool-call');
const row = ({ body, step }) => [body, step.action, step.added, step.removed, step.failed];

for (const [name, harness, route, model] of [
  ['Codex', 'Codex', 'turn/start', 'test'], ['OpenCode', 'OpenCode', 'session/prompt', 'test'],
  ['Antigravity native', 'agy', 'antigravity-prompt', 'test'],
]) {
  test(name + ' keeps the current command after an automatic approval', async t => {
    const project = await gatewayProject(t), session = 'owning-chat';
    await project.call('permissions', {session});
    const grant = permissionTarget(project.root, {adapter:harness}, undefined, project.env);
    project.database().prepare('INSERT INTO agent_project_approvals VALUES(?,?,?,?,?)')
      .run('fixture-standing-grant', project.root, grant.adapter, grant.profile, grant.label);
    const agent = await project.start('fixture:approval-live', {session, waitMs:0, route:{harness,model,workspace:'project'}});
    try {
      let log;
      for (let i = 0; i < 80; i++) {
        log = await project.events();
        if (log.some(event => event.method === 'permission-result')) break;
        await new Promise(ready => setTimeout(ready, 50));
      }
      assert.ok(log.some(event => event.method === route), JSON.stringify(log));
      const reply = log.find(event => event.method === 'permission-result')?.params;
      assert.equal(harness === 'Codex' ? reply?.decision : route === 'antigravity-prompt' ? reply?.decision : reply?.outcome?.optionId,
        harness === 'Codex' ? 'accept' : route === 'antigravity-prompt' ? 'auto_approve' : 'only-once');
      const [running] = await project.call('active-loop', {session});
      assert.equal(running.state, 'running');
      assert.equal(running.awaitingPermission, undefined);
      assert.equal(running.activity, 'Running git status');
    } finally {
      await project.call('stop', {session, agentId:agent.id});
      await project.call('status', {session, agentId:agent.id, waitMs:3500});
    }
  });
}

test('activity pages cover both turns in order and retain full messages across page boundaries', async (t) => {
  const { call, start, dbFile } = await project(t);
  const agent = await start('OpenCode', 'Inspect the first caller');
  const [next] = await call('followup', { requestId: 'page-followup', agentId: agent.id,
    message: 'Inspect the other caller', waitMs: 4000 });
  assert.equal(next.state, 'done', next.error);
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  const turns = db.prepare('SELECT id,started FROM turns WHERE agent=? ORDER BY id').all(agent.id);
  const put = db.prepare('INSERT INTO observations(turn_id,kind,event_key,body,at) VALUES(?,?,?,?,?)');
  const long = 'A complete observation: ' + 'details '.repeat(120) + 'the end.';
  const hugeReply = '✓😀'.repeat(70000) + '\0 THE END';
  db.prepare('UPDATE turns SET reply=? WHERE id=?').run(hugeReply, turns[1].id);
  for (let index = 0; index < 38; index++)
    put.run(turns[1].id, index === 12 ? 'commentary' : 'tool-call', 'page-' + index,
      index === 12 ? long : 'Step ' + index, turns[1].started + index + 1);
  db.close();
  let offset = 0, all = [], headings = [];
  do {
    const page = await call('activity', { run: agent.run, agentId: agent.id, kind: 'all', offset });
    assert.ok(page.events.length <= 16);
    assert.ok(page.turns.every(turn => turn.body));
    headings.push(...page.turns);
    all.unshift(...page.events);
    offset = page.next_offset;
  } while (offset !== undefined);
  assert.equal(new Set(all.map(event => event.id)).size, all.length);
  assert.equal(all.find(event => event.body === long)?.body, long);
  assert.deepEqual([...new Set(all.map(event => event.turn))], [1, 2]);
  const secondTurn = all.filter(event => event.turn === 2);
  assert.ok(secondTurn.every((event, index) => index === 0 || event.at >= secondTurn[index - 1].at));
  assert.ok(headings.some(turn => turn.kind === 'assignment' && turn.body === 'Inspect the first caller'));
  assert.ok(headings.some(turn => turn.kind === 'follow-up' && turn.body === 'Inspect the other caller'));
  const huge = all.find(event => event.kind === 'reply' && event.turn === 2);
  assert.ok(huge.more > 0 && huge.more <= 131072);
  let body = huge.body, bodyOffset = huge.more;
  do {
    const part = await call('activity-message', { run: agent.run, agentId: agent.id, message: huge.message, offset: bodyOffset });
    body += part.body;
    bodyOffset = part.next_offset;
  } while (bodyOffset !== undefined);
  assert.equal(body, hugeReply);
  await assert.rejects(call('activity-message', { run: 'different-run', agentId: agent.id, message: huge.message, offset: huge.more }), /unavailable/);
  const tools = await call('activity', { run: agent.run, agentId: agent.id, kind: 'tools' });
  assert.ok(tools.events.every(event => event.kind === 'tool-call'));
  assert.equal(typeof tools.next_offset, 'number');
  await assert.rejects(call('activity', { run: agent.run, agentId: agent.id, offset: -1 }), /nonnegative activity offset/);
  const crowded = new DatabaseSync(dbFile);
  crowded.exec('PRAGMA busy_timeout=5000');
  const addLarge = crowded.prepare("INSERT INTO observations(turn_id,kind,event_key,body,at) VALUES(?,'commentary',?,?,?)");
  for (let index = 0; index < 16; index++) addLarge.run(turns[1].id, 'large-' + index, '😀'.repeat(32000), turns[1].started + 1000 + index);
  crowded.close();
  const bounded = await call('activity', { run: agent.run, agentId: agent.id });
  assert.ok(bounded.events.length < 16, 'The response should stop before the byte budget');
  assert.equal(bounded.next_offset, bounded.events.length);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) < 1600000);
});

test('newly recorded long steps and commentary remain complete through the gateway', async (t) => {
  const { start, screen } = await project(t);
  const agent = await start('Codex', 'fixture:long-log');
  assert.equal(agent.state, 'done', agent.error);
  const page = await screen(agent);
  assert.equal(page.events.find(event => event.kind === 'tool-call').body, 'Running echo ' + 'detail-'.repeat(80) + 'END');
  assert.equal(page.events.find(event => event.kind === 'commentary').body, 'Thought '.repeat(9000) + 'THE END');
});

test('Codex steps carry its own durations and line counts, and its turn diff is the total', async (t) => {
  const { start, screen } = await project(t);
  const agent = await start('Codex', 'fixture:steps Review the export');
  assert.equal(agent.state, 'done', agent.error);
  const answer = await screen(agent);
  assert.deepEqual(steps(answer).map((event) => [...row(event), event.step.ms]), [
    ['Reading src/agents.ts and 1 more', 'read', undefined, undefined, undefined, 40],
    ['Editing notes/new.txt and 1 more', 'edit', 4, 1, undefined, 70],
    ['Deleting notes/new.txt', 'delete', 0, 2, undefined, 17],
    ['Running npm test -- export', 'run', undefined, undefined, undefined, 1500],
  ]);
  // The file added and then deleted is not in the turn's diff, so it is not in the total.
  assert.deepEqual(answer.summary, { steps: 4, actions: { read: 1, edit: 1, delete: 1, run: 1 }, filesRead: 2, filesEdited: 2, added: 2, removed: 1 });
});

test('Claude is told which files an agent in the project folder edited, and nothing when it edited none', async (t) => {
  const { call, start } = await project(t);
  const agent = await start('Codex', 'fixture:steps Review the export');
  assert.equal(agent.state, 'done', agent.error);
  // The fixture edits both files, then deletes one. The command it runs is not a file edit.
  assert.deepEqual(agent.projectEdits.files, ['notes/new.txt', 'src/agents.ts']);
  assert.equal(agent.projectEdits.fileCount, 2);
  assert.match(agent.projectEdits.note, /already in the checkout/);
  assert.deepEqual((await call('status', { agentId: agent.id })).projectEdits, agent.projectEdits);
  // The list carries the count alone, and the Agent screen's reading carries the files with the latest reply.
  const listed = (await call('list', {})).find((row) => row.id === agent.id);
  assert.equal(listed.projectEditCount, 2);
  assert.equal(listed.projectEdits, undefined);
  const opened = (await call('activity', { run: agent.run, agentId: agent.id, kind: 'all', includeStatus: true })).agent;
  assert.deepEqual(opened.projectEdits, agent.projectEdits);
  assert.equal(opened.turns.length, 1);
  assert.equal(typeof opened.turns[0].reply, 'string');
  const reader = await start('OpenCode', 'Review the export');
  assert.equal(reader.state, 'done', reader.error);
  assert.equal(reader.projectEdits, undefined);
});

test('a step that is still running has no duration, and is what the agent is doing', async (t) => {
  const { call, start, screen } = await project(t);
  const agent = await start('Codex', 'fixture:steps keep waiting', 1200);
  t.after(() => call('stop', { agentId: agent.id }).catch(() => {}));
  let answer;
  for (let attempt = 0; attempt < 40; attempt++) {
    answer = await screen(agent);
    if (steps(answer).length === 4) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(answer.agent.state, 'running');
  assert.equal(answer.agent.activity, 'Running npm test -- export');
  assert.deepEqual(steps(answer).at(-1).step, { action: 'run' });
  assert.equal(steps(answer)[0].step.ms, 40);
  assert.deepEqual(answer.summary.actions, { read: 1, edit: 1, delete: 1, run: 1 });
  await call('stop', { agentId: agent.id });
});

test('OpenCode steps are named once their target arrives, and carry the line counts it reports', async (t) => {
  const { call, start, screen } = await project(t);
  const agent = await start('OpenCode', 'fixture:steps Review the export');
  assert.equal(agent.state, 'done', agent.error);
  const answer = await screen(agent);
  assert.deepEqual(steps(answer).map(row), [
    ['Reading src/agents.ts', 'read', undefined, undefined, undefined],
    ['Editing src/agents.ts', 'edit', 2, 1, undefined],
    ['Running npm test -- export', 'run', undefined, undefined, undefined],
    ['Searching for cancel(', 'search', undefined, undefined, true],
    ['Using codebase investigator', 'tool', undefined, undefined, undefined],
  ]);
  // The editor protocol reports no duration. Each step is timed from its start to its result.
  for (const event of steps(answer)) assert.ok(Number.isInteger(event.step.ms) && event.step.ms >= 0 && event.step.ms < 5000, JSON.stringify(event));
  assert.deepEqual(answer.summary, { steps: 5, actions: { read: 1, edit: 1, run: 1, search: 1, tool: 1 }, filesRead: 1, filesEdited: 1, added: 2, removed: 1 });
  // Tool arguments other than the target are not kept.
  assert.ok(!JSON.stringify(answer).includes('PRIVATE_TOOL_ARGUMENT'));
  // Every reader of the run gets the labels and step facts, and none of the bookkeeping rows.
  const run = await call('activity', { run: agent.run });
  assert.deepEqual(run.events.filter((event) => event.kind === 'tool-call').map(row), steps(answer).map(row));
  assert.deepEqual([...new Set(run.events.map((event) => event.kind))].sort(), ['assignment', 'reply', 'tool-call']);
});

test('Antigravity steps carry its own durations and no line counts', async (t) => {
  const { start, screen } = await project(t);
  const agent = await start('agy', 'fixture:steps Review the export');
  assert.equal(agent.state, 'done', agent.error);
  const answer = await screen(agent);
  assert.deepEqual(steps(answer).map((event) => [...row(event), event.step.ms]), [
    ['Reading src/agents.ts', 'read', undefined, undefined, undefined, 250],
    ['Writing notes/new.txt', 'write', undefined, undefined, undefined, 50],
    ['Running npm test -- export', 'run', undefined, undefined, true, 1500],
  ]);
  // It wrote a file and did not say how many lines, so the answer has no line total at all.
  assert.deepEqual(answer.summary, { steps: 3, actions: { read: 1, write: 1, run: 1 }, filesRead: 1, filesEdited: 1 });
});

test('an agent with no steps has an empty summary, and a follow-up adds to the same agent', async (t) => {
  const { call, start, screen } = await project(t);
  const agent = await start('OpenCode', 'Review the export');
  assert.deepEqual((await screen(agent)).summary, { steps: 0, actions: {} });
  const [next] = await call('followup', { requestId: 'next', agentId: agent.id, message: 'fixture:steps again', waitMs: 4000 });
  assert.equal(next.state, 'done', next.error);
  const answer = await screen(agent);
  assert.equal(answer.summary.steps, 5);
  assert.deepEqual([answer.summary.added, answer.summary.removed], [2, 1]);
});

test('line counts come from what each harness sends', () => {
  // A unified diff: file headers are not changes, and a changed line may itself begin with dashes.
  assert.deepEqual(unifiedCounts('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n one\n--- old rule\n+++ new rule\n three\n'), { added: 1, removed: 1 });
  assert.deepEqual(unifiedCounts('@@ -1 +1,2 @@\n-CAN-READ-781\n+changed\n+again\n\nMoved to: b.txt'), { added: 2, removed: 1 });
  assert.deepEqual(unifiedCounts('@@ -0,0 +1,2 @@\n+a\n+b\n@@ -9,2 +11,0 @@\n-x\n-y\n'), { added: 2, removed: 2 });
  assert.equal(unifiedCounts('hello\nworld\n'), null);

  // Two versions of a file, as Antigravity sends them.
  assert.deepEqual(changedLines('CAN-READ-781\n', 'attempted\n'), { added: 1, removed: 1 });
  assert.deepEqual(changedLines('', 'a\nb\n'), { added: 2, removed: 0 });
  assert.deepEqual(changedLines('a\nb\nc\n', 'a\nc\n'), { added: 0, removed: 1 });
  assert.deepEqual(changedLines('a\nb\nc\nd\n', 'a\nx\nc\ny\nd\n'), { added: 2, removed: 1 });
  assert.deepEqual(changedLines('same\n', 'same\n'), { added: 0, removed: 0 });
  // Lines that moved are compared as a minimal diff would, not counted as all changed.
  assert.deepEqual(changedLines('a\nb\nc\nd\ne\n', 'b\nc\nd\ne\na\n'), { added: 1, removed: 1 });

  // Codex: an added or deleted file arrives as its content, an update as hunks.
  const codex = (changes, status = 'completed') => codexResult({ type: 'fileChange', status, changes, startedAtMs: 100, completedAtMs: 170 });
  assert.deepEqual(codex([{ kind: { type: 'add' }, diff: 'hello\nworld\n' }, { kind: { type: 'update', move_path: null }, diff: '@@ -1 +1,2 @@\n-a\n+b\n+c\n' }]),
    { ms: 70, failed: false, added: 4, removed: 1 });
  assert.deepEqual(codex([{ kind: { type: 'delete' }, diff: 'hello\nworld\n' }]), { ms: 70, failed: false, added: 0, removed: 2 });
  // A change it cannot count leaves the step without counts. A declined patch changed nothing.
  assert.deepEqual(codex([{ kind: { type: 'update' }, diff: 'not a diff' }]), { ms: 70, failed: false });
  assert.deepEqual(codex([{ kind: { type: 'add' }, diff: 'x\n' }], 'declined'), { ms: 70, failed: true });
  assert.deepEqual(codexResult({ type: 'commandExecution', status: 'completed', durationMs: 0, startedAtMs: 5, completedAtMs: 5 }), { ms: 0, failed: false });
  assert.deepEqual(codexResult({ type: 'webSearch', startedAtMs: null, completedAtMs: null }), { ms: undefined, failed: false });

  // The editor protocol: OpenCode's own counts first, otherwise the two versions of each file.
  assert.deepEqual(acpResult({ status: 'completed', rawOutput: { metadata: { files: [{ additions: 3, deletions: 0 }, { additions: 1, deletions: 2 }] } },
    content: [{ type: 'diff', oldText: 'a\n', newText: 'b\n' }] }), { added: 4, removed: 2 });
  assert.deepEqual(acpResult({ status: 'completed', rawOutput: {}, content: [{ type: 'diff', path: '/p/check.txt', newText: 'attempted\n', oldText: 'CAN-READ-781\n' }] }), { added: 1, removed: 1 });
  assert.deepEqual(acpResult({ status: 'completed', content: [{ type: 'diff', path: '/p/new.txt', newText: 'a\nb\n', oldText: null }] }), { added: 2, removed: 0 });
  assert.deepEqual(acpResult({ status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] }), {});
  assert.deepEqual(acpResult({ status: 'failed', content: [{ type: 'diff', oldText: 'a\n', newText: 'b\n' }] }), { failed: true });

  // Claude Code: the applied patch, or the content of a file it created.
  assert.deepEqual(claudeResult({ structuredPatch: [{ lines: [' one', '-two', '+TWO', '+2b', ' three'] }, { lines: ['-x'] }] }, false), { added: 2, removed: 2 });
  assert.deepEqual(claudeResult({ type: 'create', content: 'x\ny\nz\n', structuredPatch: [] }, false), { added: 3, removed: 0 });
  assert.deepEqual(claudeResult({ type: 'text', file: { content: 'one\n' } }, false), {});
  assert.deepEqual(claudeResult({ stdout: '+1 passed', stderr: '' }, false), {});
  assert.deepEqual(claudeResult('Error: Exit code 1', true), { failed: true });
  assert.deepEqual(claudeResult(null, false), { failed: false });

  assert.deepEqual(antigravityResult({ state: 'DONE', duration_seconds: 0.063156459 }), { failed: false, ms: 63 });
  assert.deepEqual(antigravityResult({ state: 'ERROR' }), { failed: true, ms: undefined });
});

test('between calls an agent is doing its latest step, and thinking only before the first', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY, state TEXT, event TEXT);
    CREATE TABLE observations(turn_id, kind, event_key, body, at, UNIQUE(turn_id, kind, event_key));
    INSERT INTO turns(id, state, event) VALUES(1, 'running', '')`);
  const doing = () => db.prepare('SELECT event FROM turns WHERE id=1').get().event;
  const log = stepLog(db, 1);
  log.thinking();
  assert.equal(doing(), 'Thinking');
  log.started('a', { action:'read', target:'src/agents.ts' });
  assert.equal(doing(), 'Reading src/agents.ts');
  log.finished('a');
  assert.equal(doing(), 'Reading src/agents.ts');
  log.thinking();
  assert.equal(doing(), 'Reading src/agents.ts');
  log.started('b', { action:'run', target:'npm test' });
  log.started('c', { action:'read', target:'README.md' });
  log.finished('c');
  assert.equal(doing(), 'Running npm test');
});

test('finished, failed, stopped and reconciled turns clear their in-progress activity label', async (t) => {
  const project = await gatewayProject(t);

  // Completed worktree turn that recorded edits, merged its branch, and had its worktree tidied.
  const done = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  assert.equal(done.state, 'done', done.error);
  assert.equal(done.activity, null);
  assert.equal(compact(done).activity, undefined);
  project.git('merge', '-q', '--no-edit', done.work.worktreeBranch);
  await project.call('list', { session: 'tidy-after-merge' });
  const merged = await project.call('status', { agentId: done.id, session: 'owner' });
  assert.equal(merged.state, 'done');
  assert.equal(merged.work.workspaceRemoved, true);
  assert.equal(merged.work.application, 'merged');
  assert.equal(merged.activity, null);
  assert.equal(compact(merged).activity, undefined);
  const storedDone = project.database().prepare('SELECT event FROM turns WHERE id=?').get(done.turnId);
  assert.equal(storedDone.event, null);

  // Completed project-folder turn after steps.
  const proj = await project.start('fixture:steps Review the export', {
    session: 'owner',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  assert.equal(proj.state, 'done', proj.error);
  assert.equal(proj.activity, null);
  assert.equal(compact(proj).activity, undefined);

  // Failed worktree turn.
  const failed = await project.start('fixture:partial fixture:fail', { session: 'owner' });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.activity, null);
  assert.equal(compact(failed).activity, undefined);

  // Stopped worktree turn.
  const heldStop = await project.startHeld('fixture:partial', { session: 'owner' });
  await project.call('stop', { agentId: heldStop.id, session: 'owner' });
  const stopped = await project.call('status', { agentId: heldStop.id, session: 'owner', waitMs: 8000 });
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.activity, null);
  assert.equal(compact(stopped).activity, undefined);

  // Killed runner reconciled to unknown.
  const heldKill = await project.startHeld('fixture:partial', { session: 'owner' });
  assert.ok(heldKill.activity, 'running turn should have an in-progress activity label before kill');
  const owner = project.database().prepare('SELECT pid FROM run_owners WHERE batch=?').get(heldKill.run);
  assert.ok(owner?.pid > 1);
  process.kill(owner.pid, 'SIGKILL');
  for (let i = 0; i < 100; i++) {
    try { process.kill(owner.pid, 0); } catch { break; }
    await new Promise((r) => setTimeout(r, 20));
  }
  const reconciled = await project.call('status', { agentId: heldKill.id, session: 'owner', waitMs: 8000 });
  assert.equal(reconciled.state, 'unknown');
  assert.equal(reconciled.activity, null);
  assert.equal(compact(reconciled).activity, undefined);
});

test('setTurnActivity and stepLog do not write activity onto a terminal turn', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY, state TEXT NOT NULL, error TEXT, ended INTEGER, event TEXT);
    CREATE TABLE observations(turn_id, kind, event_key, body, at, UNIQUE(turn_id, kind, event_key));
    INSERT INTO turns(id, state, event) VALUES(1, 'running', 'Recording edits')`);
  const doing = () => db.prepare('SELECT event FROM turns WHERE id=1').get().event;
  assert.equal(finishTurn(db, 1, { state: 'done', at: 1000 }), 1);
  assert.equal(doing(), null);
  setTurnActivity(db, 1, 'Recording edits');
  assert.equal(doing(), null);
  const log = stepLog(db, 1);
  log.thinking();
  log.started('a', { action: 'read', target: 'src/agents.ts' });
  assert.equal(doing(), null);
});

test('Antigravity schedule tool maps to Waiting on a timer', () => {
  const step = antigravityStep({
    tool_name: 'schedule',
    tool_info: { name: 'schedule', parameters: { DurationSeconds: 60, Prompt: 'check task' } },
  }, '/project');
  assert.deepEqual(step, { action: 'wait' });
  assert.equal(stepLabel(step), 'Waiting on a timer');
});

test('refining a recorded step advances its progress cursor so native transcripts still receive it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rh-mod-step-refine-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = await openDatabase(join(dir, 'activity.sqlite'));
  t.after(() => db.close());
  db.prepare("INSERT INTO agents(id,root,brief,route) VALUES('agent-1',?,'review',?)")
    .run(dir, JSON.stringify({ harness: 'OpenCode', model: 'test' }));
  db.prepare("INSERT INTO turns(id,agent,batch,input,state,created,started) VALUES(1,'agent-1','batch-1','review','running',100,100)").run();

  const text = (rows) => rows.map((row) => Buffer.from(row.data).toString('utf8'));
  const log = stepLog(db, 1);
  log.started('call-bash', { action: 'run' });
  const first = listNativeProgressObservations(db, 1, 0);
  assert.deepEqual(text(first), ['Running a command']);
  const afterFirst = first.at(-1).id;

  // Refining once after wait-native-progress already polled must advance rowid past afterFirst.
  log.started('call-bash', { action: 'run', target: 'npm test' });
  const second = listNativeProgressObservations(db, 1, afterFirst);
  assert.deepEqual(text(second), ['Running npm test']);
  const afterSecond = second.at(-1).id;
  assert.ok(afterSecond > afterFirst);

  // Refining a second time on the newest row must still advance rowid (never reusing the deleted rowid).
  log.started('call-bash', { action: 'run', target: 'npm test -- export' });
  const third = listNativeProgressObservations(db, 1, afterSecond);
  assert.deepEqual(text(third), ['Running npm test -- export']);
  assert.ok(third.at(-1).id > afterSecond);

  // The activity screen still shows a single refined step with no duplicates.
  const page = activityPage(db, dir, 'batch-1', 'agent-1');
  const calls = page.events.filter((event) => event.kind === 'tool-call');
  assert.deepEqual(calls.map((event) => event.body), ['Running npm test -- export']);
});
