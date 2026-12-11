import { byAttention } from './agent-handles.js';
import { agentTask } from './agent-row.js';
import { agentPhase } from './agent-outcome.js';
import { pending } from './run-reading.js';
import { chatStatusText } from './command-text.js';
import { recentAgents, sessionAction } from './pane-data.js';
import { openPane, selectHome, loadHome, loadInBackground, schedulePendingPaneFallback } from './pane-navigation.js';
import { askAgentQuestion, askPermission } from './permissions.js';
import { isSecretQuestion } from './question-handoff.js';
import { watchPermission } from './work-returns.js';
import { S } from './state.js';

async function chatAgents($) {
  const recent = await recentAgents($, '', 'chat');
  if (recent.length < 40) return recent;
  const active = await sessionAction($, 'active-loop', {});
  const ids = new Set(recent.map(agent => agent.id));
  return [...recent, ...active.filter(agent => !ids.has(agent.id))];
}

const display = text => ({text, isTextDisplayOnly:true});
const remotePaneSurfaces = new Set(['desktop', 'vscode']);
const paneSurfaces = new Set(['terminal', 'desktop', 'vscode']);

async function readActiveSummary($) {
  try {
    const data = await sessionAction($, 'chat-summary', {}, Date.now() + 5000);
    if (data && Array.isArray(data.agents)) {
      return {
        agents: data.agents,
        permissions: Array.isArray(data.permissions) ? data.permissions : [],
      };
    }
  } catch (error) {
    const msg = String(error?.message || error);
    if (/Node\.js 22\.13/.test(msg)) throw error;
  }
  const agents = (await chatAgents($)).filter(agent => pending(agent.state));
  return { agents, permissions: [] };
}

async function resurfaceWaiting($, summary) {
  const active = summary.agents.filter(agent => agent.inSession !== false && pending(agent.state)).sort(byAttention);
  for (const agent of active) {
    const phase = agentPhase(agent);
    if (phase === 'permission') {
      const p = summary.permissions.find(req => req.agentId === agent.id);
      if (!p) continue;
      const session = await $.session.id();
      watchPermission($, session, p.requestId, p.id);
      const outcome = await askPermission($, session, p.requestId, p);
      if (outcome?.status === 'applied')
        return {
          handledAgentId: agent.id,
          resolvedNote: outcome.choice + ' · ' + agentTask(agent) + ' (' + p.agentId.slice(0, 8) + ').',
        };
      if (outcome?.status === 'closed')
        return { handledAgentId: agent.id, resolvedNote: 'This agent request has already closed.' };
      return {};
    }
    if (phase === 'answer' && agent.question) {
      if (agent.awaitingSecretAnswer || isSecretQuestion(agent.question)) continue;
      const outcome = await askAgentQuestion($, agent, agentTask(agent));
      if (outcome?.status === 'no_choices') continue;
      if (outcome?.status === 'answered')
        return {
          handledAgentId: agent.id,
          resolvedNote: 'Answered ' + agentTask(agent) + ': ' + outcome.answer,
        };
      if (outcome?.status === 'closed')
        return { handledAgentId: agent.id, resolvedNote: 'This agent question has already closed.' };
      return {};
    }
  }
  return {};
}

export async function runCommand($, e) {
  const originKind = e.origin?.kind;
  const bridged = originKind === 'bridge';
  // A local composer command returns {} once placed; bridged, unattributed (sdk/unclassified) or unplaced requests also answer in text.
  const localSilent = !originKind || originKind === 'composer' || originKind === 'plugin';
  let attached;
  const surfaces = async () => {
    if (attached === undefined) {
      try { attached = await $.session.surfaces(); } catch { attached = []; }
    }
    return attached;
  };
  // Bridged requests open a pane when Desktop/VS Code draws or when nothing is attached yet (pending placement),
  // never disturbing a terminal-only host.
  const canOpenPane = async () => {
    const list = await surfaces();
    if (!list.length) return true;
    return bridged ? list.some(surface => remotePaneSurfaces.has(surface))
      : list.some(surface => paneSurfaces.has(surface));
  };
  // In a desktop-hosted session, surfaces() can be empty at command time and desktop attaches right after $.ui.open
  // admits a pending pane with no-surface. composer origin guarantees an interactive client (never -p/sdk).
  const pendingSurface = (opened) =>
    originKind === 'composer' && Boolean(opened) && !opened.isPlaced && S.panePending
    && String(opened.reason || '').startsWith('no-surface');
  // $.ui.ask works on terminal, Desktop, VS Code, and Remote Control; only plain local -p has no interactive client.
  const canAskControls = async () => bridged || (await surfaces()).length > 0;
  const markdown = async () => {
    const list = await surfaces();
    return bridged || (list.length > 0 && !list.includes('terminal'));
  };
  try {
    let openResult = null;
    if (await canOpenPane()) {
      selectHome($);
      openResult = await openPane($, true);
    }
    if (openResult?.isPlaced && localSilent) {
      await loadHome($);
      return {};
    }
    if (pendingSurface(openResult)) {
      schedulePendingPaneFallback($, async () => chatStatusText(await readActiveSummary($), { markdown: await markdown() }));
      return {};
    }
    const [summary, rich] = await Promise.all([readActiveSummary($), markdown()]);
    const resurfaced = (bridged || !openResult?.isPlaced) && await canAskControls()
      ? await resurfaceWaiting($, summary) : {};
    if (openResult?.isPlaced) loadInBackground($, () => loadHome($));
    return display(chatStatusText({ ...summary, ...resurfaced }, { markdown: rich }));
  } catch (error) {
    return display(String(error.message || error));
  }
}
