import { canonicalHarnessName, harnessDisplayName } from '../models.js';
import { agentHandles, byAttention } from './agent-handles.js';
import { agentPhase, phaseLabel } from './agent-outcome.js';
import { agentTask } from './agent-row.js';
import { agentRoute, modelLabel, pending } from './run-reading.js';
import { bold, code } from './markdown.js';
import { permissionHandle, permissionPrompt } from './permissions.js';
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

// Active-only status reply for bare /rh over the bridge or where no pane is placed.
// Never includes finished history or allowance lookups.
export function chatStatusText(
  { agents = [], permissions = [], resolvedNote = '', handledAgentId = '' } = {},
  { markdown = false, now = Date.now() } = {},
) {
  const active = agents.filter(agent => agent.inSession !== false && pending(agent.state)).sort(byAttention);
  const handles = agentHandles(active);
  const fmtCode = text => markdown ? code(text) : text;
  const fmtBold = text => markdown ? bold(text) : text;

  if (!active.length && !resolvedNote)
    return 'No active agents in this chat. Start one with ' + fmtCode('/rh ask <target> <task>') + '.';

  const permByAgent = new Map();
  for (const p of permissions) if (!permByAgent.has(p.agentId)) permByAgent.set(p.agentId, p);

  const lines = [];
  if (resolvedNote) lines.push(resolvedNote);

  for (const agent of active) {
    if (agent.id === handledAgentId) continue;
    const phase = agentPhase(agent);
    const handle = handles.get(agent.id) || agent.id.slice(0, 8);
    const title = agentTask(agent);
    if (phase === 'permission') {
      const p = permByAgent.get(agent.id);
      const request = p ? permissionPrompt(p)
        : [harnessDisplayName(agent.harness || agent.adapter || 'Agent'), 'wants to run',
            fmtCode(oneLine(agent.wants) || 'an action')].join(' ');
      const fallback = p
        ? 'Run ' + fmtCode('/rh permissions ' + permissionHandle(p) + ' allow-once') + ' or ' + fmtCode('/rh permissions ' + permissionHandle(p) + ' deny') + '.'
        : 'Run ' + fmtCode('/rh permissions') + ' to approve or deny.';
      lines.push(request + '\n' + fallback);
      continue;
    }
    if (phase === 'answer') {
      const who = harnessDisplayName(agent.harness || agent.adapter || 'Agent');
      if (agent.awaitingSecretAnswer || isSecretQuestion(agent.question)) {
        lines.push(who + ' · ' + title + ' — Waiting for a secret answer.\nOpen the rh-mod Agents pane (' + fmtCode('/rh agents') + ') to answer.');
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
    lines.push([fmtBold(title), model, progress, fmtCode('/rh stop ' + handle)].filter(Boolean).join(' · '));
  }
  return lines.join('\n');
}

export function permissionText({pending = [], grants = []}, handles, selected, markdown) {
  const filter = canonicalHarnessName(selected)?.toLowerCase();
  const matches = entry => !filter || entry.adapter.toLowerCase() === filter;
  const requests = pending.filter(matches);
  const parts = [];
  if (requests.length) {
    const head = markdown ? bold('Pending permissions') : 'Pending permissions';
    parts.push(head + '\n' + requests.map(p => {
      const reqId = permissionHandle(p);
      const fallback = (markdown ? code('/rh permissions ' + reqId + ' allow-once') : '/rh permissions ' + reqId + ' allow-once') +
        ' / ' + (markdown ? code('deny') : 'deny');
      return (markdown ? '- ' : '') + permissionPrompt(p) + ' · ' + fallback;
    }).join('\n'));
  }
  const approvals = grants.filter(matches).map(g => [harnessDisplayName(g.adapter), g.label, g.project].filter(Boolean));
  if (approvals.length) {
    const head = markdown ? bold('Standing permissions') : 'Standing permissions';
    parts.push(head + '\n' + approvals.map(row => (markdown ? '- ' : '') + row.join(' · ')).join('\n'));
  }
  if (!parts.length) return 'No pending requests or standing approvals for ' +
    (selected ? harnessDisplayName(canonicalHarnessName(selected)) + ' in this project.' : 'this project.');
  return parts.join('\n\n');
}
