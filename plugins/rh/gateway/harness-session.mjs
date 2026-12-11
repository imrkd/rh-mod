import { realpath } from 'node:fs/promises';
import { beforePrompt } from './harness-deadline.mjs';
import { JsonRpcConnection, spawnHarness, stopChild } from './wire.mjs';

const bounded = (s, max = 64000) => String(s || '').slice(0, max);

export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  promise.catch(() => { /* Handled when raced/awaited; avoids unhandled rejection if settled after teardown. */ });
  return { promise, resolve, reject };
};

// Spawn a JSON-RPC harness process (Codex app-server or ACP), wire its stdio
// framing, stderr capture, exit/close handling and abort cancellation, and
// expose a clean teardown sequence.
export async function openHarnessSession({ adapter, argv, args, env, root, bare, events, signal, onAbort }) {
  // A harness may name a file by the project's real path when the agent was started through a link.
  const roots = [root, await beforePrompt(argv[0], 'workspace path resolution',
    () => realpath(root).catch(() => root), signal)];
  const child = spawnHarness(adapter.toLowerCase(), argv[0], args, {
    cwd: root,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let endTimer, exitInfo, stderr = '', closed = false;
  const formatExit = (code, sig) => {
    const detail = stderr.trim().slice(-360);
    return argv[0] + ' exited (' + (sig || code) + ').' + (detail ? ' ' + detail : '');
  };
  const ended = deferred(),
    cancelled = deferred();
  const conn = new class extends JsonRpcConnection {
    receive(line) {
      // The framer has already discarded blank lines. Count complete protocol
      // messages, including replies and notifications we do not display.
      super.receive(line);
      if (!this.closed) events.harnessEvent?.();
    }
  }(child.stdout, child.stdin, {
    bare,
    onEnd: () => {
      // Give child exit/close a brief moment so exit status and stderr populate closeReason.
      if (endTimer) return;
      endTimer = setTimeout(() => lost(exitInfo ? formatExit(exitInfo.code, exitInfo.sig) : 'the agent closed its output'), 100);
      endTimer.unref();
    },
  });
  const lost = (reason) => {
    clearTimeout(endTimer);
    conn.close(reason);
  };
  const stop = () => {
    try {
      onAbort?.(conn);
    } catch {
      /* Connection may already be closed during abort; cancelled.reject still stops the turn. */
    }
    cancelled.reject(Error('Stopped.'));
  };
  child.stderr.on('data', (buf) => {
    events.harnessEvent?.();
    stderr = (stderr + buf.toString()).slice(-1400);
  });
  conn.onClose = (reason) => {
    if (!closed) ended.reject(Error(reason));
  };
  child.on('error', (e) => lost('Could not start ' + argv[0] + ': ' + e.message));
  child.once('exit', (code, sig) => {
    exitInfo = { code, sig };
    clearTimeout(endTimer);
    endTimer = setTimeout(() => lost(formatExit(code, sig)), 100);
    endTimer.unref();
  });
  child.once('close', (code, sig) => lost(formatExit(code, sig)));
  signal.addEventListener('abort', stop, { once: true });

  const turnEnded = new AbortController();
  const abortable = (p) => Promise.race([p, cancelled.promise]);
  const publish = (item) => events.activity?.(bounded(item, 90));
  const setup = {
    request: (method, params) => beforePrompt(argv[0], method, () => conn.request(method, params), signal),
  };

  async function close(beforeEnd) {
    closed = true;
    clearTimeout(endTimer);
    events.harnessEnded?.();
    turnEnded.abort();
    events.steering?.(undefined);
    signal.removeEventListener('abort', stop);
    const beforeEndResult = beforeEnd ? await beforeEnd() : undefined;
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null)
      await Promise.race([
        new Promise((ok) => child.once('exit', ok)),
        new Promise((ok) => {
          const t = setTimeout(ok, 450);
          t.unref();
        }),
      ]);
    await stopChild(child, 500, 800);
    return beforeEndResult;
  }

  return {
    roots,
    child,
    conn,
    ended,
    cancelled,
    turnEnded,
    lost,
    abortable,
    publish,
    setup,
    isClosed: () => closed,
    close,
  };
}
