import { transaction } from './database.mjs';
import { findAgent, listProjectAgentIds } from './agent-store.mjs';
import { getLatestTurn } from './turn-store.mjs';
import { getStoredSpace } from './worktree-store.mjs';
import {
  dispose,
  disposeNonExplicit,
  projectLock,
  removeAgentFiles,
  tidyMergedProject,
  tidyProject,
  worktreeLock,
} from './agent-worktree.mjs';
import { editTurnRefusal } from './agent-eligibility.mjs';
import { deleteProjectHistory, projectHistory } from './project-history.mjs';

export async function discard(ctx, input) {
  const { db, root, home } = ctx;
  const agent = findAgent(db, root, input.agentId, input.session);
  const nativeLeftover = await dispose(ctx, agent.id, () => {
    const turn = getLatestTurn(db, agent.id);
    const refusal = editTurnRefusal(db, turn, input.session);
    if (refusal) throw Error(refusal);
    if (input.expectedTurn !== undefined && turn.id !== input.expectedTurn) {
      throw Error('This agent has moved to a different turn. Check its latest result before discarding it.');
    }
  });
  await tidyProject(ctx, agent.root);
  await tidyMergedProject(ctx, agent.root);
  const leftover = [...nativeLeftover, ...(await removeAgentFiles(home, [agent.id]))];
  const branchKept = getStoredSpace(db, agent.id)?.branchKept;
  return { agentId: agent.id, removed: true, ...(branchKept ? { branchKept } : {}), ...(leftover.length ? { leftover } : {}) };
}

async function lockHeldByOther(locks, name) {
  if (locks.isMine(name)) return false;
  return locks.held(name);
}

// Clearing history interlocks with projectLock -> worktreeLocks, applies native's
// non-explicit removal rule to each worktree (keeping dirty, locked, or unmerged worktrees),
// then deletes the project's saved activity records.
export async function clearHistory(ctx, input) {
  const { db, root, home, locks } = ctx;
  if (input.confirm === undefined) {
    const { preview, agentIds } = transaction(db, () => ({
      preview: projectHistory(db, root),
      agentIds: listProjectAgentIds(db, root),
    }));
    let busy = preview.busy;
    if (!busy && await lockHeldByOther(locks, projectLock(root))) busy = true;
    if (!busy) {
      for (const id of agentIds) {
        if (await lockHeldByOther(locks, worktreeLock(id))) { busy = true; break; }
      }
    }
    return { ...preview, busy };
  }

  const clearBusy = { busy: 'Another operation is working on this project. Try again before clearing history.' };
  return locks.hold(projectLock(root), async () => {
    const agentIds = transaction(db, () => {
      projectHistory(db, root, input.confirm);
      return listProjectAgentIds(db, root);
    });
    const kept = [];
    for (const id of agentIds) kept.push(...await disposeNonExplicit(ctx, id));
    const cleared = transaction(db, () => {
      const { turns } = projectHistory(db, root, input.confirm);
      deleteProjectHistory(db, root);
      return turns;
    });
    const leftover = [...kept, ...(await removeAgentFiles(home, agentIds))];
    return {
      project: root,
      cleared,
      ...(leftover.length ? { leftover } : {}),
    };
  }, clearBusy);
}
