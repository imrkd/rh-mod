import { createHash } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson as json, transaction } from './database.mjs';
import { git } from './git-snapshots.mjs';
import {
  agentExists,
  agentPrefixExists,
  appendRetiredNativeWorktree,
  getAgent,
  markAgentDiscarded,
} from './agent-store.mjs';
import { getLatestTurn } from './turn-store.mjs';
import { claimStoreReconcile } from './receipt-store.mjs';
import {
  findNativeTaskAgent,
  getLatestRecordedEvidence,
  getPreviousTurnWithEvidence,
  getPriorTurnEvidence,
  getStoredSpace,
  getTurnEvidenceData,
  getWorktreeWithRoute,
  hasActiveAgentTurn,
  hasTurnDispatched,
  listBoundNativeWorktrees,
  listMergedTidyCandidates,
  listOwedTidyAgents,
  listUneditedFinishedAgents,
  listUnfinishedUnexaminedTurns,
  markWorktreeCaptureFailed,
  markWorktreeExamined,
  saveTurnEvidence,
  storeSpace,
} from './worktree-store.mjs';
import { nativeTask } from './chat-returns.mjs';
import { madeHere, reconcileRepository, repositoryOf } from './reconcile.mjs';
import { LockBusy } from './store-locks.mjs';
import { captureEdits } from './worktree-edits.mjs';
import {
  branchCheckedOutElsewhere,
  branchTip,
  forgetOwner,
  isWorktreeLocked,
  nativeTaskWorktreePath,
  removeBranch,
  removeBranchDirect,
  removeNativeTaskWorktree,
  removeOwnedWorkspace,
  removeWorkspace,
  verifyWorkspace,
} from './worktrees.mjs';
import {
  commitsAhead,
  commitsOnOtherRef,
  mergedIntoCheckoutHead,
  staleCleanupCutoff,
  staleSafeToRemove,
  unchanged,
  worktreeCleanAt,
} from './worktree-tidy.mjs';

const now = () => Date.now();

export const projectLock = (root) => 'project:' + createHash('sha256').update(root).digest('hex').slice(0, 16);
export const worktreeLock = (agentId) => 'worktree:' + agentId;
export const worktreeBusy = 'This agent’s worktree is in use by another request. Send the follow-up again.';
export const discardedAgent = 'This agent’s worktree and branch were removed. Start a new assignment.';
const unlessBusy = (error) => {
  if (!(error instanceof LockBusy)) throw error;
};
export const reportCleanup = (label) => (error) => {
  if (!(error instanceof LockBusy)) console.error(label + ': ' + (error?.message || error));
};

export async function recordEdits(ctx, agentId, turn, incomplete, waitMs, { recover = false } = {}) {
  return ctx.locks.hold(worktreeLock(agentId), () => recordEditsLocked(ctx.db, agentId, turn, incomplete, recover), { waitMs });
}

async function recordEditsLocked(db, agentId, turn, incomplete, recover) {
  const space = getStoredSpace(db, agentId);
  if (!space || space.removed) return null;
  if (incomplete) {
    const existing = getTurnEvidenceData(db, turn);
    if (existing) return existing;
    if ((space.examined ?? 0) >= turn) return null;
    const latest = getLatestTurn(db, agentId);
    if (!latest || latest.id !== turn) return null;
    if (recover && !['stopped', 'failed', 'unknown'].includes(latest.state)) return null;
    // Never capture from a worktree whose turn crashed during preparation before dispatching to a harness.
    if (recover && !hasTurnDispatched(db, turn)) {
      markWorktreeExamined(db, agentId, turn);
      return null;
    }
  }
  const firstTurn = space.firstTurn ?? 0;
  const priorRow = getPriorTurnEvidence(db, agentId, firstTurn, turn);
  const prior = priorRow?.evidence;
  const previousTurn = getPreviousTurnWithEvidence(db, agentId, turn);
  const hasPriorInWorktree = Boolean(previousTurn && previousTurn.id >= firstTurn);
  const hasPriorEvidence = !hasPriorInWorktree || Boolean(previousTurn.data);
  const turnStart = !hasPriorInWorktree
    ? space.head
    : (previousTurn.data ? json(previousTurn.data)?.commit : undefined);
  const raw = await captureEdits(agentId, turn, space, {
    incomplete,
    previous: prior?.commit,
    turnStart,
    priorTurn: priorRow?.turn,
    priorProducingTurn: prior?.producingTurn,
    priorIncomplete: Boolean(prior?.incomplete),
    priorCaptureFailed: Boolean(space.captureFailedTurn && space.captureFailedTurn > (priorRow?.turn ?? 0)),
    priorFingerprints: hasPriorInWorktree && previousTurn.data ? json(previousTurn.data)?.fingerprints : undefined,
    hasPriorEvidence,
  });
  const capturedWorktreeHead = raw?.worktreeHead;
  let captured = raw;
  if (captured && 'worktreeHead' in captured) {
    const { worktreeHead: _, ...rest } = captured;
    captured = rest;
  }
  return transaction(db, () => {
    if (captured) {
      saveTurnEvidence(db, turn, captured, { ignoreExisting: incomplete });
      const currentSpace = getStoredSpace(db, agentId);
      if (currentSpace && !currentSpace.removed) {
        const nextHead = capturedWorktreeHead || currentSpace.worktreeHead;
        if (nextHead !== currentSpace.worktreeHead) {
          storeSpace(db, agentId, {
            ...currentSpace,
            ...(nextHead ? { worktreeHead: nextHead } : {}),
          });
        }
      }
    }
    markWorktreeExamined(db, agentId, turn);
    return getTurnEvidenceData(db, turn);
  });
}

export async function recordUnfinishedTurn(ctx, agentId, turnId) {
  let busy = false;
  const recorded = await recordEdits(ctx, agentId, turnId, true, 0, { recover: true }).catch((error) => {
    if (error instanceof LockBusy || error?.errcode === 5 || (error?.code === 'ERR_SQLITE_ERROR' && /locked|busy/i.test(error.message))) {
      busy = true;
      return error;
    }
    markWorktreeCaptureFailed(ctx.db, agentId, turnId, error?.message || String(error), { onlyIfUnremovedAndOlder: true });
    return error;
  });
  if (busy) return 'busy';
  if (!recorded) await retireUnedited(ctx, agentId, false, 0).catch(reportCleanup('retireUnedited'));
  return 'done';
}

export async function recordUnfinished(ctx, project, session = '') {
  const rows = listUnfinishedUnexaminedTurns(ctx.db, project, session);
  for (const row of rows) await recordUnfinishedTurn(ctx, row.agent, row.id);
}

async function removeNativeTaskWorktrees(db, agentId, automatic = false) {
  const kept = [];
  for (const { root: project, native_id, delivery } of listBoundNativeWorktrees(db, agentId)) {
    if (automatic && ['pending', 'offering'].includes(delivery)) continue;
    const result = await removeNativeTaskWorktree(project, native_id);
    if (automatic && result?.worktreeRemoved) appendRetiredNativeWorktree(db, agentId, native_id);
    if (result?.error) kept.push({ path: result.path, error: result.error });
  }
  return kept;
}

export async function releaseNativeWorktree(ctx, input) {
  const { db, root, locks } = ctx;
  const expected = nativeTaskWorktreePath(root, input.nativeId);
  if (!expected || input.path !== expected) return null;
  const binding = nativeTask(db, root, { ...input, action: 'lookup' });
  if (!binding || !getStoredSpace(db, binding.agentId)?.removed) return null;
  return locks.hold(worktreeLock(binding.agentId), async () => {
    if (!getStoredSpace(db, binding.agentId)?.removed || !listBoundNativeWorktrees(db, binding.agentId).some((bundle) => bundle.native_id === input.nativeId && bundle.root === root)) return null;
    const kept = await removeNativeTaskWorktree(root, input.nativeId);
    return { isReleased: !kept || Boolean(kept.worktreeRemoved) };
  }, { waitMs: 150 });
}

export async function finishRecoveredNativeCleanup(ctx, input) {
  const { db, root, locks } = ctx;
  const binding = findNativeTaskAgent(db, root, input.session, input.requestId);
  if (!binding || !getStoredSpace(db, binding.agent)?.removed) return;
  await locks.hold(worktreeLock(binding.agent), async () => {
    if (getStoredSpace(db, binding.agent)?.removed) await removeNativeTaskWorktrees(db, binding.agent, true);
  }, { waitMs: 150 });
}

export async function finishNativeAttachCleanup(ctx, binding, input) {
  const { db, locks } = ctx;
  if (input.action === 'attach' && binding?.agentId === input.agentId &&
      binding.turnId === input.turnId && getStoredSpace(db, binding.agentId)?.removed) {
    await locks.hold(worktreeLock(binding.agentId), async () => {
      if (getStoredSpace(db, binding.agentId)?.removed) await removeNativeTaskWorktrees(db, binding.agentId, true);
    }, { waitMs: 150 }).catch(reportCleanup('removeNativeTaskWorktrees'));
  }
}

export async function tidy(ctx, agentId, waitMs, { staleCutoffMs } = {}) {
  const { db, home, locks } = ctx;
  let removed = false, keptReason = '';
  await locks.hold(worktreeLock(agentId), async () => {
    const row = getWorktreeWithRoute(db, agentId);
    const present = json(row?.space);
    const route = json(row?.route);
    if (present && !present.removed) {
      const turn = getLatestTurn(db, agentId);
      const recorded = getLatestRecordedEvidence(db, agentId);
      const settledTurn = ['done', 'failed', 'stopped'].includes(turn.state);
      let mergedLatest = false, staleEligible = false, staleInfo = null, mergedBranch = '', expectedBranchTip = '';
      if (!route?.discarded && settledTurn &&
          !(present.captureFailedTurn >= turn.id) &&
          (present.examined >= turn.id || recorded?.turn === turn.id)) {
        const check = await mergedIntoCheckoutHead(present).catch(() => null);
        mergedLatest = Boolean(check?.eligible);
        mergedBranch = check?.branch || '';
        expectedBranchTip = check?.expectedBranchTip || '';
        if (!mergedLatest && staleCutoffMs !== undefined && staleCutoffMs !== null) {
          staleInfo = await staleSafeToRemove(present, staleCutoffMs).catch(() => null);
          staleEligible = Boolean(staleInfo?.eligible);
          expectedBranchTip = staleInfo?.expectedBranchTip || '';
        }
      }
      if (mergedLatest || staleEligible) {
        await removeWorkspace(home, agentId, present);
        const removedSpace = {
          ...present,
          removed: now(),
          ...(mergedLatest
            ? { merged: true, mergedBranch: mergedBranch || undefined }
            : {
                stale: true,
                ...(staleInfo?.inCheckoutHead ? { staleInCheckout: true } : {}),
                ...(staleInfo?.commit ? { staleCommit: staleInfo.commit } : {}),
                ...(staleInfo?.refs?.length ? { staleRefs: staleInfo.refs } : {}),
                ...(staleInfo?.squashMergedInto ? { staleSquashMergedInto: staleInfo.squashMergedInto } : {}),
              }),
          ...(expectedBranchTip ? { branchTip: expectedBranchTip } : {}),
        };
        storeSpace(db, agentId, removedSpace);
        const branchKept = await removeBranch(removedSpace, removedSpace.branch, expectedBranchTip);
        storeSpace(db, agentId, { ...removedSpace, branchTip: undefined, branchKept: branchKept || undefined });
        if (!branchKept) await forgetOwner(removedSpace.repo, agentId).catch(() => {});
        await removeNativeTaskWorktrees(db, agentId, true);
        removed = true;
        keptReason = '';
      }
    }
    const space = getStoredSpace(db, agentId);
    if (space?.removed && space.branchTip) {
      const branchKept = await removeBranch(space, space.branch, space.branchTip);
      storeSpace(db, agentId, { ...space, branchTip: undefined, branchKept: branchKept || space.branchKept || undefined });
      if (!branchKept) await forgetOwner(space.repo, agentId).catch(() => {});
      await removeNativeTaskWorktrees(db, agentId, true);
    }
  }, { waitMs });
  return { removed, keptReason };
}

export async function retireUnedited(ctx, agentId, finishing = false, waitMs) {
  const { db, home, locks } = ctx;
  const initialSpace = getStoredSpace(db, agentId);
  if (!initialSpace || initialSpace.removed || initialSpace.branchTip) return false;
  return locks.hold(worktreeLock(agentId), async () => {
    const space = getStoredSpace(db, agentId);
    if (!space || space.removed || space.branchTip) return false;
    const turn = getLatestTurn(db, agentId);
    const present = await lstat(space.worktree).then(() => true, (e) => (e.code === 'ENOENT' ? false : true));
    const tip = space.branch ? await branchTip(space.repo, space.branch).catch(() => '') : '';
    if (present) {
      if (!(finishing ? ['running', 'stopping'] : ['done', 'failed', 'stopped']).includes(turn.state)) return false;
      if (await isWorktreeLocked(space.repo, space.worktree)) return false;
      if (!(await unchanged(space))) return false;
      if (tip && (await commitsAhead(space.repo, space.head, tip).catch(() => 1)) > 0) return false;
    } else {
      // Directory is already gone on disk (e.g. runner crashed mid-retire after `git worktree remove`
      // or after branch deletion). Reconcile so Claude is never left pointing at a missing path.
      if (!(finishing ? ['running', 'stopping'] : ['done', 'failed', 'stopped', 'unknown']).includes(turn.state)) return false;
      if (await isWorktreeLocked(space.repo, space.worktree)) return false;
      if (tip && (await commitsAhead(space.repo, space.head, tip).catch(() => 1)) > 0) return false;
    }
    await removeWorkspace(home, agentId, space);
    const branchKept = space.branch && tip ? await removeBranch(space, space.branch, space.head) : '';
    storeSpace(db, agentId, { ...space, removed: now(), unedited: true, ...(branchKept ? { branchKept } : {}) });
    if (!branchKept) await forgetOwner(space.repo, agentId).catch(() => {});
    await removeNativeTaskWorktrees(db, agentId, true);
    return true;
  }, { waitMs });
}

export async function tidyProject(ctx, project, alsoAgents = [], waitMs) {
  const failed = new Map();
  const owed = listOwedTidyAgents(ctx.db, project);
  for (const agentId of new Set([...alsoAgents, ...owed.map((row) => row.agent)])) {
    const result = await tidy(ctx, agentId, waitMs).catch((error) => ({ removed: false, keptReason: error.message }));
    if (!result.removed && result.keptReason) failed.set(agentId, result.keptReason);
  }
  return failed;
}

export async function tidyMergedProject(ctx, project, { exclude = [], staleCutoffMs } = {}) {
  const candidates = listMergedTidyCandidates(ctx.db, project);
  if (!candidates.length) return [];
  const skip = new Set(exclude);
  const removed = [];
  for (const { agent: agentId } of candidates) {
    if (skip.has(agentId)) continue;
    const result = await tidy(ctx, agentId, 0, { staleCutoffMs }).catch((error) => {
      reportCleanup('tidy')(error);
      return null;
    });
    if (result?.removed) removed.push(agentId);
  }
  return removed;
}

// Explicit discard matching native Claude Code's removeAgentWorktree (`ewe` with `Qua`):
// respect Git worktree locks (never `--force --force`), observe which branch is checked out
// in the worktree before removing it, remove with single `--force`, and delete the branch
// with `git branch -D` iff it was the checked-out branch.
export async function dispose(ctx, agentId, guard) {
  const { db, home, locks } = ctx;
  return locks.hold(worktreeLock(agentId), async () => {
    const initialSpace = getStoredSpace(db, agentId);
    if (initialSpace && !initialSpace.removed && await isWorktreeLocked(initialSpace.repo, initialSpace.worktree)) {
      throw Error('Cannot discard ' + initialSpace.worktree + ': the worktree is locked in Git. Unlock it first with git worktree unlock.');
    }
    transaction(db, () => {
      guard?.();
      markAgentDiscarded(db, agentId, now());
    });
    const space = getStoredSpace(db, agentId);
    if (!space) {
      const agent = getAgent(db, agentId);
      const dir = json(agent?.route)?.directory || agent?.root;
      const repo = dir && await repositoryOf(dir).catch(() => null);
      if (repo && await madeHere(home, repo, agentId).catch(() => false)) {
        const removal = await removeOwnedWorkspace(home, agentId, repo);
        if (removal.locked) throw Error('Cannot discard the worktree: it is locked in Git.');
        if (!removal.skippedUnowned) await forgetOwner(repo, agentId);
      }
      return removeNativeTaskWorktrees(db, agentId);
    }
    const present = Boolean(!space.removed && await lstat(space.worktree).then(() => true, () => false));
    const checkedOutBranch = space.branch && present
      ? await git(space.worktree, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')
      : '';
    let skippedUnowned = false;
    if (!space.removed) {
      await removeWorkspace(home, agentId, space);
    } else {
      const removal = await removeOwnedWorkspace(home, agentId, space.repo, space.worktree);
      if (removal.locked) throw Error('Cannot discard ' + space.worktree + ': the worktree is locked in Git.');
      skippedUnowned = removal.skippedUnowned;
    }
    let branchKept = '';
    if (space.branch) {
      if (checkedOutBranch === space.branch) {
        branchKept = await removeBranchDirect(space, space.branch);
      } else if (space.branchTip) {
        branchKept = await removeBranch(space, space.branch, space.branchTip);
      } else {
        const tip = await branchTip(space.repo, space.branch).catch(() => '');
        if (tip) {
          if (!present && await commitsOnOtherRef(space.repo, tip, space.head, space.branch).catch(() => false)) {
            branchKept = await removeBranch(space, space.branch, tip);
          } else {
            branchKept = 'The branch ' + space.branch + ' was not checked out in the worktree, so it was kept.';
          }
        }
      }
    }
    if (!skippedUnowned && !branchKept) await forgetOwner(space.repo, agentId);
    storeSpace(db, agentId, {
      ...space,
      removed: space.removed || now(),
      branchTip: undefined,
      branchKept: branchKept || space.branchKept,
    });
    return removeNativeTaskWorktrees(db, agentId);
  });
}

// Non-explicit removal for Settings Clear, matching native Claude Code's `ewe` + `to`/`mSc`:
// a dirty, locked, or unverified worktree, or one with commits not on another branch/remote,
// is kept intact (directory, branch, and owner note) and reported in leftover.
export async function disposeNonExplicit(ctx, agentId) {
  const { db, home, locks } = ctx;
  return locks.hold(worktreeLock(agentId), async () => {
    const space = getStoredSpace(db, agentId);
    const nativeLeftover = await removeNativeTaskWorktrees(db, agentId);
    if (!space || space.removed) {
      if (space?.removed && space.branchTip) {
        const kept = await removeBranch(space, space.branch, space.branchTip).catch(() => 'Could not remove branch.');
        if (!kept) await forgetOwner(space.repo, agentId).catch(() => {});
      }
      return nativeLeftover;
    }
    const keep = (error) => [
      { path: space.worktree, ...(space.branch ? { branch: space.branch } : {}), error },
      ...nativeLeftover,
    ];
    if (await isWorktreeLocked(space.repo, space.worktree)) {
      return keep('Worktree is locked in Git and was kept.');
    }
    const present = await lstat(space.worktree).then(() => true, (e) => (e.code === 'ENOENT' ? false : null));
    if (present === null) return keep('Could not inspect worktree directory.');
    if (present) {
      let wtHead = '';
      let checkedOutBranch = '';
      try {
        await verifyWorkspace(space);
        wtHead = await git(space.worktree, ['rev-parse', 'HEAD']);
        if (!(await worktreeCleanAt(space, wtHead))) {
          return keep('Worktree has uncommitted or unverified changes and was kept.');
        }
        if (!(await commitsOnOtherRef(space.repo, wtHead, space.head, space.branch))) {
          return keep('Worktree has commits not on another branch and was kept.');
        }
        checkedOutBranch = space.branch
          ? await git(space.worktree, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')
          : '';
      } catch (error) {
        return keep('Could not verify worktree is clean: ' + error.message);
      }
      const removal = await removeOwnedWorkspace(home, agentId, space.repo, space.worktree);
      if (removal.locked || removal.skippedUnowned) {
        return keep('Worktree could not be removed automatically and was kept.');
      }
      let branchKept = '';
      if (space.branch) {
        if (checkedOutBranch === space.branch) {
          branchKept = await removeBranchDirect(space, space.branch);
        } else if (await branchTip(space.repo, space.branch).catch(() => '')) {
          branchKept = 'The branch ' + space.branch + ' was not checked out in the worktree, so it was kept.';
        }
      }
      if (!branchKept) await forgetOwner(space.repo, agentId).catch(() => {});
      return branchKept
        ? [{ path: space.worktree, branch: space.branch, error: branchKept }, ...nativeLeftover]
        : nativeLeftover;
    }
    // Missing directory on disk: only remove branch if its commits are on another branch/remote.
    const removal = await removeOwnedWorkspace(home, agentId, space.repo, space.worktree);
    if (removal.locked || removal.skippedUnowned) {
      return keep('Worktree registration could not be removed automatically.');
    }
    const tip = space.branch ? await branchTip(space.repo, space.branch).catch(() => '') : '';
    if (tip) {
      const safe = await commitsOnOtherRef(space.repo, tip, space.head, space.branch).catch(() => false);
      if (!safe || await branchCheckedOutElsewhere(space.repo, space.branch).catch(() => true)) {
        return keep('Branch ' + space.branch + ' has commits not on another branch or is checked out, so it was kept.');
      }
      const branchKept = await removeBranch(space, space.branch, tip);
      if (branchKept) return keep(branchKept);
    }
    await forgetOwner(space.repo, agentId).catch(() => {});
    return nativeLeftover;
  });
}

export async function removeAgentFiles(home, agentIds) {
  const kept = [];
  for (const agentId of agentIds)
    await rm(join(home, 'shared', 'recipients', agentId), { recursive: true, force: true })
      .catch((error) => kept.push({ path: join(home, 'shared', 'recipients', agentId), error: error.message }));
  return kept;
}

export async function reconcileAtStart(ctx, session) {
  if (typeof session !== 'string' || !session) return;
  const at = now();
  if (!claimStoreReconcile(ctx.db, ctx.root, session, at, at - 30 * 24 * 3600 * 1000)) return;
  await reconcileStore(ctx).catch(reportCleanup('reconcileStore'));
}

async function reconcileStore(ctx) {
  const { db, root, home, locks } = ctx;
  const until = now() + 5000;
  const repo = await repositoryOf(root);
  const recorded = (agentId) => agentExists(db, agentId);
  const staleCutoffMs = await staleCleanupCutoff(root).catch(() => null);
  await tidyProject(ctx, root, [], 0);
  await tidyMergedProject(ctx, root, { staleCutoffMs });
  const finished = listUneditedFinishedAgents(db, root);
  for (const { agent } of finished) {
    if (now() > until) break;
    await retireUnedited(ctx, agent, false, 0).catch(reportCleanup('retireUnedited'));
  }
  if (repo) await reconcileRepository(home, repo, {
    recorded, until, staleCutoffMs,
    hasSpace: (agentId) => Boolean(getStoredSpace(db, agentId)),
    spaceRemoved: (agentId) => Boolean(getStoredSpace(db, agentId)?.removed),
    active: (agentId) => hasActiveAgentTurn(db, agentId),
    recordedPrefix: (prefix) => agentPrefixExists(db, prefix),
    exclusively: (agentId, operation) => locks.hold(worktreeLock(agentId), operation, { waitMs: 0 }).catch(unlessBusy),
  });
}
