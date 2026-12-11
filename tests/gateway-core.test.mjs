// Tests for gateway core lifecycle, ownership, steering, and worktree cleanup guarantees.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gatewayProject } from './support/gateway-project.mjs';

const gateway = fileURLToPath(new URL('../plugins/rh/gateway/agents.mjs', import.meta.url));

function callIn(cwd, env, action, body = {}) {
  return new Promise((ok, fail) => {
    const child = execFile(process.execPath, ['--no-warnings', gateway, action], { env, cwd, timeout: 20000 },
      (error, stdout, stderr) => (error ? fail(Error(stderr || error.message)) : ok(JSON.parse(stdout))));
    child.stdin.end(JSON.stringify(body));
  });
}

async function waitProcessGone(pid) {
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error('Runner process ' + pid + ' did not exit');
}

async function killRunner(project, agent, agentRoot) {
  const owner = project.database().prepare('SELECT pid FROM run_owners WHERE root=? AND batch=?')
    .get(await realpath(agentRoot), agent.run);
  assert.ok(owner?.pid > 1 && owner.pid !== process.pid, 'expected runner PID');
  process.kill(owner.pid, 'SIGKILL');
  await waitProcessGone(owner.pid);
}

test('T2-1: dead runners in descendant roots are reconciled by completion, list, and stop from parent root', async (t) => {
  const project = await gatewayProject(t);
  const sub = join(project.root, 'sub');
  await mkdir(sub, { recursive: true });
  await project.write('sub/file.txt', 'hello\n');
  project.commit('Add sub');

  // Start a worktree agent from descendant directory `sub`.
  const writer = { harness: 'Codex', model: 'test', workspace: 'worktree' };
  const [child1] = await callIn(sub, project.env, 'start', {
    message: 'fixture:partial keep waiting',
    route: writer,
    session: 'owner',
    requestId: 'child-crash-1',
    returnToChat: true,
  });
  let active1 = child1;
  for (let i = 0; i < 80 && !active1.usage; i++)
    active1 = await callIn(sub, project.env, 'status', { agentId: child1.id, session: 'owner', waitMs: 100 });
  assert.ok(active1.usage, 'child1 should accept the turn');
  await killRunner(project, child1, sub);

  // Calling completion from parent root must reconcile the dead child runner and capture incomplete edits.
  const completed = await project.call('completion', { requests: ['child-crash-1'], session: 'owner' });
  assert.ok(completed, 'completion from parent root must settle crashed descendant turn');
  assert.equal(completed.agents[0].state, 'unknown');
  assert.equal(completed.agents[0].work?.incomplete, true);
  assert.deepEqual(completed.agents[0].work?.files, ['sub/partial.txt']);

  // Start a second child agent and kill its runner; calling stop from parent root must see unknown (not stopping).
  const [child2] = await callIn(sub, project.env, 'start', {
    message: 'keep waiting',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
    session: 'owner',
    requestId: 'child-crash-2',
  });
  let active2 = child2;
  for (let i = 0; i < 80 && !active2.usage; i++)
    active2 = await callIn(sub, project.env, 'status', { agentId: child2.id, session: 'owner', waitMs: 100 });
  assert.ok(active2.usage, 'child2 should accept the turn');
  await killRunner(project, child2, sub);

  const stopped = await project.call('stop', { agentId: child2.id, session: 'owner' });
  assert.equal(stopped.state, 'unknown');
  const row = project.database().prepare('SELECT state FROM turns WHERE id=?').get(child2.turnId);
  assert.equal(row.state, 'unknown');
  assert.equal(project.database().prepare('SELECT 1 FROM run_owners WHERE batch=?').get(child2.run), undefined);
});

test('T2-3: stop enforces conversation ownership even when expectedTurn is omitted', async (t) => {
  const project = await gatewayProject(t);
  const owned = await project.startHeld('Inspect the code', {
    session: 'chat-a',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  await assert.rejects(
    project.call('stop', { agentId: owned.id, session: 'chat-b' }),
    /conversation that assigned it/i,
  );
  assert.equal((await project.call('status', { agentId: owned.id, session: 'chat-a' })).state, 'running');
  await project.call('stop', { agentId: owned.id, session: 'chat-a' });
  assert.equal((await project.call('status', { agentId: owned.id, session: 'chat-a', waitMs: 5000 })).state, 'stopped');

  const unowned = await project.startHeld('Inspect unowned', {
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  await project.call('stop', { agentId: unowned.id, session: 'chat-b' });
  assert.equal((await project.call('status', { agentId: unowned.id, waitMs: 5000 })).state, 'stopped');
});

test('T2-4: refusal messages accurately describe unknown project follow-ups and queued/stopping native SendMessage', async (t) => {
  const project = await gatewayProject(t);
  const projectRoute = { harness: 'Codex', model: 'test', workspace: 'project' };

  // (a) Crashed/unconfirmed project-folder agent follow-up should not tell the user to wait or stop.
  const unknown = await project.start('fixture:close-output', { session: 'owner', route: projectRoute });
  assert.equal(unknown.state, 'unknown');
  await assert.rejects(
    project.followUp(unknown, 'Try again', { session: 'owner' }),
    (err) => {
      assert.match(err.message, /unknown outcome/i);
      assert.doesNotMatch(err.message, /Wait for it to finish or stop it/i);
      return true;
    },
  );

  // (b) Native SendMessage (expectedTurn set) during queued or stopping must not say "The turn already ended".
  const finished = await project.start('Done quickly', { session: 'owner', route: projectRoute });
  assert.equal(finished.state, 'done');
  await assert.rejects(
    project.call('message-agent', { agentId: finished.id, expectedTurn: finished.turnId, session: 'owner', message: 'Late' }),
    /already ended/i,
  );

  const db = project.database();
  db.prepare("UPDATE turns SET state='queued', created=?, heartbeat=NULL, ended=NULL WHERE id=?").run(Date.now(), finished.turnId);
  await assert.rejects(
    project.call('message-agent', { agentId: finished.id, expectedTurn: finished.turnId, session: 'owner', message: 'Early' }),
    (err) => {
      assert.match(err.message, /still starting/i);
      assert.doesNotMatch(err.message, /already ended/i);
      return true;
    },
  );

  db.prepare("UPDATE turns SET state='stopping', heartbeat=?, ended=NULL WHERE id=?").run(Date.now(), finished.turnId);
  await assert.rejects(
    project.call('message-agent', { agentId: finished.id, expectedTurn: finished.turnId, session: 'owner', message: 'While stopping' }),
    (err) => {
      assert.match(err.message, /stopping/i);
      assert.doesNotMatch(err.message, /already ended/i);
      return true;
    },
  );
});

test('T2-5: retrying start or followup after a newer followup returns the receipt turn, not the newer turn', async (t) => {
  const project = await gatewayProject(t);
  const route = { harness: 'Codex', model: 'test', workspace: 'project' };
  const firstReq = {
    requestId: 'req-turn-1',
    session: 'owner',
    returnToChat: true,
    message: 'First turn',
    route,
  };
  const [turn1] = await project.call('start', { ...firstReq, waitMs: 5000 });
  assert.equal(turn1.state, 'done');

  // Launch a follow-up turn 2 that stays open.
  const [turn2] = await project.call('followup', {
    agentId: turn1.id,
    requestId: 'req-turn-2',
    session: 'owner',
    message: 'keep waiting',
    waitMs: 0,
  });
  t.after(async () => { await project.call('stop', { agentId: turn1.id, session: 'owner' }).catch(() => {}); });
  let live = turn2;
  for (let i = 0; i < 40 && live.state !== 'running'; i++)
    live = await project.call('status', { agentId: turn1.id, session: 'owner', waitMs: 100 });
  assert.equal(live.state, 'running');
  assert.notEqual(live.turnId, turn1.turnId);

  // Retrying the original start request must inspect turn 1 immediately (not wait on turn 2).
  const before = Date.now();
  const [retried] = await project.call('start', { ...firstReq, waitMs: 2500 });
  const elapsed = Date.now() - before;
  assert.equal(retried.turnId, turn1.turnId, 'retried start must return turn 1, not newer turn 2');
  assert.equal(retried.state, 'done');
  assert.equal(retried.turns.at(-1).message, 'First turn');
  assert.equal(retried.turnCount, 1);
  assert.equal(retried.canFollowUp, false);
  assert.ok(elapsed < 2000, 'retried finished turn must not wait for newer running turn');
});
