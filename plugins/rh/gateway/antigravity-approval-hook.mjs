import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtemp, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectJson } from './json-projection.mjs';

const hookClient = fileURLToPath(new URL('./antigravity-hook-client.mjs', import.meta.url));
export const maxBytes = 1_048_576;
const maxWait = 15 * 60_000;
const binding = {hookEventName:true, cwd:true, workspacePaths:[true], conversationId:true};
export const toolFields = {...binding, stepIdx:true, toolCall:{id:true, name:true, args:true}};
const invocationFields = {...binding, invocationNum:true, lastUserInput:'smallText'};
const timerTools = new Set(['schedule', 'wait', 'wait_5_seconds']);
const subagentTools = new Set([
  'invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message',
  'browser_subagent', 'run_workflow', 'swarm', 'swarm_wait', 'swarm_post_message',
]);
const timerDenial = "Timers are turned off in this run. Don't wait; continue the work directly or return your answer.";
const subagentDenial = 'Subagents are turned off in this run. Do the work directly in this turn.';

// Without an approval handler the hook only sees these tools, so every other
// call keeps Antigravity's own permission flow.
const blockedToolMatcher = [...timerTools, ...subagentTools].join('|');

export function antigravityDeniedToolReason(name) {
  if (timerTools.has(name)) return timerDenial;
  if (subagentTools.has(name)) return subagentDenial;
  return null;
}

async function scratchFor(project) {
  if (project === sep) return null;
  // Antigravity 1.5.24 runs commands in the first workspace in bytewise path order.
  for (const candidate of new Set([tmpdir(), '/tmp', '/var/tmp'])) {
    const root = await realpath(candidate).catch(() => null);
    if (!root || root === project || root.startsWith(project + sep)) continue;
    const prefix = join(root, 'zz-rh-mod-agy-');
    if (Buffer.compare(Buffer.from(prefix), Buffer.from(project)) <= 0) continue;
    // A custom TMPDIR can live inside the repository (also above the launch directory).
    let inRepo = false;
    for (let dir = root; ; dir = dirname(dir)) {
      if (await stat(join(dir, '.git')).then(() => true, () => false)) { inRepo = true; break; }
      if (dirname(dir) === dir) break;
    }
    if (!inRepo) {
      const path = await mkdtemp(prefix).catch(() => null);
      if (path) return path;
    }
  }
  return null;
}

function nativeCall(payload, project, directory) {
  const call = payload?.toolCall;
  const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value);
  if (payload?.hookEventName !== 'PreToolUse' || payload.cwd !== project ||
      !Array.isArray(payload.workspacePaths) || payload.workspacePaths[0] !== project ||
      !payload.workspacePaths.includes(directory) || !Number.isSafeInteger(payload.stepIdx) || payload.stepIdx < 0 ||
      !validId(payload.conversationId) ||
      !validId(call?.id) || !validId(call.name) || !call.args || typeof call.args !== 'object' ||
      Array.isArray(call.args)) return null;
  return {id:call.id, name:call.name, args:call.args, conversationId:payload.conversationId, stepIdx:payload.stepIdx};
}

export async function openAntigravityApprovalHook(cwd, onTool, signal, onInvocation, onOversized) {
  signal?.throwIfAborted();
  if (process.platform === 'win32') return null;
  const project = await realpath(cwd);
  const scratch = await scratchFor(project);
  if (!scratch) return null;
  const directory = join(scratch, 'workspace');
  const channel = join(scratch, 'channel.json');
  const needsServer = Boolean(onTool || onInvocation);
  const stopped = new AbortController();
  let server;
  let token;

  if (needsServer) {
    token = randomBytes(32).toString('hex');
    const authorization = Buffer.from('Bearer ' + token);
    const seen = new Set();

    server = createServer(async (req, res) => {
      const key = Buffer.from(req.headers.authorization || '');
      const invocation = req.url === '/invocation' && Boolean(onInvocation);
      const oversized = req.url === '/oversized' && Boolean(onTool);
      if (req.method !== 'POST' || (!invocation && !oversized && (req.url !== '/' || !onTool)) ||
          key.length !== authorization.length || !timingSafeEqual(key, authorization)) {
        res.writeHead(403).end();
        return;
      }
      const disconnected = new AbortController();
      res.once('close', () => disconnected.abort());
      const active = AbortSignal.any([stopped.signal, disconnected.signal, AbortSignal.timeout(maxWait)]);
      const cancel = () => {
        if (!res.destroyed && !res.writableEnded) res.end(invocation || oversized ? '' : 'deny');
      };
      active.addEventListener('abort', cancel, {once:true});
      let decision = invocation || oversized ? '' : 'deny';
      try {
        if (oversized) {
          const body = await projectJson(req, {bytes:true, reason:true}, 4096, 'Antigravity oversized hook notice');
          if (Number.isSafeInteger(body?.bytes) && body.bytes > maxBytes && typeof body.reason === 'string') {
            onOversized?.(body.bytes, body.reason.slice(0, 1000));
          }
        } else {
          const kind = invocation ? 'Antigravity invocation hook' : 'Antigravity tool approval hook';
          const payload = await projectJson(req, invocation ? invocationFields : toolFields, maxBytes, kind);
          if (invocation) {
            if (['PreInvocation','PostInvocation'].includes(payload.hookEventName) &&
                payload.cwd === project && Array.isArray(payload.workspacePaths) &&
                payload.workspacePaths[0] === project && payload.workspacePaths.includes(directory) &&
                Number.isSafeInteger(payload.invocationNum) && payload.invocationNum >= 0) {
              active.throwIfAborted();
              decision = onInvocation(payload);
            }
          } else {
            const call = nativeCall(payload, project, directory);
            if (call && !seen.has(call.id)) {
              active.throwIfAborted();
              seen.add(call.id);
              const answer = await onTool(call, active, payload.workspacePaths);
              active.throwIfAborted();
              if (answer === 'allow' || answer === 'auto_approve') decision = answer;
            }
          }
        }
      } catch (error) {
        // A partial tool description cannot authorize a tool. Tell the agent why
        // this call (not the turn) was refused, and keep the notice in activity.
        if (error.code === 'OUTPUT_TOO_LARGE') {
          onOversized?.(error.bytes, error.message);
          if (!res.destroyed && !res.writableEnded) res.writeHead(413).end(error.message);
        }
      }
      active.removeEventListener('abort', cancel);
      if (!res.destroyed && !res.writableEnded) res.end(decision);
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 10_000;
    server.maxConnections = 32;
  }
  let closing;
  function close() {
    if (!closing) {
      signal?.removeEventListener('abort', close);
      stopped.abort();
      closing = (async () => {
        if (server) {
          const closed = new Promise(done => server.close(done));
          server.closeAllConnections();
          await closed;
        }
        await rm(scratch, {recursive:true, force:true});
      })();
    }
    return closing;
  }

  try {
    if (server) {
      await new Promise((ok, fail) => {
        server.once('error', fail);
        server.listen(0, '127.0.0.1', ok);
      });
      await writeFile(channel, JSON.stringify({port:server.address().port, token}), {mode:0o600, flag:'wx'});
    }
    await mkdir(join(directory, '.agents'), {recursive:true, mode:0o700});
    const quote = path => "'" + path.replaceAll("'", "'\\''") + "'";
    const toolCommand = (onTool ? [process.execPath, hookClient, channel] : [process.execPath, hookClient]).map(quote).join(' ');
    const hook = {type:'command', command:toolCommand, timeout:onTool ? maxWait / 1000 + 10 : 10};
    const invocationCommand = [process.execPath, hookClient, channel].map(quote).join(' ') + ' invocation';
    const invocation = [{type:'command', command:invocationCommand, timeout:10}];
    await writeFile(join(directory, '.agents', 'hooks.json'), JSON.stringify({
      [`rh-agent-${randomBytes(8).toString('hex')}`]: {
        PreToolUse:[{matcher:onTool ? '*' : blockedToolMatcher, hooks:[hook]}],
        ...(onInvocation ? {PreInvocation:invocation, PostInvocation:invocation} : {}),
      },
    }), {mode:0o400, flag:'wx'});
    signal?.addEventListener('abort', close, {once:true});
    signal?.throwIfAborted();
    return {directory, close};
  } catch (error) {
    await close();
    signal?.throwIfAborted();
    if (['EPERM','EACCES','EROFS','ENOSPC','EADDRNOTAVAIL'].includes(error.code)) return null;
    throw error;
  }
}
