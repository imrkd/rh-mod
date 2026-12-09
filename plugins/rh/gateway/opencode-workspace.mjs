import { randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { DEFAULT_MAX_LINE_BYTES, displayedBytes, LineFramer, spawnHarness, stopChild } from './wire.mjs';
import { HarnessSetupTimeout, nativeStartupMs } from './harness-deadline.mjs';

// Each temporary native server resolves one directory. Its one-use password is
// process-local and is never visible to an agent, on argv, or in the agent database.
export async function openCodeWorkspace(cwd, signal, includeSaved) {
  signal?.throwIfAborted();
  const password = randomBytes(32).toString('hex');
  // Private OpenCode CLI coupling: relies on `serve --stdio` printing `{ url }` on stdout and serving `/api/{location,agent,config,permission/saved}`.
  const child = spawnHarness('opencode','opencode',['serve','--stdio','--hostname','127.0.0.1','--port','0'],{
    cwd,
    env: {OPENCODE_SERVER_USERNAME: 'opencode', OPENCODE_SERVER_PASSWORD: password},
    stdio: ['pipe','pipe','ignore'],
  });
  child.stdin.on('error', () => {});
  const deadline = AbortSignal.timeout(nativeStartupMs);
  const cancelled = signal ? AbortSignal.any([signal,deadline]) : deadline;
  const stop = () => { void stopChild(child,300,500); };
  let unreadable, readStdout;
  cancelled.addEventListener('abort',stop,{once:true});
  try {
    cancelled.throwIfAborted();
    const address = await new Promise((ok,fail) => {
      child.once('error',fail);
      child.once('close',() => fail(unreadable || Error('OpenCode closed its local configuration interface.')));
      const framer = new LineFramer(DEFAULT_MAX_LINE_BYTES, line => {
        child.stdout.off('data', readStdout);
        try { ok(new URL(JSON.parse(line).url)); } catch (error) { fail(error); }
      }, ({bytes}) => {
        unreadable = Error('The OpenCode workspace address message was too large to read (' + displayedBytes(bytes) + ').');
      });
      readStdout = chunk => framer.push(chunk);
      child.stdout.on('data', readStdout);
    });
    if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || !address.port || address.username || address.password)
      throw Error('OpenCode did not confirm its private loopback address.');
    const read = async path => {
      const response = await fetch(new URL(path,address),{
        redirect:'error', signal:cancelled, headers:{Authorization:'Basic ' + Buffer.from('opencode:' + password).toString('base64')},
      });
      if (!response.ok) throw Error('OpenCode could not read its local ' + path + ' settings.');
      return response.json();
    };
    const location = await read('/api/location');
    if (!location.directory || await realpath(location.directory) !== await realpath(cwd))
      throw Error('OpenCode reported a different working directory.');
    const [native,config,saved] = await Promise.all([
      read('/api/agent'), read('/api/config'), includeSaved ? read('/api/permission/saved') : Promise.resolve({data:[]}),
    ]);
    if (!location.project?.id || !Array.isArray(native.data) || !Array.isArray(config) || !Array.isArray(saved.data))
      throw Error('OpenCode did not identify its project and permission settings.');
    return {
      identity:location.project.id,
      agents:Object.fromEntries(native.data.map(agent => [agent.id,agent.permissions ?? []])),
      rules:config.filter(entry => entry.type === 'document').map(entry => entry.info?.permissions ?? []),
      saved:saved.data.filter(item => item.projectID === location.project.id).map(item => item.resource),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (unreadable && deadline.aborted) throw unreadable;
    if (deadline.aborted) throw new HarnessSetupTimeout('OpenCode',
      includeSaved ? 'the project configuration server' : 'the worktree configuration server', nativeStartupMs);
    throw error;
  } finally {
    cancelled.removeEventListener('abort',stop);
    if (readStdout) child.stdout.off('data', readStdout);
    child.stdin.end();
    await stopChild(child,300,500);
  }
}
