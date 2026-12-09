import { spawn } from 'node:child_process';
import { displayedBytes, jsonPrefix, lineFrames, stopChild } from './wire.mjs';

export async function readClaudeSetup(args, { cwd, env, signal, timeout, maxLineBytes, input }, receive) {
  signal?.throwIfAborted();
  const child = spawn('claude', args, {cwd, env, signal, killSignal:'SIGKILL', stdio:['pipe','pipe','pipe']});
  let diagnostic = '';
  child.stderr.on('data', data => { diagnostic = (diagnostic + data).slice(-500); });
  child.stdin.on('error', () => {});
  const ended = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  ended.catch(() => { /* Handled when awaited below; avoids unhandled rejection if stdout aborts first. */ });
  const timer = timeout && setTimeout(() => { void stopChild(child, 200, 400); }, timeout);
  try {
    child.stdin.end(input);
    for await (const frame of lineFrames(child.stdout, maxLineBytes)) receive(frame);
    const code = await ended;
    if (code !== 0) throw Error(diagnostic.trim() || 'Claude Code closed its setup command.');
  } finally {
    clearTimeout(timer);
    await stopChild(child, 200, 400);
  }
}

// Private Claude Code stream-JSON coupling: relies on `control_request`/`control_response` matched by `request_id`.
export async function readClaudeControl(args, options, id, subtype) {
  let reply, controlError;
  await readClaudeSetup(args, {
    ...options,
    input:JSON.stringify({type:'control_request', request_id:id, request:{subtype}}) + '\n',
  }, frame => {
    let item;
    if ('bytes' in frame) item = jsonPrefix(frame.prefix);
    else {
      try { item = JSON.parse(frame.line); } catch { return; }
    }
    if (item?.type !== 'control_response') return;
    if ('bytes' in frame && (!item.response?.request_id || item.response.request_id === id)) {
      const error = Error('The Claude ' + subtype + ' reply was too large to read (' + displayedBytes(frame.bytes) + ').');
      error.code = 'OUTPUT_TOO_LARGE';
      throw error;
    }
    if (item.response?.request_id === id) {
      if (item.response.subtype === 'error') controlError = String(item.response.error || 'Claude setup request failed.');
      else reply = item.response.response;
    }
  });
  if (controlError) throw Error(controlError);
  return reply;
}
