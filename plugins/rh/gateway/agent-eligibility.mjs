import { parseJson as json } from './database.mjs';
import { isTerminalState as terminal } from './turn-store.mjs';
import { getPresentSpace } from './worktree-store.mjs';
import { discardedAgent } from './agent-worktree.mjs';
import { turnOwner } from './steering.mjs';
import { observedState as observed } from './turn-lifecycle.mjs';

export function needed(v, label) {
  if (typeof v !== 'string' || !v.trim() || v.length > 64000)
    throw Error('Give a valid ' + label + '.');
  return v.trim();
}

export function requireOutput(agent) {
  if (!agent) throw Error('The selected agent result is missing from this project.');
  if (json(agent.route).discarded) throw Error(discardedAgent);
}

export function followupStateRefusal(db, agent, turn) {
  // A turn of unknown outcome is continued only in a worktree, where what it
  // left was recorded, and only once its runner is gone.
  const state = observed(turn);
  if (['done', 'stopped', 'failed'].includes(state)) return;
  if (turn.state === 'unknown') {
    if (getPresentSpace(db, agent.id)) return;
    return 'This agent’s previous turn ended with an unknown outcome, so it cannot take a follow-up. Start a new assignment.';
  }
  if (state === 'unknown')
    return 'This agent has gone quiet and its status is unconfirmed. Wait for it to report back or stop it first.';
  return 'This agent is ' + state + '. Wait for it to finish or stop it first.';
}

export function followupSessionRefusal(agent, owner, session, mixed) {
  if (mixed) return 'This agent session contains turns from another conversation. Start a new assignment.';
  if (owner && owner !== session) return 'Follow up from the Claude conversation that assigned this agent.';
  if (!agent.thread) return 'The previous turn did not establish an agent session.';
}

export function requireFollowupState(db, agent, turn, expectedTurn) {
  const refusal = followupStateRefusal(db, agent, turn);
  if (refusal) throw Error(refusal);
  if (expectedTurn !== undefined && turn.id !== expectedTurn)
    throw Error('This agent has a newer turn. Send the message again.');
}

export function editTurnRefusal(db, turn, session) {
  if (!terminal(turn.state)) return 'This agent is ' + turn.state + '. Stop it or wait for it to finish before discarding it.';
  const owner = turnOwner(db, turn.id);
  if (owner && owner !== session) return 'Discard this agent from the Claude conversation that assigned it.';
}
