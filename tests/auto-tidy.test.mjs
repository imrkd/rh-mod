// Increment 3: automatic tidy of finished agents whose branch is merged into the checkout's HEAD.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gatewayProject } from './support/gateway-project.mjs';

const committer = ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid'];
const gitIn = (cwd, env, ...args) =>
  execFileSync('git', [...committer, ...args], { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
const nothingLeft = { registered: [], refs: [], branches: [], worktrees: [] };

async function gitSpyEnv(project) {
  const bin = join(project.dir, 'git-spy-' + Math.random().toString(36).slice(2));
  const log = join(bin, 'calls.log');
  await mkdir(bin);
  await writeFile(log, '');
  const script = join(bin, 'git');
  await writeFile(script, '#!/bin/sh\nprintf "%s\\n" "$*" >> ' + JSON.stringify(log) + '\nexec /usr/bin/git "$@"\n');
  await chmod(script, 0o700);
  const calls = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean);
  const reset = () => writeFile(log, '');
  return { env: { PATH: bin + ':' + project.env.PATH }, calls, reset };
}

test('plain git merge into HEAD automatically tidies the agent on the next call, records merged, and supports follow-up', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  const agent = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  assert.equal(agent.state, 'done', agent.error);
  assert.equal((await project.leftovers()).worktrees.length, 1);

  // Merge agent branch into HEAD with plain git merge (real merge commit).
  await project.write('main.txt', 'main work\n');
  project.commit('Main moved');
  project.git('merge', '-q', '--no-edit', agent.work.worktreeBranch);

  // Next lifecycle boundary (a new session's reconcileStore) tidies it automatically without discard.
  const listed = await project.call('list', { session: 'next-session' });
  const entry = listed.find((row) => row.id === agent.id);
  assert.equal(entry.editDisposition, undefined);
  assert.ok(entry.workspaceRemovedAt);
  const afterMerge = await project.leftovers();
  assert.deepEqual(afterMerge, nothingLeft);

  const detail = await project.call('status', { agentId: agent.id, session: 'owner' });
  assert.equal(detail.editDisposition, undefined);
  assert.equal(detail.work.application, 'merged');
  assert.equal(detail.work.workspaceRemoved, true);
  assert.equal(detail.work.worktreePath, undefined);
  assert.equal(detail.work.worktreeBranch, undefined);
  assert.equal(detail.editActions, undefined);
  assert.equal(detail.canFollowUp, true);

  // Follow-up starts cleanly in a fresh worktree from current HEAD.
  const next = await project.followUp(agent, 'fixture:revise', { session: 'owner' });
  assert.equal(next.state, 'done', next.error);
  assert.equal(next.editDisposition, undefined);
  assert.equal(next.work.application, 'in worktree');
  assert.equal(await project.read('partial.txt', next.work.worktreePath), 'Work so far\n');
});

test('automatic tidy triggers on reconcileStore, followup, and discard, and works for failed/stopped turns', async (t) => {
  const project = await gatewayProject(t);
  await project.write('base.txt', 'base\n');
  project.commit('Base');

  // 1. Triggered by reconcileStore (session start) for a failed turn with a committed edit.
  const a1 = await project.start('fixture:partial fixture:commit fixture:fail', { session: 'owner' });
  assert.equal(a1.state, 'failed');
  project.git('merge', '-q', '--no-edit', a1.work.worktreeBranch);
  await project.call('list', { session: 'reconcile-trigger' });
  const s1 = await project.call('status', { agentId: a1.id, session: 'owner' });
  assert.equal(s1.work.application, 'merged');
  assert.deepEqual(await project.leftovers(), nothingLeft);

  // 2. Triggered by followup on another agent.
  const a2 = await project.start('fixture:revise fixture:commit', { session: 'owner' });
  const peer = await project.start('Just answer', { session: 'owner', route: { harness: 'Codex', model: 'test', workspace: 'project' } });
  project.git('merge', '-q', '--no-edit', a2.work.worktreeBranch);
  const followed = await project.followUp(peer, 'Follow up in project', { session: 'owner' });
  assert.equal(followed.state, 'done');
  assert.deepEqual(await project.leftovers(), nothingLeft);
  assert.equal((await project.call('status', { agentId: a2.id, session: 'owner' })).work.application, 'merged');

  // 3. Triggered by discard of another agent.
  const open3 = await project.startOpen('Agent 3', { session: 'owner' });
  await project.write('three.txt', '3\n', open3.tree);
  gitIn(open3.tree, project.env, 'add', 'three.txt');
  gitIn(open3.tree, project.env, 'commit', '-qm', 'Agent 3');
  const a3 = await project.finish(open3);
  const open4 = await project.startOpen('Agent 4', { session: 'owner' });
  await project.write('four.txt', '4\n', open4.tree);
  const a4 = await project.finish(open4);
  project.git('merge', '-q', '--no-edit', a3.work.worktreeBranch);
  await project.call('discard', { agentId: a4.id, session: 'owner' });
  assert.deepEqual(await project.leftovers(), nothingLeft);
  assert.equal((await project.call('status', { agentId: a3.id, session: 'owner' })).work.application, 'merged');
});

test('read-only list and status make zero Git calls even when unremoved worktrees exist', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');
  const spy = await gitSpyEnv(project);

  // Warm up the session once so one-time reconcileAtStart does not count in the spy.
  await project.call('list', { session: 'owner' });
  const agent = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  assert.equal(agent.state, 'done', agent.error);
  project.git('merge', '-q', '--no-edit', agent.work.worktreeBranch);

  await spy.reset();
  const listed = await project.call('list', { session: 'owner' }, spy.env);
  const status = await project.call('status', { agentId: agent.id, session: 'owner' }, spy.env);
  assert.deepEqual(await spy.calls(), []);
  assert.equal(listed.find((row) => row.id === agent.id).editDisposition, undefined);
  assert.equal(status.editDisposition, undefined);
  assert.deepEqual((await project.leftovers()).worktrees, [agent.id]);
});

test('automatic tidy never removes squashed, side-branch-only, moved, checked-out, locally edited, unmerged-index, unknown, running, or locked agents', async (t) => {
  const project = await gatewayProject(t);
  await project.write('base.txt', 'base\n');
  project.commit('Base');

  const commitIn = (tree, msg) => {
    gitIn(tree, project.env, 'add', '-A');
    gitIn(tree, project.env, 'commit', '-qm', msg);
  };

  // 1. Squashed merge into HEAD -> stays (discard_agent stays manual fallback).
  const openSquash = await project.startOpen('Squashed work', { session: 'owner' });
  await project.write('squash.txt', 'squashed\n', openSquash.tree);
  commitIn(openSquash.tree, 'Squash work');
  const squashed = await project.finish(openSquash);
  project.git('merge', '--squash', squashed.work.worktreeBranch);
  project.git('commit', '-qm', 'Squash agent');

  // 2. Merged only into another local branch, NOT checkout's HEAD -> stays.
  project.git('branch', 'side');
  const openSide = await project.startOpen('Side branch work', { session: 'owner' });
  await project.write('side.txt', 'side\n', openSide.tree);
  commitIn(openSide.tree, 'Side work');
  const sideOnly = await project.finish(openSide);
  const mainBranch = project.git('symbolic-ref', '--short', 'HEAD');
  project.git('checkout', '-q', 'side');
  project.git('merge', '-q', '--no-edit', sideOnly.work.worktreeBranch);
  project.git('checkout', '-q', mainBranch);

  // 3. Moved branch (developer added an unmerged commit to rh/agent-<id> after merge) -> stays.
  const openMoved = await project.startOpen('Moved branch work', { session: 'owner' });
  await project.write('moved.txt', 'agent\n', openMoved.tree);
  commitIn(openMoved.tree, 'Agent moved work');
  const moved = await project.finish(openMoved);
  project.git('merge', '-q', '--no-edit', moved.work.worktreeBranch);
  const movedCommit = project.git('commit-tree', moved.work.commit + '^{tree}', '-p', moved.work.commit, '-m', 'Developer unmerged commit on agent branch');
  project.git('update-ref', 'refs/heads/' + moved.work.worktreeBranch, movedCommit);

  // 4. Checked-out branch in another worktree, also merged into HEAD -> stays.
  const openCheckedOut = await project.startOpen('Checked out branch', { session: 'owner' });
  await project.write('co.txt', 'co\n', openCheckedOut.tree);
  commitIn(openCheckedOut.tree, 'CO work');
  const checkedOutAgent = await project.finish(openCheckedOut);
  project.git('merge', '-q', '--no-edit', checkedOutAgent.work.worktreeBranch);
  project.git('worktree', 'add', '--force', '-q', join(project.dir, 'co-tree'), checkedOutAgent.work.worktreeBranch);

  // 5. Locally edited worktree (unrecorded edit added after turn ended), branch merged into HEAD -> stays.
  const openEdited = await project.startOpen('Locally edited worktree', { session: 'owner' });
  await project.write('edited.txt', 'recorded\n', openEdited.tree);
  commitIn(openEdited.tree, 'Recorded edit');
  const locallyEdited = await project.finish(openEdited);
  project.git('merge', '-q', '--no-edit', locallyEdited.work.worktreeBranch);
  await project.write('unrecorded.txt', 'added by hand\n', openEdited.tree);

  // 6. Worktree with unmerged index conflict, branch merged into HEAD -> stays.
  const openConflict = await project.startOpen('Unmerged index worktree', { session: 'owner' });
  await project.write('conflict.txt', 'from agent\n', openConflict.tree);
  commitIn(openConflict.tree, 'Agent conflict');
  const unmergedIndex = await project.finish(openConflict);
  project.git('merge', '-q', '--no-edit', unmergedIndex.work.worktreeBranch);
  project.git('branch', 'conflict-src', unmergedIndex.work.base);
  project.git('checkout', '-q', 'conflict-src');
  await project.write('conflict.txt', 'from conflict-src\n');
  project.commit('Conflict source');
  project.git('checkout', '-q', mainBranch);
  assert.throws(() => gitIn(openConflict.tree, project.env, 'merge', 'conflict-src'));

  // 7. Unknown-outcome agent whose incomplete branch was merged -> stays.
  const unknownHeld = await project.startHeld('fixture:partial fixture:commit', { session: 'owner' });
  const repoRoot = await realpath(project.root);
  const owner = project.database().prepare('SELECT pid FROM run_owners WHERE root=? AND batch=?')
    .get(repoRoot, unknownHeld.run);
  assert.ok(owner?.pid > 1);
  process.kill(owner.pid, 'SIGKILL');
  for (let i = 0; i < 100; i++) {
    try { process.kill(owner.pid, 0); } catch { break; }
    await new Promise((r) => setTimeout(r, 20));
  }
  const unknownAgent = await project.call('status', { agentId: unknownHeld.id, session: 'owner' });
  assert.equal(unknownAgent.state, 'unknown');
  assert.ok(unknownAgent.work.worktreeBranch);
  project.git('merge', '-q', '--no-edit', unknownAgent.work.worktreeBranch);

  // 8. Running agent whose earlier turn's branch was merged -> stays.
  const runningAgent = await project.start('fixture:revise fixture:commit', { session: 'owner' });
  await project.call('followup', { agentId: runningAgent.id, message: 'keep waiting', session: 'owner' });
  let runningOwner;
  for (let i = 0; i < 100 && !runningOwner?.pid; i++) {
    runningOwner = project.database().prepare(
      'SELECT pid FROM run_owners WHERE root=? AND batch=(SELECT batch FROM turns WHERE agent=? ORDER BY id DESC LIMIT 1)',
    ).get(repoRoot, runningAgent.id);
    if (!runningOwner?.pid) await new Promise((r) => setTimeout(r, 20));
  }
  t.after(() => { try { if (runningOwner?.pid) process.kill(runningOwner.pid, 'SIGKILL'); } catch {} });
  project.git('merge', '-q', '--no-edit', runningAgent.work.worktreeBranch);

  // 9. Locked agent whose branch was merged -> does not block and stays until lock released.
  const openLocked = await project.startOpen('Locked agent', { session: 'owner' });
  await project.write('locked.txt', 'locked\n', openLocked.tree);
  commitIn(openLocked.tree, 'Locked work');
  const locked = await project.finish(openLocked);
  project.git('merge', '-q', '--no-edit', locked.work.worktreeBranch);
  const db = project.database();
  db.prepare('INSERT INTO store_locks(name,pid,taken) VALUES(?,?,?)').run('worktree:' + locked.id, process.pid, Date.now());

  // Run reconcileStore via a new session: none of the 9 protected agents may be removed, and locked must not block!
  const before = Date.now();
  await project.call('list', { session: 'reconcile-protected' });
  assert.ok(Date.now() - before < 5000, 'auto-tidy must not block on a locked agent');

  const kept = [
    ['squashed', squashed.id],
    ['sideOnly', sideOnly.id],
    ['moved', moved.id],
    ['checkedOut', checkedOutAgent.id],
    ['locallyEdited', locallyEdited.id],
    ['unmergedIndex', unmergedIndex.id],
    ['unknown', unknownAgent.id],
    ['running', runningAgent.id],
    ['locked', locked.id],
  ];
  const left = await project.leftovers();
  for (const [label, id] of kept) {
    assert.ok(left.worktrees.includes(id), 'expected worktree to stay for ' + label + ' (' + id + ')');
    assert.ok(left.branches.includes('rh/agent-' + id.slice(0, 8)), 'expected branch to stay for ' + label + ' (' + id + ')');
  }
  assert.equal((await project.call('status', { agentId: unknownAgent.id, session: 'owner' })).state, 'unknown');
  assert.equal((await project.call('status', { agentId: runningAgent.id, session: 'owner' })).state, 'running');

  // Once the lock is released, the locked agent IS tidied on the next lifecycle boundary!
  db.prepare('DELETE FROM store_locks WHERE name=?').run('worktree:' + locked.id);
  await project.call('list', { session: 'reconcile-unlocked' });
  const afterUnlock = await project.call('status', { agentId: locked.id, session: 'owner' });
  assert.equal(afterUnlock.work.application, 'merged');
  assert.ok(!(await project.leftovers()).worktrees.includes(locked.id));

  // Manual discard_agent still works as fallback for squashed work.
  assert.equal((await project.call('discard', { agentId: squashed.id, session: 'owner' })).removed, true);
  assert.equal((await project.call('status', { agentId: squashed.id, session: 'owner' })).editDisposition, undefined);
});

test('tidy keeps worktrees with unrecorded later-turn merges, dirty submodules, or staged-only drafts', async (t) => {
  const project = await gatewayProject(t);
  const subRepo = join(project.dir, 'sub-origin');
  await mkdir(subRepo);
  gitIn(subRepo, project.env, 'init', '-q');
  await writeFile(join(subRepo, 'lib.txt'), 'sub v1\n');
  gitIn(subRepo, project.env, 'add', '.');
  gitIn(subRepo, project.env, 'commit', '-qm', 'Sub init');

  await project.write('shared.txt', 'line 1\nline 2\nline 3\n');
  await project.write('app.js', 'line 1\nline 2\n');
  project.commit('Base');
  gitIn(project.root, project.env, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subRepo, 'mod');
  project.commit('Add submodule');
  project.git('branch', 'other');

  // 1. A worktree where turn 2 left an unresolved merge conflict is kept even if turn 1's branch was merged.
  const open1 = await project.startOpen('Turn 1 edit', { session: 'owner' });
  await project.write('shared.txt', 'line 1\nline 2 by agent\nline 3\n', open1.tree);
  gitIn(open1.tree, project.env, 'add', 'shared.txt');
  gitIn(open1.tree, project.env, 'commit', '-qm', 'Turn 1');
  const turn1 = await project.finish(open1);

  project.git('checkout', '-q', 'other');
  await project.write('shared.txt', 'line 1\nline 2 by other\nline 3\n');
  project.commit('Other change');
  project.git('checkout', '-q', '-');

  assert.throws(() => gitIn(open1.tree, project.env, 'merge', 'other'));
  await project.write('turn2-draft.txt', 'unrecorded turn 2 work\n', open1.tree);
  const turn2 = await project.followUp(turn1, 'Turn 2 unresolved merge', { session: 'owner' });
  assert.equal(turn2.state, 'done', turn2.error);
  assert.equal(turn2.work.uncommitted, true);
  assert.equal(turn2.work.inProgressGitOp, true);

  project.git('merge', '-q', '--no-edit', turn1.work.worktreeBranch);
  await project.call('list', { session: 'reconcile-conflict' });
  assert.ok((await project.leftovers()).worktrees.includes(turn1.id), 'worktree stays kept with unresolved merge');
  assert.equal(await project.read('turn2-draft.txt', open1.tree), 'unrecorded turn 2 work\n');
  await project.call('discard', { agentId: turn1.id, session: 'owner' });

  // 2. Initialized submodule with uncommitted or untracked files keeps the worktree on auto-tidy.
  const openSub = await project.startOpen('Submodule edit check', { session: 'owner' });
  gitIn(openSub.tree, project.env, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
  await project.write('sub-peer.txt', 'from agent\n', openSub.tree);
  gitIn(openSub.tree, project.env, 'add', 'sub-peer.txt');
  gitIn(openSub.tree, project.env, 'commit', '-qm', 'Sub peer');
  const subAgent = await project.finish(openSub);
  project.git('merge', '-q', '--no-edit', subAgent.work.worktreeBranch);
  await writeFile(join(openSub.tree, 'mod', 'lib.txt'), 'local submodule edit\n');
  await project.call('list', { session: 'reconcile-sub-1' });
  assert.ok((await project.leftovers()).worktrees.includes(subAgent.id));
  // Revert tracked edit, add untracked file inside submodule -> still kept.
  await writeFile(join(openSub.tree, 'mod', 'lib.txt'), 'sub v1\n');
  await writeFile(join(openSub.tree, 'mod', 'notes.txt'), 'untracked in sub\n');
  await project.call('list', { session: 'reconcile-sub-2' });
  assert.ok((await project.leftovers()).worktrees.includes(subAgent.id));
  // Once submodule is clean (without moving main HEAD), auto-tidy removes it!
  await rm(join(openSub.tree, 'mod', 'notes.txt'));
  await project.call('list', { session: 'reconcile-sub-3' });
  assert.ok(!(await project.leftovers()).worktrees.includes(subAgent.id));

  // 3. Staged-only draft keeps the worktree on auto-tidy, and tidies once cleared without moving HEAD.
  const openStaged = await project.startOpen('Staged draft check', { session: 'owner' });
  await project.write('app.js', 'line 1\nline 2 by agent\n', openStaged.tree);
  gitIn(openStaged.tree, project.env, 'add', 'app.js');
  gitIn(openStaged.tree, project.env, 'commit', '-qm', 'Staged base');
  const stagedAgent = await project.finish(openStaged);
  project.git('merge', '-q', '--no-edit', stagedAgent.work.worktreeBranch);
  await project.write('app.js', 'staged-only draft\n', openStaged.tree);
  gitIn(openStaged.tree, project.env, 'add', 'app.js');
  await project.write('app.js', 'line 1\nline 2 by agent\n', openStaged.tree);
  await project.call('list', { session: 'reconcile-staged-1' });
  assert.ok((await project.leftovers()).worktrees.includes(stagedAgent.id));
  assert.equal(gitIn(openStaged.tree, project.env, 'show', ':app.js'), 'staged-only draft');
  gitIn(openStaged.tree, project.env, 'reset', '-q', 'HEAD', '--', 'app.js');
  await project.call('list', { session: 'reconcile-staged-2' });
  const afterReset = await project.call('status', { agentId: stagedAgent.id, session: 'owner' });
  assert.equal(afterReset.work.application, 'merged');
  assert.ok(!(await project.leftovers()).worktrees.includes(stagedAgent.id));
});
