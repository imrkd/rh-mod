import { parseJson as json, transaction } from './database.mjs';
import { findAgent } from './agent-store.mjs';
import {
  claimAgentQuestion,
  getAgentTurn,
  getInstructionTurn,
  getLatestTurn,
  hasPendingTurnPermission,
  isTerminalState as terminal,
  listActiveSessionTurns,
  requestStopTurn,
} from './turn-store.mjs';
import { hasReceipt } from './receipt-store.mjs';
import { needed, requireFollowupState } from './agent-eligibility.mjs';
import { agentView } from './agent-views.mjs';
import { renameTask, submit } from './agent-assignment.mjs';
import { isSecretQuestion, pendingQuestion, queueInstruction, turnOwner, waitForInstruction } from './steering.mjs';
import { observedState as observed } from './turn-lifecycle.mjs';

const now = () => Date.now();

export async function stop(ctx, agentId, session, expectedTurn) {
  const { db, root } = ctx;
  let agent;
  transaction(db, () => {
    agent = findAgent(db, root, agentId, session);
    const t = getLatestTurn(db, agent.id);
    const owner = turnOwner(db, t.id);
    if (expectedTurn !== undefined && t.id !== expectedTurn)
      throw Error('This task does not own the current agent turn.');
    if (owner && owner !== session)
      throw Error(expectedTurn !== undefined
        ? 'This task does not own the current agent turn.'
        : 'Stop this agent from the Claude conversation that assigned it.');
    if (terminal(t.state)) return;
    requestStopTurn(db, t.id, now());
  });
  const result = agentView(ctx, agent.id, true, session);
  if (json(agent.route).workspace === 'worktree') {
    if (result.work?.incomplete && !result.work.workspaceRemoved && result.work.application === 'in worktree')
      result.note = 'This agent’s isolated edits remain in the worktree as partial work (work.incomplete). Inspect them before integrating or following up.';
    else if (result.state === 'stopping')
      result.note = 'Any isolated edits remain in the worktree as partial work once the agent stops.';
  }
  return result;
}

export function stopSession(ctx, session) {
  if (typeof session !== 'string' || !session) return { stopped: 0 };
  const { db, root } = ctx;
  const at = now();
  let stopped = 0;
  transaction(db, () => {
    for (const turn of listActiveSessionTurns(db, root, session)) {
      requestStopTurn(db, turn.id, at);
      stopped++;
    }
  });
  return { stopped };
}

function requireSteerableTurn(db, turn, session, { forTool = false } = {}) {
  if (!session || turnOwner(db, turn.id) !== session)
    throw Error('Use the Claude conversation that assigned this turn.');
  if (observed(turn) !== 'running')
    throw Error('This agent has gone quiet and cannot take a live correction right now. Wait for its status to settle or stop it.');
  if (hasPendingTurnPermission(db, turn.id))
    throw Error(forTool
      ? 'This agent is waiting for a permission decision. Use review_agent_permission.'
      : 'This agent is waiting for a permission decision. Review the permission request first.');
  const question = pendingQuestion(db, turn.id);
  if (question)
    throw Error(forTool
      ? isSecretQuestion(question)
        ? 'This agent is waiting for a secret answer. Have the person answer it in the rh-mod Agents pane.'
        : 'This agent is waiting for an answer. Use answer_agent.'
      : 'This agent is waiting for an answer. Answer its question first.');
}

export async function steerAgent(ctx, input) {
  const { db, root } = ctx;
  const message = needed(input.message, 'instruction');
  const instruction = transaction(db, () => {
    const agent = findAgent(db, root, input.agentId, input.session);
    const prior = input.requestId && getInstructionTurn(db, input.requestId);
    const turnId = prior?.turn ?? input.turn ?? getLatestTurn(db, agent.id)?.id;
    const turn = turnId !== undefined ? getAgentTurn(db, agent.id, turnId) : null;
    if (!turn) throw Error('Choose a turn belonging to this agent.');
    if (!prior && turn.state === 'running') requireSteerableTurn(db, turn, input.session);
    return queueInstruction(db, agent, { ...input, turn: turn.id, message });
  });
  return waitForInstruction(db, instruction);
}

export async function messageAgent(ctx, input) {
  const { db, root } = ctx;
  const message = needed(input.message, 'message');
  const selected = transaction(db, () => {
    const agent = findAgent(db, root, input.agentId, input.session);
    const requestId = input.requestId;
    // Retries stay with the originally selected turn, regardless of where the
    // agent is now. New instructions select and enqueue under one write lock.
    const prior = requestId && getInstructionTurn(db, requestId);
    if (!prior && requestId && hasReceipt(db, agent.root, requestId))
      return {};
    const turn = getLatestTurn(db, agent.id);
    if (input.expectedTurn !== undefined && input.expectedTurn !== turn.id)
      throw Error('This native task no longer owns the current agent turn.');
    if (!prior && observed(turn) !== 'running') {
      if (input.expectedTurn !== undefined) {
        if (terminal(turn.state)) throw Error('The turn already ended. Wait for its result before following up.');
        if (turn.state === 'queued') throw Error('This agent is still starting. Send the message again once it is running.');
        if (turn.state === 'stopping') throw Error('This agent is stopping. Wait for it to finish before following up.');
        throw Error('This agent has gone quiet and cannot take a live correction right now. Wait for its status to settle or stop it.');
      }
      requireFollowupState(db, agent, turn);
      return { expectedTurn: turn.id };
    }
    if (!prior) requireSteerableTurn(db, turn, input.session, { forTool: true });
    const instruction = queueInstruction(db, agent, { ...input, turn: prior?.turn ?? turn.id, message });
    if (!prior) renameTask(db, agent.id, input.summary);
    return { instruction };
  });
  if (!selected.instruction) return submit(ctx, 'followup', input, selected.expectedTurn);
  const receipt = await waitForInstruction(db, selected.instruction);
  if (receipt.state === 'inactive') throw Error(receipt.detail || 'The turn had already finished. Send a new message to follow up.');
  return receipt;
}

export function claimQuestion(ctx, input) {
  return { claimed: claimAgentQuestion(ctx.db, ctx.root, input.session, input.question) };
}
