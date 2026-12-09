// Follow-up, resume, SendMessage and TaskStop handling for bound native tasks.
import { submitAssignments } from './pane-data.js';
import { gateway } from './gateway.js';
import { redraw } from './state.js';
import { watchReturn } from './work-returns.js';
import { observeUntil, startQuietly } from './agent-start-window.js';
import {
  clearFailure, deny, getTask, hasAnyTasks, keepForMonitor, loadTask, logNative,
  nativeBinding, newRun, notAttached, refuseRun, releaseSettledFallback,
  rememberBinding, restoreTask, sessionTasks, stopAssignment,
} from './native-tasks.js';
import { submitSingleAgent } from './agent-submission.js';

const stopMainOnly = 'Stop this agent from the main conversation that started it.';

async function beginFollowUp($, task, message) {
  const requestId = 'native-' + task.id + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const run = newRun(task, requestId);
  try {
    const agents = await submitAssignments($, 'followup', {
      agentId:task.agentId, session:task.session, message, requestId, waitMs:0,
      returnToChat:true, inlineResult:false,
    });
    const [agent] = agents;
    if (!agent?.turnId) throw Error('The gateway did not confirm the follow-up turn.');
    run.turnId = agent.turnId;
    run.phase = 'running';
    run.started = Date.now();
    task.agent = agent;
    await rememberBinding($,task,run);
    clearFailure(task.id);
    redraw($);
    watchReturn($,task.session,requestId,agents,true);
    return {run,agents};
  } catch (error) {
    await refuseRun($, task, run);
    throw error;
  }
}

export async function resumeNativeTask($, e, next) {
  const session = await $.session.id();
  const task = await loadTask($,e.resume.agentId);
  if (!task || task.closing || session !== task.session) return deny(notAttached);
  // A SendMessage dispatched from command.run can come back through agent.spawn
  // even though a send from a pane callback can resume the loop directly.
  if (task.run?.wake && task.run.resumeSignal === e.prompt && next.origin.plugin === 'rh') return next(e);
  await releaseSettledFallback($,task);
  if (task.run) return deny('This agent still has a task in progress. Send it a correction or wait for its result.');
  if (typeof e.prompt !== 'string' || !e.prompt.trim()) return deny('Give the agent follow-up instructions.');
  const {run} = await beginFollowUp($,task,e.prompt);
  let native;
  try {
    native = await startQuietly($, session, next, () => next(e), () => { run.startUnsafe = true; });
    if (native?.agentId) {
      if (run.startUnsafe) keepForMonitor($, task, run);
      else run.accept();
    }
    return native;
  } finally {
    if (!native?.agentId) await refuseRun($, task, run);
  }
}

// Plugin sends to an already completed local task can restart its loop
// directly, without agent.spawn. Reserve the gateway turn before the wake.
export async function followUpNativeTask($, agentId, message, next) {
  // Session start loads the native roster. Ordinary pane agents have no
  // engine task to wake, and their follow-up must not depend on this lookup.
  if (!hasAnyTasks()) return;
  const session = await $.session.id();
  if (!session) return;
  const candidates = sessionTasks(session);
  if (typeof agentId !== 'string' || agentId.length < 4) return;
  let binding = await nativeBinding($,undefined,agentId).catch(() => undefined);
  if (!binding && !candidates.some(t => t.agentId === agentId) && candidates.some(t => t.agentId.startsWith(agentId))) {
    // Only the gateway can resolve a prefix against all project agents.
    const agent = await gateway($,'status',{session,agentId,latestOnly:true});
    if (agent?.id) binding = await nativeBinding($,undefined,agent.id).catch(() => undefined);
  }
  const task = binding ? restoreTask($,binding) : candidates.filter(t => t.agentId === agentId)
    .sort((a,b) => (b.agent?.turnId || 0) - (a.agent?.turnId || 0))[0];
  if (task) await releaseSettledFallback($,task).catch(error => logNative($, 'release settled fallback: ' + String(error?.message || error)));
  if (!task || task.run || !(await $.agent.list()).some(a => a.id === task.id && a.taskStatus === 'completed')) return;
  // Recheck after reading the roster. Another follow-up may have won.
  if (task.run || task.closing) return;
  const {run,agents} = await beginFollowUp($,task,message);
  // The wake carries the message itself, so the task shows it as its prompt.
  run.resumeSignal = message;
  run.wake = {started:false, listeners:new Set()};
  const wakeDeadline = Date.now() + 4000;
  try {
    const sent = await startQuietly($, session, next, async window => {
      const ack = await $.session.send({to:{agentId:task.id},text:message});
      // The acknowledgement promises only queueing. turn.start for this
      // exact ID is after the engine read its summary setting.
      if (window.changed && ack.isDelivered && !run.wake.started && !window.revoked) {
        const left = Math.min(wakeDeadline - Date.now(),(next?.budget.remainingMs ?? Infinity)-200);
        await observeUntil($,run.wake.listeners,left,window.abort.signal);
      }
      if (window.changed && ack.isDelivered && !run.wake.started) run.startUnsafe = true;
      return ack;
    }, () => { run.startUnsafe = true; }, wakeDeadline);
    if (sent.isDelivered && !run.startUnsafe) { run.accept(); return agents; }
  } catch (error) {
    await logNative($, 'could not resume native task: ' + String(error.message || error));
  }
  // The gateway already accepted the message. Don't submit it twice.
  keepForMonitor($,task,run);
  return agents;
}

export async function followUpAgent($, agentId, message, next) {
  return await followUpNativeTask($,agentId,message,next) ??
    (await submitSingleAgent($,'followup',{agentId,message},{next})).result;
}

async function send($, e, next) {
  let task = getTask(e.to);
  if (!task && !e.agentId) {
    const matches = (await $.agent.list().catch(() => [])).filter(agent => agent.name === e.to);
    task = await loadTask($,matches.length === 1 ? matches[0].id : e.to).catch(() => undefined);
  }
  // A finished task normally goes through the native queue and issues another native finish.
  if (!task) return next(e);
  if (e.agentId || await $.session.id() !== task.session)
    return {isDelivered:false, reason:'Message this agent from its owning Claude conversation.'};
  await releaseSettledFallback($,task).catch(error => logNative($, 'release settled fallback: ' + String(error?.message || error)));
  const run = task.run;
  if (!run) {
    // A recovered result may have no native release to retire the isolation
    // record. Continue without the native task only if the gateway removed its copy.
    if (e.origin?.kind !== 'model' || !e.text?.trim() ||
        !(await nativeBinding($,task.id).catch(() => undefined))?.detached || task.run || task.closing) return next(e);
    try {
      const resumed = await beginFollowUp($,task,e.text);
      keepForMonitor($,task,resumed.run);
      return {isDelivered:true};
    } catch (error) {
      return {isDelivered:false, reason:String(error.message || error)};
    }
  }
  if (e.origin?.kind === 'plugin' && run.resumeSignal === e.text) return next(e);
  if (run.phase !== 'running' && run.phase !== 'fallback')
    return {isDelivered:false, reason:'The task is changing state. Wait for its next result.'};
  try {
    const receipt = await gateway($, 'message-agent', {
      agentId:task.agentId, session:task.session, expectedTurn:run.turnId, message:e.text,
    }, undefined, task.root);
    if (['accepted','pending','sending'].includes(receipt.state)) return {isDelivered:true};
    return {isDelivered:false, reason:receipt.detail || 'The correction was not confirmed. Check activity before sending it again.'};
  } catch (error) {
    return {isDelivered:false, reason:String(error.message || error)};
  }
}

export function registerNativeControlHooks(on) {
  on('tool.call', {tool:'TaskStop'}, async ($, e, next) => {
    if (!e.task_id) return next(e);
    const task = await loadTask($,e.task_id).catch(() => undefined);
    const run = task?.run;
    if (!run) return next(e);
    if (e.agentId || task.session !== await $.session.id()) return deny(stopMainOnly);
    if (run.phase !== 'fallback' && !run.startUnsafe) {
      // Let an active local loop own its native stop. After a reopen there may
      // be no local loop, even though the exact bound harness turn is live.
      const info = (await $.agent.list().catch(() => [])).find(a => a.id === e.task_id);
      if (info && ['pending','running'].includes(info.taskStatus)) return next(e);
    }
    try {
      await stopAssignment($,task,run,Date.now()+2000);
      return {result:{taskId:task.id},text:'Stop requested for the rh-mod agent.'};
    } catch (error) { return deny(error); }
  });
  on('session.send', send);
}
