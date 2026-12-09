// Offering rh-mod agent types to Claude's Agent tool and launching delegated native spawns.
import { disabledAgentReason, isCarrierAgent, isDelegatedAgent, readyAgentRoute, signedOutAgentReason, staleAgentType } from './agent-types.js';
import { submitAssignments } from './pane-data.js';
import { withinStartBudget } from './gateway.js';
import { retryStartSetting, startQuietly, startWithOwnSetting } from './agent-start-window.js';
import {
  attachTask, beginOpening, deny, endOpening, hasOpeningCarrier, hasTask, isDelegatedId,
  keepForMonitor, nativeBinding, newRun, notAttached, refuseRun, rememberStartedBinding,
} from './native-tasks.js';
import { launchNote, mainOnly, markSkillOpened, startBudgetMs } from './agent-submission.js';
import { registerNativeControlHooks, resumeNativeTask } from './native-task-controls.js';
import { registerNativeReportHooks } from './native-task-report.js';

const calls = new Map();
const privateType = 'This background task type is reserved for rh-mod.';
const ownsCarrierStart = next => next.origin?.plugin === 'rh' && hasOpeningCarrier();

export function resetAgentLaunches(session) {
  if (session === undefined) {
    calls.clear();
    return;
  }
  for (const [id, request] of calls) if (request.session === session) calls.delete(id);
}

async function launch($, e, request, next) {
  const {call, entry, session, root, requestId} = request;
  // Native Agent permission may have taken a person's decision in tool.call.
  // Start the gateway acceptance window after Claude passes that gate.
  const deadline = Date.now() + startBudgetMs;
  const task = {session, root, label:entry.display + ' · ' + e.description, name:e.name};
  const run = newRun(task, requestId);
  try {
    const [agent] = await submitAssignments($, 'start', {
      agentLaunch:true, session, returnToChat:true, inlineResult:false,
      route:{...entry.route, exactModel:true, effort:entry.named ? entry.route.effort : call.effort,
        workspace:call.isolation === 'worktree' ? 'worktree' : 'project'},
      summary:call.description, message:e.prompt, waitMs:0, requestId, acceptBefore:deadline - 750,
    }, deadline);
    task.agentId = agent?.agentId || agent?.id;
    if (!task.agentId || !agent.turnId) throw Error('The gateway did not confirm an agent turn.');
    task.agent = agent;
    run.turnId = agent.turnId;
    run.phase = 'running';
    run.started = Date.now();
    return await startQuietly($, session, next, async () => {
      beginOpening(task);
      try {
        const spawned = await next({...e, description:task.label, background:true});
        const core = next.trace.findLast(link => link.tier === 'core' && link.returned?.agentId === spawned.agentId);
        if (spawned.agentId && (!core || isDelegatedAgent(core.received.subagentType))) {
          // A lower hook may deliberately retype a spawn. Its native agent
          // remains Claude's. The unassigned gateway turn is dismissed below.
          request.task = task;
          if (!run.startUnsafe) run.accept();
          if (task.closing) task.id = spawned.agentId;
          else attachTask($, spawned.agentId, task);
          if (run.startUnsafe) {
            if (task.closing) run.release();
            else keepForMonitor($, task, run);
          }
        }
        return spawned;
      } finally {
        endOpening(task);
      }
    }, () => { run.startUnsafe = true; });
  } finally {
    if (!task.id) await refuseRun($,task,run);
    else await rememberStartedBinding($,task,run);
  }
}

async function delegatedSpawn($, e) {
  if (isDelegatedAgent(e.subagentType)) return true;
  const id = e.resume?.agentId;
  if (!id) return false;
  if (hasTask(id) || isDelegatedId(id)) return true;
  try {
    return !!await nativeBinding($,id);
  } catch (error) {
    if (e.subagentType === 'general-purpose') throw error;
  }
  return false;
}

export function interceptAgent(on) {
  on('agent.offer', async ($, e, next) => {
    const budget = Number.isFinite(next?.budget?.remainingMs) ? next.budget.remainingMs - 200 : 1500;
    if (await staleAgentType($, e.agent, Date.now() + Math.max(200, Math.min(1500, budget))))
      return {isOffered:false};
    if (!isCarrierAgent(e.agent)) return next(e);
    if (e.agentId && (hasTask(e.agentId) || await nativeBinding($,e.agentId).catch(() => undefined))) return next(e);
    return {isOffered:false};
  });
  on('tool.call', {tool:'Skill'}, async ($, e, next) => {
    const result = await next(e);
    if (!e.agentId && !result?.deny && !result?.isError &&
        typeof e.skill === 'string' && /(?:^|:)working-with-agents$/.test(e.skill.trim())) {
      const session = await $.session.id().catch(() => '');
      markSkillOpened(session);
    }
    return result;
  });
  on('tool.call', {tool:'Agent'}, async ($, e, next) => {
    if (!isDelegatedAgent(e.subagent_type)) return next(e);
    if (e.agentId) return deny(mainOnly);
    // The engine can dispatch an internal Agent call on behalf of spawn.
    // Only our already-open carrier start can pass without a model route.
    if (isCarrierAgent(e.subagent_type)) return ownsCarrierStart(next) ? next(e) : deny(privateType);
    const deadline = Date.now() + startBudgetMs;
    let request;
    try {
      if (e.isolation !== undefined && e.isolation !== 'worktree')
        return deny('Choose worktree isolation or omit isolation to use the project.');
      if (typeof e.prompt !== 'string' || !e.prompt.trim()) return deny('Give the agent an assignment.');
      const {entry, listing} = await readyAgentRoute($, e.subagent_type, 3000);
      if (!entry) {
        const disabledReason = await disabledAgentReason($, e.subagent_type);
        if (disabledReason) return deny(disabledReason);
        const signedOutReason = await signedOutAgentReason($, e.subagent_type);
        if (signedOutReason) return deny(signedOutReason);
        return deny(listing ? 'rh-mod is still listing its models. Launch this agent again in a moment.' :
          'This agent model is no longer available. Choose an available agent type.');
      }
      if (entry.named && e.effort && e.effort !== entry.route.effort)
        return deny('This named agent uses the person’s chosen effort. Omit effort or change the named agent in Settings.');
      const [session, root, limits] = await withinStartBudget($, deadline,
        () => Promise.all([$.session.id(), $.session.root(), $.agent.limits()]));
      if (!session || !root) return deny('Open a Claude conversation in the project before assigning work.');
      if (!limits.isBackgroundEnabled) return deny('Claude Code background tasks are disabled in this conversation.');
      const requestId = e.tool_use_id;
      if (!requestId) return deny('Claude Code did not identify this Agent call.');
      request = {call:e, entry, session, root, requestId};
    } catch (error) { return deny(error); }
    calls.set(e.tool_use_id, request);
    try {
      // Pass the model's call on exactly as it was made. Auto mode reviews that
      // input and refuses a call a hook changed. The type's definition and
      // agent.spawn background the task. The engine keeps its own isolation.
      const result = await next(e);
      if (!request.task || result.deny || result.isError) return result;
      return {...result, context:[...(result.context || []), launchNote(request.session,request.task.agentId,true)]};
    } finally { if (calls.get(e.tool_use_id) === request) calls.delete(e.tool_use_id); }
  });
  on('agent.spawn', async ($, e, next) => {
    const delegated = await delegatedSpawn($,e).catch(() => undefined);
    if (delegated === undefined) return deny(notAttached);
    if (!delegated) return startWithOwnSetting($,e,next);
    if (e.parentAgentId) return deny(mainOnly);
    try {
      if (e.resume) return await resumeNativeTask($, e, next);
      if (isCarrierAgent(e.subagentType)) {
        if (!ownsCarrierStart(next) || e.isTeammate || e.workflow || e.fork) return deny(privateType);
        return next({...e,background:true});
      }
      const request = calls.get(e.tool_use_id);
      if (!request || e.isTeammate || e.workflow || e.fork)
        return deny('Launch this model through the Agent tool as a local background agent.');
      return await launch($, e, request, next);
    } catch (error) {
      if (next.trace.length) throw error;
      return deny(error);
    }
  }).catch(async ($, e, next) => {
    await retryStartSetting($);
    if (next.called) return next(e);
    if (await delegatedSpawn($,e).catch(() => true)) return deny('rh-mod could not attach this native task.');
    return next(e);
  });
  registerNativeControlHooks(on);
  registerNativeReportHooks(on);
}
