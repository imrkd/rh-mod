// Small process helpers shared by the integration tests.
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

// Find a program on PATH, as a shell would: the first executable regular file with that name.
export function which(name, path = process.env.PATH ?? '') {
  for (const directory of path.split(delimiter)) {
    const candidate = join(directory || '.', name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* Not here. */ }
  }
  return null;
}

const running = (child) => child.exitCode === null && child.signalCode === null;

// Resolve once a child started with node:child_process has ended. Throws if it outlives the wait.
export function ended(child, timeoutMs) {
  if (!running(child)) return Promise.resolve();
  return new Promise((done, fail) => {
    const timer = setTimeout(() => fail(Error('Process ' + child.pid + ' was still running after ' + timeoutMs + ' ms')), timeoutMs);
    child.once('exit', () => { clearTimeout(timer); done(); });
  });
}

// Ask a child to stop and wait for it to go.
export function stop(child, { signal = 'SIGTERM', timeoutMs = 5000 } = {}) {
  if (running(child)) child.kill(signal);
  return ended(child, timeoutMs);
}
