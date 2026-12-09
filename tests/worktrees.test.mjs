// Direct unit tests for gateway/worktrees.mjs invariants and edge cases.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitEnv } from '../plugins/rh/gateway/git-snapshots.mjs';
import { captureEdits } from '../plugins/rh/gateway/worktree-edits.mjs';
import { unchanged, worktreeCleanAt } from '../plugins/rh/gateway/worktree-tidy.mjs';
import { createWorkspace, startingPoint } from '../plugins/rh/gateway/worktrees.mjs';

const committer = ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid'];
const runGit = (cwd, ...args) =>
  execFileSync('git', [...committer, ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trimEnd();

async function repoFixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rh-worktrees-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const home = join(dir, 'home');
  await mkdir(repo);
  await mkdir(home);
  runGit(repo, 'init', '-q', '-b', 'main');
  const write = async (rel, text, base = repo) => {
    const full = join(base, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, text);
  };
  await write('app.txt', 'base\n');
  runGit(repo, 'add', '-A');
  runGit(repo, 'commit', '-qm', 'Initial');
  return { dir, repo, home, write, git: (...args) => runGit(repo, ...args) };
}

test('startingPoint uses committed HEAD without snapshotting uncommitted checkout edits', async (t) => {
  const { repo, home, write, git } = await repoFixture(t);
  const head = git('rev-parse', 'HEAD');
  await write('app.txt', 'local uncommitted edit\n');
  await write('draft.txt', 'untracked local file\n');

  const origin = await startingPoint(repo);
  assert.equal(origin.head, head);
  const agentId = '11111111-2222-4333-8444-555555555555';
  const space = await createWorkspace(home, agentId, origin);
  assert.equal(space.head, head);
  assert.equal(space.branch, 'rh/agent-11111111');
  assert.equal(await readFile(join(space.worktree, 'app.txt'), 'utf8'), 'base\n');
  assert.equal(runGit(space.worktree, 'symbolic-ref', '--short', 'HEAD'), 'rh/agent-11111111');
});

test('captureEdits inspects read-only without committing uncommitted edits, and detects committed edits', async (t) => {
  const { repo, home, write } = await repoFixture(t);
  const origin = await startingPoint(repo);
  const agentId = '22222222-2222-4333-8444-555555555555';
  const space = await createWorkspace(home, agentId, origin);

  // Uncommitted edit stays uncommitted on disk (never auto-committed).
  await write('app.txt', 'uncommitted edit\n', space.worktree);
  const cap1 = await captureEdits(agentId, 1, space);
  assert.equal(cap1.branch, space.branch);
  assert.equal(cap1.uncommitted, true);
  assert.equal(cap1.commit, space.head);
  assert.deepEqual(cap1.files, ['app.txt']);
  assert.equal(runGit(space.worktree, 'status', '--porcelain'), ' M app.txt');
  assert.equal(runGit(space.worktree, 'rev-parse', 'HEAD'), space.head);

  // When the agent commits its edits cleanly, uncommitted is absent and commit advances.
  runGit(space.worktree, 'add', 'app.txt');
  await write('committed.txt', 'agent committed\n', space.worktree);
  runGit(space.worktree, 'add', 'committed.txt');
  runGit(space.worktree, 'commit', '-qm', 'Agent own commit');
  const agentCommit = runGit(space.worktree, 'rev-parse', 'HEAD');
  const cap2 = await captureEdits(agentId, 2, space, { previous: cap1.commit, turnStart: cap1.commit, priorFingerprints: cap1.fingerprints });
  assert.equal(cap2.commit, agentCommit);
  assert.equal(cap2.uncommitted, undefined);
  assert.deepEqual(cap2.files, ['app.txt', 'committed.txt']);
});

test('untracked nested repos prevent tidy/retire and flag uncommitted work in captureEdits', async (t) => {
  const { repo, home, write } = await repoFixture(t);
  const origin = await startingPoint(repo);
  const agentId = '33333333-2222-4333-8444-555555555555';
  const space = await createWorkspace(home, agentId, origin);

  const nested = join(space.worktree, 'scratch');
  await mkdir(nested);
  runGit(nested, 'init', '-q');
  assert.equal(await unchanged(space), false, 'empty commitless nested repo must not look unchanged');
  await writeFile(join(nested, 'note.txt'), 'uncommitted nested work\n');
  assert.equal(await unchanged(space), false, 'commitless nested repo must not be treated as unchanged');
  assert.equal(await worktreeCleanAt(space, space.head), false, 'commitless nested repo must fail worktreeCleanAt');

  runGit(nested, 'add', 'note.txt');
  runGit(nested, 'commit', '-qm', 'Nested commit');
  await write('app.txt', 'edited by agent\n', space.worktree);
  runGit(space.worktree, 'add', 'app.txt');
  runGit(space.worktree, 'commit', '-qm', 'Outer edit');
  const captured = await captureEdits(agentId, 1, space);
  assert.deepEqual(captured.files, ['app.txt']);
  assert.equal(captured.uncommitted, true);
  assert.equal(captured.uncapturedOnDisk, true);
  assert.equal(await worktreeCleanAt(space, captured.commit), false, 'nested repo must keep worktree from looking clean');
});

test('unchanged compares HEAD against space.head and captureEdits returns worktreeHead', async (t) => {
  const { repo, home } = await repoFixture(t);
  const origin = await startingPoint(repo);
  const agentId = '66666666-2222-4333-8444-555555555555';
  const space = await createWorkspace(home, agentId, origin);

  runGit(space.worktree, 'commit', '--allow-empty', '-qm', 'Zero-net commit');
  const newHead = runGit(space.worktree, 'rev-parse', 'HEAD');
  const captured = await captureEdits(agentId, 1, space);
  assert.equal(captured.worktreeHead, newHead);
  assert.equal(await unchanged({ ...space, worktreeHead: newHead }), false);
  assert.equal(await unchanged({ ...space, worktreeHead: undefined }), false);
});

test('gitEnv forces LC_ALL=C so Git messages stay unlocalized', () => {
  const prev = process.env.LC_ALL;
  process.env.LC_ALL = 'fr_FR.UTF-8';
  try {
    assert.equal(gitEnv().LC_ALL, 'C');
  } finally {
    if (prev === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = prev;
  }
});

test('captureEdits preview includes untracked new files without modifying the worktree index', async (t) => {
  const { repo, home, write } = await repoFixture(t);
  const origin = await startingPoint(repo);
  const agentId = '77777777-2222-4333-8444-555555555555';
  const space = await createWorkspace(home, agentId, origin);

  await write('app.txt', 'tracked edit\n', space.worktree);
  await write('dir/new.txt', 'brand new file\n', space.worktree);

  const indexPath = join(runGit(space.worktree, 'rev-parse', '--absolute-git-dir'), 'index');
  const beforeIndex = await lstat(indexPath);

  const cap = await captureEdits(agentId, 1, space);
  const afterIndex = await lstat(indexPath);

  assert.equal(cap.uncommitted, true);
  assert.deepEqual(cap.files, ['app.txt', 'dir/new.txt']);
  assert.match(cap.preview, /^diff --git a\/app\.txt b\/app\.txt/m);
  assert.match(cap.preview, /^\+tracked edit$/m);
  assert.match(cap.preview, /^diff --git a\/dir\/new\.txt b\/dir\/new\.txt/m);
  assert.match(cap.preview, /^--- \/dev\/null$/m);
  assert.match(cap.preview, /^\+\+\+ b\/dir\/new\.txt$/m);
  assert.match(cap.preview, /^\+brand new file$/m);

  assert.equal(runGit(space.worktree, 'status', '--porcelain', '--untracked-files=all'), ' M app.txt\n?? dir/new.txt');
  assert.equal(afterIndex.ino, beforeIndex.ino, 'preview must not replace the real worktree index');
  assert.equal(afterIndex.mtimeMs, beforeIndex.mtimeMs, 'preview must not rewrite the real worktree index');
  assert.equal(await readFile(join(space.worktree, 'dir/new.txt'), 'utf8'), 'brand new file\n');
});

test('captureEdits preview handles untracked-only, staged, binary, and oversized untracked files', async (t) => {
  const { repo, home, write } = await repoFixture(t);
  const origin = await startingPoint(repo);

  // Untracked-only text file
  const soloId = '88888888-2222-4333-8444-555555555555';
  const soloSpace = await createWorkspace(home, soloId, origin);
  await write('solo.txt', 'only untracked\n', soloSpace.worktree);
  const solo = await captureEdits(soloId, 1, soloSpace);
  assert.equal(solo.uncommitted, true);
  assert.deepEqual(solo.files, ['solo.txt']);
  assert.match(solo.preview, /^diff --git a\/solo\.txt b\/solo\.txt/m);
  assert.match(solo.preview, /^\+only untracked$/m);

  // Staged new file (not duplicated) + untracked binary (omitted without erasing text) + large untracked file (capped)
  await write('staged.txt', 'staged content\n', soloSpace.worktree);
  runGit(soloSpace.worktree, 'add', 'staged.txt');
  await writeFile(join(soloSpace.worktree, 'blob.bin'), Buffer.from([0, 1, 2, 3, 255]));
  await write('z-large.txt', 'line\n'.repeat(500), soloSpace.worktree);

  const mixed = await captureEdits(soloId, 2, soloSpace);
  assert.equal(mixed.uncommitted, true);
  assert.equal((mixed.preview.match(/^diff --git a\/staged\.txt b\/staged\.txt/gm) || []).length, 1);
  assert.match(mixed.preview, /^diff --git a\/solo\.txt b\/solo\.txt/m);
  assert.doesNotMatch(mixed.preview, /^Binary files /m);
  assert.match(mixed.preview, /^diff --git a\/z-large\.txt b\/z-large\.txt/m);
  assert.ok(Buffer.byteLength(mixed.preview) <= 1500, 'preview must respect the 1500-byte size limit');
  assert.doesNotMatch(mixed.preview, /\uFFFD/);

  // Binary-only untracked file produces an empty preview, matching committed binary files
  const binId = '99999999-2222-4333-8444-555555555555';
  const binSpace = await createWorkspace(home, binId, origin);
  await writeFile(join(binSpace.worktree, 'only.bin'), Buffer.from([0, 1, 2, 3, 255]));
  const binCap = await captureEdits(binId, 1, binSpace);
  assert.equal(binCap.uncommitted, true);
  assert.deepEqual(binCap.files, ['only.bin']);
  assert.equal(binCap.preview, '');
});
