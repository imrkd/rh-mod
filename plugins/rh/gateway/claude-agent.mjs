import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeLaunchSettings } from './claude-project.mjs';
import { claudePicker, requireSelection } from './model-list.mjs';
import { profileEnv } from './claude-accounts.mjs';
import { skillReadName } from './observations.mjs';
import { claudeStep, status } from '../activity-labels.js';
import { claudeResult } from './agent-steps.mjs';
import { jsonPrefix, lineFrames, StreamMapper, stopChild } from './wire.mjs';
import {
  claudePermissionChoices,
  describePermission,
  publicPermissionChoices,
  resolvePermissionResult,
} from './agent-permissions.mjs';
import { UnknownOutcome } from './turn-lifecycle.mjs';
import { lostResult, recordOversized } from './oversized-output.mjs';
import { beforePrompt, HarnessSetupTimeout, nativeStartupMs } from './harness-deadline.mjs';

function tokens(u) {
  if (![u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens].some(Number.isFinite))
    return null;
  return {
    input: Number.isFinite(u.inputTokens) ? u.inputTokens + (u.cacheWriteTokens || 0) : null,
    cached: u.cacheReadTokens ?? null,
    output: u.outputTokens ?? null,
  };
}

// Only the owner's general Auto preference follows them to another Claude account.
// Claude resolves that account's own rules, project settings and managed policy.
async function generalAuto(dir) {
  const main = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  if (dir === main) return false;
  try {
    return JSON.parse(await readFile(join(main, 'settings.json'), 'utf8')).permissions?.defaultMode === 'auto';
  } catch {
    return false;
  }
}

function waitBriefly(promise, signal, ms) {
  let timer, onAbort;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
      timer.unref();
      if (signal) {
        onAbort = () => resolve(null);
        if (signal.aborted) resolve(null);
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    }),
  ]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

// The gateway owns the agent ID. Claude owns the transcript inside this particular profile.
export async function runClaude(route, request, events, signal, dir) {
  signal.throwIfAborted();
  if (!request.thread) {
    const models = await beforePrompt('Claude Code', 'the model picker', stop => claudePicker(dir, stop), signal, 12000);
    requireSelection(models, route.model, route.effort, 'Claude Code');
    signal.throwIfAborted();
  }
  const launchSettings = await claudeLaunchSettings(request, dir, events, signal);
  const useGeneralAuto = await beforePrompt('Claude Code', 'general settings', () => generalAuto(dir), signal);
  signal.throwIfAborted();
  const sid = request.thread || randomUUID();
  // Claude may name a file by the project's real path when the agent was started through a link.
  const roots = [request.root, await beforePrompt('Claude Code', 'workspace path resolution',
    () => realpath(request.root).catch(() => request.root), signal)];
  const args = [
    '--print',
    '--verbose',
    '--input-format',
    'stream-json',
    '--permission-prompt-tool',
    'stdio',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    request.thread ? '--resume' : '--session-id',
    sid,
    '--settings',
    JSON.stringify(launchSettings),
    '--disallowedTools',
    'mcp__rh__*,Monitor,Agent,Task,TeamCreate,TeamDelete,SendMessage',
  ];
  if (route.model) args.push('--model', route.model);
  if (route.effort) args.push('--effort', route.effort);
  const useProcessGroup = process.platform !== 'win32';
  const child = spawn('claude', args, {
    cwd: request.root,
    env: {
      ...profileEnv(dir),
      // Headless stream-json keeps stdin open for permission replies, so Claude would
      // otherwise emit an interim result while background tasks or monitors keep running.
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      CLAUDE_CODE_DISABLE_CRON: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: useProcessGroup,
  });
  const exited = new Promise((resolve, reject) => {
    child.once('error', () => reject(Error('Could not launch Claude Code.')));
    child.once('exit', (code, reason) => resolve({ code, reason }));
  });
  exited.catch(() => { /* Handled when awaited below; avoids unhandled rejection if stdout or abort exits first. */ });
  const stderrEnded = new Promise((resolve) => {
    child.stderr.once('end', resolve);
    child.stderr.once('close', resolve);
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    events.harnessEvent?.();
    stderr = (stderr + chunk).slice(-12000);
  });
  let stopping;
  const stop = () => (stopping ||= stopChild(child, 600, 1200, { processGroup: useProcessGroup }));
  const abort = () => {
    void stop();
    child.stdout.destroy();
  };
  signal.addEventListener('abort', abort, { once: true });
  const stream = new StreamMapper();
  const mainResponses = new Set();
  const modelResponse = message => {
    const id = message?.id;
    if (!id || mainResponses.has(id)) return;
    mainResponses.add(id);
    events.modelResumed?.();
  };
  const reads = new Map();
  const permissions = new Map();
  let accepted = false, initialized = false, lastText = '', outputGap;
  const accept = () => {
    if (!accepted) {
      accepted = true;
      events.accepted();
    }
  };
  let startupOperation = 'process startup', startupFailure, promptSent = false;
  const startup = setTimeout(() => {
    startupFailure = new HarnessSetupTimeout('Claude Code', startupOperation, nativeStartupMs);
    abort();
  }, nativeStartupMs);
  try {
    events.activity(request.thread ? 'Continuing Claude session' : 'Starting Claude');
    child.stdin.on('error', () => {});
    const send = (item) => child.stdin.write(JSON.stringify(item) + '\n');
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    const promptId = randomUUID();
    const matchesPrompt = (item) =>
      item.user_message_uuid === promptId ||
      (Array.isArray(item.user_message_uuids) && item.user_message_uuids.includes(promptId));
    // Resuming a session with orphaned background tasks queues a non-query task-notification
    // turn (`shouldQuery: false`) that emits an empty `num_turns: 0` result ahead of our prompt.
    const isBookkeepingResult = (item) =>
      item.type === 'result' &&
      item.subtype === 'success' &&
      !item.is_error &&
      item.num_turns === 0 &&
      (typeof item.result !== 'string' || !item.result.trim()) &&
      (!promptSent || !matchesPrompt(item));
    const startTurn = () => {
      if (promptSent || startupFailure || signal.aborted) return;
      promptSent = true;
      startupOperation = 'system/init';
      if (initialized) clearTimeout(startup);
      events.dispatching?.();
      send({
        type: 'user', uuid: promptId, session_id: sid, parent_tool_use_id: null,
        message: { role: 'user', content: request.message },
      });
    };
    const settingsId = randomUUID(), modeId = randomUUID();
    if (useGeneralAuto) {
      startupOperation = 'get_settings';
      // Private Claude Code stream-JSON coupling: relies on `control_request` `get_settings` returning `effective.permissions`.
      send({ type: 'control_request', request_id: settingsId, request: { subtype: 'get_settings' } });
    }
    else startTurn();
    const confirmInit = item => {
      initialized = true;
      if (promptSent) clearTimeout(startup);
      events.thread(sid, item.model || route.model, 'anthropic');
      events.activity(status.thinking);
    };
    try {
      for await (const frame of lineFrames(child.stdout)) {
      signal.throwIfAborted();
      if ('bytes' in frame) {
        events.harnessEvent?.();
        const item = jsonPrefix(frame.prefix);
        if (item.session_id && item.session_id !== sid) continue;
        const kind = [item.type, item.subtype].filter(value => typeof value === 'string').join('/').slice(0, 120);
        const reason = recordOversized(events, frame.bytes, 'Claude ' + (kind || 'unclassified message'));
        if (item.type === 'result') {
          child.stdin.end();
          throw lostResult(events, reason + ' Claude’s final result could not be verified.', lastText);
        }
        if (item.type === 'system' && item.subtype === 'init') {
          if (item.session_id !== sid) throw lostResult(events, reason + ' Claude’s session could not be verified.', lastText);
          if (!initialized) confirmInit(item);
        } else if (item.type === 'control_response' && !promptSent) {
          throw Error(reason + ' Claude’s settings could not be verified.');
        } else if (item.type === 'control_request' && typeof item.request_id === 'string') {
          send({type:'control_response', response:{subtype:'error', request_id:item.request_id, error:reason}});
        } else if (item.type === 'user') {
          const blocks = Array.isArray(item.message?.content) ? item.message.content : [];
          const results = blocks.filter(b => b?.type === 'tool_result' && typeof b.tool_use_id === 'string');
          for (const b of results) {
            events.toolFinished?.(b.tool_use_id);
            events.steps?.outputOmitted(b.tool_use_id, frame.bytes);
            events.steps?.finished(b.tool_use_id, { failed: b.is_error === true });
            reads.delete(b.tool_use_id);
          }
          // The suffix can contain more results, including a tool's missing end.
          outputGap = reason;
          events.outputUncertain?.(reason);
        } else if (!item.type || item.type === 'control_request' || item.type === 'control_cancel_request') {
          outputGap = reason;
          events.outputUncertain?.(reason);
        }
        continue;
      }
      let item;
      try {
        item = JSON.parse(frame.line);
      } catch {
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      events.harnessEvent?.();
      if (item.type === 'control_response' && item.response?.request_id === settingsId) {
        const settings = item.response.response;
        if (item.response.subtype !== 'success' || !settings?.effective)
          throw Error('Claude could not confirm the selected account and project settings.');
        const policy = settings.effective.permissions;
        if (policy?.defaultMode || policy?.disableAutoMode === 'disable') startTurn();
        else {
          startupOperation = 'set_permission_mode';
          // Private Claude Code stream-JSON coupling: relies on `set_permission_mode` accepting `{ mode: 'auto' }` before the first prompt.
          send({ type: 'control_request', request_id: modeId, request: { subtype: 'set_permission_mode', mode: 'auto' } });
        }
        continue;
      }
      if (item.type === 'control_response' && item.response?.request_id === modeId) {
        // Claude may decline Auto for this account. Its existing mode still applies.
        startTurn();
        continue;
      }
      if ((item.type === 'system' && item.subtype === 'init') || item.type === 'result') {
        if (item.session_id !== sid) throw Error('Claude returned a different or missing session.');
      }
      if (item.type === 'control_cancel_request') {
        permissions.get(item.request_id)?.abort();
        continue;
      }
      // Private Claude Code stream-JSON coupling: relies on `can_use_tool` carrying `tool_name`, `input`, `blocked_path`, and `permission_suggestions`.
      if (item.type === 'control_request' && item.request?.subtype === 'can_use_tool') {
        const q = item.request;
        const id = item.request_id;
        if (!id || permissions.has(id)) continue;
        const request = new AbortController();
        permissions.set(id, request);
        const nativeChoices = claudePermissionChoices(q.permission_suggestions, q.input);
        const spec = describePermission('can_use_tool', {
          toolCall: {
            title: q.tool_name,
            kind: q.tool_name === 'Read' ? 'read' : 'other',
            rawInput: q.input || {},
            locations: q.blocked_path ? [{ path: q.blocked_path }] : [],
          },
        }, { decisionReason: q.decision_reason });
        // Keep consuming stdout: Claude can cancel a request, end the turn or
        // disconnect while its owner is away from the permission dialog.
        void events.permission(spec, request.signal, publicPermissionChoices(nativeChoices))
          .then((result) => {
            if (signal.aborted || request.signal.aborted) return;
            const answer = resolvePermissionResult(result);
            const picked = answer.choice ? nativeChoices.find((choice) => choice.id === answer.choice) : null;
            send({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: id,
                response: picked
                  ? picked.reply
                  : answer.allowed
                    ? { behavior: 'allow', updatedInput: q.input || {} }
                    : { behavior: 'deny', message: 'The person denied this action.' },
              },
            });
          })
          .catch((error) => {
            if (signal.aborted || request.signal.aborted) return;
            events.record('permission-error', id, error.message);
            send({
              type: 'control_response',
              response: { subtype: 'error', request_id: id, error: error.message },
            });
          })
          .finally(() => permissions.delete(id));
        continue;
      }
      if (isBookkeepingResult(item)) continue;
      if (!item.parent_tool_use_id && item.type === 'stream_event' && item.event?.type === 'message_start')
        modelResponse(item.event.message);
      const notes = stream.feed(item);
      if (item.type === 'result') {
        for (const request of permissions.values()) request.abort();
        events.harnessEnded?.();
        child.stdin.end();
        // Drain any trailing shutdown frames (e.g. command_lifecycle) so Claude exits cleanly without EPIPE.
        child.stdout.resume();
        break;
      }
      if (notes.some((n) => n.type === 'started')) {
        if (!initialized) confirmInit(item);
      }
      if (item.type === 'assistant' && !item.error) {
        accept();
        if (!item.parent_tool_use_id) modelResponse(item.message);
        const live = tokens(stream.usage());
        if (live) events.usage?.(live);
        for (const b of Array.isArray(item.message?.content) ? item.message.content : []) {
          if (!item.parent_tool_use_id && b.type === 'text' && b.text?.trim()) lastText = b.text;
          if (b.type !== 'tool_use' || typeof b.id !== 'string' || typeof b.name !== 'string')
            continue;
          if (!item.parent_tool_use_id) events.toolOpened?.(b.id);
          events.steps?.started(b.id, claudeStep(b, roots));
          const name = b.name === 'Read' && skillReadName(b.input?.file_path);
          if (name) reads.set(b.id, ['skill-opened', name]);
          if (
            b.name === 'Skill' &&
            typeof b.input?.skill === 'string' &&
            /^[\w:./-]{1,140}$/.test(b.input.skill)
          )
            reads.set(b.id, ['skill-invoked', b.input.skill]);
        }
      }
      if (item.type === 'user' && Array.isArray(item.message?.content)) {
        const results = item.message.content.filter((b) => b?.type === 'tool_result' && typeof b.tool_use_id === 'string');
        // The patch travels beside the message, so it belongs to a result only when there is one.
        for (const b of results) {
          events.toolFinished?.(b.tool_use_id);
          events.steps?.finished(b.tool_use_id, claudeResult(results.length === 1 ? item.tool_use_result : null, b.is_error === true));
        }
      }
      for (const result of stream.toolResults.splice(0)) {
        const evidence = reads.get(result.callId);
        if (evidence && !result.isError) events.record(evidence[0], result.callId, evidence[1]);
        reads.delete(result.callId);
      }
      stream.assistantText.length = 0; // Only the CLI's final answer is recorded for this turn.
      stream.hooks.length = 0;
      }
    } catch (error) {
      if (signal.aborted) signal.throwIfAborted();
      if (startupFailure) throw startupFailure;
      throw error;
    }
    signal.throwIfAborted();
    if (startupFailure) throw startupFailure;
    const result = stream.result;
    if (!result) {
      if (outputGap) throw lostResult(events, outputGap + ' Claude’s final result could not be verified.', lastText);
      const outcome = await waitBriefly(exited, signal, 1000);
      await waitBriefly(stderrEnded, signal, 50);
      signal.throwIfAborted();
      const statusText = outcome
        ? ' (' + (outcome.reason || 'exit ' + outcome.code) + ')'
        : '';
      const detail = stderr.trim().slice(-600);
      if (lastText) events.record?.('partial-answer', 'last', lastText);
      if (promptSent) {
        throw new UnknownOutcome(
          'Claude closed its output without a final answer' + statusText + '.' +
            (initialized
              ? ' Its last workspace action is unknown.'
              : ' No agent session was confirmed.') +
            (detail ? ' ' + detail : ''),
        );
      }
      throw Error(
        'Claude exited before the assignment was sent' + statusText + '.' +
          (detail ? ' ' + detail : ' No agent session was confirmed.'),
      );
    }
    const outcome = await waitBriefly(exited, signal, 1000);
    if (!outcome) await stop();
    signal.throwIfAborted();
    if ((outcome && outcome.code !== 0) || result.subtype !== 'success' || result.is_error)
      throw Error(
        'Claude ended the turn. ' +
          String(result.result || result.subtype || 'Check the account sign-in.').slice(0, 260),
      );
    if (!initialized || typeof result.result !== 'string' || !result.result.trim())
      throw Error('Claude did not confirm a session and answer.');
    accept();
    return { reply: result.result, usage: tokens(stream.usage()) };
  } finally {
    events.harnessEnded?.();
    for (const request of permissions.values()) request.abort();
    const usage = tokens(stream.usage());
    if (usage) events.usage(usage);
    clearTimeout(startup);
    signal.removeEventListener('abort', abort);
    if (child.pid) await stop();
    if (stopping) await stopping;
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
