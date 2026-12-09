// In-memory native task registry, durable binding persistence and run lifecycle.
import { gateway } from './gateway.js';
import { redraw } from './state.js';
import { forgetReturn, ownNativeReturn, restoreReturns } from './work-returns.js';
import { endStartWindow, observeUntil } from './agent-start-window.js';
import { pending } from './run-reading.js';

export const unidentified = 'The plugin could not identify this native task. No model request was made.';
export const missingReceipt = 'The agent’s return receipt is missing. Check activity for its last recorded state.';
export const deferredReport = {consumed:'No native delivery. The assignment stays in activity and any pending result goes to Monitor.'};
export const deny = error => ({deny:String(error?.message || error || 'Could not start this agent.')});
export const notAttached = 'This native task is not attached to a running assignment. Use activity to find the rh-mod agent.';

const opening = new Set();
const tasks = new Map();
const delegatedIds = new Map();
const failures = new Map();
const earlyReports = new Map();
const attaching = new Set();

const notifyAttached = () => { for (const done of attaching) done(); };

export const deliveryFor = (task, run) => ({session:task.session, requestId:run.requestId});
export function matchesRun(run, result) {
  return result?.requestId === run.requestId && result.agents?.length === 1 && result.agents[0].turn_id === run.turnId;
}

export async function logNative($, text) {
  try { await $.ui.log('rh-mod native: ' + text, {to:'debug'}); }
  catch { /* Debug output does not own the delivery. */ }
}

export function restoreSavedReturns($) {
  void restoreReturns($).catch(error => logNative($, 'restore returns: ' + String(error?.message || error)));
}

export const agentForNativeTask = id => tasks.get(id)?.agent;
export const getTask = id => tasks.get(id);
export const hasTask = id => tasks.has(id);
export const hasAnyTasks = () => tasks.size > 0;
export const sessionTasks = session => [...tasks.values()].filter(t => t.session === session && !t.closing);
export const isDelegatedId = id => delegatedIds.has(id);
export const rememberDelegatedId = (id, session = '') => { delegatedIds.set(id, session); };
export const hasOpeningTasks = () => opening.size > 0;
export const hasOpeningCarrier = () => [...opening].some(task => task.carrier && !task.closing);
export function beginOpening(task) { opening.add(task); }
export function endOpening(task) {
  opening.delete(task);
  notifyAttached();
}
export const getFailure = id => failures.get(id)?.reason;
export const setFailure = (id, reason, session = '') => { failures.set(id, { reason, session }); };
export const clearFailure = id => { failures.delete(id); };
export const recordEarlyReport = (id, status, session = '') => { earlyReports.set(id, { status, session }); };

export async function resetNativeTasks($, session) {
  for (const [id, task] of tasks) if (session === undefined || task.session === session) {
    task.closing = true;
    task.run?.release();
    tasks.delete(id);
  }
  for (const task of opening) if (session === undefined || task.session === session) {
    task.closing = true;
    task.run?.release();
  }
  if (session === undefined) {
    delegatedIds.clear();
    failures.clear();
    earlyReports.clear();
  } else {
    for (const [id, owner] of delegatedIds) if (!owner || owner === session) delegatedIds.delete(id);
    for (const [id, entry] of failures) if (!entry.session || entry.session === session) failures.delete(id);
    for (const [id, entry] of earlyReports) if (!entry.session || entry.session === session) earlyReports.delete(id);
  }
  await endStartWindow($, session);
}

export function newRun(task, requestId, delivery = 'native') {
  const ownership = delivery === 'native' ? ownNativeReturn(task.session, requestId) : {accept() {}, release() {}};
  const run = {requestId, delivery, ...ownership, phase:'starting'};
  task.run = run;
  return run;
}

export function attachTask($, id, task) {
  task.id = id;
  delegatedIds.set(id, task.session || '');
  tasks.set(id, task);
  const reported = earlyReports.get(id)?.status, run = task.run;
  earlyReports.delete(id);
  if (reported && run) {
    task.reported = true;
    keepForMonitor($,task,run);
    if (reported === 'stopped')
      void stopAssignment($,task,run,Date.now()+2000).catch(error => logNative($,String(error.message || error)));
  }
  notifyAttached();
  redraw($);
}

// The spawn result is the only authority for a new task's ID. In particular
// vcs.isolate has no launch ID or type, so Claude keeps ownership of every
// carrier worktree it asks for. The harness still starts in its own workspace.
export async function waitUntilAttached($, id, next) {
  const deadline = Date.now() + 4000;
  while (!tasks.has(id) && opening.size) {
    const ms = Math.min(deadline - Date.now(), next.budget.remainingMs - 200);
    if (!await observeUntil($, attaching, ms, next.signal)) break;
  }
  return tasks.get(id);
}

export async function rememberBinding($, task, run) {
  const body = {action:'attach', ...deliveryFor(task,run), nativeId:task.id, agentId:task.agentId, turnId:run.turnId, delivery:run.delivery};
  const persisted = await gateway($,'native-task',body,Date.now() + 1500,task.root);
  if (persisted?.turnId !== run.turnId || persisted?.requestId !== run.requestId)
    throw Error('The gateway did not record this native task address.');
}

export async function rememberStartedBinding($, task, run) {
  try { await rememberBinding($,task,run); }
  catch (error) {
    // The engine already accepted the task. Retry the durable write without
    // holding the environment window open or losing its live address.
    $.clock.after(100, () => rememberBinding($,task,run).catch(retryError => logNative($, String(retryError?.message || retryError))));
    await logNative($,String(error.message || error));
  }
}

export async function nativeBinding($, nativeId, agentId, deadline = Date.now() + 1500) {
  const [session,root] = await Promise.all([$.session.id(),$.session.root()]);
  if (!session || !root) throw Error('Could not identify the owning conversation.');
  const binding = await gateway($,'native-task',{action:'lookup',session,nativeId,agentId},deadline,root);
  if (binding === null) return;
  if (!binding?.nativeId || !binding.agentId || !Number.isSafeInteger(binding.turnId))
    throw Error('The gateway did not identify this native task address.');
  return {...binding,session,root};
}

export async function restoreNativeTasks($) {
  const [session,root,roster] = await Promise.all([$.session.id(),$.session.root(),$.agent.list().catch(() => [])]);
  if (!session || !root) return;
  const visible = new Map(roster.map(info => [info.id,info]));
  const bindings = await gateway($,'native-task',{action:'list',session,nativeIds:[...visible.keys()]},Date.now()+1500,root);
  if (await $.session.id() !== session) return;
  for (const binding of bindings) {
    const info = visible.get(binding.nativeId);
    restoreTask($,{...binding,session,root},false,info?.taskStatus === 'running');
  }
}

export function restoreTask($, binding, forReportOrStep = false, liveRelay = false) {
  const {nativeId,agentId,session,root,requestId,turnId,state,returnState,delivery,summary,brief,harness,adapter,model,account,created,started,ended} = binding;
  const existing = tasks.get(nativeId);
  const elapsedMs = state && Math.max(0,(ended ?? Date.now()) - (started ?? created));
  const task = existing || {id:nativeId,agentId,session,root,
    agent:state ? {id:agentId,turnId,state,summary,brief,harness,adapter,model,account,started,elapsedMs} : undefined};
  if (!task.run && !task.reported && (pending(state) || (forReportOrStep && state && returnState !== 'dismissed'))) {
    const run = newRun(task,requestId,delivery);
    Object.assign(run,{turnId,phase:'running',started:Date.now()});
    run.accept();
    if (run.delivery === 'native' && !forReportOrStep && !liveRelay) {
      // A reopened chat can control its harness without an engine loop.
      // Do not take the Monitor receipt away from that chat on lookup alone.
      run.unheld = true;
      run.release();
    }
  }
  if (!existing) attachTask($,nativeId,task);
  return task;
}

export async function loadTask($, id, forReportOrStep, deadline) {
  const existing = tasks.get(id);
  if (existing && (!forReportOrStep || existing.run || existing.reported)) return existing;
  const binding = await nativeBinding($,id,undefined,deadline);
  if (binding) return restoreTask($,binding,forReportOrStep);
  return existing;
}

export async function stopAssignment($, task, run, deadline) {
  const reply = await gateway($,'wait-native-return',{...deliveryFor(task,run),waitMs:0,stopTurn:run.turnId},deadline,task.root);
  if (!reply?.stopped) throw Error(missingReceipt);
}

export function releaseRun($, task, run, restore) {
  if (task.run === run) task.run = undefined;
  run.release();
  if (restore && !task.closing) restoreSavedReturns($);
}

export function keepForMonitor($, task, run) {
  run.phase = 'fallback';
  run.release();
  if (!task.closing) restoreSavedReturns($);
}

export async function releaseSettledFallback($, task) {
  const run = task.run;
  if (!run || (run.phase !== 'fallback' && !run.unheld)) return;
  const binding = await nativeBinding($,task.id);
  if (binding?.turnId === run.turnId && binding.state && !pending(binding.state))
    releaseRun($,task,run,false);
}

export async function refuseRun($, task, run) {
  // Fence the pending return before freeing this host's ownership. A stopped
  // harness turn is still readable in activity, but a refused launch is not a wake.
  forgetReturn(task.session,run.requestId);
  if (task.run === run) task.run = undefined;
  if (!(await cleanRefusal($, task, run))) {
    // An interrupted dispatch can cancel its own gateway calls. Retry once on
    // a fresh timer dispatch and keep this host's return fenced until then.
    $.clock.after(100, () => cleanRefusal($, task, run));
  }
}

async function cleanRefusal($, task, run) {
  let settled = true;
  try { await gateway($, 'chat-return', {...deliveryFor(task,run), action:'dismiss'}, Date.now() + 2200, task.root); }
  catch (error) {
    settled = false;
    await logNative($, 'could not dismiss a refused assignment: ' + String(error.message || error));
  }
  if (run.turnId) {
    try { await stopAssignment($, task, run, Date.now() + 2200); }
    catch (error) {
      settled = false;
      await logNative($, 'could not stop a refused assignment: ' + String(error.message || error));
    }
  }
  if (settled) run.release();
  return settled;
}
