// Tests for gateway core lifecycle, ownership, steering, and worktree cleanup guarantees.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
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

test('T2-2a: runner heartbeat keeps updating while stopping', async (t) => {
  const project = await gatewayProject(t);
  const stoppingAgent = await project.startHeld('fixture:partial', { session: 'owner' });
  const db = project.database();
  db.prepare('INSERT INTO store_locks(name,pid,taken) VALUES(?,?,?)')
    .run('worktree:' + stoppingAgent.id, process.pid, Date.now());
  t.after(() => { try { db.prepare('DELETE FROM store_locks WHERE name=?').run('worktree:' + stoppingAgent.id); } catch {} });
  await project.call('stop', { agentId: stoppingAgent.id, session: 'owner' });
  const stale = Date.now() - 20000;
  db.prepare('UPDATE turns SET heartbeat=? WHERE id=?').run(stale, stoppingAgent.turnId);
  await new Promise((r) => setTimeout(r, 750));
  const duringStop = db.prepare('SELECT state,heartbeat FROM turns WHERE id=?').get(stoppingAgent.turnId);
  db.prepare('DELETE FROM store_locks WHERE name=?').run('worktree:' + stoppingAgent.id);
  assert.equal(duringStop.state, 'stopping');
  assert.ok(duringStop.heartbeat > stale, 'heartbeat must keep advancing while stopping');
  assert.equal((await project.call('status', { agentId: stoppingAgent.id, session: 'owner', waitMs: 8000 })).state, 'stopped');
});

test('T2-2b: runner heartbeat tick survives transient SQLite lock timeouts', async (t) => {
  const project = await gatewayProject(t);
  const open = await project.startOpen('Survive busy lock', { session: 'owner' });
  const db = project.database();
  db.exec('BEGIN EXCLUSIVE');
  try {
    await new Promise((r) => setTimeout(r, 5600));
  } finally {
    db.exec('ROLLBACK');
  }
  const done = await project.finish(open);
  assert.equal(done.state, 'done', done.error);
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

test('T2-6: pane steer enforces pending-permission, pending-question, and heartbeat guards', async (t) => {
  const project = await gatewayProject(t);
  const projectRoute = { harness: 'Codex', model: 'test', workspace: 'project' };

  // (a) Pending permission blocks steer.
  const [permAgent] = await project.call('start', {
    message: 'fixture:permission',
    route: projectRoute,
    session: 'owner',
    requestId: 'steer-perm',
  });
  const db = project.database();
  for (let i = 0; i < 80 && !db.prepare('SELECT 1 FROM agent_permissions WHERE turn=? AND decision IS NULL').get(permAgent.turnId); i++)
    await new Promise((r) => setTimeout(r, 50));
  assert.ok(db.prepare('SELECT 1 FROM agent_permissions WHERE turn=? AND decision IS NULL').get(permAgent.turnId));
  await assert.rejects(
    project.call('steer', { agentId: permAgent.id, session: 'owner', message: 'Ignore permission' }),
    /permission/i,
  );
  assert.equal(db.prepare('SELECT count(*) n FROM turn_instructions WHERE turn=?').get(permAgent.turnId).n, 0);
  await project.call('stop', { agentId: permAgent.id, session: 'owner' });

  // (b) Pending question blocks steer.
  const [qAgent] = await project.call('start', {
    message: 'fixture:question',
    route: projectRoute,
    session: 'owner',
    requestId: 'steer-question',
  });
  for (let i = 0; i < 80 && !db.prepare('SELECT 1 FROM agent_questions WHERE turn=? AND closed=0 AND answers IS NULL').get(qAgent.turnId); i++)
    await new Promise((r) => setTimeout(r, 50));
  assert.ok(db.prepare('SELECT 1 FROM agent_questions WHERE turn=? AND closed=0 AND answers IS NULL').get(qAgent.turnId));
  await assert.rejects(
    project.call('steer', { agentId: qAgent.id, session: 'owner', message: 'Ignore question' }),
    /waiting for an answer/i,
  );
  assert.equal(db.prepare('SELECT count(*) n FROM turn_instructions WHERE turn=?').get(qAgent.turnId).n, 0);
  await project.call('stop', { agentId: qAgent.id, session: 'owner' });

  // (c) Silent heartbeat (>90s) blocks steer.
  const silent = await project.startHeld('Go silent', { session: 'owner', route: projectRoute });
  const stale = Date.now() - 120000;
  db.prepare('UPDATE turns SET heartbeat=? WHERE id=?').run(stale, silent.turnId);
  // Stop runner from refreshing heartbeat during the steer call by holding its PID with SIGSTOP, then resume in cleanup.
  const owner = db.prepare('SELECT pid FROM run_owners WHERE batch=?').get(silent.run);
  assert.ok(owner?.pid > 1);
  process.kill(owner.pid, 'SIGSTOP');
  t.after(() => { try { process.kill(owner.pid, 'SIGCONT'); } catch {} try { process.kill(owner.pid, 'SIGKILL'); } catch {} });
  db.prepare('UPDATE turns SET heartbeat=? WHERE id=?').run(stale, silent.turnId);
  await assert.rejects(
    project.call('steer', { agentId: silent.id, session: 'owner', message: 'Hello?' }),
    /quiet|not responding|unconfirmed/i,
  );
  assert.equal(db.prepare('SELECT count(*) n FROM turn_instructions WHERE turn=?').get(silent.turnId).n, 0);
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

  // Retrying the original start request must inspect turn 1 immediately (not wait on turn 2) and settle turn 1's inline return.
  const before = Date.now();
  const [retried] = await project.call('start', { ...firstReq, inlineResult: true, waitMs: 2500 });
  const elapsed = Date.now() - before;
  assert.equal(retried.turnId, turn1.turnId, 'retried start must return turn 1, not newer turn 2');
  assert.equal(retried.state, 'done');
  assert.equal(retried.turns.at(-1).message, 'First turn');
  assert.equal(retried.turnCount, 1);
  assert.equal(retried.canFollowUp, false);
  const chatReturn = project.database().prepare('SELECT state FROM chat_returns WHERE batch=?').get(turn1.run);
  assert.equal(chatReturn?.state, 'inline');
  assert.ok(elapsed < 2000, 'retried finished turn must not wait for newer running turn');
});

test('T2-8: tidy interrupted between removeWorkspace and removeBranch finishes cleanup on the next pass', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  const agent = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  assert.equal(agent.state, 'done', agent.error);
  project.git('merge', '-q', '--no-edit', agent.work.worktreeBranch);

  // Block removeBranch with a ref lock file so removeWorkspace succeeds and removeBranch fails.
  const lockFile = join(project.root, '.git', 'refs', 'heads', agent.work.worktreeBranch + '.lock');
  await writeFile(lockFile, '');
  t.after(() => rm(lockFile, { force: true }));

  // First reconcileStore removes the worktree, then fails in removeBranch.
  await project.call('list', { session: 'reconcile-pass-1' });
  await rm(lockFile, { force: true });

  // Second reconcileStore must recover and delete the remaining branch.
  await project.call('list', { session: 'reconcile-pass-2' });
  const space = JSON.parse(project.database().prepare('SELECT space FROM agent_worktrees WHERE agent=?').get(agent.id).space);
  assert.ok(space.removed, 'space.removed must be persisted right after removeWorkspace');
  assert.equal(space.branchTip, undefined);
  const after = await project.leftovers();
  assert.deepEqual({ registered: after.registered, branches: after.branches, worktrees: after.worktrees }, { registered: [], branches: [], worktrees: [] });
});
