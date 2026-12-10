import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseJson as json } from './database.mjs';
import {
  findAgent,
  getAgentInProject,
  listActiveChatAgents,
  listActiveLoopAgentIds,
  listAgentsByRun,
  listProjectAgents,
  listSessionAgents,
} from './agent-store.mjs';
import {
  getAgentTurn,
  getCompletedTurnReply,
  getLastObservationAt,
  getPartialAnswer,
  getPendingTurnPermission,
  getTurnBrief,
  getTurnGatewayRevision,
  getTurnSilence,
  isTerminalState as terminal,
  listAgentTurnReplies,
  listAgentTurns,
  listBatchTurns,
  listTurnHistory,
  previewText as preview,
} from './turn-store.mjs';
import { getChatReturnState, getReceiptOp } from './receipt-store.mjs';
import {
  getLatestRecordedEvidence,
  getPresentSpace,
  getStoredSpace,
  getTurnEvidenceDetail,
  getTurnEvidenceFileCount,
} from './worktree-store.mjs';
import { projectLock, recordUnfinished } from './agent-worktree.mjs';
import {
  followupSessionRefusal,
  followupStateRefusal,
  needed,
  requireOutput,
} from './agent-eligibility.mjs';
import { pendingPermissions } from './agent-permissions.mjs';
import { editedPaths, workSummary } from './agent-steps.mjs';
import { gatewayCodeRevision } from './code-revision.mjs';
import { ACTIVITY_RESPONSE_BYTES, activityMessageChunk, activityPage } from './observations.mjs';
import { conversationRunRoot } from './project.mjs';
import { instructionReceipts, isSecretQuestion, pendingQuestion, turnOwner } from './steering.mjs';
import { utf8Prefix } from './text-preview.mjs';
import { observedState as observed, reconcileRunners, silenceMs } from './turn-lifecycle.mjs';
import { revisionRetired } from './worktree-edits.mjs';
import { outcomeState } from '../agent-status.js';
import { addTurnUsage, countTurn, emptyUsage } from '../token-usage.js';

const now = () => Date.now();

export function elapsed(t) {
  const end = t.ended || (observed(t) === 'unknown' ? t.heartbeat || t.created : now());
  return t.started ? Math.max(0, end - t.started) : 0;
}

export function usageThrough(turns) {
  const totals = emptyUsage();
  for (const turn of turns) {
    const running = ['queued', 'running', 'stopping'].includes(observed(turn));
    if (countTurn(turn, running)) addTurnUsage(totals, json(turn.usage), running, elapsed(turn));
  }
  return totals;
}

// An agent in the project folder has no worktree: what it edits is already in the checkout.
// Claude is told which files its steps named, since nothing else will show them.
export function projectEdits(db, route, turn) {
  if (route.workspace !== 'project') return;
  const files = editedPaths(db, turn);
  if (!files.length) return;
  let bytes = 0;
  const listed = [];
  for (const file of files.slice(0, 40)) {
    bytes += Buffer.byteLength(JSON.stringify(file));
    if (bytes > 32000) break;
    listed.push(file);
  }
  return {
    files: listed,
    fileCount: files.length,
    note: 'This agent ran in the project folder, so these edits are already in the checkout. Edits made by a shell command are not listed.',
  };
}

function staleRemovedNote(space, commit) {
  const what = space.branchKept ? 'The stale worktree was removed' : 'The stale worktree and branch were removed';
  const sha = commit ? commit.slice(0, 12) : '';
  const refs = Array.isArray(space.staleRefs) ? space.staleRefs : [];
  if (refs.length) {
    const shown = refs.slice(0, 3).join(', ') + (refs.length > 3 ? ' and ' + (refs.length - 3) + ' more' : '');
    return what + '; ' + (sha ? 'commit ' + sha + ' is' : 'its commit is') +
      ' not in the project checkout’s HEAD and is still on ' + shown + '.';
  }
  if (space.staleSquashMergedInto) {
    return what + '; its changes were squash-merged into ' + space.staleSquashMergedInto +
      ' and are not in the project checkout’s HEAD.';
  }
  return what + '; ' + (sha ? 'commit ' + sha + ' is' : 'its commit is') + ' not in the project checkout’s HEAD.';
}

export function turnEvidence(db, turn, limit = 1400, { superseded = false, newerTurnRunning = false } = {}) {
  const row = getTurnEvidenceDetail(db, turn);
  const data = json(row?.data);
  if (!data) return;
  const space = json(row.space), prepared = space.preparation;
  const route = json(row.route);
  const retired = revisionRetired(space, turn);
  const removing = Boolean(route.discarded);
  const unedited = Boolean(space.unedited) && turn >= (space.firstTurn ?? 0);
  const isMerged = Boolean(space.merged && retired);
  const isStaleRemoved = Boolean(space.stale && retired);
  const isStaleIntegrated = Boolean(isStaleRemoved && space.staleInCheckout);
  const isStaleUnintegrated = Boolean(isStaleRemoved && !space.staleInCheckout);
  const { branch, commit, workspace, fingerprints: _fp, commitsAhead: _ca, ...recorded } = data;
  const staleCommit = space.staleCommit || commit;
  const inspectBase = data.base || space.head;
  const hasCommits = data.commitsAhead !== undefined
    ? data.commitsAhead > 0
    : Boolean(commit && inspectBase && commit !== inspectBase);
  const hasChanges = Boolean(data.fileCount || data.uncommitted || hasCommits);
  const retained = !retired && !unedited && !removing;
  const pathPresent = Boolean(workspace && existsSync(workspace));
  const inspectCmd = hasCommits && !data.uncommitted
    ? 'git diff ' + inspectBase.slice(0, 12) + '..' + commit.slice(0, 12)
    : '';
  return {
    ...recorded,
    ...(retained ? {
      ...(!newerTurnRunning && pathPresent ? { worktreePath: workspace } : {}),
      ...(!newerTurnRunning && space.repo ? { repoRoot: space.repo } : {}),
      ...(!newerTurnRunning && branch ? { worktreeBranch: branch } : {}),
      ...(commit ? { commit } : {}),
      ...(!newerTurnRunning && inspectCmd ? { inspect: inspectCmd } : {}),
      ...(!newerTurnRunning && prepared?.linkedPaths?.length ? { linkedDirectories: prepared.linkedPaths } : {}),
    } : {}),
    ...(isStaleUnintegrated ? {
      ...(staleCommit ? { commit: staleCommit } : {}),
      ...(space.staleRefs?.length ? { refs: space.staleRefs } : {}),
      ...(space.staleSquashMergedInto ? { squashMergedInto: space.staleSquashMergedInto } : {}),
    } : {}),
    application:
      unedited
        ? 'no changes'
        : removing
          ? space.removed ? 'removed' : 'removal pending'
        : isMerged
          ? 'merged'
        : isStaleIntegrated
          ? 'integrated'
        : retired
          ? 'removed'
        : hasChanges
          ? 'in worktree'
        : retained
          ? 'retained'
          : 'no changes',
    ...(superseded ? { superseded: true } : {}),
    ...(newerTurnRunning ? { newerTurnRunning: true } : {}),
    ...(data.incomplete ? { turnState: row.state, ...(row.error ? { reason: row.error } : {}) } : {}),
    ...(retired ? { workspaceRemoved: true } : {}),
    ...(unedited ? { worktree: 'This agent changed nothing, so its worktree was removed. A follow-up gets a new worktree from HEAD.' } : {}),
    ...(isStaleUnintegrated ? { worktree: staleRemovedNote(space, staleCommit) } : {}),
    ...(prepared?.turn === turn && prepared.note ? { preparation: prepared.note } : {}),
    files: data.files.slice(0, Math.max(2, Math.floor(limit / 60))),
    preview: data.preview.slice(0, limit),
  };
}

export function agentView(ctx, agentId, full = true, session = '', latestOnly = false, turnId) {
  const { db, root, disabled } = ctx;
  const agent = findAgent(db, root, agentId, session, turnId !== undefined ? { turn: turnId } : {}),
    r = json(agent.route);
  const ts = listAgentTurns(db, agent.id),
    latest = ts.at(-1),
    t = turnId !== undefined ? ts.find((turn) => turn.id === turnId) : latest;
  if (!t) throw Error('Turn not found for this agent.');
  const silence = latestOnly && getTurnSilence(db, t.id);
  const nested = agent.root !== root;
  const scopedTs = turnId !== undefined ? ts.filter((turn) => turn.id <= t.id) : ts;
  const visibleTurns = nested ? scopedTs.filter((turn) => turnOwner(db, turn.id) === session) : scopedTs;
  const usageTotal = usageThrough(visibleTurns);
  const mixed = visibleTurns.length !== scopedTs.length;
  const state = outcomeState(observed(t));
  const gatewayRevision = latestOnly && getTurnGatewayRevision(db, t.id);
  const gatewayOnDisk = gatewayRevision && ['running', 'stopping'].includes(state) && gatewayCodeRevision();
  const owner = session || full ? turnOwner(db, t.id) : undefined;
  const returnState = getChatReturnState(db, t.batch);
  const presentSpace = full && getPresentSpace(db, agent.id);
  const presentOnDisk = Boolean(presentSpace?.worktree && existsSync(presentSpace.worktree));
  const space = state === 'unknown' && presentOnDisk ? presentSpace : null;
  const partial = full && state === 'unknown' && getPartialAnswer(db, t.id, 64000);
  const permission = state === 'running' && getPendingTurnPermission(db, t.id);
  const awaitingPermission = !!permission;
  const question = state === 'running' && session && turnOwner(db, t.id) === session ? pendingQuestion(db, t.id) : undefined;
  const rawOutcome = getTurnEvidenceFileCount(db, t.id);
  const outcomeFiles = typeof rawOutcome?.turnFiles === 'number'
    ? rawOutcome.turnFiles
    : (rawOutcome && ts[0].id === t.id && typeof rawOutcome.files === 'number' ? rawOutcome.files : undefined);
  const outcome = outcomeFiles !== undefined ? { files: outcomeFiles } : undefined;
  const inProject = (full || terminal(state)) && projectEdits(db, r, t.id);
  const stored = getStoredSpace(db, agent.id);
  const workspaceRemovedAt = stored?.removed;
  const isLatest = t.id === latest.id;
  const latestState = observed(latest);
  const newerTurnRunning = !isLatest && (!terminal(latestState) || latestState === 'unknown');
  const newerCaptureFailed = !isLatest && Boolean(stored?.captureFailedTurn >= latest.id);
  const superseded = !isLatest && Boolean(getLatestRecordedEvidence(db, agent.id)?.turn > t.id || newerTurnRunning || newerCaptureFailed);
  const work = full ? turnEvidence(db, t.id, undefined, { superseded, newerTurnRunning }) : undefined;
  const retainedLocation = full && !work && !superseded && presentSpace && !presentSpace.removed && terminal(state) && !r.discarded
    ? {
        ...(presentOnDisk ? { worktreePath: presentSpace.worktree } : {}),
        ...(presentSpace.repo ? { repoRoot: presentSpace.repo } : {}),
        ...(presentSpace.branch ? { worktreeBranch: presentSpace.branch } : {}),
      }
    : {};
  return {
    id: agent.id,
    turnId: t.id,
    harness: r.harness,
    adapter: r.adapter,
    ...(r.account
      ? {
          account: r.account,
          ...(r.profileId ? { profileId: r.profileId } : {}),
        }
      : {}),
    model: agent.model || r.model || '',
    effort: r.effort || '',
    provider: r.observedProvider || '',
    run: ts[0].batch,
    ...(session ? { inSession: owner === session } : {}),
    ...(full
      ? {
          receipt: getReceiptOp(db, agent.root, t.batch),
        }
      : {}),
    ...(!mixed && r.taskSummary ? { summary: r.taskSummary } : {}),
    created: ts[0].created,
    started: t.started,
    ended: t.ended,
    brief: mixed ? getTurnBrief(db, visibleTurns[0].id) : agent.brief,
    state,
    ...(r.discarded ? { removalRequestedAt: r.discarded } : {}),
    ...(workspaceRemovedAt ? { workspaceRemovedAt } : {}),
    ...(returnState ? { returnState } : {}),
    ...(space ? { workspace: space.cwd } : {}),
    ...(partial?.text ? { partialOutput: partial.text, ...(partial.clipped ? { partialOutputTruncated: true } : {}) } : {}),
    ...(awaitingPermission ? { awaitingPermission: true, wants: permission.description } : {}),
    ...(question ? {
      awaitingAnswer: true,
      ...(isSecretQuestion(question) ? { awaitingSecretAnswer: true } : {}),
      asks: question.questions.map((q) => q.question).join('\n\n'),
    } : {}),
    elapsedMs: elapsed(t),
    ...(silence ? { longestSilenceMs: silence.milliseconds } : {}),
    ...(gatewayRevision ? { gatewayRevision } : {}),
    ...(gatewayOnDisk ? { gatewayCodeChanged: gatewayOnDisk !== gatewayRevision } : {}),
    usage: json(t.usage),
    usageTotal,
    context: json(t.context),
    activity: t.event,
    error: t.error,
    ...(outcome ? { outcome } : {}),
    ...(full ? { work } : {}),
    ...retainedLocation,
    ...(inProject ? { projectEditCount: inProject.fileCount, ...(full ? { projectEdits: inProject } : {}) } : {}),
    ...(full ? {
      canFollowUp: !(r.discarded || disabled.disabledRoute(r) || followupStateRefusal(db, agent, latest) ||
        followupSessionRefusal(agent, turnOwner(db, latest.id), session, mixed)),
      instructions: instructionReceipts(db, t.id),
      question,
    } : {}),
    turnCount: visibleTurns.length,
    ...(full
      ? {
          turns: listAgentTurnReplies(db, agent.id, t.id, {
            visibleTurnIds: mixed ? visibleTurns.map((turn) => turn.id) : undefined,
            latestOnly,
          }).map((x) => {
            const reply = preview(x.reply, x.bytes, 64000);
            return {
              message: utf8Prefix(x.input, 64000).text,
              turnId: x.id,
              reply: reply.text,
              ...(reply.clipped ? { truncated: true } : {}),
              state: observed(x),
              usage: json(x.usage),
            };
          }),
        }
      : {}),
  };
}

export function batchAgents(ctx, batch, full = true, session, latestOnly = false) {
  return listBatchTurns(ctx.db, batch)
    .map((t) => agentView(ctx, t.agentId, full, session, latestOnly, t.turnId));
}

export async function waitForAgents(ctx, read, ms, project = ctx.root) {
  const end = now() + Math.min(45000, Math.max(0, Number(ms) || 0));
  let value = read();
  while (now() < end) {
    const items = Array.isArray(value) ? value : [value];
    if (items.some((agent) => agent.question || agent.awaitingPermission) || items.every((agent) => terminal(agent.state))) break;
    await delay(Math.min(160, Math.max(0, end - now())));
    reconcileRunners(ctx.db, project);
    await recordUnfinished(ctx, project);
    value = read();
  }
  return value;
}

async function replyFile(ctx, agentId, turn, project = ctx.root) {
  if (!Number.isSafeInteger(turn) || turn < 1) throw Error('Choose a completed agent turn.');
  const writeReply = async () => {
    const agent = getAgentInProject(ctx.db, agentId, project);
    requireOutput(agent);
    const result = getCompletedTurnReply(ctx.db, agentId, turn);
    if (!result) throw Error('This agent has no matching completed result.');
    const folder = join(ctx.home, 'shared', 'recipients', agentId, 'chat-' + turn);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const path = join(folder, '1-answer-' + turn + '.md');
    const temp = join(folder, randomUUID() + '.pending');
    try {
      await writeFile(temp, result.reply || '', { flag: 'wx', mode: 0o600 });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
    return path;
  };
  if (ctx.locks) {
    return ctx.locks.hold(projectLock(project), writeReply, {
      busy: 'Project history is being cleared. Try again.',
    });
  }
  return writeReply();
}

export async function readReplyFile(ctx, input) {
  const agent = findAgent(ctx.db, ctx.root, input.agentId, input.session, { turn: input.turnId });
  if (agent.root !== ctx.root && turnOwner(ctx.db, input.turnId) !== input.session)
    throw Error('Choose an agent turn assigned by this conversation.');
  return { path: await replyFile(ctx, agent.id, input.turnId, agent.root) };
}

export async function readAgentStatus(ctx, input) {
  const exactTurn = input.turnId !== undefined;
  let turnId;
  if (exactTurn) {
    if (!Number.isSafeInteger(input.turnId) || input.turnId < 1)
      throw Error('Choose a valid agent turn.');
    turnId = input.turnId;
  }
  const selected = findAgent(ctx.db, ctx.root, input.agentId, input.session, exactTurn ? { turn: turnId } : {});
  if (exactTurn) {
    if (!getAgentTurn(ctx.db, selected.id, turnId))
      throw Error('Turn not found for this agent.');
    const owner = turnOwner(ctx.db, turnId);
    if (!input.session || owner !== input.session)
      throw Error('Choose an agent turn assigned by this conversation.');
  }
  const read = () => agentView(ctx, selected.id, true, input.session, input.latestOnly === true, turnId);
  const agent = await waitForAgents(ctx, read, input.waitMs, selected.root);
  const turn = agent.turns.at(-1);
  if (input.fullAnswer && !agent.removalRequestedAt && turn?.state === 'done' && turn.truncated) {
    turn.answerFile = await replyFile(ctx, agent.id, turn.turnId, selected.root);
    turn.reply = utf8Prefix(Buffer.from(turn.reply), 4000).text;
  }
  return agent;
}

export function turnHistory(ctx, input) {
  const { db, root } = ctx;
  const agent = findAgent(db, root, input.agentId, input.session);
  const route = json(agent.route);
  const offset = input.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Choose a nonnegative turn offset.');
  const turns = listTurnHistory(db, agent.id, {
    inRoot: agent.root === root, agentRoot: agent.root, session: input.session || '', offset,
  });
  return {
    agentId: agent.id,
    turns: turns.slice(0, 20).map(({ model, milliseconds, revision, ...turn }) => ({
      ...turn,
      ...(revision ? { gateway_revision: revision } : {}),
      ...(milliseconds === null ? {} : { harness: route.adapter || route.harness, model, longest_silence_seconds: milliseconds / 1000 }),
    })),
    ...(turns.length > 20 ? { next_offset: offset + 20 } : {}),
  };
}

export function chatSummary(ctx, input) {
  const { db, root } = ctx;
  const session = input.session || '';
  const agents = [];
  if (session) {
    const rows = listActiveChatAgents(db, root, session, now() - silenceMs);
    for (const row of rows) {
      const view = agentView(ctx, row.id, false, session);
      const lastStepAt = getLastObservationAt(db, row.turnId);
      const question = pendingQuestion(db, row.turnId);
      agents.push({
        ...view,
        activityAt: lastStepAt || row.heartbeat || row.started || row.created,
        ...(question ? { question } : {}),
      });
    }
  }
  const permissions = session ? pendingPermissions(db, root, session) : [];
  return { agents, permissions };
}

export async function activeLoop(ctx, input) {
  const session = needed(input.session, 'conversation');
  // Restore this chat's open assignments, including peers that finished while one was active.
  // Use the latest turn per agent so an old follow-up cannot make a completed batch look active.
  const rows = listActiveLoopAgentIds(ctx.db, ctx.root, session, now() - silenceMs, input.runs);
  return rows.map((row) => agentView(ctx, row.id, false, session));
}

export async function listAgents(ctx, input) {
  const { db, root } = ctx;
  if (input.run) {
    const directory = conversationRunRoot(db, root, input.session, input.run) || root;
    const ids = listAgentsByRun(db, directory, input.run).map((row) => row.id);
    return ids.map((id) => agentView(ctx, id, false, input.session));
  }
  const session = input.session || '';
  const rows = [];
  if (input.scope !== 'chat') rows.push(...listProjectAgents(db, root));
  if (input.scope === 'chat' || (input.scope === 'pane' && session)) {
    needed(session, 'conversation');
    rows.push(...listSessionAgents(db, root, session));
  }
  const agentIds = [...new Set(rows.sort((a, b) => b.latest - a.latest).map((row) => row.id))];
  return agentIds.map((agentId) => agentView(ctx, agentId, false, session));
}

export function activityMessage(ctx, input) {
  const selected = findAgent(ctx.db, ctx.root, input.agentId, input.session);
  return activityMessageChunk(ctx.db, selected.root, needed(input.run, 'run ID'), selected.id,
    selected.root !== ctx.root ? input.session : '', input.message, input.offset);
}

export async function activityView(ctx, input) {
  const { db, root } = ctx;
  const run = needed(input.run, 'run ID');
  const directory = conversationRunRoot(db, root, input.session, run) || root;
  const selected = input.agentId ? findAgent(db, root, input.agentId, input.session) : null;
  const context = {
    ...(selected && input.includeStatus ? { agent: agentView(ctx, selected.id, true, input.session, true) } : {}),
    ...(selected && input.includeSummary !== false ? { summary: workSummary(db, selected.id) } : {}),
  };
  const result = activityPage(db, selected?.root || directory, run, selected?.id || '',
    selected && selected.root !== root ? input.session : '', input.kind, input.offset,
    ACTIVITY_RESPONSE_BYTES - 4096 - Buffer.byteLength(JSON.stringify(context)));
  if (!result) return result;
  return {
    ...result,
    ...context,
  };
}
