// Verifies that an agent's Git merges and resolved MERGE_HEAD remain ordinary commits
// on its worktree branch and can be fast-forward merged into the target branch.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { gatewayProject } from './support/gateway-project.mjs';

const committer = ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid'];
const gitIn = (cwd, env, ...args) =>
  execFileSync('git', [...committer, ...args], { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
const parentsOf = (project, rev) => project.git('rev-list', '--parents', '-n', '1', rev).split(' ').slice(1);

test('an agent that merged a moved integration branch produces a two-parent commit and ff-only merge succeeds', async (t) => {
  const project = await gatewayProject(t);
  await project.write('shared.txt', 'line 1\nline 2\nline 3\n');
  project.commit('Base commit');
  const baseHead = project.git('rev-parse', 'HEAD');
  project.git('branch', 'integrate');

  // Turn 1: agent edits line 2 in its worktree and commits.
  const open1 = await project.startOpen('Edit shared file');
  await project.write('shared.txt', 'line 1\nline 2 by agent\nline 3\n', open1.tree);
  gitIn(open1.tree, project.env, 'add', 'shared.txt');
  gitIn(open1.tree, project.env, 'commit', '-qm', 'Agent change');
  const turn1 = await project.finish(open1);
  assert.equal(turn1.state, 'done', turn1.error);
  assert.deepEqual(parentsOf(project, turn1.work.commit), [baseHead]);

  // Integration branch moves ahead with a conflicting edit on line 2.
  project.git('checkout', '-q', 'integrate');
  await project.write('shared.txt', 'line 1\nline 2 by integrate\nline 3\n');
  await project.write('integ.txt', 'from integrate\n');
  project.commit('Integrate change');
  const integTip = project.git('rev-parse', 'integrate');

  // Turn 2: agent merges integrate and resolves the conflict.
  assert.throws(() => gitIn(open1.tree, project.env, 'merge', '--no-edit', 'integrate'));
  await project.write('shared.txt', 'line 1\nline 2 combined\nline 3\n', open1.tree);
  gitIn(open1.tree, project.env, 'add', 'shared.txt');
  gitIn(open1.tree, project.env, 'commit', '-qm', 'Resolve merge with integrate');
  const turn2 = await project.followUp(turn1, 'Merge integrate and resolve', { summary: 'Merge integrate and resolve' });
  assert.equal(turn2.state, 'done', turn2.error);

  assert.deepEqual(parentsOf(project, turn2.work.commit), [turn1.work.commit, integTip]);

  // Fast-forward merge of the agent branch onto integrate succeeds cleanly.
  project.git('merge', '--ff-only', turn2.work.worktreeBranch);
  assert.equal(project.git('rev-parse', 'HEAD'), turn2.work.commit);
  assert.equal(await project.read('shared.txt'), 'line 1\nline 2 combined\nline 3\n');
  assert.equal(await project.read('integ.txt'), 'from integrate\n');
});

test('in-progress MERGE_HEAD is kept untouched in the worktree without auto-committing', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'v0\n');
  project.commit('Base');

  const open = await project.startOpen('Edit and merge without committing');
  await project.write('app.txt', 'agent-v1\n', open.tree);
  gitIn(open.tree, project.env, 'add', 'app.txt');
  gitIn(open.tree, project.env, 'commit', '-qm', 'Agent edit');
  const agentEdit = gitIn(open.tree, project.env, 'rev-parse', 'HEAD');

  // Checkout advances with a conflicting change on the same line.
  await project.write('app.txt', 'main-v1\n');
  await project.write('main-only.txt', 'main\n');
  project.commit('Main moved');
  const mainHead = project.git('rev-parse', 'HEAD');

  // Agent merges main, resolves conflict and stages it, leaving MERGE_HEAD without committing.
  assert.throws(() => gitIn(open.tree, project.env, 'merge', '--no-commit', mainHead));
  await project.write('app.txt', 'resolved-v2\n', open.tree);
  gitIn(open.tree, project.env, 'add', 'app.txt');
  const done = await project.finish(open);
  assert.equal(done.state, 'done', done.error);

  assert.equal(done.work.commit, agentEdit);
  assert.equal(done.work.uncommitted, true);
  assert.equal(done.work.inProgressGitOp, true);
  assert.equal(done.work.worktreePath, open.tree);
  assert.equal(gitIn(open.tree, project.env, 'rev-parse', 'MERGE_HEAD'), mainHead);
});

test('multiple merges on the agent branch preserve merge history for fast-forward merge', async (t) => {
  const project = await gatewayProject(t);
  await project.write('a.txt', 'base\n');
  project.commit('Base');
  project.git('branch', 'integrate');

  const open = await project.startOpen('Merge integrate twice');
  await project.write('agent.txt', 'agent\n', open.tree);
  gitIn(open.tree, project.env, 'add', 'agent.txt');
  gitIn(open.tree, project.env, 'commit', '-qm', 'Agent start');

  project.git('checkout', '-q', 'integrate');
  await project.write('b.txt', 'step 1\n');
  project.commit('Integ 1');
  const integ1 = project.git('rev-parse', 'integrate');
  gitIn(open.tree, project.env, 'merge', '--no-edit', integ1);

  await project.write('c.txt', 'step 2\n');
  project.commit('Integ 2');
  const integ2 = project.git('rev-parse', 'integrate');
  gitIn(open.tree, project.env, 'merge', '--no-edit', 'integrate');

  const done = await project.finish(open);
  assert.equal(done.state, 'done', done.error);
  assert.equal(parentsOf(project, done.work.commit)[1], integ2);
  project.git('merge', '--ff-only', done.work.worktreeBranch);
  assert.equal(project.git('rev-parse', 'HEAD'), done.work.commit);
});

test('an agent rebasing its own commits keeps linear history on its branch', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  const openClean = await project.startOpen('Rebase own commit');
  await project.write('first.txt', '1\n', openClean.tree);
  gitIn(openClean.tree, project.env, 'add', 'first.txt');
  gitIn(openClean.tree, project.env, 'commit', '-qm', 'First');
  const firstCommit = gitIn(openClean.tree, project.env, 'rev-parse', 'HEAD');
  await project.write('second.txt', '2\n', openClean.tree);
  gitIn(openClean.tree, project.env, 'add', 'second.txt');
  gitIn(openClean.tree, project.env, 'commit', '-qm', 'Second');
  gitIn(openClean.tree, project.env, 'rebase', '--force-rebase', firstCommit);
  const doneClean = await project.finish(openClean);
  assert.equal(doneClean.state, 'done', doneClean.error);
  assert.equal(parentsOf(project, doneClean.work.commit).length, 1);
  project.git('merge', '--ff-only', doneClean.work.worktreeBranch);
  assert.equal(await project.read('first.txt'), '1\n');
  assert.equal(await project.read('second.txt'), '2\n');
});
