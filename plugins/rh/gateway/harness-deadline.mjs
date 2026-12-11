export const editorStartupMs = 15000;
export const nativeStartupMs = 45000;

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
