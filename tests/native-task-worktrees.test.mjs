import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { gatewayProject } from './support/gateway-project.mjs';

const nativeId = 'a0123456789abcdef', otherId = 'a1123456789abcdef', session = 'owning-chat';
const attach = (project, agent) => project.call('native-task', {
  action:'attach', session, nativeId, agentId:agent.id, requestId:'native-launch', turnId:agent.turnId,
});

async function projectWithNativeTask(t) {
  const project = await gatewayProject(t);
  await project.write('.gitignore', '.claude/worktrees/\nignored.txt\n');
  await project.write('tracked.txt', 'Initial\n');
  project.commit('Project files');
  function tree(id) {
    const path = join(project.root, '.claude', 'worktrees', 'agent-' + id);
    const branch = 'worktree-agent-' + id;
    project.git('worktree', 'add', '--lock', '-b', branch, path, 'HEAD');
    return { path, branch };
  }
  return { project, tree:tree(nativeId), other:tree(otherId) };
}

for (const scenario of ['clean', 'untracked', 'tracked', 'ignored', 'committed', 'unknown start', 'already gone']) {
  test('discard a bound native task with its Claude Code worktree ' + scenario, async t => {
    const {project, tree, other} = await projectWithNativeTask(t);
    const agent = await project.start('fixture:partial', { session, requestId:'native-launch' });
    assert.equal(agent.state, 'done', agent.error);
    assert.equal((await attach(project, agent)).agentId, agent.id);
    if (scenario === 'untracked') await project.write('notes.txt', 'Keep me\n', tree.path);
    if (scenario === 'tracked') await project.write('tracked.txt', 'Keep me\n', tree.path);
    if (scenario === 'ignored') await project.write('ignored.txt', 'Keep me\n', tree.path);
    if (scenario === 'committed') {
      project.git('-C', tree.path, 'commit', '--allow-empty', '-qm', 'New commit');
      // Being merged into the current checkout does not make it part of the starting commit.
      project.git('merge', '--ff-only', tree.branch);
    }
    if (scenario === 'unknown start') project.git('reflog', 'expire', '--expire=all', tree.branch);
    if (scenario === 'already gone') {
      project.git('worktree', 'unlock', tree.path);
      project.git('worktree', 'remove', tree.path);
      project.git('branch', '-d', tree.branch);
    }
    const result = await project.call('discard', { session, agentId:agent.id });
    assert.equal(result.removed, true);
    await assert.rejects(lstat(agent.work.worktreePath), {code:'ENOENT'});
    const registered = project.git('worktree', 'list', '--porcelain');
    const branches = project.git('branch', '--list', tree.branch);
    if (scenario === 'clean' || scenario === 'already gone') {
      assert.equal(result.leftover, undefined);
      await assert.rejects(lstat(tree.path), {code:'ENOENT'});
      assert.ok(!registered.includes(tree.path));
      assert.equal(branches, '');
    } else {
      const kept = result.leftover?.find(item => item.path === tree.path);
      assert.match(kept?.error || '', scenario === 'committed' ? /commit/i : scenario === 'unknown start' ? /starting commit/i : /uncommitted|untracked/i);
      assert.equal((await lstat(tree.path)).isDirectory(), true);
      assert.match(registered, new RegExp('worktree ' + tree.path + '\\n[^\\n]*\\nbranch refs/heads/' + tree.branch + '\\nlocked'));
      assert.ok(branches.includes(tree.branch));
    }
    assert.equal((await lstat(other.path)).isDirectory(), true);
    assert.match(registered, new RegExp('worktree ' + other.path + '\\n[^\\n]*\\nbranch refs/heads/' + other.branch + '\\nlocked'));
  });
}

for (const bindAfterFinish of [false, true]) {
  test('automatic removal also clears the clean native task worktree with a ' + (bindAfterFinish ? 'late' : 'live') + ' binding', async t => {
    const {project, tree, other} = await projectWithNativeTask(t);
    const agent = await project.startOpen('Read the files', { session, requestId:'native-launch' });
    if (!bindAfterFinish) assert.equal((await attach(project, agent)).agentId, agent.id);
    const finished = await project.finish(agent);
    assert.equal(finished.state, 'done', finished.error);
    assert.ok(finished.workspaceRemovedAt);
    if (bindAfterFinish) assert.equal((await attach(project, agent)).agentId, agent.id);
    await assert.rejects(lstat(tree.path), {code:'ENOENT'});
    assert.equal(project.git('branch', '--list', tree.branch), '');
    assert.equal((await lstat(other.path)).isDirectory(), true);
  });
}

for (const nativeReport of [true, false]) {
  test('a retired checkout completes native cleanup through ' + (nativeReport ? 'Claude’s release event' : 'a recovered return'), async t => {
    const {project, tree, other} = await projectWithNativeTask(t);
    const agent = await project.startOpen('Read the files', {session, requestId:'native-launch', returnToChat:true});
    assert.equal((await attach(project, agent)).agentId, agent.id);
    assert.ok((await project.finish(agent)).workspaceRemovedAt);
    assert.equal((await lstat(tree.path)).isDirectory(), true, 'Claude still has to finalize its native copy');
    const receipt = {session, requestId:'native-launch'};
    assert.deepEqual(await project.call('chat-return', {...receipt, action:'claim'}), {claimed:true});
    assert.deepEqual(await project.call('chat-return', {...receipt, action:'submitted', nativeReport}), {recorded:true});
    if (nativeReport) {
      assert.equal((await lstat(tree.path)).isDirectory(), true, 'Claude reports before releasing Git isolation');
      const release = (path, id) => project.call('native-task', {session, action:'release-worktree', path, nativeId:id});
      assert.equal(await release(other.path, otherId), null);
      assert.equal(await release(other.path, nativeId), null);
      assert.deepEqual(await release(tree.path, nativeId), {isReleased:true});
    }
    await assert.rejects(lstat(tree.path), {code:'ENOENT'});
    assert.equal(project.git('branch', '--list', tree.branch), '');
    assert.equal((await lstat(other.path)).isDirectory(), true);
    const binding = await project.call('native-task', {session, action:'lookup', nativeId});
    assert.equal(Boolean(binding.detached), !nativeReport, 'only removal outside Claude’s release detaches the native task');
  });
}
