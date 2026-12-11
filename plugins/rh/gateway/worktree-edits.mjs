import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  checkGit,
  git,
  gitEnv,
  gitFields,
  gitOptions,
  rawDiff,
} from './git-snapshots.mjs';
import { utf8Prefix } from './text-preview.mjs';
import { activeLinkedDirectories, changedIncludedFiles, verifyWorkspace } from './worktrees.mjs';
import { commitsAhead } from './worktree-tidy.mjs';

export function revisionRetired(space, turn) {
  return Boolean(space.removed) || turn < (space.firstTurn ?? 0);
}

const isLinked = (path, leaveOut) => leaveOut.some((dir) => path === dir || path.startsWith(dir + '/'));
const isNested = (path, nested) => nested.some((dir) => path === dir || path === dir + '/' || path.startsWith(dir + '/'));

async function listNestedUntrackedRepos(worktree, leaveOut) {
  const nested = [];
  const args = ['ls-files', '--others', '--exclude-standard', '-z'];
  checkGit(await gitFields(worktree, args, gitEnv(), (path) => {
    if (!path.endsWith('/')) return;
    const dir = path.slice(0, -1);
    if (!isLinked(dir, leaveOut)) nested.push(dir);
  }), args);
  return nested;
}

async function hasInProgressGitOp(worktree) {
  if (await git(worktree, ['ls-files', '--unmerged'])) return true;
  for (const ref of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_HEAD']) {
    if (await git(worktree, ['rev-parse', '--verify', '--quiet', ref]).catch(() => '')) return true;
  }
  return false;
}

async function fingerprintPath(worktree, path, status) {
  const full = join(worktree, path);
  const st = await lstat(full).catch(() => null);
  if (!st) return status + ':missing';
  if (st.isSymbolicLink()) return status + ':link:' + st.size + ':' + st.mtimeMs;
  if (!st.isFile()) return status + ':dir:' + st.mtimeMs;
  if (st.size <= 512 * 1024) {
    const content = await readFile(full).catch(() => null);
    if (content) return status + ':sha:' + createHash('sha256').update(content).digest('hex');
  }
  return status + ':stat:' + st.size + ':' + st.mtimeMs;
}

async function inspectWorkingTree(space, leaveOut, nested) {
  const worktree = space.worktree;
  const out = await git(worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  const dirtyPaths = new Set();
  const deletedPaths = new Set();
  const untrackedPaths = new Set();
  const pathStatuses = new Map();
  if (out) {
    const entries = out.split('\0');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const status = entry.slice(0, 2);
      const path = entry.slice(3);
      if (status[0] === 'R' || status[0] === 'C') i++;
      if (isLinked(path, leaveOut)) continue;
      if (isNested(path, nested)) continue;
      dirtyPaths.add(path);
      pathStatuses.set(path, (pathStatuses.get(path) || '') + status);
      if (status === '??') untrackedPaths.add(path);
      if (status[0] === 'D' || status[1] === 'D') deletedPaths.add(path);
    }
  }
  const inProgress = await hasInProgressGitOp(worktree);
  const fingerprints = {};
  for (const [path, status] of pathStatuses) {
    fingerprints[path] = await fingerprintPath(worktree, path, status);
  }
  const inc = await changedIncludedFiles(space);
  const ignoredFiles = [];
  for (const path of [...inc.modified, ...inc.deleted]) {
    if (isLinked(path, leaveOut) || isNested(path, nested)) continue;
    dirtyPaths.add(path);
    ignoredFiles.push(path);
    if (!(path in fingerprints)) fingerprints[path] = inc.fingerprints[path];
  }
  for (const path of inc.deleted) {
    if (isLinked(path, leaveOut) || isNested(path, nested)) continue;
    deletedPaths.add(path);
  }
  ignoredFiles.sort();
  const uncommitted = dirtyPaths.size > 0 || nested.length > 0 || inProgress;
  return {
    uncommitted,
    dirtyPaths: [...dirtyPaths].sort(),
    deletedPaths: [...deletedPaths].sort(),
    untrackedPaths: [...untrackedPaths].sort(),
    ignoredFiles,
    nested,
    inProgress,
    fingerprints,
  };
}

// Inspect a worktree read-only when a turn ends, matching Claude Code's native worktree subagents.
// Never mutates Git (no `git add`, no `git commit`): uncommitted edits stay on disk in the worktree,
// committed edits stay on the branch/HEAD, and `hasChanges` is native's rule: dirty || HEAD !== base.
export async function captureEdits(
  agentId,
  turn,
  space,
  {
    incomplete = false,
    previous,
    turnStart,
    priorTurn,
    priorProducingTurn,
    priorIncomplete = false,
    priorCaptureFailed = false,
    priorFingerprints,
    hasPriorEvidence = true,
  } = {},
) {
  await verifyWorkspace(space);
  const worktreeHead = await git(space.worktree, ['rev-parse', 'HEAD']);
  const currentRef = await git(space.worktree, ['symbolic-ref', '--quiet', 'HEAD']).catch(() => '');
  const currentBranch = currentRef.startsWith('refs/heads/') ? currentRef.slice('refs/heads/'.length) : '';
  const leaveOut = await activeLinkedDirectories(space);
  const nested = await listNestedUntrackedRepos(space.worktree, leaveOut);
  const wt = await inspectWorkingTree(space, leaveOut, nested);

  // The assigned folder was not in the commit the worktree started from, so the agent began at the worktree's top.
  const folder = space.cwd && space.cwd !== space.worktree ? relative(space.worktree, space.cwd) : '';
  const missingFolder = folder && !(await git(space.worktree, ['ls-tree', '--name-only', space.head, '--', folder]).catch(() => ''))
    ? folder : '';
  const ahead = await commitsAhead(space.repo, space.head, worktreeHead);
  const hasCommits = ahead > 0;
  const detached = Boolean(hasCommits && !currentBranch);
  const hasChanges = hasCommits || wt.uncommitted;

  const sameFingerprints = Boolean(
    priorFingerprints &&
    Object.keys(priorFingerprints).length === Object.keys(wt.fingerprints).length &&
    Object.entries(wt.fingerprints).every(([p, fp]) => priorFingerprints[p] === fp),
  );
  const sameAsPrior = Boolean(
    hasPriorEvidence &&
    previous &&
    (priorProducingTurn || priorTurn) &&
    worktreeHead === previous &&
    sameFingerprints,
  );

  if (incomplete && (!hasChanges || sameAsPrior)) return null;

  const committedRows = hasCommits ? await rawDiff(space.repo, space.head, worktreeHead, false) : [];
  const committedFiles = committedRows.map((row) => row.source);
  const committedDeleted = committedRows.filter((row) => row.status === 'D').map((row) => row.source);
  const allFiles = [...new Set([...committedFiles, ...wt.dirtyPaths])].sort();
  const deletedFiles = [...new Set([...committedDeleted, ...wt.deletedPaths])].sort();

  let turnFileCount;
  if (sameAsPrior && !priorCaptureFailed) {
    turnFileCount = 0;
  } else if (hasPriorEvidence && !priorCaptureFailed) {
    const turnCommitted = turnStart && hasCommits
      ? (turnStart === space.head
          ? committedFiles
          : ((await commitsAhead(space.repo, turnStart, worktreeHead)) > 0
              ? (await rawDiff(space.repo, turnStart, worktreeHead, false)).map((r) => r.source)
              : []))
      : [];
    const turnDirty = priorFingerprints
      ? Object.entries(wt.fingerprints).filter(([p, fp]) => priorFingerprints[p] !== fp).map(([p]) => p)
      : wt.dirtyPaths;
    const removedDirty = priorFingerprints
      ? Object.keys(priorFingerprints).filter((p) => !(p in wt.fingerprints))
      : [];
    turnFileCount = new Set([...turnCommitted, ...turnDirty, ...removedDirty]).size;
  }

  const producingTurn = sameAsPrior
    ? (priorProducingTurn || priorTurn)
    : (hasChanges ? turn : undefined);
  const isIncomplete = incomplete || Boolean(sameAsPrior && priorIncomplete);

  let preview = '';
  if (allFiles.length) {
    preview = wt.uncommitted
      ? await diffPreview(space.worktree, space.head, undefined, wt.untrackedPaths)
      : (hasCommits ? await diffPreview(space.repo, space.head, worktreeHead) : '');
  }

  return {
    workspace: space.worktree,
    base: space.head,
    commit: worktreeHead,
    commitsAhead: ahead,
    ...(currentBranch ? { branch: currentBranch } : {}),
    ...(detached ? { detached: true } : {}),
    ...(wt.uncommitted ? { uncommitted: true } : {}),
    ...(hasCommits && wt.uncommitted ? { uncapturedOnDisk: true } : {}),
    ...(missingFolder ? { startedAtWorktreeRoot: missingFolder } : {}),
    ...(wt.nested.length ? { nestedRepos: wt.nested.slice(0, 10) } : {}),
    ...(wt.inProgress ? { inProgressGitOp: true } : {}),
    fingerprints: wt.fingerprints,
    worktreeHead,
    ...(isIncomplete ? { incomplete: true } : {}),
    ...(turnFileCount !== undefined ? { turnFileCount } : {}),
    ...(producingTurn !== undefined ? { producingTurn } : {}),
    fileCount: allFiles.length,
    files: allFiles.slice(0, 30),
    ...(deletedFiles.length ? { deletedFiles: deletedFiles.slice(0, 30) } : {}),
    ...(wt.ignoredFiles.length ? { ignoredFiles: wt.ignoredFiles.slice(0, 30) } : {}),
    preview,
  };
}

const PREVIEW_LIMIT = 1500;
const DIFF_OPTIONS = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
  '--src-prefix=a/', '--dst-prefix=b/'];

async function readDiffChunk(cwd, args, maxBytes) {
  if (maxBytes <= 0) return { text: '', bytes: 0, truncated: false };
  const readLimit = Math.max(maxBytes, PREVIEW_LIMIT);
  const child = spawn('git', [...gitOptions, ...args], { cwd, env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
  child.once('error', () => {});
  let raw = Buffer.alloc(0);
  try {
    for await (const chunk of child.stdout) {
      raw = Buffer.concat([raw, chunk]);
      if (raw.length > readLimit) break;
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
  if (/^Binary files /m.test(utf8Prefix(raw, readLimit).text)) {
    return { text: '', bytes: 0, truncated: false };
  }
  const clipped = utf8Prefix(raw, maxBytes);
  return { text: clipped.text, bytes: clipped.bytes, truncated: raw.length > maxBytes };
}

async function diffPreview(cwd, base, tip, untrackedPaths = []) {
  const tracked = await readDiffChunk(
    cwd,
    [...DIFF_OPTIONS, base, ...(tip ? [tip] : []), '--'],
    PREVIEW_LIMIT,
  );
  if (!untrackedPaths.length || tracked.truncated) return tracked.text;

  let preview = tracked.text;
  let remaining = PREVIEW_LIMIT - tracked.bytes;
  for (const path of untrackedPaths.slice(0, 30)) {
    if (remaining <= 0) break;
    const st = await lstat(join(cwd, path)).catch(() => null);
    if (!st || (!st.isFile() && !st.isSymbolicLink())) continue;
    const target = path === '-' ? './-' : path;
    const part = await readDiffChunk(
      cwd,
      [...DIFF_OPTIONS, '--no-index', '--', '/dev/null', target],
      remaining,
    );
    if (!part.text) continue;
    preview += part.text;
    remaining -= part.bytes;
    if (part.truncated) break;
  }
  return preview;
}
