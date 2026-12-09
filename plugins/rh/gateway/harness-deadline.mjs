import { UnknownOutcome } from './turn-lifecycle.mjs';

export const editorStartupMs = 15000;
export const nativeStartupMs = 45000;
// Some harnesses buffer reasoning updates. Give them room without letting a
// silent turn wait indefinitely. Count only the time when the idle clock runs.
const idleLimitMinutes = 15;

export class HarnessSetupTimeout extends Error {
  constructor(harness, operation, ms) {
    super(harness + ' did not answer ' + operation + ' within ' + ms / 1000 + ' seconds.');
  }
}

export async function beforePrompt(harness, operation, call, signal, ms = editorStartupMs) {
  signal?.throwIfAborted();
  const timeout = new AbortController();
  const bound = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  let timer, abort;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => timeout.abort(new HarnessSetupTimeout(harness, operation, ms)), ms);
      abort = () => reject(bound.reason);
      bound.addEventListener('abort', abort, {once:true});
    });
    return await Promise.race([call(bound), deadline]);
  } finally {
    clearTimeout(timer);
    bound.removeEventListener('abort', abort);
  }
}

const realClock = { now: () => performance.now(), after: (fn, ms) => setTimeout(fn, ms), cancel: id => clearTimeout(id) };

export async function withHarnessIdleLimit(events, stop, run, clock = realClock) {
  const idle = new AbortController();
  const signal = AbortSignal.any([stop, idle.signal]);
  let timer, running = false, waits = 0, uncertainOutput;
  let since, longest = 0;
  const tools = new Set();
  const endInterval = () => {
    clock.cancel(timer);
    if (since === undefined) return;
    longest = Math.max(longest, clock.now() - since);
    since = undefined;
  };
  const reset = () => {
    endInterval();
    if (running && !signal.aborted && !waits && (!tools.size || uncertainOutput)) {
      since = clock.now();
      timer = clock.after(() => idle.abort(uncertainOutput
        ? new UnknownOutcome(uncertainOutput + ' The agent did not confirm how the turn ended.')
        : new Error('The agent sent nothing for ' + idleLimitMinutes + ' minutes and was stopped.')), idleLimitMinutes * 60000);
    }
  };
  const wait = fn => fn && (async (...args) => {
    waits++;
    reset();
    try { return await fn(...args); }
    finally { waits--; reset(); }
  });
  signal.addEventListener('abort', endInterval, {once:true});
  try {
    return await run({
      ...events,
      dispatching() { running = true; tools.clear(); uncertainOutput = undefined; reset(); events.dispatching?.(); },
      harnessEvent:reset,
      // An unreadable message may have ended a tool or the turn. Neither should
      // disable the idle deadline if the agent then goes silent.
      outputUncertain(reason) { uncertainOutput = reason; reset(); },
      toolOpened(id) { tools.add(id); reset(); },
      toolFinished(id) { tools.delete(id); reset(); },
      // A new main response is evidence that the harness moved on even if a
      // rejected, cancelled or interrupted tool never sent its final update.
      modelResumed() { tools.clear(); reset(); },
      harnessEnded() { running = false; tools.clear(); reset(); },
      permission:wait(events.permission), question:wait(events.question),
    }, signal);
  } finally {
    running = false;
    endInterval();
    signal.removeEventListener('abort', endInterval);
    events.longestSilence?.(Math.round(longest));
    idle.signal.throwIfAborted();
  }
}
