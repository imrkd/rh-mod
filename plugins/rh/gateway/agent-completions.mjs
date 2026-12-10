import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseJson as json } from './database.mjs';
import { getAgent } from './agent-store.mjs';
import {
  getBatchTurnsInRoot,
  getLatestTurn,
  getPartialAnswer,
  getTurnAgentRoute,
  getTurnCompletionSummary,
  getTurnResult,
  isTerminalState as terminal,
  listAgentTurnsUpTo,
  listNativeProgressObservations,
  previewText as preview,
} from './turn-store.mjs';
import {
  findOwnedReceipt,
  findSessionOwnedReceipt,
  hasReceiptRunOwner,
  listReceiptTurns,
} from './receipt-store.mjs';
import {
  getLatestRecordedEvidence,
  getPresentSpace,
  getStoredSpace,
  getTurnEvidenceDetail,
  isUnfinishedTurnUnexamined,
} from './worktree-store.mjs';
import { recordUnfinishedTurn } from './agent-worktree.mjs';
import { revisionRetired } from './worktree-edits.mjs';
import { needed } from './agent-eligibility.mjs';
import { elapsed, projectEdits, turnEvidence, usageThrough } from './agent-views.mjs';
import { stop } from './agent-steering.mjs';
import { pendingPermissions } from './agent-permissions.mjs';
import { pendingQuestion, turnOwner } from './steering.mjs';
import { observedState as observed, reconcileRunners } from './turn-lifecycle.mjs';
import { completionLabel } from '../models.js';

// A receipt identifies the exact turns that Claude launched, even after a follow-up.
export async function nextCompletion(ctx, { requests, seenPermissions = [], skipPermissions, session, omitAnswer, finalOnly }) {
  const { db, root } = ctx;
  const callerSession = typeof session === 'string' && session ? session : '';
  const readResults = omitAnswer === true
    ? async (rows, receiptRoot) => completionSummary(db, rows, receiptRoot)
    : (rows, receiptRoot) => resultAgents(ctx, rows, receiptRoot);
  for (const requestId of requests) {
    const receipt = findOwnedReceipt(db, root, requestId, callerSession);
    if (!receipt) continue;
    const receiptRoot = receipt.root;
    if (receipt?.batch === 'cleared') return { requestId, cleared: true };
    const owner = receipt?.session;
    if (callerSession && owner !== callerSession) continue;
    const rows = listReceiptTurns(db, receiptRoot, requestId);
    if (!rows.length) continue;
    const states = rows.map((row) => observed(row));
    // A laptop can sleep while its runner is alive. A missed heartbeat alone
    // must not consume the receipt before the actual result arrives.
    if (rows.some((row, i) => states[i] === 'unknown' && row.state !== 'unknown') &&
        hasReceiptRunOwner(db, receiptRoot, requestId))
      continue;
    if (!finalOnly) for (const [i, row] of rows.entries()) {
      if (states[i] === 'running' && owner && owner === callerSession) {
        const question = pendingQuestion(db, row.id, true);
        if (question) return { requestId, agentId: row.agent, question };
      }
      if (skipPermissions === true || states[i] !== 'running' || (owner && owner !== callerSession)) continue;
      const pending = pendingPermissions(db, root, callerSession, row.id);
      const permission = pending.find((p) => !seenPermissions.includes(p.id));
      if (permission) return { requestId, permission };
    }
    if (!states.every(terminal)) continue;
    const agents = await readResults(rows, receiptRoot, callerSession);
    const { route, model } = getTurnAgentRoute(db, rows[0].id);
    const r = json(route);
    return {
      requestId,
      agents,
      noticeLabel: completionLabel({ ...r, model: model || r.model }),
      ...(finalOnly ? { elapsedMs: elapsed(rows[0]) } : {}),
    };
  }
  return null;
}

function turnSupersededState(db, agentId, turnId) {
  const latestTurn = getLatestTurn(db, agentId);
  const latestState = latestTurn ? observed(latestTurn) : '';
  const newerTurnRunning = Boolean(
    latestTurn && latestTurn.id > turnId && (!terminal(latestState) || latestState === 'unknown'),
  );
  const latestEvidence = getLatestRecordedEvidence(db, agentId);
  const stored = getStoredSpace(db, agentId);
  const newerCaptureFailed = Boolean(latestTurn && latestTurn.id > turnId && stored?.captureFailedTurn >= latestTurn.id);
  const superseded = Boolean((latestEvidence && latestEvidence.turn > turnId) || newerTurnRunning || newerCaptureFailed);
  return { latestEvidence, superseded, newerTurnRunning };
}

async function resultAgents(ctx, rows, receiptRoot) {
  const { db, root } = ctx;
  const answerLimit = 30000;
  return Promise.all(rows.map(async (t) => {
    const state = observed(t);
    const { agentId, route, reply, bytes, ...result } = getTurnResult(db, t.id, receiptRoot, answerLimit);
    const answer = preview(reply, bytes, answerLimit);
    const r = json(route);
    const partial = state === 'unknown' && getPartialAnswer(db, t.id, 10000);
    const presentSpace = getPresentSpace(db, agentId);
    const presentOnDisk = Boolean(presentSpace?.worktree && existsSync(presentSpace.worktree));
    const inProject = projectEdits(db, r, t.id);
    const turns = listAgentTurnsUpTo(db, agentId, t.id);
    const owner = receiptRoot === root ? undefined : turnOwner(db, t.id);
    const usageTotal = usageThrough(receiptRoot === root ? turns : turns.filter((turn) => turnOwner(db, turn.id) === owner));
    const { latestEvidence, superseded, newerTurnRunning } = turnSupersededState(db, agentId, t.id);
    const space = state === 'unknown' && !superseded && presentOnDisk ? presentSpace : null;
    const work = turnEvidence(db, t.id, 1200, { superseded, newerTurnRunning });
    const retainedLocation = !work && !superseded && presentSpace && !presentSpace.removed && !r.discarded
      ? {
          ...(presentOnDisk ? { worktreePath: presentSpace.worktree } : {}),
          ...(presentSpace.repo ? { repoRoot: presentSpace.repo } : {}),
          ...(presentSpace.branch ? { worktreeBranch: presentSpace.branch } : {}),
        }
      : {};
    let priorPending;
    if (!work && !superseded && r.workspace === 'worktree' && !r.discarded && latestEvidence?.evidence.fileCount > 0) {
      const stored = getStoredSpace(db, agentId);
      if (stored && !revisionRetired(stored, latestEvidence.turn)) {
        const storedOnDisk = Boolean(stored.worktree && existsSync(stored.worktree));
        priorPending = {
          turn_id: latestEvidence.turn,
          ...(latestEvidence.evidence.branch ? { worktreeBranch: latestEvidence.evidence.branch } : {}),
          ...(storedOnDisk ? { worktreePath: stored.worktree } : {}),
          ...(stored.repo ? { repoRoot: stored.repo } : {}),
          fileCount: latestEvidence.evidence.fileCount,
          ...(latestEvidence.evidence.incomplete ? { incomplete: true } : {}),
        };
      }
    }
    return {
      agentId, ...result, turn_id: t.id,
      answer: reply === null ? null : answer.text,
      // Claude reads this name; it is the model the agent ran, as in the finish notice.
      agent: completionLabel({ ...r, model: getAgent(db, agentId)?.model || r.model }),
      state,
      usageTotal,
      ...(partial?.text ? { partialOutput: partial.text, ...(partial.clipped ? { partialOutputTruncated: true } : {}) } : {}),
      ...(space ? { workspace: space.cwd } : {}),
      work,
      ...(newerTurnRunning ? { newerTurnRunning: true } : {}),
      ...retainedLocation,
      ...(priorPending ? { priorPending } : {}),
      ...(inProject ? { projectEdits: inProject } : {}),
      ...(r.workspace === 'project' && !inProject ? { workspaceMode: 'project' } : {}),
      ...(answer.clipped ? { truncated: true } : {}),
    };
  }));
}

function completionSummary(db, rows, receiptRoot) {
  return rows.map((row) => {
    const agent = getTurnCompletionSummary(db, row.id, receiptRoot);
    const detail = getTurnEvidenceDetail(db, row.id);
    const data = json(detail?.data);
    const space = json(detail?.space) || getStoredSpace(db, agent.id);
    const route = json(detail?.route);
    const retired = Boolean(space && revisionRetired(space, row.id));
    const { superseded, newerTurnRunning } = turnSupersededState(db, agent.id, row.id);
    const hasCommits = data?.commitsAhead !== undefined
      ? data.commitsAhead > 0
      : Boolean(data?.commit && (data.base || space?.head) && data.commit !== (data.base || space?.head));
    const hasPendingProposal = Boolean(
      (data?.fileCount > 0 || data?.uncommitted || hasCommits) &&
      !retired &&
      !superseded &&
      !route?.discarded,
    );
    const retainedWorktree = Boolean(
      space &&
      !space.removed &&
      !space.unedited &&
      !superseded &&
      !route?.discarded,
    );
    const branchName = data?.branch || (retainedWorktree ? space?.branch : '');
    const pathPresent = Boolean(space?.worktree && existsSync(space.worktree));
    return {
      agentId: agent.id,
      agent: completionLabel(agent)?.slice(0, 160),
      turn_id: row.id,
      state: observed(row),
      ...(agent.workspace ? { workspace: agent.workspace } : {}),
      hasPendingProposal,
      ...(superseded ? { superseded: true } : {}),
      ...(newerTurnRunning ? { newerTurnRunning: true } : {}),
      ...(data?.uncommitted ? { uncommitted: true } : {}),
      ...(data?.uncapturedOnDisk ? { uncapturedOnDisk: true } : {}),
      ...(hasPendingProposal && data?.ignoredFiles?.length ? { ignoredFiles: data.ignoredFiles } : {}),
      ...((hasPendingProposal || retainedWorktree) && branchName ? { worktreeBranch: branchName } : {}),
      ...((hasPendingProposal || retainedWorktree) && pathPresent ? { worktreePath: space.worktree } : {}),
      ...((hasPendingProposal || retainedWorktree) && space?.repo ? { repoRoot: space.repo } : {}),
    };
  });
}

// A relay reads one exact, session-owned receipt. These polls bypass the
// generic worktree maintenance path: an unrelated Git command must not stall
// the engine's progress or stop report.
export async function waitForNative(ctx, action, input) {
  const { db, root } = ctx;
  const progress = action === 'wait-native-progress';
  const requestId = needed(input.requestId, 'return receipt');
  const session = needed(input.session, 'owning conversation');
  // A transient read pays its backoff here, outside the engine's step clock.
  if (progress && Number.isSafeInteger(input.retryAfterMs) && input.retryAfterMs > 0)
    await delay(Math.min(1200, input.retryAfterMs));
  const cap = progress ? 30000 : 4000;
  const until = Date.now() + (Number.isFinite(input.waitMs) ? Math.max(0, Math.min(cap, input.waitMs)) : cap);
  let after = Number.isSafeInteger(input.after) && input.after > 0 ? input.after : 0;
  // Unlike a long-running gateway command, a busy write lock is a retryable
  // progress read, not a reason to spend the stop report's deadline.
  db.exec('PRAGMA busy_timeout=200');
  for (;;) {
    const record = findSessionOwnedReceipt(db, root, requestId, session);
    if (!record || record.batch === 'cleared') return { problem: 'missing' };
    reconcileRunners(db, record.root);
    const turns = getBatchTurnsInRoot(db, record.batch, record.root);
    if (turns.length !== 1) return { problem: 'missing' };
    if (!progress && input.stopTurn !== undefined) {
      if (turns[0].id !== input.stopTurn) throw Error('This task does not own that agent turn.');
      await stop(ctx, turns[0].agent, session, input.stopTurn);
      return { stopped: true };
    }
    if (progress) {
      const events = listNativeProgressObservations(db, turns[0].id, after);
      // Never combine a page of transcript rows with the potentially large
      // answer. Drain the rows in order, then return the receipt on its own.
      if (events.length) return {
        after: events.at(-1).id,
        events: events.map(({ kind, data, bytes }) => {
          const item = preview(data, bytes, 4000);
          return { kind, body: item.text + (item.clipped ? '…' : '') };
        }),
      };
    }
    if (!terminal(turns[0].state) && observed(turns[0]) === 'unknown') return { problem: 'unresponsive' };
    if (['stopped', 'failed', 'unknown'].includes(turns[0].state)) {
      const unexamined = isUnfinishedTurnUnexamined(db, turns[0].agent, turns[0].id);
      if (unexamined && (await recordUnfinishedTurn(ctx, turns[0].agent, turns[0].id)) === 'busy') {
        const left = until - Date.now();
        if (left <= 0) return progress ? { after, events: [] } : null;
        await delay(Math.min(650, left));
        continue;
      }
    }
    const receipt = await nextCompletion(ctx, { requests: [requestId], session, finalOnly: true });
    if (receipt) return progress ? { after, events: [], receipt } : receipt;
    const left = until - Date.now();
    if (left <= 0) return progress ? { after, events: [] } : null;
    await delay(Math.min(650, left));
  }
}
