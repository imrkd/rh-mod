// A Monitor event can be emitted well before the conversation dequeues it.
// Only its matching prompt, Monitor failure, or session end settles a notice.
import { gateway } from './gateway.js';

const pending = new Map();
const monitors = new Map();
const dropped = {drop:'This agent result is no longer pending.'};
const markerOf = text => text.match(/\n<event>(rh-mod-return-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})<\/event>/)?.[1];
const isTaskNotice = e => e.origin?.kind === 'task-notification' && e.text.startsWith('<task-notification>\n');

export async function forgetFinishNotices($, session) {
  const closing = [];
  for (const notice of pending.values())
    if (session === undefined || notice.session === session) closing.push(settle($,notice,false));
  for (const [task, notice] of monitors)
    if (session === undefined || notice.session === session) monitors.delete(task);
  await Promise.all(closing);
}

export function finishNotice($, e, next) {
  if (!isTaskNotice(e)) return;
  const marker = markerOf(e.text);
  const taskId = e.text.match(/\n<task-id>([^<\n]+)<\/task-id>/)?.[1];
  const notice = pending.get(marker);
  if (notice && taskId && (!notice.taskId || notice.taskId === taskId)) {
    pending.delete(marker);
    notice.delivering = true;
    started(notice,taskId);
    return deliver($,e,next,notice);
  }
  // Even if the Monitor was stopped or this module was reloaded, its queued
  // nonce is not a prompt for Claude. Never guess which other receipt it was.
  if (marker) return dropped;
  const ending = monitors.get(taskId);
  if (ending && /\n<status>[^<]+<\/status>/.test(e.text)) {
    monitors.delete(taskId);
    if (!ending.delivering) return settle($,ending,false).then(() => dropped);
    return dropped;
  }
}

export function catchFinishNotice($, e, next) {
  // Replay the rewritten prompt if it reached next. Otherwise discard the nonce.
  return !next.called && isTaskNotice(e) && markerOf(e.text) ? dropped : next(e);
}

function started(notice, taskId) {
  notice.taskId = taskId;
  monitors.set(taskId,notice);
  notice.startTimer.cancel();
  notice.started(true);
}

async function settle($, notice, submitted) {
  if (notice.settled) return;
  notice.settled = true;
  pending.delete(notice.marker);
  notice.startTimer.cancel();
  // Keep only the acknowledgement and the task address for a late exit.
  notice.findings = undefined;
  try {
    if (notice.kind === 'question') await recordQuestion($, notice.session, submitted);
    else await recordFinish($, notice.receipt, submitted);
  }
  catch { /* The durable claim remains fenced. Do not send a second prompt. */ }
  finally { notice.started(false); }
}

async function recordFinish($, {root, ...delivery}, submitted) {
  await gateway($,'chat-return',{...delivery,action:submitted ? 'submitted' : 'saved'},Date.now()+2200,root);
  if (await $.session.id() !== delivery.session) return;
  if (submitted) $.ui.invalidate('ui.render');
  else $.ui.toast('Claude could not receive this result. Find it in the Agents pane.');
}

async function recordQuestion($, session, submitted) {
  if (await $.session.id() !== session) return;
  if (submitted) $.ui.invalidate('ui.render');
  else $.ui.toast('Claude could not receive this agent question. Answer it in the Agents pane.');
}

async function stopMonitor($, notice) {
  try {
    if (await $.session.id() === notice.session)
      await $.tool.call({tool:'TaskStop',task_id:notice.taskId});
  } catch { /* The Monitor has its own finite lifetime. */ }
  // A queued exit is not removed by a successful TaskStop either.
}

async function deliver($, e, next, notice) {
  let submitted = false;
  try {
    if (await $.session.id() !== notice.session) return dropped;
    // The event is already taken. A slow hook beneath us cannot race startup.
    $.clock.after(100, () => stopMonitor($,notice));
    const result = await next({...e, text:e.text.replace(notice.marker, () => notice.line),
      context:[...(e.context || []), notice.findings]});
    submitted = !result.drop;
    return result;
  } finally { await settle($,notice,submitted); }
}

async function startMonitor($, notice) {
  try {
    const {result, deny, isError} = await $.tool.call({tool:'Monitor',
      command:"printf '%s\\n' '" + notice.marker + "'; sleep 30",
      description:notice.kind === 'question' ? 'Agent question' : 'Agent result', timeout_ms:30000});
    if (!deny && !isError && result?.taskId) {
      if (!notice.taskId) {
        started(notice,result.taskId);
        if (notice.settled) await stopMonitor($,notice);
      }
      return;
    }
  } catch { /* It did not confirm a Monitor. */ }
  if (!notice.taskId) await settle($,notice,false);
}

async function announceNotice($, options, text, findings) {
  const {session} = options;
  const line = text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 240)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const marker = 'rh-mod-return-' + crypto.randomUUID();
  const notice = {...options, session, marker, line, findings};
  const starting = new Promise(resolve => { notice.started = resolve; });
  pending.set(marker,notice);
  notice.startTimer = $.clock.after(5000, () => settle($,notice,false));
  void startMonitor($,notice);
  // The timer bounds the startup handshake. A successfully started Monitor
  // owns the emission deadline, not the time for Claude to hear its event.
  await starting;
}

export async function announceFinish($, receipt, text, findings) {
  const {session} = receipt;
  if (await $.session.id() !== session) return recordFinish($,receipt,false);
  return announceNotice($, {session, receipt, kind:'finish'}, text, findings);
}

export async function announceQuestion($, session, text, handoff) {
  if (await $.session.id() !== session) return recordQuestion($, session, false);
  return announceNotice($, {session, kind:'question'}, text, handoff);
}
