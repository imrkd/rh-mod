import { harnessDisplayName } from '../models.js';
import { byAttention } from './agent-handles.js';
import { agentPhase, phaseLabel } from './agent-outcome.js';
import { agentTask } from './agent-row.js';
import { agentRoute, modelLabel, pending } from './run-reading.js';
import { bold, code } from './markdown.js';
import { permissionPrompt } from './permissions.js';
import { isSecretQuestion } from './question-handoff.js';

const oneLine = value => String(value || '').replace(/\s+/g, ' ').trim();

function stepAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return seconds + 's ago';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm ago';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + 'h ago';
  return Math.floor(hours / 24) + 'd ago';
}

// Active-only status reply for /rh over the bridge or where no pane is placed.
// Never includes finished history or allowance lookups.
export function chatStatusText(
  { agents = [], permissions = [], resolvedNote = '', handledAgentId = '' } = {},
  { markdown = false, now = Date.now() } = {},
) {
  const active = agents.filter(agent => agent.inSession !== false && pending(agent.state)).sort(byAttention);
  const fmtCode = text => markdown ? code(text) : text;
  const fmtBold = text => markdown ? bold(text) : text;

  if (!active.length && !resolvedNote)
    return 'No active agents in this chat. Ask Claude to start one.';

  const permByAgent = new Map();
  for (const p of permissions) if (!permByAgent.has(p.agentId)) permByAgent.set(p.agentId, p);

  const lines = [];
  if (resolvedNote) lines.push(resolvedNote);

  for (const agent of active) {
    if (agent.id === handledAgentId) continue;
    const phase = agentPhase(agent);
    const title = agentTask(agent);
    if (phase === 'permission') {
      const p = permByAgent.get(agent.id);
      const request = p ? permissionPrompt(p)
        : [harnessDisplayName(agent.harness || agent.adapter || 'Agent'), 'wants to run',
            fmtCode(oneLine(agent.wants) || 'an action')].join(' ');
      lines.push(request + '\nAsk Claude to review this permission request.');
      continue;
    }
    if (phase === 'answer') {
      const who = harnessDisplayName(agent.harness || agent.adapter || 'Agent');
      if (agent.awaitingSecretAnswer || isSecretQuestion(agent.question)) {
        lines.push(who + ' · ' + title + ' — Waiting for a secret answer.\nOpen the ' + fmtCode('/rh') + ' Agents pane to answer.');
        continue;
      }
      const question = (agent.asks || agent.question?.questions?.map(q => q.question).join('\n\n') || '').trim();
      const head = who + ' · ' + title + (question ? ' — ' + question : '');
      const choices = agent.question?.questions?.length === 1
        ? (agent.question.questions[0].options || []).map(o => o.label).filter(Boolean)
        : [];
      const extra = choices.length ? 'Choices: ' + choices.join(' / ') + '. Reply in chat to answer.' : 'Reply in chat to answer.';
      lines.push(head + '\n' + extra);
      continue;
    }
    const model = modelLabel(agent) || agentRoute(agent, true);
    const step = oneLine(agent.activity) || phaseLabel(agent);
    const at = agent.activityAt ?? agent.heartbeat ?? agent.started ?? agent.created;
    const age = Number.isFinite(at) ? stepAge(now - at) : '';
    const progress = age ? step + ' ' + age : step;
    lines.push([fmtBold(title), model, progress].filter(Boolean).join(' · '));
  }
  return lines.join('\n');
}
