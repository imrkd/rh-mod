// A turn in a worktree that ends without a result (stopped, failed, or its runner killed)
// leaves its edits recorded as an incomplete revision that Claude can see, land, discard or
// continue. These drive the gateway command with real Git repositories.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gatewayProject } from './support/gateway-project.mjs';
import { agentView } from '../plugins/rh/hooks/screen-agent.js';

const settled = (project, agent) => project.call('status', { agentId: agent.id, waitMs: 8000 });
const missing = (path) => assert.rejects(lstat(path), { code: 'ENOENT' });

async function killRunner(project, agent) {
  const owner = project.database().prepare('SELECT pid FROM run_owners WHERE root=? AND batch=?')
    .get(await realpath(project.root), agent.run);
  assert.ok(owner?.pid > 1 && owner.pid !== process.pid, 'the turn has a runner process');
  process.kill(owner.pid, 'SIGKILL');
}

test('a stopped turn keeps uncommitted edits in its worktree as incomplete work, and committed work merges and tidies', async (t) => {
  const project = await gatewayProject(t);
  const held = await project.startHeld('fixture:partial', { requestId: 'stopped-turn' });
  await project.call('stop', { agentId: held.id });
  const stopped = await settled(project, held);
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.work.incomplete, true);
  assert.equal(stopped.work.uncommitted, true);
  assert.equal(stopped.work.turnState, 'stopped');
  assert.deepEqual(stopped.work.files, ['partial.txt']);
  assert.equal(stopped.work.application, 'in worktree');
  assert.ok(stopped.work.worktreePath);
  assert.ok(stopped.work.worktreeBranch);
  assert.equal(await project.read('partial.txt', stopped.work.worktreePath), 'Work so far\n');
  const returned = (await project.call('completion', { requests: ['stopped-turn'] })).agents[0];
  assert.deepEqual([returned.state, returned.work.incomplete, returned.work.files], ['stopped', true, ['partial.txt']]);
  await missing(join(project.root, 'partial.txt'));

  // A committed stopped turn merges and tidies automatically.
  const heldCommitted = await project.startHeld('fixture:partial fixture:commit');
  await project.call('stop', { agentId: heldCommitted.id });
  const stoppedCommitted = await settled(project, heldCommitted);
  project.git('merge', '--no-edit', stoppedCommitted.work.worktreeBranch);
  assert.equal(await project.read('partial.txt'), 'Work so far\n');
  await project.call('list', { session: 'cleanup-after-merge' });
  await missing(stoppedCommitted.work.worktreePath);
  assert.equal((await project.call('status', { agentId: heldCommitted.id })).work.application, 'merged');
});

test('a failed turn records its edits read-only and says why the turn ended', async (t) => {
  const project = await gatewayProject(t);
  const failed = await project.start('fixture:partial fixture:fail');
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /Fixture turn failed/);
  assert.equal(failed.work.incomplete, true);
  assert.equal(failed.work.uncommitted, true);
  assert.equal(failed.work.turnState, 'failed');
  assert.match(failed.work.reason, /Fixture turn failed/);
  assert.deepEqual(failed.work.files, ['partial.txt']);

  // A follow-up continues in the same worktree, with the incomplete edits in place.
  const next = await project.followUp(failed, 'fixture:revise fixture:commit');
  assert.equal(next.state, 'done', next.error);
  assert.equal(next.work.incomplete, undefined);
  assert.equal(next.work.uncommitted, undefined);
  assert.deepEqual(next.work.files, ['partial.txt', 'revision.txt']);
  project.git('merge', '--no-edit', next.work.worktreeBranch);
  assert.equal(await project.read('partial.txt'), 'Work so far\n');
  assert.equal(await project.read('revision.txt'), 'Second turn\n');
});

test('when the runner is killed mid-turn, the next gateway call inspects read-only without mutating Git', async (t) => {
  const project = await gatewayProject(t);
  const held = await project.startHeld('fixture:partial');
  await killRunner(project, held);
  const interrupted = await settled(project, held);
  assert.equal(interrupted.state, 'unknown');
  assert.equal(interrupted.work.incomplete, true);
  assert.equal(interrupted.work.uncommitted, true);
  assert.equal(interrupted.work.turnState, 'unknown');
  assert.match(interrupted.work.reason, /gateway exited/);
  assert.deepEqual(interrupted.work.files, ['partial.txt']);
  assert.equal(interrupted.work.commit, interrupted.work.base, 'unknown recovery must never auto-commit');
  assert.equal(project.git('rev-parse', 'refs/heads/' + interrupted.work.worktreeBranch), interrupted.work.base);
  assert.equal(await project.read('partial.txt', interrupted.work.worktreePath), 'Work so far\n');
});

test('a follow-up continues an agent whose runner was killed, from the edits it had made', async (t) => {
  const project = await gatewayProject(t);
  const session = 'owner';
  const held = await project.startHeld('fixture:partial', {session});
  await killRunner(project, held);
  const status = (viewer) => project.call('status', {agentId:held.id, session:viewer, waitMs:8000});
  const interrupted = await status(session);
  assert.equal(interrupted.state, 'unknown');
  assert.equal(agentView(interrupted).followUp, true);
  assert.equal(agentView(await status('other')).followUp, false);
  await assert.rejects(project.followUp(held, 'Do not start', {session:'other'}),
    /Follow up from the Claude conversation that assigned this agent/);

  const next = await project.followUp(held, 'fixture:revise', {session});
  assert.equal(next.state, 'done', next.error);
  assert.equal(next.turnCount, 2);
  assert.deepEqual(next.work.files, ['partial.txt', 'revision.txt']);
  assert.equal(next.work.incomplete, undefined);
  // The agent resumed its session and was told its last turn was cut off, and what it had changed.
  const prompts = (await project.events()).filter((event) => event.method === 'turn/start').map((event) => event.params.input[0].text);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /previous turn .* ended before it finished[^]*partial\.txt[^]*fixture:revise/);
  assert.equal((await project.events()).filter((event) => event.method === 'thread/resume').length, 1);
});

test('a follow-up after a stopped turn is told what the stopped turn left, and a clean follow-up is told nothing', async (t) => {
  const project = await gatewayProject(t);
  const held = await project.startHeld('fixture:partial');
  await project.call('stop', { agentId: held.id });
  assert.equal((await settled(project, held)).state, 'stopped');
  const next = await project.followUp(held, 'fixture:revise');
  assert.equal(next.state, 'done', next.error);
  const again = await project.followUp(held, 'Report the edits.');
  assert.equal(again.state, 'done', again.error);
  const prompts = (await project.events()).filter((event) => event.method === 'turn/start').map((event) => event.params.input[0].text);
  assert.match(prompts[1], /previous turn .* ended before it finished[^]*partial\.txt/);
  assert.doesNotMatch(prompts[2], /ended before it finished/);
});

test('a turn that ended without a result and without edits records nothing', async (t) => {
  const project = await gatewayProject(t);
  const held = await project.startHeld('Inspect the files.');
  await project.call('stop', { agentId: held.id });
  const stopped = await settled(project, held);
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.work, undefined);
  assert.deepEqual((await project.leftovers()).refs, []);

  // The same holds when the runner is killed, and for a later turn that adds nothing to a recorded one.
  const other = await project.startHeld('Inspect the files again.');
  await killRunner(project, other);
  const interrupted = await settled(project, other);
  assert.equal(interrupted.state, 'unknown');
  assert.equal(interrupted.work, undefined);

  const writer = await project.start('fixture:partial fixture:commit');
  await project.call('followup', { agentId: writer.id, message: 'keep waiting' });
  // The harness has the follow-up once the fixture logs its fourth turn of this test.
  const turnsSent = async () => (await project.events()).filter((event) => event.method === 'turn/start').length;
  for (let i = 0; i < 160 && await turnsSent() < 4; i++) await new Promise((next) => setTimeout(next, 50));
  assert.equal(await turnsSent(), 4);
  await project.call('stop', { agentId: writer.id });
  const unchanged = await settled(project, writer);
  assert.equal(unchanged.state, 'stopped');
  assert.equal(unchanged.work, undefined);
  assert.equal(project.git('rev-parse', 'refs/heads/' + writer.work.worktreeBranch), writer.work.commit);
  project.git('merge', '--no-edit', writer.work.worktreeBranch);
  assert.equal(await project.read('partial.txt'), 'Work so far\n');
});

test('an incomplete result is discarded with its agent, and a running agent is not recorded early', async (t) => {
  const project = await gatewayProject(t);
  const held = await project.startHeld('fixture:partial');
  assert.equal(held.work, undefined);
  await assert.rejects(project.call('discard', { agentId: held.id }), /Stop it or wait/);
  await project.call('stop', { agentId: held.id });
  const stopped = await settled(project, held);
  assert.equal(stopped.work.incomplete, true);
  assert.equal((await project.call('discard', { agentId: held.id })).removed, true);
  const left = await project.leftovers();
  assert.deepEqual([left.registered, left.branches, left.worktrees], [[], [], []]);
  await missing(join(project.root, 'partial.txt'));
});

async function waitProcessGone(pid) {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error('Runner process ' + pid + ' did not exit');
}

test('wait-native-return and wait-native-progress record incomplete edits after a runner crash', async (t) => {
  for (const action of ['wait-native-return', 'wait-native-progress']) {
    const project = await gatewayProject(t);
    const requestId = 'native-crash-' + action;
    const held = await project.startHeld('fixture:partial', { session: 'owner', requestId, returnToChat: true });
    const owner = project.database().prepare('SELECT pid FROM run_owners WHERE root=? AND batch=?')
      .get(await realpath(project.root), held.run);
    assert.ok(owner?.pid > 1);
    process.kill(owner.pid, 'SIGKILL');
    await waitProcessGone(owner.pid);

    const response = await project.call(action, { requestId, session: 'owner', waitMs: 2000 });
    const receipt = action === 'wait-native-progress' ? response.receipt : response;
    assert.ok(receipt, action + ' should deliver a terminal receipt');
    assert.equal(receipt.agents[0].state, 'unknown');
    assert.ok(receipt.agents[0].work, action + ' should include incomplete worktree evidence');
    assert.equal(receipt.agents[0].work.incomplete, true);
    assert.deepEqual(receipt.agents[0].work.files, ['partial.txt']);
  }
});

test('concurrent recordUnfinished calls inspect cleanly without mutating Git', async (t) => {
  const project = await gatewayProject(t);
  const a = await project.startHeld('fixture:partial', { session: 'owner' });
  const b = await project.startHeld('fixture:partial', { session: 'owner' });
  const db = project.database();
  const repoRoot = await realpath(project.root);
  for (const agent of [a, b]) {
    const owner = db.prepare('SELECT pid FROM run_owners WHERE root=? AND batch=?').get(repoRoot, agent.run);
    assert.ok(owner?.pid > 1);
    process.kill(owner.pid, 'SIGKILL');
    await waitProcessGone(owner.pid);
  }
  await Promise.all([
    project.call('list', { session: 'owner' }),
    project.call('list', { session: 'owner' }),
  ]);

  for (const agent of [a, b]) {
    const ev = JSON.parse(db.prepare('SELECT data FROM turn_evidence WHERE turn_id=?').get(agent.turnId).data);
    assert.equal(ev.uncommitted, true);
    assert.deepEqual(ev.files, ['partial.txt']);
    assert.equal(ev.commit, ev.base);
  }
});
