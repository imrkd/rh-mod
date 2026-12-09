// What is true of an agent's turn and of the edits it made, in the words the Agents tab and
// the Agent screen share. Nothing here draws.
import { outcomeGlyph, outcomeLabel } from '../agent-status.js';
import { editedFileCount, pending } from './run-reading.js';

export const plural = (n, one, many = one + 's') => n + ' ' + (n === 1 ? one : many);
const oneLine = (value) => String(value || '').replace(/\s+/g, ' ').trim();

// One word for where an agent stands: the two things it can wait on the developer for,
// `running` for every state still in progress, or the state its turn ended in.
export function agentPhase(agent) {
  if (agent.state === 'running' && agent.awaitingPermission) return 'permission';
  if (agent.state === 'running' && agent.awaitingAnswer) return 'answer';
  if (pending(agent.state)) return 'running';
  return ['done', 'failed', 'stopped'].includes(agent.state) ? agent.state : 'unknown';
}

const waitingLabels = { permission: 'Needs your permission', answer: 'Needs your answer' };
export const inProgressLabels = { queued: 'Queued', running: 'Running', stopping: 'Stopping' };
export const phaseLabel = (agent) => {
  const phase = agentPhase(agent);
  if (phase === 'running') return inProgressLabels[agent.state] || 'Running';
  return waitingLabels[phase] || outcomeLabel(phase);
};

// A glyph for each phase, so a row reads without colour.
export function phaseGlyph(agent) {
  const phase = agentPhase(agent);
  if (phase === 'running') return agent.state === 'running' ? '●' : '○';
  if (phase === 'permission' || phase === 'answer') return '▲';
  return outcomeGlyph(phase) || '–';
}

// What a row says about a finished agent. `reason` is the part that may be cut to fit;
// `lead` and `tail` are never cut.
export function finishedLine(agent) {
  const phase = agentPhase(agent);
  const files = editedFileCount(agent);
  const tail = files > 0 ? ' · ' + plural(files, 'edited file') : '';
  if (phase === 'done') return { lead: 'Done', tail };
  const reason = phase === 'failed' ? oneLine(agent.error) : '';
  return { lead: phaseLabel(agent) + (reason ? ': ' : ''), reason, tail };
}

// How long ago an agent finished: "now", "12 min", "1 hour", "3 days".
export function ago(ms) {
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return minutes + ' min';
  if (minutes < 1440) return plural(Math.floor(minutes / 60), 'hour');
  return plural(Math.floor(minutes / 1440), 'day');
}
