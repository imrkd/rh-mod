// Native task step execution, report delivery, worktree release and failed-task rendering.
import { isDelegatedAgent } from './agent-types.js';
import { gateway } from './gateway.js';
import { redraw } from './state.js';
import { forgetReturn, ownNativeReturn, returnFindings } from './work-returns.js';
import { watchNativeReport } from './finish-notices.js';
import { holdStep } from './agent-transcript.js';
import { carryPersonStop } from './person-stops.js';
import {
  deferredReport, deliveryFor, getFailure, getTask, hasOpeningTasks, hasTask,
  isDelegatedId, keepForMonitor, loadTask, logNative, matchesRun, missingReceipt,
  nativeBinding, notAttached, recordEarlyReport, releaseRun, rememberDelegatedId,
  restoreSavedReturns, restoreTask, setFailure, stopAssignment, unidentified,
  waitUntilAttached,
} from './native-tasks.js';

const emptyStep = e => ({turnId:e.turnId, index:e.index, answer:'', toolUses:[], stopReason:null, usage:null});

async function* answerStep(e, answer, index = 0) {
  // No text means a failed native report. Its text is supplied by agent.report.
  const stopReason = answer ? 'end_turn' : null;
  if (answer) yield {kind:'text', index, text:answer};
  yield {kind:'stop', stopReason, usage:null};
  return {turnId:e.turnId, index:e.index, answer, toolUses:[], stopReason, usage:null};
}

async function currentSession($) {
  try { return (await $.session.id()) || ''; }
  catch { return ''; }
}

function failStep(e, reason, session = '') {
  setFailure(e.agentId, reason, session);
  return answerStep(e, '');
}

async function ownStep($, id) {
  if (hasTask(id)) return true;
  let info;
  try { info = (await $.agent.list()).find(agent => agent.id === id); }
  catch { /* The durable address does not depend on the roster. */ }
  try {
    const binding = await nativeBinding($,id);
    if (binding) {
      restoreTask($,binding,true);
      return true;
    }
  } catch {
    if (isDelegatedId(id)) return true;
    // A resolved fallback type is not an ownership witness if lookup failed.
    if (info?.type === 'general-purpose') return;
  }
  if (isDelegatedId(id)) return true;
  if (info) return isDelegatedAgent(info.type);
}

async function receiveReport($, e, next) {
  let deadline = Date.now() + 5000;
  const failure = getFailure(e.agentId);
  const task = await loadTask($,e.agentId,true,Math.min(deadline,Date.now()+1500)).catch(() => getTask(e.agentId));
  const run = task?.run;
  if (!run) {
    if (e.status === 'failed' && failure === unidentified) return {text:failure};
    if (task?.reported) return deferredReport;
    if (task || isDelegatedId(e.agentId) || isDelegatedAgent(e.subagentType)) {
      if (hasOpeningTasks()) recordEarlyReport(e.agentId, e.status, task?.session || await currentSession($));
      else restoreSavedReturns($);
      return failure ? {consumed:failure} : deferredReport;
    }
    return next(e);
  }
  if (run.reporting) return deferredReport;
  run.reporting = true;
  run.phase = 'reporting';
  let claimed = false, consumedBelow = false, dismissed = false, result = run.result;
  try {
    if (task.closing || await $.session.id() !== task.session) return deferredReport;
    if (run.startUnsafe && e.status !== 'stopped') return deferredReport;
    const stoppedEarly = e.status === 'stopped' && run.turnId && !matchesRun(run, result);
    if (stoppedEarly)
      await stopAssignment($, task, run, Math.min(deadline, Date.now() + 2000));
    if (run.delivery === 'monitor' || run.startUnsafe) return deferredReport;
    if (stoppedEarly) {
      result = await gateway($, 'wait-native-return', {...deliveryFor(task, run), waitMs:2300}, deadline, task.root);
    } else if (!result && run.turnId && !run.receiptMissing) {
      result = await gateway($,'wait-native-return',{...deliveryFor(task,run),waitMs:0},deadline,task.root);
    }
    if (result?.problem === 'missing') run.receiptMissing = true;
    if (run.receiptMissing) {
      forgetReturn(task.session,run.requestId);
      return {text:missingReceipt};
    }
    if (!matchesRun(run, result)) return deferredReport;
    // Fence Monitor before asking lower hooks. next only reviews the report;
    // the engine delivers the result returned by this outer hook.
    const text = returnFindings(result), delivery = deliveryFor(task,run);
    ({claimed} = await gateway($,'chat-return',{...delivery,action:'claim'},deadline,task.root));
    if (!claimed) return deferredReport;
    const reviewStarted = Date.now();
    let reviewed;
    try { reviewed = await next(e); }
    catch (error) {
      const released = await gateway($,'chat-return',{...delivery,action:'release'},Date.now()+1200,task.root).catch(() => null);
      if (released?.recorded) claimed = false;
      throw error;
    }
    deadline += Date.now() - reviewStarted;
    if (reviewed.consumed !== undefined) {
      consumedBelow = true;
      forgetReturn(task.session,run.requestId);
      const dismissal = {...delivery,action:'dismiss',fromOffering:true};
      try { await gateway($,'chat-return',dismissal,deadline,task.root); dismissed = true; }
      catch {
        $.clock.after(100, async () => {
          try {
            await gateway($,'chat-return',dismissal,Date.now()+2200,task.root);
            run.release();
          } catch (error) {
            await logNative($, 'could not dismiss a consumed native result: ' + String(error?.message || error));
          }
        });
      }
      return reviewed;
    }

    if (task.closing || await $.session.id() !== task.session) {
      const released = await gateway($, 'chat-return', { ...delivery, action: 'release' }, Date.now() + 1200, task.root).catch(() => null);
      if (released?.recorded) claimed = false;
      return deferredReport;
    }
    // Wait until prompt.submit actually receives the queued task-notification before
    // marking the receipt submitted; if the chat closes first, session end releases it.
    forgetReturn(task.session, run.requestId);
    watchNativeReport(e.agentId, { ...delivery, root: task.root, nativeReport: true });
    return {...reviewed, text};
  } catch (error) {
    await logNative($, 'native report deferred: ' + String(error.message || error));
    return deferredReport;
  } finally {
    task.reported = true;
    if (consumedBelow && !dismissed) {
      if (task.run === run) task.run = undefined;
    } else if (!claimed && !consumedBelow && !run.receiptMissing && run.turnId && !matchesRun(run,result)) {
      keepForMonitor($,task,run);
    } else releaseRun($,task,run,!claimed && !consumedBelow && !run.receiptMissing);
  }
}

export function registerNativeReportHooks(on) {
  on('classic.SubagentStart', async ($, e, next) => {
    if (isDelegatedAgent(e.agent_type) || (!hasTask(e.agent_id) && e.agent_type === 'general-purpose' &&
        await nativeBinding($,e.agent_id).catch(() => undefined)))
      rememberDelegatedId(e.agent_id, await currentSession($));
    return next(e);
  });
  on('turn.start', ($, e, next) => {
    const wake = getTask(e.agentId)?.run?.wake;
    if (wake) {
      wake.started = true;
      for (const done of wake.listeners) done();
    }
    return next(e);
  });
  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) return yield* next(e);
    const own = await ownStep($, e.agentId);
    if (own === false) return yield* next(e);
    if (next.signal.aborted) return emptyStep(e);
    if (own !== true) return yield* failStep(e, unidentified, await currentSession($));

    const task = getTask(e.agentId) || await waitUntilAttached($, e.agentId, next);
    if (next.signal.aborted) return emptyStep(e);
    const run = task?.run;
    if (!run?.turnId) return yield* failStep(e, notAttached, task?.session || await currentSession($));
    if (run.startUnsafe) return yield* failStep(e, 'The result will return through Monitor. Check the assignment in activity.', task.session);
    if (run.unheld) {
      Object.assign(run,ownNativeReturn(task.session,run.requestId),{unheld:false});
      run.accept();
    }
    const budget = next.budget.remainingMs;
    try {
      const held = yield* holdStep($, task, run, e.agentId, next.signal);
      if (next.signal.aborted) return emptyStep(e);
      const result = run.result;
      if (!matchesRun(run, result)) throw Error('The result did not match this native task.');
      await logNative($, 'answered ' + e.agentId + ' at step ' + e.index + ' after ' + (Date.now() - run.started) + 'ms budget=' + budget + '→' + next.budget.remainingMs);
      run.phase = 'reporting';
      const agent = result.agents[0], state = agent.state;
      task.agent = {...task.agent, state, elapsedMs:result.elapsedMs, awaitingPermission:false, awaitingAnswer:false,
        usageTotal:agent.usageTotal ?? task.agent?.usageTotal};
      redraw($);
      if (state === 'stopped') {
        // The engine owns the stopped status, even if its abort has not
        // reached this dispatch by the time the tool answers.
        carryPersonStop(task.agentId, e.agentId);
        const stopped = await $.tool.call({tool:'TaskStop', task_id:e.agentId});
        await logNative($, 'TaskStop for ' + e.agentId + ' answered; step aborted=' + next.signal.aborted);
        if (next.signal.aborted || (!stopped.deny && !stopped.isError)) return emptyStep(e);
        return yield* failStep(e, 'The agent stopped, but Claude Code could not stop its task.', task.session);
      }
      if (state === 'done') return yield* answerStep(e, String(agent.answer || '').trim() || returnFindings(result), held);
      return yield* failStep(e, String(agent.error || 'Check the result in activity.').replace(/[\p{Cc}\p{Cf}]/gu,' ').slice(0,140), task.session);
    } catch (error) {
      if (next.signal.aborted) return emptyStep(e);
      await logNative($, 'native step ended without a result: ' + String(error.message || error));
      return yield* failStep(e, run.receiptMissing ? missingReceipt : 'The native task could not read the agent result. Check activity.', task.session);
    }
  }).catch(async function* ($, e, next) {
    if (!e.agentId || next.called || await ownStep($, e.agentId) === false) return yield* next(e);
    if (next.signal.aborted) return emptyStep(e);
    return yield* failStep(e, 'The native task could not continue. Use activity to check the assignment.', getTask(e.agentId)?.session || await currentSession($));
  });
  on('agent.report', receiveReport).catch(async ($, e, next) => {
    if (next.called) return next(e);
    const task = await loadTask($,e.agentId,true).catch(() => getTask(e.agentId));
    if (!task && !isDelegatedId(e.agentId) && !isDelegatedAgent(e.subagentType)) return next(e);
    if (task?.run) keepForMonitor($,task,task.run);
    return deferredReport;
  });
  on('vcs.release', {vcs:'git'}, async ($, e, next) => {
    if (!e.agentId) return next(e);
    // Let Claude record the release itself. Only the saved binding and exact
    // checkout path can make the gateway take over this Git operation.
    const released = await gateway($, 'native-task', {
      action:'release-worktree', session:await $.session.id(), nativeId:e.agentId, path:e.path,
    }, Date.now() + Math.min(1500, next.budget.remainingMs - 200)).catch(() => null);
    return released || next(e);
  });
  on('ui.render', {component:'UserMessage'}, ($, e, next) => {
    const failure = getFailure(e.props.task?.id);
    if (e.props.task?.status !== 'failed' || !failure || !e.props.text.endsWith(': No assistant messages found'))
      return next(e);
    return next({...e, props:{...e.props,
      text:e.props.text.replace(/: No assistant messages found$/, ': ' + failure)}});
  });
}
