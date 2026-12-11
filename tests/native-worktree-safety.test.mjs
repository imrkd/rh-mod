// Regression tests for native-matching read-only worktree capture, ignore-before-copy,
// live-symlink verification, commit-reachability tidy, on-disk work reporting, and exact-commit inspect.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gatewayProject } from './support/gateway-project.mjs';
import { returnFindings } from '../plugins/rh/hooks/work-returns.js';
import { gitEnv, gitOptions } from '../plugins/rh/gateway/git-snapshots.mjs';
import { worktreeCleanAt } from '../plugins/rh/gateway/worktree-tidy.mjs';
import { captureEdits } from '../plugins/rh/gateway/worktree-edits.mjs';

const committer = ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', '-c', 'commit.gpgsign=false'];
const gitIn = (cwd, env, ...args) =>
  execFileSync('git', [...committer, ...args], { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
const nothingLeft = { registered: [], refs: [], branches: [], worktrees: [] };

test('read-only capture leaves staged drafts and git rm --cached completely untouched', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  await project.write('local.txt', 'tracked local\n');
  project.commit('Base');

  // 1. MM staged draft + working copy restored to base.
  const open1 = await project.startOpen('Stage draft', { session: 'owner', requestId: 'staged-draft-req' });
  await project.write('app.txt', 'staged draft\n', open1.tree);
  gitIn(open1.tree, project.env, 'add', 'app.txt');
  await project.write('app.txt', 'base\n', open1.tree);
  assert.equal(gitIn(open1.tree, project.env, 'status', '--porcelain'), 'MM app.txt');

  const done1 = await project.finish(open1);
  assert.equal(done1.state, 'done', done1.error);
  assert.equal(done1.work.uncommitted, true);
  assert.equal(done1.work.inspect, undefined, 'must not emit empty git diff for dirty worktree');
  assert.equal(done1.work.worktreePath, open1.tree);
  assert.equal(done1.work.commit, done1.work.base);
  assert.equal(gitIn(open1.tree, project.env, 'show', ':app.txt'), 'staged draft');
  assert.equal(await project.read('app.txt', open1.tree), 'base\n');

  // 2. git rm --cached leaves both staged deletion and working file untouched.
  const open2 = await project.startOpen('Untrack local', { session: 'owner' });
  gitIn(open2.tree, project.env, 'rm', '--cached', 'local.txt');
  assert.equal(gitIn(open2.tree, project.env, 'status', '--porcelain'), 'D  local.txt\n?? local.txt');

  const done2 = await project.finish(open2);
  assert.equal(done2.state, 'done', done2.error);
  assert.equal(done2.work.uncommitted, true);
  assert.equal(done2.work.worktreePath, open2.tree);
  assert.equal(gitIn(open2.tree, project.env, 'status', '--porcelain'), 'D  local.txt\n?? local.txt');
  assert.equal(await project.read('local.txt', open2.tree), 'tracked local\n');
});

test('inspecting an unmerged result at detached HEAD does not delete its worktree or branch', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');
  const mainBranch = project.git('symbolic-ref', '--short', 'HEAD');

  const agent = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  assert.equal(agent.state, 'done', agent.error);
  const branch = agent.work.worktreeBranch;
  const tip = agent.work.commit;

  project.git('checkout', '-q', '--detach', tip);
  await project.call('list', { session: 'detached-inspect-session' });
  const left = await project.leftovers();
  assert.ok(left.worktrees.includes(agent.id), 'worktree must stay at detached HEAD');
  assert.ok(left.branches.includes(branch), 'only named branch must stay at detached HEAD');

  const db = project.database();
  db.prepare('DELETE FROM turn_evidence WHERE turn_id IN (SELECT id FROM turns WHERE agent=?)').run(agent.id);
  db.prepare('DELETE FROM run_owners WHERE batch IN (SELECT batch FROM turns WHERE agent=?)').run(agent.id);
  for (const table of ['turns', 'agent_worktrees']) db.prepare('DELETE FROM ' + table + ' WHERE agent=?').run(agent.id);
  db.prepare('DELETE FROM agents WHERE id=?').run(agent.id);
  await project.call('list', { session: 'detached-orphan-session' });
  const leftAfterOrphan = await project.leftovers();
  assert.ok(leftAfterOrphan.worktrees.includes(agent.id), 'orphan worktree must stay at detached HEAD');
  assert.ok(leftAfterOrphan.branches.includes(branch), 'orphan branch must stay at detached HEAD');

  project.git('checkout', '-q', mainBranch);
  assert.match(project.git('branch', '--contains', tip), new RegExp(branch.replace('/', '\\/')));
});

test('#5: replacing a symlinkDirectories link with a real directory preserves unique files', async (t) => {
  const project = await gatewayProject(t);
  await project.write('.claude/settings.json', JSON.stringify({ worktree: { symlinkDirectories: ['shared'] } }));
  await project.write('app.txt', 'base\n');
  project.commit('Base with symlinkDirectories');
  await mkdir(join(project.root, 'shared'), { recursive: true });
  await project.write('shared/from-dev.txt', 'dev\n');

  const open = await project.startOpen('Replace symlink with real dir', { session: 'owner' });
  assert.equal((await lstat(join(open.tree, 'shared'))).isSymbolicLink(), true);
  await rm(join(open.tree, 'shared'));
  await mkdir(join(open.tree, 'shared'));
  await project.write('shared/unique.js', 'export const keep = 1;\n', open.tree);

  const done = await project.finish(open);
  assert.equal(done.state, 'done', done.error);
  assert.notEqual(done.work.application, 'no changes');
  assert.equal(done.work.uncommitted, true);
  assert.ok(done.work.files.includes('shared/unique.js'));
  assert.ok((await project.leftovers()).worktrees.includes(open.id), 'worktree with unique files must not be deleted');
  assert.equal(await project.read('shared/unique.js', open.tree), 'export const keep = 1;\n');
});

test('#6 and #7: detached commit tidies by commit reachability, and mixed/degraded/conflict results return worktreePath', async (t) => {
  const project = await gatewayProject(t);
  await project.write('shared.txt', 'base\n');
  project.commit('Base');
  project.git('branch', 'other');

  // 1. Agent commits cleanly at detached HEAD: tidy removes worktree & unused branch once commit is reachable from main.
  const openDet = await project.startOpen('Detached commit', { session: 'owner' });
  gitIn(openDet.tree, project.env, 'checkout', '-q', '--detach', 'HEAD');
  await project.write('det.txt', 'detached work\n', openDet.tree);
  gitIn(openDet.tree, project.env, 'add', 'det.txt');
  gitIn(openDet.tree, project.env, 'commit', '-qm', 'Detached commit');
  const detDone = await project.finish(openDet);
  assert.equal(detDone.state, 'done', detDone.error);
  assert.equal(detDone.work.detached, true);
  assert.equal(detDone.work.worktreePath, openDet.tree);
  project.git('merge', '-q', '--no-edit', detDone.work.commit);
  await project.call('list', { session: 'tidy-detached-merged' });
  assert.deepEqual(await project.leftovers(), nothingLeft);

  // 2. Mixed committed edit + untracked nested git repo flags uncapturedOnDisk and warns in returnFindings.
  const openMix = await project.startOpen('Mixed edit and nested repo', { session: 'owner', requestId: 'mixed-req' });
  await project.write('shared.txt', 'edited\n', openMix.tree);
  gitIn(openMix.tree, project.env, 'add', 'shared.txt');
  gitIn(openMix.tree, project.env, 'commit', '-qm', 'Outer edit');
  const nested1 = join(openMix.tree, 'subproj');
  await mkdir(nested1);
  gitIn(nested1, project.env, 'init', '-q');
  await writeFile(join(nested1, 'lib.js'), 'export const a = 1;\n');
  gitIn(nested1, project.env, 'add', 'lib.js');
  gitIn(nested1, project.env, 'commit', '-qm', 'Nested');
  const mixDone = await project.finish(openMix);
  assert.equal(mixDone.state, 'done', mixDone.error);
  assert.deepEqual(mixDone.work.files, ['shared.txt']);
  assert.equal(mixDone.work.uncommitted, true);
  assert.equal(mixDone.work.uncapturedOnDisk, true);
  const mixReceipt = await project.call('completion', { requests: ['mixed-req'], session: 'owner' });
  const mixFindings = returnFindings(mixReceipt);
  assert.match(mixFindings, /work\.worktreePath/);
  assert.match(mixFindings, /will not be brought in by merging work\.commit alone/i);
  await project.call('discard', { agentId: openMix.id, session: 'owner' });

  // 3. Degraded nested-only completion still returns worktreePath and hasPendingProposal: true.
  const openDegraded = await project.startOpen('Nested only degraded', { session: 'owner', requestId: 'degraded-nested-req' });
  const nested2 = join(openDegraded.tree, 'sub2');
  await mkdir(nested2);
  gitIn(nested2, project.env, 'init', '-q');
  await writeFile(join(nested2, 'lib.js'), 'export const b = 2;\n');
  gitIn(nested2, project.env, 'add', 'lib.js');
  gitIn(nested2, project.env, 'commit', '-qm', 'Nested 2');
  const nestedDone = await project.finish(openDegraded);
  assert.equal(nestedDone.work.uncommitted, true);
  assert.equal(nestedDone.work.worktreePath, openDegraded.tree);
  const degraded = await project.call('completion', { requests: ['degraded-nested-req'], session: 'owner', omitAnswer: true });
  assert.equal(degraded.agents[0].worktreePath, openDegraded.tree);
  assert.equal(degraded.agents[0].hasPendingProposal, true);
  await project.call('discard', { agentId: openDegraded.id, session: 'owner' });

  // 4. Unresolved merge conflict stays intact on disk and returns worktreePath without throwing.
  const openConf = await project.startOpen('Conflicting merge', { session: 'owner', requestId: 'conflict-req' });
  await project.write('shared.txt', 'from agent\n', openConf.tree);
  gitIn(openConf.tree, project.env, 'add', 'shared.txt');
  gitIn(openConf.tree, project.env, 'commit', '-qm', 'Agent conflict edit');
  const mainBranch = project.git('symbolic-ref', '--short', 'HEAD');
  project.git('checkout', '-q', 'other');
  await project.write('shared.txt', 'from other\n');
  project.commit('Other edit');
  project.git('checkout', '-q', mainBranch);
  assert.throws(() => gitIn(openConf.tree, project.env, 'merge', 'other'));
  const confDone = await project.finish(openConf);
  assert.equal(confDone.work.uncommitted, true);
  assert.equal(confDone.work.inProgressGitOp, true);
  assert.equal(confDone.work.worktreePath, openConf.tree);
});

test('crash between removing a merged worktree and recording removal is recovered on the next pass', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  const agent = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  assert.equal(agent.state, 'done', agent.error);
  project.git('merge', '-q', '--no-edit', agent.work.worktreeBranch);

  // Simulate crashing right after `git worktree remove` before SQLite records removal.
  project.git('worktree', 'remove', '--force', agent.work.worktreePath);
  await assert.rejects(lstat(agent.work.worktreePath), { code: 'ENOENT' });

  // Even before reconcile, status must never point Claude at a gone worktree path.
  const beforeReconcile = await project.call('status', { agentId: agent.id, session: 'owner' });
  assert.equal(beforeReconcile.work.worktreePath, undefined);

  await project.call('list', { session: 'recover-after-crash' });
  assert.deepEqual(await project.leftovers(), nothingLeft);
  const status = await project.call('status', { agentId: agent.id, session: 'owner' });
  assert.equal(status.work.application, 'merged');
  assert.equal(status.work.workspaceRemoved, true);
  assert.equal(status.work.worktreePath, undefined);
});

test('work.inspect diffs the exact recorded commit and preserves nested repoRoot', async (t) => {
  const project = await gatewayProject(t);
  const nested = join(project.root, 'nested-repo');
  await mkdir(nested);
  gitIn(nested, project.env, 'init', '-q');
  await writeFile(join(nested, 'seed.txt'), 'seed\n');
  gitIn(nested, project.env, 'add', 'seed.txt');
  gitIn(nested, project.env, 'commit', '-qm', 'Seed nested');

  const turn1 = await project.start('fixture:partial fixture:commit', {
    session: 'owner',
    directory: 'nested-repo',
    requestId: 'nested-origin-req',
  });
  const nestedReal = await realpath(nested);
  assert.equal(turn1.work.repoRoot, nestedReal);

  const turn2 = await project.followUp(turn1, 'fixture:revise fixture:commit', { session: 'owner' });
  assert.equal(turn2.state, 'done', turn2.error);

  const exactTurn1 = await project.call('status', { agentId: turn1.id, turnId: turn1.turnId, session: 'owner' });
  assert.ok(exactTurn1.work.inspect.includes(turn1.work.commit.slice(0, 12)), 'inspect must use exact commit');
  assert.ok(!exactTurn1.work.inspect.includes(turn1.work.worktreeBranch), 'inspect must not use moving branch');
  const diffFiles = gitIn(nested, project.env, ...exactTurn1.work.inspect.split(' ').slice(1), '--name-only').split('\n').filter(Boolean);
  assert.deepEqual(diffFiles, ['partial.txt']);

  const receipt = await project.call('completion', { requests: ['nested-origin-req'], session: 'owner' });
  assert.equal(receipt.agents[0].work.repoRoot, nestedReal);
});

test('Settings Clear keeps dirty (MM/nested) and unmerged worktrees, and removes clean merged ones', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  // 1. MM file: stage a different draft, restore working-copy bytes to match captured state.
  const openMM = await project.startOpen('Stage MM', { session: 'owner' });
  await project.write('app.txt', 'staged-v1\n', openMM.tree);
  gitIn(openMM.tree, project.env, 'add', 'app.txt');
  await project.write('app.txt', 'work-v1\n', openMM.tree);
  const mmAgent = await project.finish(openMM);
  // Now stage a NEW draft and restore working-copy bytes to work-v1.
  await project.write('app.txt', 'staged-v2-newer\n', openMM.tree);
  gitIn(openMM.tree, project.env, 'add', 'app.txt');
  await project.write('app.txt', 'work-v1\n', openMM.tree);

  // 2. Retained nested repository with a newer file added after finish.
  const openNested = await project.startOpen('Nested', { session: 'owner' });
  await mkdir(join(openNested.tree, 'sub'));
  gitIn(join(openNested.tree, 'sub'), project.env, 'init', '-q');
  await writeFile(join(openNested.tree, 'sub', 'a.txt'), 'a\n');
  const nestedAgent = await project.finish(openNested);
  await writeFile(join(openNested.tree, 'sub', 'later.txt'), 'later nested save\n');

  // 3. Clean worktree with an unmerged commit not on any other branch.
  const unmergedAgent = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  assert.equal(unmergedAgent.state, 'done', unmergedAgent.error);

  // 4. Clean worktree whose commit IS merged into main.
  const mergedAgent = await project.start('fixture:revise fixture:commit', { session: 'owner' });
  assert.equal(mergedAgent.state, 'done', mergedAgent.error);
  project.git('merge', '-q', '--no-edit', mergedAgent.work.worktreeBranch);

  const preview = await project.call('project-history');
  const cleared = await project.call('project-history', { confirm: preview.token });
  assert.equal(cleared.cleared, 4);

  // All three dirty/unmerged worktrees and their branches MUST stay intact on disk and in Git.
  assert.equal(gitIn(openMM.tree, project.env, 'show', ':app.txt'), 'staged-v2-newer');
  assert.equal(await readFile(join(openNested.tree, 'sub', 'later.txt'), 'utf8'), 'later nested save\n');
  assert.equal((await lstat(unmergedAgent.work.worktreePath)).isDirectory(), true);
  const left = await project.leftovers();
  for (const keep of [mmAgent, nestedAgent, unmergedAgent]) {
    assert.ok(left.worktrees.includes(keep.id), keep.id + ' worktree must be kept by Clear');
    assert.ok(left.branches.includes(keep.work.worktreeBranch), keep.id + ' branch must be kept by Clear');
  }
  assert.ok(!left.worktrees.includes(mergedAgent.id), 'merged clean worktree must be removed by Clear');
  assert.ok(!left.branches.includes(mergedAgent.work.worktreeBranch), 'merged branch must be removed by Clear');
  assert.equal(cleared.leftover?.length, 3, 'kept worktrees must be reported in leftover');
});

test('explicit discard removes the checked-out branch after commit and squash-merge, and keeps non-checked-out branch', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  // Case 1: Harness leaves uncommitted edit; developer commits it in worktree, squash-merges into main, then discards.
  const agent = await project.start('fixture:partial', { session: 'owner' });
  assert.equal(agent.state, 'done', agent.error);
  const branch = agent.work.worktreeBranch;
  gitIn(agent.work.worktreePath, project.env, 'add', 'partial.txt');
  gitIn(agent.work.worktreePath, project.env, 'commit', '-qm', 'Commit before squash');
  project.git('merge', '--squash', branch);
  gitIn(project.root, project.env, 'commit', '-qm', 'Squash integrate');

  const discarded = await project.call('discard', { agentId: agent.id, session: 'owner' });
  assert.equal(discarded.removed, true);
  assert.equal(discarded.branchKept, undefined);
  await project.call('list', { session: 'after-squash-discard' });
  assert.deepEqual(await project.leftovers(), nothingLeft);
  const ownerNote = join(project.root, '.git/rh/agents', agent.id + '.json');
  await assert.rejects(lstat(ownerNote), { code: 'ENOENT' });

  // Case 2: Worktree switched to detached HEAD before discard — native keeps the branch and reports it.
  const detached = await project.start('fixture:revise fixture:commit', { session: 'owner' });
  assert.equal(detached.state, 'done', detached.error);
  const detachedBranch = detached.work.worktreeBranch;
  gitIn(detached.work.worktreePath, project.env, 'checkout', '-q', '--detach', 'HEAD');
  const discardedDetached = await project.call('discard', { agentId: detached.id, session: 'owner' });
  assert.equal(discardedDetached.removed, true);
  assert.ok(discardedDetached.branchKept, 'non-checked-out branch must be reported as kept');
  assert.ok((await project.leftovers()).branches.includes(detachedBranch), 'non-checked-out branch must be kept');
  assert.equal((await lstat(join(project.root, '.git/rh/agents', detached.id + '.json'))).isFile(), true, 'owner note must stay for kept branch');
});

test('live Git: reverted follow-up retires immediately without false uncaptured-work warning', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  const turn1 = await project.start('fixture:partial', { session: 'owner' });
  assert.equal(turn1.state, 'done', turn1.error);
  assert.deepEqual(turn1.work.files, ['partial.txt']);

  await rm(join(turn1.work.worktreePath, 'partial.txt'));
  const turn2 = await project.followUp(turn1, 'Revert turn 1', { session: 'owner', requestId: 'revert-t2' });
  assert.equal(turn2.state, 'done', turn2.error);
  assert.equal(turn2.work.application, 'no changes');
  assert.equal(turn2.work.workspaceRemoved, true);
  assert.equal(turn2.work.worktreePath, undefined);
  assert.deepEqual(await project.leftovers(), nothingLeft);

  const receipt = await project.call('completion', { requests: ['revert-t2'], session: 'owner' });
  const note = returnFindings(receipt);
  assert.doesNotMatch(note, /uncaptured|remains on disk/i);
});

test('live Git: checking out HEAD~1 reports zero edits and retires instead of marking merged', async (t) => {
  const project = await gatewayProject(t);
  await project.write('a.txt', 'a\n');
  project.commit('First');
  await project.write('b.txt', 'b\n');
  project.commit('Second');

  const open = await project.startOpen('Inspect older commit', { session: 'owner' });
  gitIn(open.tree, project.env, 'checkout', '-q', 'HEAD~1');
  const done = await project.finish(open);
  assert.equal(done.state, 'done', done.error);
  assert.equal(done.work.fileCount, 0);
  assert.deepEqual(done.work.files, []);
  assert.equal(done.outcome?.files, 0);
  assert.equal(done.work.application, 'no changes');
  assert.equal(done.work.workspaceRemoved, true);
  assert.deepEqual(await project.leftovers(), nothingLeft);
});

test('live Git: amended/rebased branch tidies after merge, and pushed/squash-merged worktrees age out past cleanupPeriodDays', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  // 1. Agent commits C1; developer amends + adds fixup C2 before merging into main.
  const amended = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  assert.equal(amended.state, 'done', amended.error);
  await project.write('fixup.txt', 'fixup\n', amended.work.worktreePath);
  gitIn(amended.work.worktreePath, project.env, 'add', 'fixup.txt');
  gitIn(amended.work.worktreePath, project.env, 'commit', '--amend', '--no-edit');
  project.git('merge', '-q', '--no-edit', amended.work.worktreeBranch);
  await project.call('list', { session: 'tidy-amended' });
  assert.deepEqual(await project.leftovers(), nothingLeft);

  // 2. Bare remote + feature-branch push + age > cleanupPeriodDays (30d) cleans up; fresh (<30d) stays.
  const bare = join(project.dir, 'origin.git');
  await mkdir(bare);
  gitIn(bare, project.env, 'init', '--bare', '-q');
  project.git('remote', 'add', 'origin', bare);
  const mainBranch = project.git('symbolic-ref', '--short', 'HEAD');
  project.git('push', '-q', '-u', 'origin', mainBranch);

  const openPushed = await project.startOpen('Pushed feature work', { session: 'owner' });
  await project.write('pushed.txt', 'pushed\n', openPushed.tree);
  gitIn(openPushed.tree, project.env, 'add', 'pushed.txt');
  gitIn(openPushed.tree, project.env, 'commit', '-qm', 'Pushed feature');
  const pushed = await project.finish(openPushed);
  project.git('checkout', '-q', '-b', 'feature');
  project.git('merge', '-q', '--no-edit', pushed.work.worktreeBranch);
  project.git('push', '-q', 'origin', 'feature');
  project.git('checkout', '-q', mainBranch);

  // Fresh pushed worktree stays.
  await project.call('list', { session: 'fresh-pushed' });
  assert.ok((await project.leftovers()).worktrees.includes(pushed.id));

  // Aged 45 days (past default 30-day cleanupPeriodDays) cleans up.
  const old = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
  await utimes(pushed.work.worktreePath, old, old);
  await project.call('list', { session: 'stale-pushed' });
  assert.ok(!(await project.leftovers()).worktrees.includes(pushed.id), 'stale pushed worktree must clean up');
  assert.ok(!(await project.leftovers()).branches.includes(pushed.work.worktreeBranch), 'stale pushed branch must clean up');

  // 3. Squash-merged onto origin/<main> with upstream gone + aged 45 days cleans up.
  const openSquashed = await project.startOpen('Squashed PR work', { session: 'owner' });
  await project.write('squashed.txt', 'squashed\n', openSquashed.tree);
  gitIn(openSquashed.tree, project.env, 'add', 'squashed.txt');
  gitIn(openSquashed.tree, project.env, 'commit', '-qm', 'Squashed PR');
  const squashed = await project.finish(openSquashed);
  const sqBranch = squashed.work.worktreeBranch;
  project.git('push', '-q', '-u', 'origin', sqBranch);
  project.git('merge', '--squash', sqBranch);
  gitIn(project.root, project.env, 'commit', '-qm', 'Squash onto main');
  project.git('push', '-q', 'origin', mainBranch);
  project.git('push', '-q', 'origin', '--delete', sqBranch);
  project.git('fetch', '-q', '--prune', 'origin');
  await utimes(squashed.work.worktreePath, old, old);
  await project.call('list', { session: 'stale-squashed' });
  assert.deepEqual(await project.leftovers(), nothingLeft);
});

test('explicit discard_agent respects git worktree lock', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  const locked = await project.start('fixture:revise fixture:commit', { session: 'owner' });
  project.git('worktree', 'lock', '--reason', 'user editing here', locked.work.worktreePath);
  await assert.rejects(
    project.call('discard', { agentId: locked.id, session: 'owner' }),
    /locked/i,
  );
  assert.equal((await lstat(locked.work.worktreePath)).isDirectory(), true, 'locked worktree must survive discard_agent');
  const status = await project.call('status', { agentId: locked.id, session: 'owner' });
  assert.equal(status.removalRequestedAt, undefined, 'refused discard must not mark agent discarded');
});

test('read-only Git calls use --no-optional-locks and never touch index or index.lock', async (t) => {
  assert.ok(gitOptions.includes('--no-optional-locks'), 'gitOptions must include --no-optional-locks');
  assert.equal(gitEnv().GIT_OPTIONAL_LOCKS, '0', 'gitEnv must set GIT_OPTIONAL_LOCKS=0');
  assert.equal(gitEnv().LC_ALL, 'C', 'gitEnv must force LC_ALL=C');

  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  const agent = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  const wt = agent.work.worktreePath;
  const gitDir = gitIn(wt, project.env, 'rev-parse', '--absolute-git-dir');
  const indexPath = join(gitDir, 'index');

  const staleTime = new Date(Date.now() - 60_000);
  await utimes(join(wt, 'partial.txt'), staleTime, staleTime);
  const before = await lstat(indexPath);

  const space = { worktree: wt, cwd: wt, repo: await realpath(project.root), head: agent.work.base, branch: agent.work.worktreeBranch };
  assert.equal(await worktreeCleanAt(space, agent.work.commit), true);
  await captureEdits(agent.id, 1, space);

  const after = await lstat(indexPath);
  assert.equal(after.ino, before.ino, 'read-only Git calls must not replace index via index.lock');
  assert.equal(after.mtimeMs, before.mtimeMs, 'read-only Git calls must not rewrite index');
});

test('stale-cleaned (cleanupPeriodDays) worktrees only report integrated when commit is in checkout HEAD, otherwise say where it still is', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.txt', 'base\n');
  project.commit('Base');

  const bare = join(project.dir, 'origin.git');
  await mkdir(bare);
  gitIn(bare, project.env, 'init', '--bare', '-q');
  project.git('remote', 'add', 'origin', bare);
  const mainBranch = project.git('symbolic-ref', '--short', 'HEAD');
  project.git('push', '-q', '-u', 'origin', mainBranch);

  // 1. Commit pushed only to origin/open-pr (not in project checkout's HEAD):
  // stale cleanup removes the worktree and branch, does NOT claim "integrated",
  // and tells the chat where the commit still is.
  const openPushed = await project.startOpen('Pushed stale work', { session: 'owner', requestId: 'stale-report-req' });
  await project.write('pushed.txt', 'pushed\n', openPushed.tree);
  gitIn(openPushed.tree, project.env, 'add', 'pushed.txt');
  gitIn(openPushed.tree, project.env, 'commit', '-qm', 'Pushed commit');
  const pushed = await project.finish(openPushed);
  project.git('push', '-q', 'origin', pushed.work.worktreeBranch + ':refs/heads/open-pr');

  const old = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
  await utimes(pushed.work.worktreePath, old, old);
  await project.call('list', { session: 'reconcile-stale-report' });
  assert.deepEqual(await project.leftovers(), nothingLeft);

  const st = await project.call('status', { agentId: pushed.id, session: 'owner' });
  assert.equal(st.work.application, 'removed');
  assert.equal(st.work.workspaceRemoved, true);
  assert.equal(st.work.worktreePath, undefined);
  assert.equal(st.work.worktreeBranch, undefined);
  assert.equal(st.work.commit, pushed.work.commit);
  assert.deepEqual(st.work.refs, ['origin/open-pr']);

  const receipt = await project.call('completion', { requests: ['stale-report-req'], session: 'owner' });
  const note = returnFindings(receipt);
  assert.doesNotMatch(note, /already integrated/i);
  assert.match(note, /stale worktree.*removed/i);
  assert.match(note, /not in the project checkout/i);
  assert.match(note, new RegExp(pushed.work.commit.slice(0, 12)));
  assert.match(note, /origin\/open-pr/);
  assert.doesNotMatch(note, /merge the reviewed commit|work\.worktreeBranch|not merged yet/i);

  // 2. Commit IS reachable from project checkout's HEAD (detached HEAD so mergedIntoCheckoutHead skips it,
  // and stale cleanup removes it): reports integrated.
  const openInHead = await project.startOpen('Detached HEAD stale work', { session: 'owner', requestId: 'stale-in-head-req' });
  await project.write('in-head.txt', 'in head\n', openInHead.tree);
  gitIn(openInHead.tree, project.env, 'add', 'in-head.txt');
  gitIn(openInHead.tree, project.env, 'commit', '-qm', 'In detached HEAD');
  const inHead = await project.finish(openInHead);
  project.git('push', '-q', 'origin', inHead.work.worktreeBranch + ':refs/heads/in-head-branch');
  project.git('checkout', '-q', '--detach', inHead.work.commit);

  await utimes(inHead.work.worktreePath, old, old);
  await project.call('list', { session: 'reconcile-stale-in-head' });
  assert.deepEqual(await project.leftovers(), nothingLeft);

  const stInHead = await project.call('status', { agentId: inHead.id, session: 'owner' });
  assert.equal(stInHead.work.application, 'integrated');
  assert.equal(stInHead.work.workspaceRemoved, true);

  const receiptInHead = await project.call('completion', { requests: ['stale-in-head-req'], session: 'owner' });
  const noteInHead = returnFindings(receiptInHead);
  assert.match(noteInHead, /already integrated.*removed/i);
  assert.doesNotMatch(noteInHead, /merge the reviewed commit|work\.worktreeBranch|not merged yet/i);
});

test('edits or deletions of .worktreeinclude copied ignored files keep the worktree and report the files', async (t) => {
  const project = await gatewayProject(t);
  await project.write('.gitignore', '.env\nconfig/local.json\n');
  await project.write('.worktreeinclude', '.env\nconfig/local.json\n');
  await project.write('app.txt', 'base\n');
  project.commit('Base');
  await project.write('.env', 'PORT=3000\n');
  await project.write('config/local.json', '{"debug":false}\n');

  // 1. Editing only a copied ignored file keeps the worktree and reports the file.
  const openEdit = await project.startOpen('Edit copied env', { session: 'owner', requestId: 'req-env-edit' });
  await project.write('.env', 'PORT=4000\n', openEdit.tree);
  const edited = await project.finish(openEdit);
  assert.equal(edited.state, 'done', edited.error);
  assert.equal(edited.work.application, 'in worktree');
  assert.equal(edited.work.uncommitted, true);
  assert.equal(edited.work.workspaceRemoved, undefined);
  assert.ok(edited.work.worktreePath);
  assert.equal(await readFile(join(edited.work.worktreePath, '.env'), 'utf8'), 'PORT=4000\n');
  assert.deepEqual(edited.work.files, ['.env']);
  assert.deepEqual(edited.work.ignoredFiles, ['.env']);
  assert.equal(edited.outcome?.files, 1);
  assert.equal(await readFile(join(project.root, '.env'), 'utf8'), 'PORT=3000\n');

  const editReceipt = await project.call('completion', { requests: ['req-env-edit'], session: 'owner' });
  const editNote = returnFindings(editReceipt);
  assert.match(editNote, /\.env/);
  assert.match(editNote, /ignored/i);

  // Reverting the copied ignored file back to its copied contents lets the worktree retire.
  await project.write('.env', 'PORT=3000\n', edited.work.worktreePath);
  const reverted = await project.followUp(edited, 'Revert copied env', { session: 'owner' });
  assert.equal(reverted.state, 'done', reverted.error);
  assert.equal(reverted.work.application, 'no changes');
  assert.equal(reverted.work.workspaceRemoved, true);
  await assert.rejects(lstat(edited.work.worktreePath), { code: 'ENOENT' });

  // 2. Deleting a copied ignored file also keeps the worktree and reports it as deleted.
  const openDelete = await project.startOpen('Delete copied config', { session: 'owner', requestId: 'req-env-del' });
  await rm(join(openDelete.tree, 'config/local.json'));
  const deleted = await project.finish(openDelete);
  assert.equal(deleted.state, 'done', deleted.error);
  assert.equal(deleted.work.application, 'in worktree');
  assert.equal(deleted.work.uncommitted, true);
  assert.ok(deleted.work.worktreePath);
  assert.deepEqual(deleted.work.files, ['config/local.json']);
  assert.deepEqual(deleted.work.deletedFiles, ['config/local.json']);
  assert.deepEqual(deleted.work.ignoredFiles, ['config/local.json']);
  const delReceipt = await project.call('completion', { requests: ['req-env-del'], session: 'owner' });
  assert.match(returnFindings(delReceipt), /config\/local\.json/);

  // 3. Committing a tracked change while also modifying .env prevents auto-tidy after merge.
  const openMixed = await project.startOpen('Commit tracked and edit env', { session: 'owner' });
  await project.write('app.txt', 'updated\n', openMixed.tree);
  gitIn(openMixed.tree, project.env, 'add', 'app.txt');
  gitIn(openMixed.tree, project.env, 'commit', '-qm', 'Update app');
  await project.write('.env', 'PORT=5000\n', openMixed.tree);
  const mixed = await project.finish(openMixed);
  assert.equal(mixed.work.uncommitted, true);
  assert.equal(mixed.work.uncapturedOnDisk, true);
  assert.deepEqual(mixed.work.files, ['.env', 'app.txt']);
  assert.deepEqual(mixed.work.ignoredFiles, ['.env']);
  project.git('merge', '-q', '--no-edit', mixed.work.worktreeBranch);
  await project.call('list', { session: 'reconcile-mixed-ignored' });
  assert.equal(await readFile(join(mixed.work.worktreePath, '.env'), 'utf8'), 'PORT=5000\n');
});
