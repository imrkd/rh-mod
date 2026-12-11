import { canonicalHarnessName, effortLevels, findModel, routeStep } from '../models.js';
import { disabledMessage } from '../disabled-harnesses.js';
import { outcomeText } from '../agent-status.js';
import { commandHelp, commandSuggestions, targetSlug } from './command-menu.js';
import { agentHandles, byAttention } from './agent-handles.js';
import { agentTask } from './agent-row.js';
import { agentPhase, phaseLabel } from './agent-outcome.js';
import { agentRoute, pending } from './run-reading.js';
import { tokenTotal } from './usage-format.js';
import { bold, code } from './markdown.js';
import { chatStatusText, permissionText } from './command-text.js';
import { agentsSummary, agentsView } from './screen-agents.js';
import { catalogFor, readUsageSummary, matchingRun, recentAgents, sessionAction } from './pane-data.js';
import { openPane, selectHome, loadHome, loadInBackground, selectAgents, loadAgents, showAgent, loadAgent, selectSettings, loadSettings, permissionControls, schedulePendingPaneFallback } from './pane-navigation.js';
import { askAgentQuestion, askPermission, decidePermissionById } from './permissions.js';
import { isSecretQuestion } from './question-handoff.js';
import { watchPermission } from './work-returns.js';
import { service } from './tools.js';
import { requireMainConversation, submitSingleAgent } from './agent-submission.js';
import { S } from './state.js';
import { namedAgentSnapshot, namedAgentName } from './named-agent-store.js';
import { namedAgentDetail, namedRoute, readNamedAgents } from './named-agents.js';

async function chatAgents($) {
  const recent = await recentAgents($, '', 'chat');
  if (recent.length < 40) return recent;
  const active = await sessionAction($, 'active-loop', {});
  const ids = new Set(recent.map(agent => agent.id));
  return [...recent, ...active.filter(agent => !ids.has(agent.id))];
}

function matchingAgents(agents, handle) {
  const prefix = handle.toLowerCase();
  return prefix.length >= 4 ? agents.filter(agent => agent.id.toLowerCase().startsWith(prefix)) : [];
}

function selectAgent(agents, handle) {
  const matches = matchingAgents(agents, handle);
  if (matches.length !== 1) throw Error(matches.length ? 'That handle is ambiguous. See /rh agents.' : 'No agent with that handle in this chat. See /rh agents.');
  return matches[0];
}

function selectStopAgent(agents, handle) {
  const activeMatches = matchingAgents(agents.filter(agent => pending(agent.state)), handle);
  if (activeMatches.length === 1) return activeMatches[0];
  if (activeMatches.length > 1) throw Error('That handle is ambiguous. See /rh agents.');
  return selectAgent(agents, handle);
}

const statusLine = agent => agentPhase(agent) === 'running' ? agent.activity || phaseLabel(agent) : phaseLabel(agent);
async function stopCommand($, handle) {
  const agents = await chatAgents($);
  const handles = agentHandles(agents);
  if (!handle) {
    const active = agents.filter(agent => pending(agent.state)).sort(byAttention);
    if (!active.length) return 'No active agents in this chat.';
    return ['Stop an agent in this chat', ...active.slice(0, 3).map(agent =>
      '/rh stop ' + handles.get(agent.id) + ' · ' + agentTask(agent) + ' · ' + agentRoute(agent)),
      ...(active.length > 3 ? ['See /rh agents for the rest.'] : []),
    ].join('\n');
  }
  const agent = selectStopAgent(agents, handle);
  const result = pending(agent.state)
    ? await service($, 'stop_agent', {agent_id:agent.id, expectedTurn:agent.turnId})
    : agent;
  const label = agentTask(agent) + ' (' + handles.get(agent.id) + ')';
  if (result.state === 'stopping') return 'Stopping ' + label + '.';
  return label + ' · ' + outcomeText(result.state) + '.';
}

function readToken(text, pos) {
  const match = /\S+/.exec(text.slice(pos));
  if (!match) return null;
  const start = pos + match.index;
  return { value: match[0], start, end: start + match[0].length };
}

function readLineTokens(text, pos, limit) {
  const tokens = [];
  while (tokens.length < limit) {
    const match = /^[ \t]+(\S+)/.exec(text.slice(pos));
    if (!match) break;
    const end = pos + match[0].length;
    tokens.push({ value: match[1], end });
    pos = end;
  }
  return tokens;
}

async function askCommand($, raw, next, agentId) {
  requireMainConversation(agentId);
  const first = readToken(raw, 0);
  if (!first || !readToken(raw, first.end)) throw Error('Use /rh ask <target> <task>.');
  let target = first.value;
  let pos = first.end;
  // Multi-word named models (such as "GLM 5.3" or "Gemini 4 Neon") span more than one token.
  const lookahead = readLineTokens(raw, pos, 3);
  for (let extra = lookahead.length; extra >= 1; extra--) {
    const candidate = [target, ...lookahead.slice(0, extra).map(tok => tok.value)].join(' ');
    if (findModel(candidate)) {
      target = candidate;
      pos = lookahead[extra - 1].end;
      break;
    }
  }
  const name = namedAgentName(target.replace(/^rh:/i, ''));
  const saved = (await namedAgentSnapshot($)).items.find(row => row.name === name);
  let step;
  if (saved) {
    const row = (await readNamedAgents($)).rows.find(row => row.name === name);
    if (!row) throw Error('Named agent “' + name + '” no longer exists.');
    step = namedRoute(row);
  } else {
    await catalogFor($);
    const requested = canonicalHarnessName(target).toLowerCase();
    const profile = S.installed.find(row => row.name.toLowerCase() === requested || targetSlug(row.name) === requested);
    if (profile?.disabled) throw Error(disabledMessage(profile.name));
    const configured = !profile && S.configuredModels.find(row => row.model.toLowerCase() === requested);
    let model = profile ? profile.model : configured?.model || target;
    if (profile) {
      const lineEnd = raw.indexOf('\n', pos);
      const line = lineEnd === -1 ? raw.slice(pos) : raw.slice(pos, lineEnd);
      const sep = /(?:^|[ \t]+)::(?=$|\s)/.exec(line);
      if (sep) {
        const modelWords = line.slice(0, sep.index).trim();
        if (modelWords) {
          model = modelWords.replace(/[ \t]+/g, ' ');
          pos += sep.index + sep[0].length;
        }
      }
    }
    if (!model) throw Error('Choose a model. Use /rh ask ' + target + ' MODEL :: <task>.');
    const effortMatch = /^[ \t]+on[ \t]+(\S+)(?=$|\s)/i.exec(raw.slice(pos));
    const effort = effortMatch && effortLevels.includes(effortMatch[1].toLowerCase())
      ? (pos += effortMatch[0].length, effortMatch[1].toLowerCase()) : '';
    step = routeStep({model, effort,
      ...(profile ? {harness:profile.name, adapter:profile.adapter || profile.name, profileId:profile.profileId} :
        configured ? {harness:configured.adapter, adapter:configured.adapter} : {})});
  }
  const message = raw.slice(pos).replace(/^(?:(?:[ \t]*\r?\n)+|[ \t]+)/, '').trimEnd();
  if (!message) throw Error('Give the agent an assignment.');
  const {result} = await submitSingleAgent($, 'start', {route:step, message}, {next});
  return result.map(agent => [agentRoute(agent), agent.id.slice(0, 8), outcomeText(agent.state)].join(' · ')).join('\n');
}

const display = text => ({text, isTextDisplayOnly:true});
async function showAgentsText($, agents, picked, markdown) {
  if (!picked) {
    const usage = await sessionAction($, 'usage', {scope:'chat'}).catch(() => undefined);
    return agentsSummary(agentsView(agents, Date.now(), usage), {markdown});
  }
  const current = await sessionAction($, 'status', {agentId:picked.id, latestOnly:true});
  const turn = current.turns?.at(-1);
  const heading = agentTask(current), handle = agentHandles(agents).get(picked.id);
  const parts = [markdown ? bold(heading) + ' · ' + code(handle) : heading + ' · ' + handle,
    [agentRoute(current), outcomeText(current.state), tokenTotal(current.usageTotal)].filter(Boolean).join(' · ')];
  const view = agentsView([current]);
  const {block, activity, outcome} = view.active[0] || view.finished[0] || {};
  const evidence = [outcome?.reason, outcome?.tail?.replace(/^ · /, '')].filter(Boolean).join(' · ');
  const secretQuestion = Boolean(current.awaitingSecretAnswer || isSecretQuestion(current.question));
  const detail = secretQuestion ? 'Waiting for a secret answer.' : (block || activity || evidence);
  if (detail) parts.push(detail);
  if (current.awaitingAnswer)
    parts.push(secretQuestion
      ? 'Open the rh-mod Agents pane to answer this secret question.'
      : 'Reply in chat to answer.');
  if (current.awaitingPermission) parts.push('Run ' + (markdown ? code('/rh permissions') : '/rh permissions') + ' to approve or deny.');
  const reply = turn?.reply || current.partialOutput;
  if (reply) parts.push(reply.slice(0, 4000) + (turn?.truncated || current.partialOutputTruncated || reply.length > 4000
    ? '\n\nReply shortened. Open this agent in Claude Code for the rest.' : ''));
  return parts.join('\n\n');
}

async function showSettingsText($, openResult, rich) {
  const [settings, named] = openResult?.isPlaced
    ? [S.permissionSettings || await sessionAction($, 'permissions', {}), S.namedAgents]
    : await Promise.all([sessionAction($, 'permissions', {}), readNamedAgents($).catch(() => undefined)]);
  const approvals = settings.grants?.length
    ? permissionText({grants:settings.grants}, new Map(), '', rich) : 'No standing permissions for this project.';
  const namedLines = named ? named.rows.map(row => (rich ? '- ' + code(row.name) : row.name) + ' · ' + namedAgentDetail(row)) : [];
  return [rich ? bold('Settings') : 'Settings',
    ['Named agents', ...(namedLines.length ? namedLines : [named ? 'No named agents.' : 'Could not read named agents.'])].join('\n'),
    approvals,
    'Open Settings on the host Claude Code to edit named agents, standing permissions, or project history.'].join('\n\n');
}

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

export async function runCommand($, e, next) {
  const rawArgs = String(e.args || '');
  const args = rawArgs.trim();
  const [verb = '', ...words] = args ? args.split(/\s+/) : [];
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
    const deadline = Date.now() + 7500;
    switch (verb.toLowerCase()) {
      case '': {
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
      }
      case 'agents': {
        if (words.length > 1) return display('Use /rh agents [<handle>].');
        const listed = words.length ? await chatAgents($) : undefined;
        const agent = listed && selectAgent(listed, words[0]);
        let openResult = null;
        if (await canOpenPane()) {
          if (agent) showAgent($, agent);
          else selectAgents($);
          openResult = await openPane($, true);
        }
        if (openResult?.isPlaced) {
          if (agent) await loadAgent($, agent.id);
          else await loadAgents($);
          if (localSilent) return {};
        }
        if (pendingSurface(openResult)) {
          schedulePendingPaneFallback($, async () => showAgentsText($, listed || await chatAgents($), agent, await markdown()));
          return {};
        }
        return display(await showAgentsText($, listed || await chatAgents($), agent, await markdown()));
      }
      case 'usage': {
        const match = words.join(' ');
        const run = match && matchingRun(await recentAgents($, match), match);
        return display(await readUsageSummary($, run || undefined, {deadline, markdown:await markdown()}));
      }
      case 'permissions': {
        if (words.length === 2 && ['allow-once', 'deny'].includes(words[1].toLowerCase()))
          return display(await decidePermissionById($, words[0], words[1]));
        const harness = words.join(' ');
        if (await canAskControls()) return display(await permissionControls($, harness));
        const reading = await sessionAction($, 'permissions', {});
        const handles = reading.pending?.length ? agentHandles(await chatAgents($)) : new Map();
        return display(permissionText(reading, handles, harness, await markdown()));
      }
      case 'stop':
        return display(words.length > 1 ? 'Use /rh stop <handle>.' : await stopCommand($, words[0]));
      case 'ask':
        return {text:await askCommand($, rawArgs.replace(/^\s*\S+/, ''), next, e.agentId)};
      case 'settings': {
        if (words.length) return display('Use /rh settings.');
        let openResult = null;
        if (await canOpenPane()) {
          selectSettings($);
          openResult = await openPane($, true);
        }
        if (openResult?.isPlaced) {
          await loadSettings($);
          if (localSilent) return {};
        }
        if (pendingSurface(openResult)) {
          schedulePendingPaneFallback($, async () => showSettingsText($, openResult, await markdown()));
          return {};
        }
        if (bridged)
          return display('Open Settings on the host Claude Code to edit named agents, standing permissions, or project history.');
        return display(await showSettingsText($, openResult, await markdown()));
      }
      case 'help':
        return display(words.length ? 'Use /rh help.' : commandHelp({markdown:await markdown()}));
      default:
        return display('Unknown command ' + JSON.stringify(verb) + '. /rh help lists the commands.');
    }
  } catch (error) {
    return display(String(error.message || error));
  }
}

export async function completeCommand($, e, next) {
  const result = await next(e);
  try {
    const suggestions = await commandSuggestions(e, {
      readTargets:async () => {
        if (!S.installed.length) await catalogFor($);
        const saved = await namedAgentSnapshot($);
        const named = saved.items.length ? (await readNamedAgents($)).rows.filter(row => row.available && !row.invalidEffort) : [];
        return [...new Set([...S.installed.filter(row => row.found && !row.disabled && !row.signedOut), ...named].map(row => row.name))];
      },
      stopTargets:async prefix => {
        const agents = await chatAgents($);
        const handles = agentHandles(agents);
        return agents.filter(agent => pending(agent.state)).sort(byAttention).flatMap(agent => {
          const handle = handles.get(agent.id), title = agentTask(agent), route = agentRoute(agent);
          if (handle.toLowerCase() === prefix ||
              ![agent.id, title, route, agent.model].some(value => value?.toLowerCase().includes(prefix))) return [];
          return [{text:handle, label:handle + ' · ' + title, description:[route, statusLine(agent)].filter(Boolean).join(' · ')}];
        });
      },
    });
    return {suggestions:[...suggestions, ...(result?.suggestions || [])]};
  } catch {
    return result;
  }
}
