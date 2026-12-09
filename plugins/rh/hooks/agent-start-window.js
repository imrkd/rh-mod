// The engine samples a process-wide flag before turn.start. Do not hold an
// exclusive window when the person's setting already disables summaries.
const maximumWaitMs = 7000;
const marginMs = 200;
const wakers = new Set();
let active, peers = 0, unrestored, restoring;
function wake() { for (const done of wakers) done(); }

// Clock waits count against the hook budget. Both timers and subscriptions
// belong to the dispatch and must be removed on abort.
export function observeUntil($, subscribers, ms, signal) {
  if (signal?.aborted || ms <= 0) return Promise.resolve(false);
  return new Promise(resolve => {
    const finish = ready => {
      subscribers?.delete(readyNow);
      signal?.removeEventListener('abort', expired);
      timer.cancel();
      resolve(ready);
    };
    const readyNow = () => finish(true), expired = () => finish(false);
    const timer = $.clock.after(ms, expired);
    subscribers?.add(readyNow);
    signal?.addEventListener('abort', expired, {once:true});
  });
}

function getSetting($) { return $.env.get('CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES'); }
function setSetting($, value) { return $.env.set('CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', value); }
const enabled = value => /^(1|true|yes|on)$/i.test(value ?? '');

async function restore($, window) {
  if (!window.changed) return true;
  for (let i = 0; i < 2; i++) {
    try {
      // An interrupted write may have reached the engine. Do not replace a
      // different value another caller wrote while the window was open.
      if (await getSetting($) !== '1' || !(await setSetting($, window.previous)).deny) {
        window.changed = false;
        return true;
      }
    } catch { /* Retry once with this dispatch. */ }
  }
  try { await $.ui.log('rh-mod native: could not restore the progress summary setting', {to:'debug'}); }
  catch { /* Session teardown can also close the log. */ }
  return false;
}

export async function retryStartSetting($) {
  if (!unrestored) return true;
  if (restoring) return restoring;
  const window = unrestored;
  restoring = restore($,window).then(restored => {
    if (restored) unrestored = undefined;
    return restored;
  }).finally(() => { restoring = undefined; });
  return restoring;
}

async function close($, window, revoke) {
  if (active !== window) return;
  if (window.closing) return window.closing;
  if (revoke && !window.revoked) {
    window.revoked = true;
    if (window.changed && window.started) window.onRevoke?.();
    window.abort.abort();
  }
  return window.closing = (async () => {
    try {
      await window.writing;
      if (!await restore($,window)) unrestored = window;
    } finally {
      // A failed host write is a retryable restoration, not a held mutex.
      active = undefined;
      wake();
    }
  })();
}

export async function endStartWindow($, session) {
  if (active && (session === undefined || active.session === session)) await close($,active,true);
  else await retryStartSetting($);
}

export async function startQuietly($, session, next, start, onRevoke, deadline = Date.now() + maximumWaitMs) {
  const signal = next?.signal;
  const left = () => Math.min(deadline - Date.now(), (next?.budget.remainingMs ?? Infinity) - marginMs);
  for (;;) {
    if (!active && !peers) {
      if (!unrestored) break;
      if (!await retryStartSetting($)) throw Error('Claude Code could not restore the previous progress summary setting.');
      continue;
    }
    if (!await observeUntil($,wakers,left(),signal))
      throw Error('Claude Code is still starting another agent. Try this assignment again.');
  }
  if (signal?.aborted || left() <= 0) throw Error('Claude Code interrupted this agent start.');
  const window = active = {session, abort:new AbortController(), onRevoke};
  window.writing = (async () => {
    window.previous = await getSetting($);
    if (window.revoked || signal?.aborted) return false;
    if (enabled(window.previous)) return true;
    window.changed = true;
    if ((await setSetting($,'1')).deny) return false;
    return await getSetting($) === '1';
  })().catch(() => false);
  const abort = () => {
    void close($,window,true).catch(async error => {
      try { await $.ui.log('rh-mod native: could not close start window: ' + String(error?.message || error), {to:'debug'}); }
      catch { /* Session teardown can also close the log. */ }
    });
  };
  signal?.addEventListener('abort',abort,{once:true});
  try {
    if (!await window.writing || window.revoked || signal?.aborted)
      throw Error('Claude Code could not turn off progress summaries for this agent.');
    if (!window.changed) await close($,window,false);
    window.started = true;
    // Worktree creation is inside next. Its legitimate wall time must not
    // revoke a task after Claude has committed to starting it.
    return await start(window);
  } finally {
    signal?.removeEventListener('abort',abort);
    await close($,window,false);
  }
}

export async function startWithOwnSetting($, e, next) {
  const deadline = Date.now() + maximumWaitMs;
  while (active) {
    if (next.signal.aborted) throw next.signal.reason;
    const window = active;
    const ms = Math.min(deadline - Date.now(),next.budget.remainingMs - marginMs);
    if (!await observeUntil($,wakers,ms,next.signal)) {
      if (next.signal.aborted) throw next.signal.reason;
      // This peer cannot inherit our setting. The accepted rh-mod turn
      // remains addressable and switches only its delivery to Monitor.
      await close($,window,true);
    }
  }
  if (next.signal.aborted) throw next.signal.reason;
  peers++;
  let held = true;
  const release = () => { if (held) { held = false; peers--; wake(); } };
  next.signal.addEventListener('abort',release,{once:true});
  try {
    await retryStartSetting($);
    if (next.signal.aborted) throw next.signal.reason;
    return await next(e);
  } finally {
    next.signal.removeEventListener('abort',release);
    release();
  }
}
