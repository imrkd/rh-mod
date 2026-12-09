import { builtins, pluginVersion } from './installed.mjs';
import { initializeParams, JsonRpcConnection, spawnHarness, stopChild } from './wire.mjs';

export async function withCodexAppServer(read, budget = 5000) {
  const child = spawnHarness('codex', 'codex', builtins.Codex.slice(1), {
    cwd: process.cwd(),
    env: {},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  let stderrDone = false;
  const stderrEnded = new Promise((resolve) => {
    const finish = () => { stderrDone = true; resolve(); };
    child.stderr.once('end', finish);
    child.stderr.once('close', finish);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const conn = new JsonRpcConnection(child.stdout, child.stdin, { bare: true });
  child.on('error', (e) => conn.close(e.message));
  child.on('close', (code) => {
    const detail = stderr.trim();
    if (code && detail) conn.close(`codex exited (${code}): ${detail}`);
  });
  conn.attach({
    onNotification() {},
    onRequest: (r) => conn.replyError(r.id, -32601, 'Read-only account or model query'),
  });
  const timeout = setTimeout(() => conn.close('Codex query timed out'), Math.min(budget, 5000));
  try {
    await conn.request('initialize', initializeParams(pluginVersion));
    conn.notify('initialized', {});
    return await read(conn);
  } catch (error) {
    if (!stderrDone) await Promise.race([stderrEnded, new Promise((resolve) => setTimeout(resolve, 100).unref())]);
    const detail = stderr.trim();
    if (detail && !String(error.message || '').includes(detail)) {
      throw Error(`${error.message}: ${detail}`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    child.stdin.end();
    await stopChild(child, 300, 500);
    child.stderr.destroy();
  }
}
