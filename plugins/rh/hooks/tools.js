import { toolDefinitions, toolTitles } from './tool-definitions.js';
import { settingsDescription } from './command-menu.js';
import { withSessionAllowances } from './agent-types.js';
import { agentsInRun, runReading, compact, toolAgentReference } from './run-reading.js';
import { gateway } from './gateway.js';
import { restoreReturns, watchPermission } from './work-returns.js';
import { reviewAgentPermission } from './permissions.js';
import { launchUnlistedAgent } from './unlisted-agent.js';
import { requireMainConversation, submitSingleAgent } from './agent-submission.js';
import { S, redraw } from './state.js';
import { sessionAction, refresh, usageReading, visibleUsageCosts, recentAgents, matchingRun, conversationRun } from './pane-data.js';
import { selectHome, loadHome, openPane, readHomeSummary, refreshSettingsNamedAgents, selectSettings, loadSettings, selectAgents, loadAgents, showAgent, loadAgent, openAgent } from './pane-navigation.js';
import { readAgentsSummary } from './screen-agents.js';
import { saveNamedAgent } from './named-agents.js';
import { percentUsed } from '../allowance-pace.js';
const agentRequired = new Set(['message_agent', 'stop_agent', 'discard_agent']);
const activityShows = toolDefinitions.find(([name]) => name === 'activity')[2].show.enum;
const openViews = toolDefinitions.find(([name]) => name === 'open_view')[2].view.enum;
export async function service($, name, e, next) {
  const agentId = e.agent_id;
  if (!agentId && (agentRequired.has(name) || name === 'activity' && e.show === 'turns'))
    throw Error('Supply agent_id from the assignment receipt or activity.');
  if (name === 'list_models') return withSessionAllowances(await gateway($, 'list-models', { query: e.query, harness: e.harness, offset: e.offset }));
  if (name === 'read_quota') {
    const sample = await sessionAction($, 'quota-reading', {}, Date.now() + 7500);
    return {...sample, readings:sample.readings.map(({remainingPercent, ...row}) => ({
      ...row, usedPercent:percentUsed({...row, remainingPercent}),
    }))};
  }
  if (name === 'create_named_agent') {
    requireMainConversation(e.agentId);
    const record = await saveNamedAgent($, e);
    await refreshSettingsNamedAgents($);
    return {...record, agent_type:'rh:' + record.name};
  }
  if (name === 'open_view') {
    if (!openViews.includes(e.view)) throw Error('Choose a view from open_view.');
    if (e.view === 'harnesses') {
      const allowanceDeadline = Date.now() + 7500;
      selectHome($);
      const opened = await openPane($);
      if (opened.isPlaced) {
        await loadHome($);
        return {map:'Harnesses', opened:true};
      }
      return {map:'Harnesses', opened:false, ...(opened.reason ? {reason:opened.reason} : {}),
        summary:await readHomeSummary($, allowanceDeadline)};
    }
    if (e.view === 'agents') {
      const known = agentId && [...S.agents, ...S.loopAgents].find((j) => j.id === agentId);
      if (known) showAgent($, known);
      else selectAgents($);
      const opened = await openPane($);
      if (agentId) {
        if (known) await loadAgent($, known.id);
        else await openAgent($, agentId);
      } else {
        await loadAgents($);
      }
      return {map:agentId ? 'Agent' : 'Agents', opened:opened.isPlaced,
        ...(!opened.isPlaced ? {...(opened.reason ? {reason:opened.reason} : {}), summary:readAgentsSummary()} : {})};
    }
    if (e.view === 'settings') {
      selectSettings($);
      const opened = await openPane($);
      if (opened.isPlaced) await loadSettings($);
      return { map: 'Settings', opened: opened.isPlaced,
        ...(!opened.isPlaced && opened.reason ? { reason: opened.reason } : {}),
        summary: settingsDescription + '.' };
    }
  }
  if (name === 'activity') {
    if (e.show !== undefined && !activityShows.includes(e.show)) throw Error('Choose a show value from activity.');
    if (e.turn_id !== undefined) {
      if (!agentId) throw Error('Supply agent_id from the assignment receipt or activity.');
      if (e.show !== undefined) throw Error('Use turn_id with agent_id without show.');
      if (!Number.isSafeInteger(e.turn_id) || e.turn_id < 1) throw Error('Choose a valid turn_id.');
    }
    if (e.show === 'turns') return toolAgentReference(await sessionAction($, 'turns', { agentId, offset: e.offset }));
    if (e.show === 'summary') {
      const list = await recentAgents($, e.run, e.run ? 'project' : 'chat');
      const run = e.run ? matchingRun(list, e.run) : conversationRun(list);
      return { summary: runReading(agentsInRun(list, run)), run };
    }
    if (e.show === 'events') {
      const current = agentId ? [] : await recentAgents($, e.run, e.run ? 'project' : 'chat');
      const picked = agentId
        ? await sessionAction($, 'status', { agentId, latestOnly: true })
        : e.run
          ? current.find(j => (j.run || j.id) === matchingRun(current, e.run))
          : current.find(j => (j.run || j.id) === conversationRun(current));
      if (!picked) {
        return { total: 0, events: [] };
      }
      const activity = await sessionAction($, 'activity', {
        run: picked.run,
        kind: e.kind,
        agentId: agentId ? picked.id : undefined,
        offset: e.offset,
      });
      return activity && {...activity, events:activity.events.map(toolAgentReference)};
    }
    if (e.show === 'usage') {
      const run = e.run ? matchingRun(await recentAgents($, e.run), e.run) : undefined;
      const {stats, host} = await usageReading($, {run, scope:run ? 'run' : e.scope || 'chat'});
      return {...stats, agents:(stats.agents || []).map(toolAgentReference), sessionCosts:visibleUsageCosts(stats),
        ...(host ? {claude:host.usage} : {})};
    }
    if (agentId)
      return compact(
        await sessionAction($, 'status', {
          agentId,
          ...(e.turn_id !== undefined ? { turnId: e.turn_id } : {}),
          waitMs: 1000 * (e.wait_seconds || 0),
          latestOnly: true,
          fullAnswer: e.full_answer === true,
        }),
        e.full_answer === true,
      );
    const recent = await recentAgents($, '', e.scope || 'chat');
    return {agents:recent.slice(0, 12).map(j => compact(j))};
  }
  if (name === 'review_agent_permission') {
    if (e.agentId) throw Error('Open the permission request from its owning Claude conversation.');
    return reviewAgentPermission($, (session, request, id) => watchPermission($, session, request, id), agentId);
  }
  if (name === 'answer_agent') {
    if (e.agentId) throw Error('Send the instruction from the main Claude conversation.');
    return sessionAction($, 'answer-agent', {question:e.question, answers:e.answers});
  }
  if (name === 'message_agent') {
    requireMainConversation(e.agentId);
    const {result,nativeId} = await submitSingleAgent($, 'message-agent', {
      agentId, summary: e.summary, message: e.message, requestId: e.tool_use_id,
    }, {next});
    return Array.isArray(result) ? result.map(j => ({...compact(j), ...(nativeId ? {native_agent_id:nativeId} : {})})) : result;
  }
  if (name === 'stop_agent') {
    requireMainConversation(e.agentId);
    const expectedTurn = e.expected_turn ?? e.expectedTurn;
    const result = await sessionAction($, 'stop', {
      agentId,
      ...(expectedTurn !== undefined ? { expectedTurn } : {}),
    });
    await restoreReturns($);
    await refresh($);
    redraw($);
    return { ...compact(result), ...(result.note ? { note:result.note } : {}) };
  }
  if (name === 'discard_agent') {
    requireMainConversation(e.agentId);
    const expectedTurn = e.expected_turn ?? e.expectedTurn;
    const result = await sessionAction($, 'discard', {
      agentId,
      ...(expectedTurn !== undefined ? { expectedTurn } : {}),
    });
    await restoreReturns($);
    await refresh($);
    redraw($);
    return { agent_id: result.agentId, removed: result.removed, ...(result.branchKept ? { branchKept: result.branchKept } : {}),
      ...(result.leftover ? { leftover: result.leftover } : {}) };
  }
  throw Error('Unknown agent tool.');
}
export async function toolReply($, e, next) {
  try {
    const name = e.tool.split('__').pop();
    if (name === 'launch_unlisted_agent') return await launchUnlistedAgent($,e,next);
    return { result: JSON.stringify(await service($, name, e, next)) };
  } catch (err) {
    return { result: JSON.stringify({ error: String(err.message || err) }), isError: true };
  }
}
export async function registerTools($) {
  for (const [name, description, properties, required] of toolDefinitions)
    await $.tool.register({
      name,
      description,
      title: toolTitles[name],
      inputSchema: { type: 'object', properties, required, additionalProperties: false },
      ...(['activity', 'list_models', 'read_quota'].includes(name)
        ? { isReadOnly: true, isConcurrencySafe: true }
        : {}),
      ...(name === 'launch_unlisted_agent' ? { runsCode: true } : {}),
      ...(['message_agent', 'answer_agent'].includes(name)
        ? { runsCode: true }
        : {}),
    });
}
