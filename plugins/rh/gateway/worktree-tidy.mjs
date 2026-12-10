import { spawn } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  checkGit,
  git,
  gitEnv,
  gitFields,
  gitOptions,
  isAncestor,
} from './git-snapshots.mjs';
import {
  activeLinkedDirectories,
  branchCheckedOutElsewhere,
  branchTip,
  changedIncludedFiles,
  isWorktreeLocked,
  verifyWorkspace,
} from './worktrees.mjs';

export const DEFAULT_CLEANUP_PERIOD_DAYS = 30;

// Native Claude Code `Wi` commit-ahead check: `git rev-list --count <base>..HEAD`.
export async function commitsAhead(repo, base, head) {
  if (!base || !head || base === head) return 0;
  const out = await git(repo, ['rev-list', '--count', base + '..' + head]);
  return parseInt(out.trim(), 10) || 0;
}

// Native Claude Code `PR()` (`cleanupPeriodDays`, default `hee = 30`; `0` disables age cleanup).
export async function staleCleanupCutoff(settingsRoot) {
  const files = [
    join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'),
    ...(settingsRoot ? [
      join(settingsRoot, '.claude', 'settings.json'),
      join(settingsRoot, '.claude', 'settings.local.json'),
    ] : []),
  ];
  let days = DEFAULT_CLEANUP_PERIOD_DAYS;
  for (const file of files) {
    const value = await readFile(file, 'utf8')
      .then((text) => JSON.parse(text)?.cleanupPeriodDays)
      .catch(() => undefined);
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) days = value;
  }
  if (days === 0) return null;
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return Number.isNaN(cutoff) ? null : cutoff;
}

// Native Claude Code `y5s`: resolve default remote-tracking branch.
async function defaultRemoteRef(repo) {
  const sym = await git(repo, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']).catch(() => '');
  if (sym.trim()) return sym.trim();
  for (const candidate of ['origin/main', 'origin/master']) {
    if (await git(repo, ['rev-parse', '--verify', '-q', candidate]).catch(() => '')) return candidate;
  }
  return null;
}

// Native Claude Code `Zn`: branch whose upstream is gone and whose non-merge commits are
// patch-equivalent to `defaultRemote` (squash-merged PR).
async function squashMergedUpstreamGone(worktree, defaultRemote) {
  if (!defaultRemote || defaultRemote.startsWith('-')) return false;
  const ref = (await git(worktree, ['symbolic-ref', '-q', 'HEAD']).catch(() => '')).trim();
  if (!ref.startsWith('refs/heads/')) return false;
  const track = (await git(worktree, ['for-each-ref', '--format=%(upstream:track,nobracket)', ref]).catch(() => '')).trim();
  if (track !== 'gone') return false;
  const remaining = (await git(
    worktree,
    ['rev-list', '--cherry-pick', '--right-only', '--no-merges', '--max-count=1', defaultRemote + '...HEAD', '--'],
  ).catch(() => 'err')).trim();
  return remaining.length === 0;
}

function gitBounded(repo, args, deadline, { captureStdout = false } = {}) {
  const remaining = deadline === undefined ? 3000 : deadline - Date.now();
  if (remaining <= 0) return Promise.resolve(null);
  const child = spawn('git', [...gitOptions, ...args], {
    cwd: repo,
    env: { ...gitEnv(), GIT_OPTIONAL_LOCKS: '0' },
    stdio: ['ignore', captureStdout ? 'pipe' : 'ignore', 'ignore'],
  });
  const chunks = [];
  let bytes = 0;
  if (captureStdout) {
    child.stdout.on('data', (chunk) => {
      if (bytes < 4096) {
        chunks.push(chunk.subarray(0, 4096 - bytes));
        bytes += chunk.length;
      }
    });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      child.stdout?.destroy();
      child.unref();
      finish(null);
    }, remaining);
    child.once('error', () => finish(null));
    child.once('close', (code) => {
      if (code === null) return finish(null);
      finish({ code, stdout: captureStdout ? Buffer.concat(chunks).toString('utf8').trimEnd() : '' });
    });
  });
}

export async function checkoutHead(repo, deadline) {
  if (!repo) return null;
  const res = await gitBounded(repo, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'], deadline, { captureStdout: true });
  if (!res || res.code !== 0) return null;
  const [head = '', ref = ''] = res.stdout.split('\n');
  if (!/^[\da-f]{40,64}$/i.test(head)) return null;
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '';
  return { head, branch };
}

const isLinked = (path, leaveOut) => leaveOut.some((dir) => path === dir || path.startsWith(dir + '/'));

// Whether a worktree is clean at `expectedHead`: no uncommitted/staged/untracked edits,
// no dirty submodules, no nested untracked repos, and no in-progress Git operations.
export async function worktreeCleanAt(space, expectedHead, { allowMissing = false } = {}) {
  if (allowMissing && !(await lstat(space.worktree).catch(() => null))) return true;
  await verifyWorkspace(space);
  const head = await git(space.worktree, ['rev-parse', 'HEAD']);
  if (head !== expectedHead) return false;
  for (const ref of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_HEAD']) {
    if (await git(space.worktree, ['rev-parse', '--verify', '--quiet', ref]).catch(() => '')) return false;
  }
  if (await git(space.worktree, ['ls-files', '--unmerged'])) return false;

  const leaveOut = await activeLinkedDirectories(space);
  let hasNestedRepo = false;
  const nestedArgs = ['ls-files', '--others', '--exclude-standard', '-z'];
  checkGit(await gitFields(space.worktree, nestedArgs, gitEnv(), (path) => {
    if (!path.endsWith('/')) return;
    const dir = path.slice(0, -1);
    if (!isLinked(dir, leaveOut)) hasNestedRepo = true;
  }), nestedArgs);
  if (hasNestedRepo) return false;

  const out = await git(space.worktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  if (out) {
    const entries = out.split('\0');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const status = entry.slice(0, 2);
      const path = entry.slice(3);
      if (status[0] === 'R' || status[0] === 'C') i++;
      if (isLinked(path, leaveOut)) continue;
      return false;
    }
  }
  const inc = await changedIncludedFiles(space);
  if (inc.modified.some((path) => !isLinked(path, leaveOut)) || inc.deleted.some((path) => !isLinked(path, leaveOut))) {
    return false;
  }
  return true;
}

// Native Claude Code's non-explicit commit-safety check: true when `tip` equals `baseHead`
// or every commit at `tip` is already reachable from another local branch or a remote ref.
export async function commitsOnOtherRef(repo, tip, baseHead, ownBranch = '') {
  if (!tip || tip === baseHead) return true;
  const ownRef = ownBranch ? 'refs/heads/' + ownBranch : '';
  const localRefs = (await git(repo, ['for-each-ref', '--format=%(refname)', 'refs/heads']))
    .split('\n')
    .filter((ref) => ref && ref !== ownRef);
  const unreached = await git(repo, ['rev-list', '--max-count=1', tip, '--not', '--remotes', ...localRefs, '--']);
  return !unreached.trim();
}

// Decide whether a finished worktree is safely merged by live Git commit reachability into
// a real checked-out branch HEAD (never detached HEAD or the agent's own branch, matching
// native `Qn`). Does not gate on stored `recordedCommit`, so amended/rebased/fixup commits
// and crashed tidies of originally-uncommitted work clean up cleanly.
export async function mergedIntoCheckoutHead(space) {
  if (!space?.repo) return { eligible: false, branch: '', expectedBranchTip: '' };
  if (await isWorktreeLocked(space.repo, space.worktree)) {
    return { eligible: false, branch: '', expectedBranchTip: '' };
  }
  const current = await checkoutHead(space.repo);
  if (!current || !current.branch || current.branch === space.branch) {
    return { eligible: false, branch: '', expectedBranchTip: '' };
  }
  const exists = await lstat(space.worktree).then(() => true, (e) => (e.code === 'ENOENT' ? false : null));
  if (exists === null) return { eligible: false, branch: current.branch, expectedBranchTip: '' };

  let tip = '';
  if (exists) {
    await verifyWorkspace(space);
    const wtHead = await git(space.worktree, ['rev-parse', 'HEAD']);
    if (!wtHead || (await commitsAhead(space.repo, space.head, wtHead)) === 0) {
      return { eligible: false, branch: current.branch, expectedBranchTip: '' };
    }
    if (!(await worktreeCleanAt(space, wtHead))) {
      return { eligible: false, branch: current.branch, expectedBranchTip: '' };
    }
    tip = wtHead;
  } else {
    // Missing path (e.g. crash between `git worktree remove` and SQLite update): ask live Git.
    const liveTip = space.branch ? await branchTip(space.repo, space.branch) : '';
    if (!liveTip || (await commitsAhead(space.repo, space.head, liveTip)) === 0) {
      return { eligible: false, branch: current.branch, expectedBranchTip: '' };
    }
    tip = liveTip;
  }

  if (!(await isAncestor(space.repo, tip, current.head))) {
    return { eligible: false, branch: current.branch, expectedBranchTip: '' };
  }

  let expectedBranchTip = '';
  if (space.branch) {
    const tipNow = await branchTip(space.repo, space.branch);
    if (tipNow && tipNow !== tip && tipNow !== space.head) {
      return { eligible: false, branch: current.branch, expectedBranchTip: '' };
    }
    if (await branchCheckedOutElsewhere(space.repo, space.branch, space.worktree)) {
      return { eligible: false, branch: current.branch, expectedBranchTip: '' };
    }
    expectedBranchTip = tipNow;
  }

  return { eligible: true, branch: current.branch, expectedBranchTip };
}

async function refsContainingCommit(repo, commit, excludeBranch = '') {
  const ownRef = excludeBranch ? 'refs/heads/' + excludeBranch : '';
  const raw = await git(repo, [
    'for-each-ref',
    '--contains=' + commit,
    '--format=%(refname)\t%(refname:short)\t%(symref)',
    'refs/remotes',
    'refs/heads',
  ]).catch(() => '');
  const refs = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const [full, short, symref] = line.split('\t');
    if (!short || symref || full === ownRef) continue;
    refs.push(short);
  }
  return refs;
}

// Native Claude Code `efa` + `to` + `mSc` + `Zn` stale cleanup:
// an unlocked, clean worktree older than `cleanupPeriodDays` whose commits are all on a remote
// (`rev-list HEAD --not --remotes` empty), or at/behind base, or squash-merged onto the default
// remote branch with upstream gone.
export async function staleSafeToRemove(space, cutoffMs) {
  if (!space?.repo || cutoffMs === null || cutoffMs === undefined) {
    return { eligible: false, expectedBranchTip: '' };
  }
  if (await isWorktreeLocked(space.repo, space.worktree)) {
    return { eligible: false, expectedBranchTip: '' };
  }
  const st = await lstat(space.worktree).catch(() => null);
  if (!st?.isDirectory() || st.mtimeMs >= cutoffMs) {
    return { eligible: false, expectedBranchTip: '' };
  }
  await verifyWorkspace(space);
  const wtHead = await git(space.worktree, ['rev-parse', 'HEAD']);
  if (!wtHead || !(await worktreeCleanAt(space, wtHead))) {
    return { eligible: false, expectedBranchTip: '' };
  }
  const unpushed = (await git(space.worktree, ['rev-list', '--max-count=1', 'HEAD', '--not', '--remotes', '--']).catch(() => 'err')).trim();
  const onRemote = unpushed.length === 0;
  const atOrBehindBase = !onRemote && (await commitsAhead(space.repo, space.head, wtHead)) === 0;
  const defaultRemote = !onRemote && !atOrBehindBase ? await defaultRemoteRef(space.repo) : null;
  const squashMerged = !onRemote && !atOrBehindBase && await squashMergedUpstreamGone(space.worktree, defaultRemote);
  if (!onRemote && !atOrBehindBase && !squashMerged) {
    return { eligible: false, expectedBranchTip: '' };
  }

  let expectedBranchTip = '';
  if (space.branch) {
    const tipNow = await branchTip(space.repo, space.branch);
    if (tipNow && tipNow !== wtHead && tipNow !== space.head) {
      return { eligible: false, expectedBranchTip: '' };
    }
    if (await branchCheckedOutElsewhere(space.repo, space.branch, space.worktree)) {
      return { eligible: false, expectedBranchTip: '' };
    }
    expectedBranchTip = tipNow;
  }

  const currentHead = await checkoutHead(space.repo);
  const inCheckoutHead = Boolean(currentHead?.head && await isAncestor(space.repo, wtHead, currentHead.head).catch(() => false));
  const refs = inCheckoutHead ? [] : await refsContainingCommit(space.repo, wtHead, space.branch);
  return {
    eligible: true,
    expectedBranchTip,
    inCheckoutHead,
    commit: wtHead,
    refs,
    squashMergedInto: squashMerged ? defaultRemote : '',
  };
}

// Whether a worktree has zero commits ahead of base and a clean working tree (native `Wi`).
export async function unchanged(space) {
  await verifyWorkspace(space);
  const head = await git(space.worktree, ['rev-parse', 'HEAD']);
  if ((await commitsAhead(space.repo, space.head, head)) > 0) return false;
  return worktreeCleanAt(space, head);
}
