// Remove from a repository what this store made there and no agent owns any more.
// Only positive evidence permits a deletion:
//   whose it is   the owner note under <commonDir>/rh/agents/<agentId>.json names this store.
//   nobody owns   the store has no live record of that agent.
//   no work lost  a worktree is removed only when clean at its starting commit (or merged into HEAD);
//                 a branch is deleted only when checked out nowhere, merged into HEAD or untouched at
//                 its starting commit, and not advanced by commits the mod did not make.
import { lstat, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { git, isAncestor } from './git-snapshots.mjs';
import { agentBranchBase, branchCheckedOutElsewhere, branchTip, isWorktreeLocked, ownerNotes, removeOwnedWorkspace } from './worktrees.mjs';
import { checkoutHead, commitsAhead, staleSafeToRemove, unchanged, worktreeCleanAt } from './worktree-tidy.mjs';

export async function repositoryOf(directory) {
  try {
    return await realpath(await git(directory, ['rev-parse', '--show-toplevel']));
  } catch {
    return null;
  }
}

async function notes(repo) {
  const folder = await ownerNotes(repo);
  const names = (await readdir(folder).catch(() => [])).filter((name) => /^[0-9a-f-]{36}\.json$/.test(name));
  return { folder, names };
}

export async function madeHere(home, repo, agentId) {
  const { folder } = await notes(repo);
  const note = await readFile(join(folder, agentId + '.json'), 'utf8').then(JSON.parse).catch(() => null);
  return note?.store === home;
}

export async function reconcileRepository(
  home,
  repo,
  { recorded, hasSpace = recorded, spaceRemoved = () => false, active = () => false, recordedPrefix, exclusively, until, staleCutoffMs = null },
) {
  const homeReal = await realpath(home).catch(() => home);
  const { folder, names } = await notes(repo);
  const currentHead = await checkoutHead(repo);
  for (const name of names) {
    if (Date.now() > until) break;
    const agentId = name.slice(0, -5);
    const note = await readFile(join(folder, name), 'utf8').then(JSON.parse).catch(() => null);
    if (note?.store !== homeReal || typeof note.head !== 'string') continue;
    if (active(agentId) || (recorded(agentId) && hasSpace(agentId) && !spaceRemoved(agentId))) continue;
    const branchName = typeof note.branch === 'string' && note.branch ? note.branch : agentBranchBase(agentId);
    await exclusively(agentId, async () => {
      if (active(agentId) || (recorded(agentId) && hasSpace(agentId) && !spaceRemoved(agentId))) return;
      const worktree = join(homeReal, 'worktrees', agentId);
      if (await isWorktreeLocked(repo, worktree)) return;
      const st = await lstat(worktree).catch((error) => (error.code === 'ENOENT' ? null : false));
      if (st === false) return;
      let staleCleaned = false;
      if (st) {
        if (!st.isDirectory()) return;
        const spaceObj = { worktree, cwd: worktree, repo, head: note.head, branch: branchName };
        const cleanAtStart = await unchanged(spaceObj).catch(() => false);
        let cleanMerged = false;
        if (!cleanAtStart && currentHead?.branch && currentHead.branch !== branchName) {
          const wtHead = await git(worktree, ['rev-parse', 'HEAD']).catch(() => '');
          if (wtHead && await isAncestor(repo, wtHead, currentHead.head).catch(() => false)) {
            cleanMerged = await worktreeCleanAt(spaceObj, wtHead).catch(() => false);
          }
        }
        if (!cleanAtStart && !cleanMerged && staleCutoffMs !== null) {
          staleCleaned = Boolean((await staleSafeToRemove(spaceObj, staleCutoffMs).catch(() => null))?.eligible);
        }
        if (!cleanAtStart && !cleanMerged && !staleCleaned) return;
      }
      const removed = await removeOwnedWorkspace(homeReal, agentId, repo, worktree);
      if (removed.skippedUnowned || removed.locked) return;
      if (recorded(agentId) && hasSpace(agentId)) return;
      const shared = branchName === agentBranchBase(agentId) && (
        recordedPrefix(agentId.slice(0, 8)) || names.some((other) => other !== name && other.startsWith(agentId.slice(0, 8)))
      );
      const unlandedBranch = await pruneUnownedBranch(repo, agentId, note, branchName, shared, currentHead, staleCleaned);
      if (!unlandedBranch) await rm(join(folder, name), { force: true });
    });
  }
}

async function pruneUnownedBranch(repo, agentId, note, branchName, shared, currentHead, staleCleaned = false) {
  if (shared) return false;
  const tip = await branchTip(repo, branchName);
  if (!tip) return false;
  if (await branchCheckedOutElsewhere(repo, branchName)) return true;
  if (tip === note.head || (await commitsAhead(repo, note.head, tip).catch(() => 1)) === 0) {
    await git(repo, ['update-ref', '-d', 'refs/heads/' + branchName, tip]);
    return false;
  }
  if (staleCleaned) {
    await git(repo, ['update-ref', '-d', 'refs/heads/' + branchName, tip]);
    return false;
  }
  if (!currentHead?.branch || currentHead.branch === branchName) return true;
  const merged = await isAncestor(repo, tip, currentHead.head).catch(() => false);
  if (!merged) return true;
  await git(repo, ['update-ref', '-d', 'refs/heads/' + branchName, tip]);
  return false;
}
