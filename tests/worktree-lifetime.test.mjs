// Who removes a worktree and when. A worktree whose agent
// changed nothing goes when the agent finishes. At the start of a conversation the mod
// removes what it created and no agent owns. Nothing with unlanded work is ever removed
// for it, however old. These drive the gateway command with real Git repositories that
// each test creates in its own temporary directory.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { lstat, readdir, readFile, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gatewayProject } from './support/gateway-project.mjs';

const nothingLeft = { registered: [], refs: [], branches: [], worktrees: [] };
const missing = (path) => assert.rejects(lstat(path), { code: 'ENOENT' });
const settled = (project, agent) => project.call('status', { agentId: agent.id, waitMs: 8000 });
const branchOf = (id) => 'rh/agent-' + id.slice(0, 8);
const worktreeOf = (project, id) => join(project.store, 'worktrees', id);
let sweep = 0;
const reconcile = project => project.call('list', { session: 'cleanup-' + ++sweep });
const prompts = async (project) => (await project.events()).filter((event) => event.method === 'turn/start').map((event) => event.params.input[0].text);
// Where the mod notes, inside the repository, which store made an agent's worktree.
const records = (project) => readdir(join(project.root, '.git/rh/agents')).then((names) => names.sort(), () => []);

async function killRunner(project, agent) {
  const owner = project.database().prepare('SELECT pid FROM run_owners WHERE root=? AND batch=?')
    .get(await realpath(project.root), agent.run);
  assert.ok(owner?.pid > 1 && owner.pid !== process.pid, 'the turn has a runner process');
  process.kill(owner.pid, 'SIGKILL');
  for (let i = 0; i < 100; i++) {
    try { process.kill(owner.pid, 0); } catch { return; }
    await new Promise((next) => setTimeout(next, 20));
  }
}
// Lose every record of an agent, as a deleted or damaged store would.
function forget(project, id) {
  const db = project.database();
  db.prepare('DELETE FROM turn_evidence WHERE turn_id IN (SELECT id FROM turns WHERE agent=?)').run(id);
  db.prepare('DELETE FROM run_owners WHERE batch IN (SELECT batch FROM turns WHERE agent=?)').run(id);
  for (const table of ['turns', 'agent_worktrees']) db.prepare('DELETE FROM ' + table + ' WHERE agent=?').run(id);
  db.prepare('DELETE FROM agents WHERE id=?').run(id);
  db.close();
}
// Make an agent and everything it left look years old.
async function age(project, id) {
  const db = project.database();
  db.prepare('UPDATE turns SET created=1,started=1,ended=CASE WHEN ended IS NULL THEN NULL ELSE 2 END,heartbeat=2 WHERE agent=?').run(id);
  db.prepare('UPDATE run_owners SET created=1 WHERE batch IN (SELECT batch FROM turns WHERE agent=?)').run(id);
  db.close();
  const old = new Date('2001-01-01T00:00:00Z'), tree = worktreeOf(project, id);
  for (const name of await readdir(tree)) if (name !== '.git') await utimes(join(tree, name), old, old);
  await utimes(tree, old, old);
}
const editor = async (project) => {
  const agent = await project.start('fixture:partial fixture:commit');
  assert.equal(agent.state, 'done', agent.error);
  assert.deepEqual(agent.work.files, ['partial.txt']);
  return agent;
};
const owns = (left, id) => assert.deepEqual([left.registered.includes(id), left.worktrees.includes(id)], [true, true], 'the worktree is still there');

test('an agent that changed nothing leaves no worktree when it finishes, and a follow-up gets a new one, prepared again', async (t) => {
  const project = await gatewayProject(t);
  await project.write('.gitignore', '.env\n');
  await project.write('.worktreeinclude', '.env\n');
  await project.write('.env', 'KEY=value\n');
  project.commit('Project files');

  const agent = await project.start('Inspect the files.');
  assert.equal(agent.state, 'done', agent.error);
  assert.deepEqual(await project.leftovers(), nothingLeft);
  assert.deepEqual(await records(project), []);
  await missing(worktreeOf(project, agent.id));
  assert.equal(agent.work.application, 'no changes');
  assert.equal(agent.work.worktreeBranch, undefined, 'a turn without edits removes its branch');
  assert.equal(agent.work.workspaceRemoved, true);
  assert.equal(agent.work.worktree, 'This agent changed nothing, so its worktree was removed. A follow-up gets a new worktree from HEAD.');
  assert.equal(agent.work.worktreePath, undefined);

  // The developer commits new work. The follow-up starts from committed HEAD, in the same session.
  await project.write('later.md', 'Written after the first turn\n');
  project.commit('Later');
  const next = await project.followUp(agent, 'fixture:partial fixture:commit');
  assert.equal(next.state, 'done', next.error);
  assert.deepEqual(next.work.files, ['partial.txt']);
  assert.equal(next.work.worktreePath, worktreeOf(project, agent.id));
  assert.equal(await project.read('later.md', next.work.worktreePath), 'Written after the first turn\n');
  assert.equal(await project.read('.env', next.work.worktreePath), 'KEY=value\n', 'the new worktree was prepared again');
  const sent = await prompts(project);
  assert.equal(sent.length, 2);
  // Each new worktree is prepared, and its agent is told what a linked worktree shares.
  for (const prompt of sent) {
    assert.match(prompt, /This worktree was prepared before your assignment:\n- Copied 1 git-ignored file matched by \.worktreeinclude\./);
    assert.match(prompt, /\n\nYou are working in a linked Git worktree on your own branch of the developer’s repository\. The files in it are yours to change\. Stashes, branches, tags and Git configuration are shared with the developer’s repository, so a stash you make or drop, or another branch you move or delete, is the developer’s too\.\n\n/);
  }
  assert.equal((await project.events()).filter((event) => event.method === 'thread/resume').length, 1);
  owns(await project.leftovers(), agent.id);

  // A later turn that adds nothing does not remove a worktree that holds edits.
  const again = await project.followUp(agent, 'Report the edits.');
  assert.equal(again.state, 'done', again.error);
  assert.equal((await prompts(project))[2], 'Report the edits.', 'a later turn in the same worktree is not told again');
  owns(await project.leftovers(), agent.id);
  project.git('merge', '-q', '--no-edit', again.work.worktreeBranch);
  await reconcile(project);
  assert.deepEqual(await project.leftovers(), nothingLeft);
  assert.equal(await project.read('partial.txt'), 'Work so far\n');

  // An agent in the project folder has no worktree and is told nothing about one.
  const inPlace = await project.start('Review the project.', { route: { harness: 'Codex', model: 'test', workspace: 'project' } });
  assert.equal(inPlace.state, 'done', inPlace.error);
  assert.equal((await prompts(project))[3], 'Review the project.');
});

test('a turn that failed or was stopped without edits leaves no worktree, and one with edits keeps it', async (t) => {
  const project = await gatewayProject(t);
  const failed = await project.start('fixture:fail');
  assert.equal(failed.state, 'failed');
  assert.deepEqual(await project.leftovers(), nothingLeft);

  const held = await project.startHeld('Inspect the files.');
  await project.call('stop', { agentId: held.id });
  assert.equal((await settled(project, held)).state, 'stopped');
  assert.deepEqual(await project.leftovers(), nothingLeft);
  // It can still be continued.
  const next = await project.followUp(held, 'fixture:revise');
  assert.equal(next.state, 'done', next.error);
  assert.deepEqual(next.work.files, ['revision.txt']);

  const partial = await project.start('fixture:partial fixture:fail');
  assert.equal(partial.state, 'failed');
  assert.equal(partial.work.incomplete, true);
  const left = await project.leftovers();
  owns(left, partial.id);
  assert.ok(left.branches.includes(branchOf(partial.id)));
});

test('unlanded work is never removed: not for its age, not when its runner died, not when the turn was incomplete', async (t) => {
  const project = await gatewayProject(t);
  // A finished agent whose edits were never landed.
  const finished = await editor(project);
  // A stopped turn that left an incomplete revision.
  const held = await project.startHeld('fixture:partial');
  await project.call('stop', { agentId: held.id });
  const stopped = await settled(project, held);
  assert.equal(stopped.work.incomplete, true);
  // A failed turn with edits.
  const failed = await project.start('fixture:partial fixture:fail');
  assert.equal(failed.work.incomplete, true);
  // An agent whose runner was killed mid-turn, with edits in its worktree that nothing has recorded yet.
  const dying = await project.startHeld('fixture:partial');
  await killRunner(project, dying);
  // An agent whose runner was killed mid-turn before it edited anything. Its harness may still be running.
  const quiet = await project.startHeld('Inspect the files.');
  await killRunner(project, quiet);

  const ids = [finished.id, held.id, failed.id, dying.id, quiet.id];
  for (const id of ids) await age(project, id);
  const before = await project.leftovers();
  for (const id of ids) owns(before, id);

  // A call in a new conversation runs reconciliation. A later call in that conversation leaves it alone.
  await reconcile(project);
  await project.call('list', { session: 'a-new-conversation' });
  await project.call('list', { session: 'a-new-conversation' });
  await reconcile(project);
  const after = await project.leftovers();
  for (const id of ids) owns(after, id);
  for (const id of [finished.id, held.id, failed.id])
    assert.ok(after.branches.includes(branchOf(id)));
  for (const id of [finished.id, held.id, failed.id, dying.id])
    assert.equal(await readFile(join(worktreeOf(project, id), 'partial.txt'), 'utf8'), 'Work so far\n');

  // The interrupted turn's edits were recorded by the calls above, and all of it still merges cleanly.
  const interrupted = await settled(project, dying);
  assert.deepEqual([interrupted.state, interrupted.work.incomplete, interrupted.work.files], ['unknown', true, ['partial.txt']]);
  assert.equal((await settled(project, quiet)).state, 'unknown');
  owns(await project.leftovers(), quiet.id);
  project.git('merge', '-q', '--no-edit', finished.work.worktreeBranch);
  await reconcile(project);
  assert.equal(await project.read('partial.txt'), 'Work so far\n');
});

test('reconciling removes an unowned worktree that holds no edits, with its registration', async (t) => {
  const project = await gatewayProject(t);
  const quiet = await project.startHeld('Inspect the files.');
  await killRunner(project, quiet);
  owns(await project.leftovers(), quiet.id);
  // While the agent's record exists, its worktree is its own.
  await reconcile(project);
  forget(project, quiet.id);
  await reconcile(project);
  assert.deepEqual(await project.leftovers(), nothingLeft);
  assert.deepEqual(await records(project), []);
});

test('reconciling keeps an unowned worktree that holds edits, and everything recorded for it', async (t) => {
  const project = await gatewayProject(t);
  const agent = await editor(project);
  const before = await project.leftovers();
  await age(project, agent.id);
  forget(project, agent.id);
  await reconcile(project);
  assert.deepEqual(await project.leftovers(), before);
  assert.equal(await readFile(join(worktreeOf(project, agent.id), 'partial.txt'), 'utf8'), 'Work so far\n');
  assert.deepEqual(await records(project), [agent.id + '.json']);

  // The same holds when the edits were never recorded: the worktree itself is the evidence.
  const dying = await project.startHeld('fixture:partial');
  await killRunner(project, dying);
  forget(project, dying.id);
  await reconcile(project);
  owns(await project.leftovers(), dying.id);
});

test('reconciling keeps the branch of an agent that has no record while its work is not merged, and removes it once merged', async (t) => {
  const project = await gatewayProject(t);
  const unmerged = await editor(project);
  const tip = project.git('rev-parse', branchOf(unmerged.id));
  forget(project, unmerged.id);
  await rm(worktreeOf(project, unmerged.id), { recursive: true });
  await age(project, unmerged.id).catch(() => {});

  // The unmerged branch is the only place that work exists. It stays, with the note that says whose it is.
  await reconcile(project);
  assert.deepEqual((await project.leftovers()).registered, []);
  assert.deepEqual((await project.leftovers()).branches, [branchOf(unmerged.id)]);
  assert.equal(project.git('rev-parse', branchOf(unmerged.id)), tip);
  assert.equal(project.git('show', branchOf(unmerged.id) + ':partial.txt'), 'Work so far');
  assert.deepEqual(await records(project), [unmerged.id + '.json']);
  // A later conversation leaves the unmerged branch intact.
  await reconcile(project);
  assert.equal(project.git('rev-parse', branchOf(unmerged.id)), tip);

  // The developer merges the branch. The work is in their history, and the branch and note go.
  project.git('merge', '-q', '--no-ff', '-m', 'Take the agent’s edit', branchOf(unmerged.id));
  await reconcile(project);
  assert.deepEqual(await project.leftovers(), nothingLeft);
  assert.deepEqual(await records(project), []);
  assert.equal(await project.read('partial.txt'), 'Work so far\n');
});

test('reconciling removes the merged branch of an agent that has no record and no worktree, and keeps a branch the developer moved or checked out', async (t) => {
  const project = await gatewayProject(t);
  const gone = await editor(project), moved = await editor(project), checkedOut = await editor(project);
  // The developer has taken the first agent's branch into their own.
  project.git('merge', '-q', '-m', 'Take the branch', branchOf(gone.id));
  // The developer commits on one branch and checks another out.
  const committed = execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.invalid', 'commit-tree', 'HEAD^{tree}', '-p', branchOf(moved.id), '-m', 'Mine'],
    { cwd: project.root, env: project.env, encoding: 'utf8' }).trim();
  project.git('update-ref', 'refs/heads/' + branchOf(moved.id), committed);
  for (const agent of [gone, moved, checkedOut]) {
    forget(project, agent.id);
    await rm(worktreeOf(project, agent.id), { recursive: true });
  }
  project.git('worktree', 'prune');
  project.git('worktree', 'add', '-q', join(project.dir, 'elsewhere'), branchOf(checkedOut.id));
  await reconcile(project);
  const left = await project.leftovers();
  assert.deepEqual(left.registered, ['elsewhere']);
  assert.deepEqual(left.branches, [branchOf(moved.id), branchOf(checkedOut.id)].sort());
  assert.equal(project.git('rev-parse', branchOf(moved.id)), committed);
  assert.deepEqual(await records(project), [moved.id + '.json', checkedOut.id + '.json'].sort());
});

test('reconciling leaves alone what another store made and what nothing identifies', async (t) => {
  const project = await gatewayProject(t);
  // A second Claude profile works in the same repository with its own store.
  const other = { CLAUDE_CONFIG_DIR: join(project.dir, 'other-claude'), RH_MOD_HOME: join(project.dir, 'other-rh-mod') };
  const [theirs] = await project.call('start', { message: 'fixture:partial fixture:commit', route: { harness: 'Codex', model: 'test', workspace: 'worktree' }, waitMs: 8000 }, other);
  assert.equal(theirs.state, 'done', theirs.error);
  const theirTree = join(other.RH_MOD_HOME, 'worktrees', theirs.id);
  // A branch in the mod's namespace that no record explains.
  const head = project.git('rev-parse', 'HEAD');
  project.git('update-ref', 'refs/heads/rh/agent-deadbeef', head);
  const before = project.git('for-each-ref', '--format=%(refname) %(objectname)');
  const registered = project.git('worktree', 'list', '--porcelain');

  await reconcile(project);
  await project.call('list', { session: 'first-conversation' });
  assert.equal(project.git('for-each-ref', '--format=%(refname) %(objectname)'), before);
  assert.equal(project.git('worktree', 'list', '--porcelain'), registered);
  assert.equal(await readFile(join(theirTree, 'partial.txt'), 'utf8'), 'Work so far\n');
  // Even with its worktree folder gone, the other store's work is not this store's to remove.
  await rm(theirTree, { recursive: true });
  await reconcile(project);
  assert.equal(project.git('for-each-ref', '--format=%(refname) %(objectname)'), before);
  // The other store's branch still merges cleanly.
  project.git('merge', '-q', '--no-edit', theirs.work.worktreeBranch);
  assert.equal(await project.read('partial.txt'), 'Work so far\n');
});

test('a new conversation reconciles once, and later calls in it do not', async (t) => {
  const project = await gatewayProject(t);
  const orphan = async () => {
    const quiet = await project.startHeld('Inspect the files.');
    await killRunner(project, quiet);
    forget(project, quiet.id);
    return quiet.id;
  };
  const first = await orphan();
  await project.call('list', { session: 'conversation-one' });
  await missing(worktreeOf(project, first));
  assert.deepEqual(await project.leftovers(), nothingLeft);

  const second = await orphan();
  await project.call('list', { session: 'conversation-one' });
  owns(await project.leftovers(), second);
  await project.call('list', { session: 'conversation-two' });
  assert.deepEqual(await project.leftovers(), nothingLeft);
});

// An agent on record as finished, with nothing recorded as edited, whose worktree is still
// there: what is left when a turn ends while something could still read the agent's revisions.
async function finishedWithWorktree(project) {
  const dying = await project.startHeld('Inspect the files.');
  await killRunner(project, dying);
  const db = project.database();
  db.prepare("UPDATE turns SET state='failed',ended=2 WHERE agent=?").run(dying.id);
  db.prepare("UPDATE agent_worktrees SET space=json_set(space,'$.examined',(SELECT max(id) FROM turns WHERE agent=?)) WHERE agent=?").run(dying.id, dying.id);
  db.prepare('DELETE FROM run_owners').run();
  db.close();
  return dying;
}

test('a finished agent with nothing recorded keeps its worktree when the worktree itself holds a change', async (t) => {
  const project = await gatewayProject(t);
  await project.write('app.js', 'run();\n');
  project.commit('Project files');
  // Each worktree was changed after its turn was looked at: a new file, an edit, a deletion, a commit.
  const changes = [
    (tree) => writeFile(join(tree, 'late.txt'), 'Written after the turn was recorded\n'),
    (tree) => writeFile(join(tree, 'app.js'), 'run(2);\n'),
    (tree) => rm(join(tree, 'app.js')),
    async (tree) => {
      await writeFile(join(tree, 'committed.txt'), 'Committed inside the worktree\n');
      const git = (...args) => execFileSync('git', ['-c', 'user.name=Agent', '-c', 'user.email=agent@example.invalid', ...args], { cwd: tree, env: project.env });
      git('add', 'committed.txt');
      git('commit', '-qm', 'A commit of the agent’s own');
    },
  ];
  const agents = [];
  for (const change of changes) {
    const agent = await finishedWithWorktree(project);
    await change(worktreeOf(project, agent.id));
    await age(project, agent.id);
    agents.push(agent);
  }
  await reconcile(project);
  const left = await project.leftovers();
  for (const agent of agents) owns(left, agent.id);
  assert.equal(await readFile(join(worktreeOf(project, agents[0].id), 'late.txt'), 'utf8'), 'Written after the turn was recorded\n');
  assert.equal(await readFile(join(worktreeOf(project, agents[3].id), 'committed.txt'), 'utf8'), 'Committed inside the worktree\n');
});

test('a finished agent without edits whose worktree was still there is removed by the next reconcile', async (t) => {
  const project = await gatewayProject(t);
  const dying = await finishedWithWorktree(project);
  owns(await project.leftovers(), dying.id);
  await reconcile(project);
  assert.deepEqual(await records(project), []);
  assert.deepEqual(await project.leftovers(), nothingLeft);
  assert.equal((await project.call('status', { agentId: dying.id })).state, 'failed');
});

// A process holds a worktree's lock while it runs Git there. The lock is a row naming the process.
test('what a live process is working on is left alone, and a lock whose holder is gone is not in the way', async (t) => {
  const project = await gatewayProject(t);
  const agent = await editor(project);
  const quiet = await project.startHeld('Inspect the files.');
  await killRunner(project, quiet);
  forget(project, quiet.id);
  const sleeper = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  t.after(() => sleeper.kill('SIGKILL'));
  await new Promise((started) => sleeper.once('spawn', started));
  const lock = (name, pid, taken) => {
    const db = project.database();
    db.prepare('INSERT OR REPLACE INTO store_locks(name,pid,taken) VALUES(?,?,?)').run(name, pid, taken);
    db.close();
  };
  const locked = () => {
    const db = project.database();
    const names = db.prepare('SELECT name FROM store_locks ORDER BY name').all().map((row) => row.name);
    db.close();
    return names;
  };

  // Held by a process that is alive and took it after it started. Long ago makes no difference.
  const whenStarted = Date.now() + 1000;
  lock('worktree:' + agent.id, sleeper.pid, whenStarted);
  lock('worktree:' + quiet.id, sleeper.pid, whenStarted);
  await assert.rejects(project.call('followup', { agentId: agent.id, message: 'fixture:revise', waitMs: 8000 }), /worktree is in use by another request\. Send the follow-up again\./);
  await reconcile(project);
  owns(await project.leftovers(), quiet.id);
  assert.deepEqual(locked(), ['worktree:' + quiet.id, 'worktree:' + agent.id].sort());

  // The holder dies. Its locks are cleared by whoever next needs them.
  sleeper.kill('SIGKILL');
  await new Promise((gone) => sleeper.once('exit', gone));
  await reconcile(project);
  await missing(worktreeOf(project, quiet.id));
  const next = await project.followUp(agent, 'fixture:revise');
  assert.equal(next.state, 'done', next.error);
  assert.deepEqual(locked(), []);

  // A process number that now belongs to a process started after the lock was taken is not the holder.
  const other = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  await new Promise((started) => other.once('spawn', started));
  lock('worktree:' + agent.id, other.pid, Date.now() - 3600 * 1000);
  const discarded = await project.call('discard', { agentId: agent.id });
  assert.equal(discarded.removed, true);
  assert.deepEqual(locked(), []);
});

test('a worktree agent that renames its starting subfolder finishes done with its edits recorded and can take a follow-up', async (t) => {
  const project = await gatewayProject(t);
  await project.write('sub/file.txt', 'before\n');
  project.commit('Add subfolder');
  const sub = join(project.root, 'sub');

  const open = await project.startOpen('Rename subfolder', {
    directory: sub,
    route: { harness: 'Codex', model: 'test', workspace: 'worktree' },
  });
  await rename(join(open.tree, 'sub'), join(open.tree, 'renamed'));
  await writeFile(join(open.tree, 'renamed', 'file.txt'), 'after\n');

  const done = await project.finish(open);
  assert.equal(done.state, 'done', done.error);
  assert.equal(done.error, null);
  assert.ok(done.work.files.includes('renamed/file.txt'), JSON.stringify(done.work));
  assert.ok(done.work.files.includes('sub/file.txt'), JSON.stringify(done.work));
  owns(await project.leftovers(), open.id);

  const next = await project.followUp(open, 'Continue after rename');
  assert.equal(next.state, 'done', next.error);
  const resumes = (await project.events()).filter((e) => e.method === 'thread/resume');
  assert.equal(resumes.length, 1);
  assert.equal(resumes[0].params.cwd, open.tree);
});

test('a worktree agent whose folder is not committed starts at the worktree top and says so', async (t) => {
  const project = await gatewayProject(t);
  await project.write('fresh/notes.txt', 'not committed\n');
  const open = await project.startOpen('Work in the new folder', {
    directory: join(project.root, 'fresh'),
    route: { harness: 'Codex', model: 'test', workspace: 'worktree' },
  });
  await writeFile(join(open.tree, 'made.txt'), 'edit\n');
  const done = await project.finish(open);
  assert.equal(done.state, 'done', done.error);
  const starts = (await project.events()).filter((e) => e.method === 'thread/start');
  assert.equal(starts.at(-1).params.cwd, open.tree);
  assert.match((await prompts(project)).at(-1), /The folder fresh is not in this worktree/);
  assert.equal(done.work.startedAtWorktreeRoot, 'fresh', JSON.stringify(done.work));
});
