import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { git, gitEnv, gitOptions, inRepository } from './git-snapshots.mjs';

export const agentBranchBase = (agentId) => 'rh/agent-' + agentId.slice(0, 8);

export async function branchTip(repo, name) {
  if (!name) return '';
  return git(repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + name + '^{commit}']).catch(() => '');
}

async function pickAgentBranch(repo, agentId) {
  const base = agentBranchBase(agentId);
  if (!(await branchTip(repo, base))) return base;
  for (let n = 2; n < 100; n++) {
    const candidate = base + '-' + n;
    if (!(await branchTip(repo, candidate))) return candidate;
  }
  return base + '-' + randomUUID().slice(0, 8);
}

// Check whether `name` is checked out (or being rebased/bisected) in any worktree
// other than `ownWorktree` (if provided).
export async function branchCheckedOutElsewhere(repo, name, ownWorktree = '') {
  if (!name) return false;
  const ref = 'refs/heads/' + name;
  const ownReal = ownWorktree ? await realpath(ownWorktree).catch(() => ownWorktree) : '';
  const records = (await git(repo, ['worktree', 'list', '--porcelain', '-z']))
    .split('\0\0').map((record) => record.split('\0'));
  for (const record of records) {
    const path = record[0]?.startsWith('worktree ') ? record[0].slice(9) : '';
    if (!path) continue;
    if (ownReal) {
      const pathReal = await realpath(path).catch(() => path);
      if (pathReal === ownReal) continue;
    }
    if (record.includes('branch ' + ref)) return true;
    if (record.includes('detached')) {
      const gitDir = await git(path, ['rev-parse', '--absolute-git-dir']).catch(() => '');
      if (!gitDir) continue;
      for (const file of ['rebase-merge/head-name', 'rebase-apply/head-name']) {
        if ((await readFile(join(gitDir, file), 'utf8').catch(() => '')).trim() === ref) return true;
      }
      if ((await readFile(join(gitDir, 'BISECT_START'), 'utf8').catch(() => '')).trim() === name) return true;
    }
  }
  return false;
}

// Delete the agent's branch if it is still where the mod left it and checked out nowhere.
// Must be called after the agent's worktree has been removed. Returns why it was kept, or ''.
export async function removeBranch(space, branchName, expectedTip) {
  if (!branchName || !expectedTip) return '';
  let kept = '';
  await inRepository(space.repo, async () => {
    const current = await branchTip(space.repo, branchName);
    if (!current) return;
    if (current !== expectedTip) kept = 'The branch ' + branchName + ' has moved since the agent’s result was recorded, so it was kept.';
    else if (await branchCheckedOutElsewhere(space.repo, branchName)) kept = 'The branch ' + branchName + ' is checked out, so it was kept.';
    else await git(space.repo, ['update-ref', '-d', 'refs/heads/' + branchName, current]);
  });
  return kept;
}

// Explicit branch deletion matching native Claude Code's removeAgentWorktree (`ewe` / `ht`):
// once the caller verified `branchName` was checked out in the removed worktree, delete it
// with `git branch -D` unless it is checked out in another worktree.
export async function removeBranchDirect(space, branchName) {
  if (!branchName) return '';
  let kept = '';
  await inRepository(space.repo, async () => {
    const current = await branchTip(space.repo, branchName);
    if (!current) return;
    if (await branchCheckedOutElsewhere(space.repo, branchName)) {
      kept = 'The branch ' + branchName + ' is checked out, so it was kept.';
      return;
    }
    try {
      await git(space.repo, ['branch', '-D', '--', branchName]);
    } catch (error) {
      kept = 'Could not delete the branch ' + branchName + ': ' + error.message;
    }
  });
  return kept;
}

// Resolve the committed HEAD of the repository. Uncommitted edits in the checkout are not
// snapshotted, matching Claude Code's native worktree subagents.
export async function startingPoint(root) {
  let repo, head;
  try {
    repo = await realpath(await git(root, ['rev-parse', '--show-toplevel']));
    head = await git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']);
  } catch {
    throw Error(
      'A private worktree needs a Git repository with a first commit. Choose the project directory to work in this checkout.',
    );
  }
  if (
    (await git(repo, ['config', '--bool', '--get', 'core.sparseCheckout']).catch(() => '')) ===
    'true'
  )
    throw Error('Private worktrees require a full checkout. This project uses sparse checkout.');
  return {
    repo,
    subdir: relative(repo, root),
    head,
  };
}

export async function createWorkspace(home, agentId, origin, { isRestart = false } = {}) {
  const { head } = origin;
  const homeReal = await realpath(home);
  const worktree = join(homeReal, 'worktrees', agentId);
  if (worktree.startsWith(origin.repo + sep))
    throw Error(
      'The mod’s data folder is inside this Git checkout. Set RH_MOD_HOME to a folder outside it so agent files can be isolated.',
    );
  await mkdir(join(homeReal, 'worktrees'), { recursive: true, mode: 0o700 });
  const occupied = await lstat(worktree).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (occupied) {
    throw Error('Worktree path already exists: ' + worktree + '. Refusing to overwrite existing contents.');
  }
  if (await exactRegisteredWorktree(origin.repo, worktree)) {
    throw Error('Worktree path is already registered in Git: ' + worktree + '.');
  }
  const branch = await pickAgentBranch(origin.repo, agentId);
  // Noted first, so that nothing this agent leaves in the repository is ever without it.
  await noteOwner(homeReal, agentId, origin.repo, head, branch);
  try {
    await git(origin.repo, ['worktree', 'add', '--quiet', '--no-track', '-b', branch, worktree, head + '^{commit}']);
  } catch (error) {
    let cleaned = true;
    const removal = await removeOwnedWorkspace(homeReal, agentId, origin.repo, worktree).catch(() => {
      cleaned = false;
      return { skippedUnowned: false };
    });
    if (removal?.skippedUnowned) cleaned = false;
    await removeBranch({ repo: origin.repo }, branch, head).catch(() => { cleaned = false; });
    if (cleaned && !isRestart) {
      await forgetOwner(origin.repo, agentId).catch(() => {});
    }
    throw error;
  }
  return {
    worktree,
    cwd: join(worktree, origin.subdir),
    repo: origin.repo,
    head,
    branch,
    worktreeHead: head,
  };
}

export async function verifyWorkspace(space) {
  const st = await lstat(space.worktree).catch(() => null);
  if (!st)
    throw Error('This agent’s worktree is missing: ' + space.worktree +
      '. Its removal was not recorded. Discard the agent, or start a new assignment.');
  const treeReal = await realpath(space.worktree).catch(() => null);
  if (
    !st.isDirectory() ||
    !treeReal ||
    (await realpath(await git(space.worktree, ['rev-parse', '--show-toplevel']))) !== treeReal ||
    !(await exactRegisteredWorktree(space.repo, treeReal)) ||
    !(await hasExactWorktreeMetadata(space.repo, space.worktree))
  )
    throw Error('The assigned worktree has moved. Check its files before continuing.');
}

// Which store made an agent's worktree, noted inside the repository under rh/agents in the
// shared Git directory. Holds the starting commit and branch name so reconciliation can tell
// its own leftovers from another store's and check whether the worktree or branch holds work.
export async function ownerNotes(repo) {
  return join(await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'rh', 'agents');
}
async function noteOwner(home, agentId, repo, head, branch) {
  const folder = await ownerNotes(repo);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, agentId + '.json'), JSON.stringify({ store: home, head, branch }));
}
export async function forgetOwner(repo, agentId) {
  await inRepository(repo, async () => rm(join(await ownerNotes(repo), agentId + '.json'), { force: true }));
}

// Directories a worktree has only as links to the developer's checkout (worktree.symlinkDirectories).
// Kept in the worktree's own Git directory so capture never commits linked directories.
async function linkList(worktree) {
  return join(await git(worktree, ['rev-parse', '--absolute-git-dir']), 'rh-mod-links');
}
export async function linkedDirectories(worktree) {
  return (await readFile(await linkList(worktree), 'utf8').catch(() => '')).split('\0').filter(Boolean);
}
// Return only linkedDirectories entries that are STILL live symlinks pointing to their
// configured target inside space.repo. If an agent replaced a symlink with a real directory,
// that directory holds ordinary work and must not be silently excluded or deleted.
export async function activeLinkedDirectories(space) {
  const recorded = await linkedDirectories(space.worktree);
  if (!recorded.length) return [];
  const repoReal = await realpath(space.repo).catch(() => space.repo);
  const active = [];
  for (const dir of recorded) {
    const linkPath = join(space.worktree, dir);
    const st = await lstat(linkPath).catch(() => null);
    if (!st?.isSymbolicLink()) continue;
    const expected = await realpath(join(repoReal, dir)).catch(() => null);
    const target = await realpath(linkPath).catch(() => null);
    if (expected && target === expected) active.push(dir);
  }
  return active;
}
export async function noteLinkedDirectory(worktree, path) {
  await writeFile(await linkList(worktree), path + '\0', { flag: 'a' });
}
export async function resetLinkedDirectories(worktree, paths) {
  await writeFile(await linkList(worktree), paths.map((path) => path + '\0').join(''));
}

// Minimal baseline of git-ignored files copied by .worktreeinclude, kept in the
// worktree's own Git directory so edits or deletions to them are detected without
// relying on `git status`.
async function includedList(worktree) {
  return join(await git(worktree, ['rev-parse', '--absolute-git-dir']), 'rh-mod-included');
}

async function fingerprintIncludedFile(full) {
  const st = await lstat(full).catch(() => null);
  if (!st) return null;
  if (!st.isFile()) return 'other:' + st.mtimeMs;
  if (st.size <= 512 * 1024) {
    const content = await readFile(full).catch(() => null);
    if (content) return 'sha:' + st.size + ':' + createHash('sha256').update(content).digest('hex');
  }
  return 'stat:' + st.size + ':' + st.mtimeMs;
}

function checkIgnoredPaths(cwd, paths) {
  if (!paths.length) return Promise.resolve(new Set());
  return new Promise((done, fail) => {
    const child = spawn('git', [...gitOptions, 'check-ignore', '-z', '--stdin'], {
      cwd,
      env: gitEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const matched = [];
    let rest = '', error = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text) => {
      const parts = (rest + text).split('\0');
      rest = parts.pop();
      for (const path of parts) if (path) matched.push(path);
    });
    child.stderr.on('data', (text) => { error = (error + text).slice(-600); });
    child.stdin.on('error', () => {});
    child.stdin.end(paths.join('\0') + '\0');
    child.once('error', fail);
    child.once('close', (code) => code === 0 || (code === 1 && !error)
      ? done(new Set(matched))
      : fail(Error(error.trim() || 'Git could not check ignored files.')));
  });
}

async function isDependencyPath(worktree, path, virtualenvs) {
  const parts = path.split('/');
  if (parts.includes('node_modules')) return true;
  for (let i = 1; i < parts.length; i++) {
    const folder = parts.slice(0, i).join('/');
    if (!virtualenvs.has(folder)) {
      virtualenvs.set(folder, await access(join(worktree, folder, 'pyvenv.cfg')).then(() => true, () => false));
    }
    if (virtualenvs.get(folder)) return true;
  }
  return false;
}

export async function recordIncludedFiles(space) {
  const includeFile = join(space.repo, '.worktreeinclude');
  const rawInclude = await readFile(includeFile, 'utf8').catch(() => '');
  const activePatterns = rawInclude
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (!activePatterns.length) return {};
  const matched = (await git(space.worktree, ['ls-files', '--others', '--ignored', '--exclude-from=' + includeFile, '-z']))
    .split('\0')
    .filter(Boolean);
  if (!matched.length) return {};
  const linked = await linkedDirectories(space.worktree);
  const reachable = (path) => !linked.some((folder) => path === folder || path.startsWith(folder + '/'));
  const candidates = [];
  const virtualenvs = new Map();
  for (const path of matched) {
    if (!reachable(path)) continue;
    if (await isDependencyPath(space.worktree, path, virtualenvs)) continue;
    candidates.push(path);
  }
  const ignored = await checkIgnoredPaths(space.worktree, candidates);
  const filePath = await includedList(space.worktree);
  const existing = await readFile(filePath, 'utf8').then(JSON.parse).catch(() => ({}));
  const manifest = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : {};
  let added = 0;
  for (const path of candidates) {
    if (!ignored.has(path) || Object.hasOwn(manifest, path)) continue;
    const full = join(space.worktree, path);
    const st = await lstat(full).catch(() => null);
    if (!st?.isFile()) continue;
    const fp = await fingerprintIncludedFile(full);
    if (fp) {
      manifest[path] = fp;
      added++;
    }
  }
  if (added) await writeFile(filePath, JSON.stringify(manifest));
  return manifest;
}

export async function changedIncludedFiles(space) {
  const filePath = await includedList(space.worktree).catch(() => '');
  if (!filePath) return { modified: [], deleted: [], fingerprints: {} };
  const baseline = await readFile(filePath, 'utf8').then(JSON.parse).catch(() => null);
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    return { modified: [], deleted: [], fingerprints: {} };
  }
  const entries = Object.entries(baseline);
  if (!entries.length) return { modified: [], deleted: [], fingerprints: {} };
  const modified = [];
  const deleted = [];
  const fingerprints = {};
  for (const [path, expected] of entries) {
    const current = await fingerprintIncludedFile(join(space.worktree, path));
    if (current === expected) continue;
    if (current === null) {
      deleted.push(path);
      fingerprints[path] = 'included:missing';
    } else {
      modified.push(path);
      fingerprints[path] = 'included:' + current;
    }
  }
  modified.sort();
  deleted.sort();
  return { modified, deleted, fingerprints };
}

export async function registeredWorktreeInfo(repo, targetPath) {
  let matched = null;
  const targetReal = await realpath(targetPath).catch(() => targetPath);
  await inRepository(repo, async () => {
    const raw = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
    for (const block of raw.split('\0\0')) {
      const fields = block.split('\0').filter(Boolean);
      const pathField = fields[0];
      if (!pathField?.startsWith('worktree ')) continue;
      const entry = pathField.slice(9);
      const entryReal = await realpath(entry).catch(() => entry);
      if (entry === targetPath || entryReal === targetPath || entryReal === targetReal) {
        const lockField = fields.find((f) => f === 'locked' || f.startsWith('locked '));
        matched = {
          path: entry,
          locked: Boolean(lockField),
          lockReason: lockField?.startsWith('locked ') ? lockField.slice(7) : '',
        };
        break;
      }
    }
  });
  return matched;
}

export async function isWorktreeLocked(repo, targetPath) {
  const info = await registeredWorktreeInfo(repo, targetPath).catch(() => null);
  return Boolean(info?.locked);
}

async function exactRegisteredWorktree(repo, targetPath) {
  return (await registeredWorktreeInfo(repo, targetPath))?.path || null;
}

async function hasExactWorktreeMetadata(repo, targetPath) {
  let commonDir = null;
  await inRepository(repo, async () => {
    commonDir = await realpath(await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  });
  if (!commonDir) return false;
  const targetSt = await lstat(targetPath).catch(() => null);
  if (!targetSt?.isDirectory()) return false;
  const targetReal = await realpath(targetPath).catch(() => null);
  if (!targetReal) return false;
  const gitFile = join(targetReal, '.git');
  const gitSt = await lstat(gitFile).catch(() => null);
  if (!gitSt?.isFile()) return false;
  const content = await readFile(gitFile, 'utf8').catch(() => '');
  const match = /^gitdir:\s*(.+)\s*$/m.exec(content);
  if (!match) return false;
  const privDir = await realpath(resolve(targetReal, match[1].trim())).catch(() => null);
  if (!privDir || dirname(privDir) !== join(commonDir, 'worktrees')) return false;
  const reverseFile = join(privDir, 'gitdir');
  const revSt = await lstat(reverseFile).catch(() => null);
  if (!revSt?.isFile()) return false;
  const rawReverse = (await readFile(reverseFile, 'utf8').catch(() => '')).trim();
  if (!rawReverse) return false;
  const revResolved = resolve(privDir, rawReverse);
  if (basename(revResolved) !== '.git') return false;
  const revParent = await realpath(dirname(revResolved)).catch(() => null);
  return revParent === targetReal;
}

export async function removeOwnedWorkspace(home, agentId, repo, expectedPath = '') {
  const homeReal = await realpath(home).catch(() => home);
  const target = join(homeReal, 'worktrees', agentId);
  if (expectedPath) {
    const normalizedExpected = await realpath(expectedPath).catch(() => expectedPath);
    if (normalizedExpected !== target && expectedPath !== target) {
      return { removed: false, skippedUnowned: true, locked: false };
    }
  }
  const st = await lstat(target).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const info = await registeredWorktreeInfo(repo, target);
  // Respect Git worktree locks on both automatic cleanup and explicit discard (never `--force --force`).
  if (info?.locked) {
    return { removed: false, skippedUnowned: false, locked: true };
  }
  if (!st) {
    if (!info) return { removed: true, skippedUnowned: false, locked: false };
    await inRepository(repo, () => git(repo, ['worktree', 'remove', '--force', '--', info.path]));
    return { removed: true, skippedUnowned: false, locked: false };
  }
  if (!st.isDirectory()) {
    return { removed: false, skippedUnowned: true, locked: false };
  }
  const owned = Boolean(info) && await hasExactWorktreeMetadata(repo, target);
  if (!owned) {
    return { removed: false, skippedUnowned: true, locked: false };
  }
  // Match native Claude Code `Uua(P, false)`: single `--force` (handles clean submodules,
  // never overrides Git locks), called only after native cleanliness checks on automatic cleanup.
  await inRepository(repo, () => git(repo, ['worktree', 'remove', '--force', '--', info.path]));
  return { removed: true, skippedUnowned: false, locked: false };
}

export async function removeWorkspace(home, agentId, space) {
  const res = await removeOwnedWorkspace(home, agentId, space.repo, space.worktree);
  if (res.locked) {
    throw Error('Could not remove the worktree ' + space.worktree + ': it is locked in Git.');
  }
  if (res.skippedUnowned) {
    throw Error('Could not remove the worktree ' + space.worktree + ': path is not a registered Git worktree of this repository.');
  }
}

export const nativeTaskWorktreePath = (project, nativeId) => typeof nativeId === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(nativeId)
  ? join(project, '.claude', 'worktrees', 'agent-' + nativeId) : undefined;

export async function removeNativeTaskWorktree(project, nativeId) {
  const path = nativeTaskWorktreePath(project, nativeId);
  if (!path) return;
  const branch = 'worktree-agent-' + nativeId, ref = 'refs/heads/' + branch;
  const kept = error => ({path, error});
  try {
    const entries = (await git(project, ['worktree', 'list', '--porcelain', '-z']))
      .split('\0\0').map(record => record.split('\0'));
    const entry = entries.find(record => record[0] === 'worktree ' + path);
    if (!entry) {
      const present = await lstat(path).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; });
      if (present || (await git(project, ['for-each-ref', '--format=%(refname)', ref])).split('\n').includes(ref))
        return kept('The Claude Code worktree is not registered at the expected path.');
      return;
    }
    if (!entry.includes('branch ' + ref) || await realpath(path) !== path ||
        await git(path, ['rev-parse', '--show-toplevel']) !== path ||
        await git(path, ['symbolic-ref', '--quiet', 'HEAD']) !== ref ||
        await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']) !==
          await git(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
      return kept('The Claude Code worktree or its branch no longer matches the bound task.');

    const gitRead = {GIT_OPTIONAL_LOCKS:'0', GIT_NO_REPLACE_OBJECTS:'1'};
    if (await git(path, ['status', '--porcelain=v1', '--untracked-files=all', '--ignored', '--ignore-submodules=none'], gitRead))
      return kept('The Claude Code worktree has uncommitted or untracked files.');
    const origin = (await git(project, ['reflog', 'show', '--format=%H %gs', ref], gitRead)).split('\n').at(-1)
      .match(/^([\da-f]{40}|[\da-f]{64}) branch: Created from /)?.[1];
    if (!origin) return kept('Git could not prove the Claude Code branch’s starting commit.');
    const tip = await git(project, ['rev-parse', '--verify', ref], gitRead);
    if (!entry.includes('HEAD ' + tip)) return kept('The Claude Code branch changed during cleanup.');
    if (await git(project, ['rev-list', '-1', origin + '..' + tip], gitRead))
      return kept('The Claude Code branch contains a commit that is not in its starting commit.');

    const lock = entry.find(field => field === 'locked' || field.startsWith('locked '));
    if (lock) await git(project, ['worktree', 'unlock', '--', path]);
    try {
      await git(project, ['worktree', 'remove', '--', path]);
    } catch (error) {
      if (lock) await git(project, ['worktree', 'lock', ...(lock === 'locked' ? [] : ['--reason', lock.slice(7)]), '--', path]).catch(() => {});
      throw error;
    }
    if (await git(project, ['rev-parse', '--verify', ref], gitRead) !== tip)
      return {...kept('The Claude Code worktree was removed, but its branch changed and was kept.'), worktreeRemoved:true};
    try { await git(project, ['branch', '-d', '--', branch]); }
    catch (error) { return {...kept('The Claude Code worktree was removed, but Git kept its branch. ' + error.message), worktreeRemoved:true}; }
    return {worktreeRemoved:true};
  } catch (error) {
    return kept('Git could not finish removing the Claude Code worktree and branch. ' + error.message);
  }
}
