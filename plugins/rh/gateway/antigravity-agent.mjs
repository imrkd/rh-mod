import { lstat, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { agyModelRequest } from '../models.js';
import { antigravityStep, maskSecrets } from '../activity-labels.js';
import { antigravityResult } from './agent-steps.mjs';
import { jsonPrefix, lineFrames, spawnHarness, stopChild } from './wire.mjs';
import { UnknownOutcome } from './turn-lifecycle.mjs';
import { lostResult, recordOversized } from './oversized-output.mjs';
import { retainedText } from './text-preview.mjs';
import { antigravityDeniedToolReason, openAntigravityApprovalHook } from './antigravity-approval-hook.mjs';
import { antigravitySteering } from './antigravity-steering.mjs';
import { canVerifyAntigravityWorkspaceTrust, antigravityProjectSettings } from './native-workspace.mjs';
import { beforePrompt, HarnessSetupTimeout, nativeStartupMs } from './harness-deadline.mjs';
import { resolvePermissionResult } from './agent-permissions.mjs';

// PreToolUse runs before the native decision. Only project an Ask when the
// native request-review default is unambiguous. Anything configured or
// unfamiliar goes through Antigravity's own evaluator.
async function fileApprovalMode(call, workspaces, mode, conversation, projectRoot) {
  if (mode !== 'request-review' || !['read_file','write_file'].includes(call.name) ||
      typeof call.args.Path !== 'string' || !isAbsolute(call.args.Path) ||
      !workspaces.every(path => typeof path === 'string' && isAbsolute(path))) return false;
  // Unrecognized provider environment overrides may select another native
  // project, profile or execution mode.
  if (Object.keys(process.env).some(key => /^(AGY_|ANTIGRAVITY_)/.test(key) && process.env[key])) return false;
  try {
    const {profile, project, shared} = await antigravityProjectSettings(conversation);
    if (project.id !== 'default-cli-project' || Object.keys(project).some(k =>
      !['id','name','projectResources'].includes(k)) || Object.keys(project.projectResources || {}).length ||
      Object.keys(shared).some(k => !['plugins','userSettings'].includes(k)) ||
      Object.keys(shared.userSettings || {}).length ||
      Object.keys(profile).some(k => !['colorScheme','modelProvider','model','permissions','agentMode','toolPermission','trustedWorkspaces'].includes(k)) ||
      (profile.agentMode && profile.agentMode !== 'default') ||
      (profile.toolPermission && profile.toolPermission !== 'request-review')) return false;
    if (profile.trustedWorkspaces && !await canVerifyAntigravityWorkspaceTrust(profile, projectRoot)) return false;
    const otherFile = call.name === 'read_file' ? 'write_file(' : 'read_file(';
    let nativeAsk = false;
    for (const [key, rules] of Object.entries(profile.permissions || {})) {
      if (!['allow','ask','deny'].includes(key) || !Array.isArray(rules)) return false;
      for (const rule of rules) {
        if (typeof rule === 'string' && rule.startsWith(otherFile)) continue;
        if (key === 'ask' && rule === call.name + '(*)') nativeAsk = true;
        else return false;
      }
    }
    if (nativeAsk) return 'native';
    let target;
    try { target = await realpath(call.args.Path); }
    catch (error) {
      if (error.code !== 'ENOENT' || call.name !== 'write_file') return false;
      if (await lstat(call.args.Path).catch(e => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      })) return false;
      // A new file can be created only if its parent has a known location.
      target = await realpath(dirname(call.args.Path));
    }
    const paths = [...workspaces, join(homedir(), '.gemini'), tmpdir(), '/tmp', '/var/tmp'];
    for (const path of paths) {
      const root = await realpath(path).catch(() => null);
      if (root && (target === root || target.startsWith(root.endsWith(sep) ? root : root + sep))) return false;
    }
    return 'default';
  } catch { return false; }
}

function sameAction(a, b) {
  return a?.name === b.name && isDeepStrictEqual(a.args, b.args);
}

// Streamed steps redact some arguments, including write_file's Content.
// The hook carries the full arguments used to bind a one-time approval.
function matchesStep(step, call) {
  return step?.name === call.name && Object.entries(step.args).every(([key, value]) =>
    Object.hasOwn(call.args,key) && isDeepStrictEqual(value,call.args[key]));
}

const repeatableReads = new Set(['read_file','view_file','find_by_name','list_dir','grep_search']);

function actionInStep(item) {
  const info = item.tool_info;
  if (!info?.parameters || !item.tool_name || item.tool_name !== info.name) return null;
  return {name:item.tool_name, args:info.parameters};
}

function permissionDescription({name, args}) {
  // Avoid copying file contents, environment variables, or credentials into the dialog.
  const targets = ['Path','TargetFile','AbsolutePath','DirectoryPath','SearchPath','CommandLine',
    'Cwd','Url','URL','SourcePath','DestinationPath','FilePath','TargetDirectory','Directory'];
  const fields = targets.filter(key => typeof args[key] === 'string' && args[key]);
  if (!fields.length) return null;
  const values = fields.map(key => key + ': ' + args[key]);
  return [name, ...values].join('\n').replace(/[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ');
}

function readUsage(result) {
  const u = result.usage;
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
  if (!u) return null;
  const usage = {input:count(u.input_tokens), cached:count(u.cache_read_tokens), output:count(u.output_tokens)};
  return Object.values(usage).some(Number.isFinite) ? usage : null;
}

function sumUsage(base, steps) {
  if (!base || !steps.length || !steps.every(Boolean)) return null;
  const total = {...base};
  for (const step of steps) for (const field of ['input', 'cached', 'output'])
    total[field] = Number.isFinite(total[field]) && Number.isFinite(step[field])
      ? total[field] + step[field] : null;
  return Object.values(total).some(Number.isFinite) ? total : null;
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

const activeStepWaitMs = 1000;

function createTurnState() {
  return {
    session: null,
    active: new Map(),
    seen: new Map(),
    completed: [],
    nativeAsks: new Set(),
    waiters: new Set(),
    closed: false,
  };
}

function settleActiveWaiters(turnState, endedStep) {
  for (const waiter of [...turnState.waiters]) {
    if (turnState.closed) waiter.done(undefined);
    else if (turnState.session && turnState.session !== waiter.conversationId) waiter.done(undefined);
    else if (turnState.active.has(waiter.stepIdx)) waiter.done(turnState.active.get(waiter.stepIdx));
    else if (endedStep === waiter.stepIdx) waiter.done(undefined);
  }
}

function waitForActiveStep(turnState, call, pending, expectedThread) {
  if (!turnState || turnState.closed || turnState.seen.has(call.stepIdx)) return undefined;
  if (expectedThread && expectedThread !== call.conversationId) return undefined;
  if (turnState.session && turnState.session !== call.conversationId) return undefined;
  const existing = turnState.active.get(call.stepIdx);
  if (existing) return existing;
  return new Promise((resolve) => {
    let settled = false;
    const done = (step) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      pending?.removeEventListener('abort', onAbort);
      turnState.waiters.delete(waiter);
      resolve(step);
    };
    const onAbort = () => done(undefined);
    const waiter = { stepIdx: call.stepIdx, conversationId: call.conversationId, done };
    const timer = setTimeout(() => done(undefined), activeStepWaitMs);
    timer.unref();
    if (pending?.aborted) {
      done(undefined);
      return;
    }
    pending?.addEventListener('abort', onAbort, { once: true });
    turnState.waiters.add(waiter);
  });
}

async function nativeTurn({args, cwd, model, thread, message, events, signal, state, priorUsage}) {
  const child = spawnHarness('agy', 'agy', [...args, ...(thread ? ['--conversation',thread] : [])],
    {cwd, stdio:['pipe','pipe','pipe']});
  const exited = new Promise((ok, fail) => {
    child.once('error', fail);
    child.once('exit', (code, sig) => ok({ code, sig }));
  });
  exited.catch(() => { /* Handled when awaited below; avoids unhandled rejection if stdout or abort exits first. */ });
  const stderrEnded = new Promise((ok) => {
    child.stderr.once('end', ok);
    child.stderr.once('close', ok);
  });
  let stderr = '', initialized = false, accepted = false, result, outputGap;
  const partial = retainedText(64000);
  const partialAnswer = () => partial.text + (partial.clipped ? '\n\n[Partial output preview clipped.]' : '');
  let startupFailure;
  const errors = new Map();
  const modelUsage = new Map();
  const modelSteps = new Set();
  child.stderr.on('data', data => { events.harnessEvent?.(); stderr = (stderr + data).slice(-12000); });
  child.stdin.on('error', () => {});
  let stopping;
  const stop = () => (stopping ||= stopChild(child, 600, 1200));
  const abort = () => {
    void stop();
    child.stdout.destroy();
  };
  const startup = setTimeout(() => {
    startupFailure = new HarnessSetupTimeout('Antigravity', 'the init event', nativeStartupMs);
    abort();
  }, nativeStartupMs);
  signal.addEventListener('abort', abort, {once:true});
  try {
    signal.throwIfAborted();
    events.dispatching?.();
    child.stdin.end(JSON.stringify({event:'user', message:{content:message}}) + '\n');
    try {
      for await (const frame of lineFrames(child.stdout)) {
      signal.throwIfAborted();
      events.harnessEvent?.();
      if ('bytes' in frame) {
        const data = jsonPrefix(frame.prefix);
        const item = data.step_update;
        const conversation = item?.conversation_id ?? data.result?.conversation_id;
        if (conversation && ((thread && conversation !== thread) || (state.session && conversation !== state.session))) continue;
        const event = typeof data.event === 'string' ? data.event.slice(0, 120) : 'unclassified message';
        const reason = recordOversized(events, frame.bytes, 'Antigravity ' + event);
        if (event === 'result')
          throw lostResult(events, reason + ' Antigravity’s final result could not be verified.', partialAnswer());
        if (event === 'init') {
          if (data.init?.cwd !== cwd || data.init?.model !== model || typeof data.init?.permission_mode !== 'string')
            throw lostResult(events, reason + ' Antigravity’s workspace settings could not be verified.', partialAnswer());
          state.mode = data.init.permission_mode;
          initialized = true;
          clearTimeout(startup);
        } else if (item?.step_type === 'tool' && Number.isSafeInteger(item.step_index)) {
          const step = item.step_index;
          events.steps?.started(step, antigravityStep(item, cwd), {ifMissing:true});
          events.steps?.outputOmitted(step, frame.bytes);
          if (item.state === 'ACTIVE') {
            events.toolOpened?.(step);
            settleActiveWaiters(state, step);
          } else if (item.state === 'DONE' || item.state === 'ERROR') {
            events.toolFinished?.(step);
            events.steps?.finished(step, {failed:item.state === 'ERROR'});
            state.active.delete(step);
            settleActiveWaiters(state, step);
            const observed = state.seen.get(step);
            if (item.state === 'DONE' && observed) state.completed.push(observed.call);
          } else {
            outputGap = reason;
            events.outputUncertain?.(reason);
          }
        } else if (!data.event || (event === 'step_update' && !item?.step_type)) {
          outputGap = reason;
          events.outputUncertain?.(reason);
        }
        continue;
      }
      let data;
      try {
        data = JSON.parse(frame.line);
      } catch {
        continue;
      }
      if (!data || typeof data !== 'object') continue;
      if (data.event === 'init') {
        if (data.init?.cwd !== cwd || data.init?.model !== model)
          throw Error('Antigravity did not confirm the requested project and model.');
        state.mode = data.init.permission_mode;
        initialized = true;
        clearTimeout(startup);
        continue;
      }
      if (data.event !== 'step_update' && data.event !== 'result') continue;
      const item = data[data.event];
      if (!initialized || !item?.conversation_id || (thread && thread !== item.conversation_id) ||
          (state.session && state.session !== item.conversation_id)) throw Error('Antigravity returned an unexpected conversation.');
      if (!accepted) {
        state.session = item.conversation_id;
        settleActiveWaiters(state);
        events.thread(state.session, model, 'google');
        events.accepted?.();
        accepted = true;
      }
      if (data.event === 'result') {
        result = item;
        state.closed = true;
        settleActiveWaiters(state);
        events.harnessEnded?.();
        break;
      }
      else if (item.step_type === 'agent_response') {
        const step = item.step_index;
        if (Number.isSafeInteger(step) && !modelSteps.has(step)) {
          modelSteps.add(step);
          events.modelResumed?.();
        }
        partial.add(item.text_delta);
        if (item.state === 'DONE') {
          modelUsage.set(Number.isSafeInteger(step) ? step : modelUsage.size, readUsage(item));
          const live = sumUsage(priorUsage, [...modelUsage.values()]);
          if (live) events.usage?.(live);
        }
      }
      else if (item.step_type === 'tool') {
        const step = item.step_index;
        const action = actionInStep(item);
        events.steps?.started(step, antigravityStep(item, cwd));
        if (item.state === 'ACTIVE') {
          events.toolOpened?.(step);
          if (action) {
            state.active.set(step, action);
            settleActiveWaiters(state);
          }
        } else {
          events.toolFinished?.(step);
          events.steps?.finished(step, antigravityResult(item));
          state.active.delete(step);
          settleActiveWaiters(state, step);
          const observed = state.seen.get(step);
          if (item.state === 'DONE' && observed) state.completed.push(observed.call);
          if (item.state === 'ERROR') {
            const reason = item.tool_info?.error?.message || '';
            if (/permission check failed|permission denied/i.test(reason))
              errors.set(step, {action, reason:reason.split('\n', 1)[0].slice(0,2000)});
          }
        }
      }
      }
    } catch (error) {
      if (signal.aborted) signal.throwIfAborted();
      if (startupFailure) throw startupFailure;
      throw error;
    }
    signal.throwIfAborted();
    if (startupFailure) throw startupFailure;
    let outcome;
    if (result) {
      outcome = await waitBriefly(exited, signal, 1000);
      if (!outcome) await stop();
      await waitBriefly(stderrEnded, signal, 50);
    } else {
      outcome = await exited;
      await waitBriefly(stderrEnded, signal, 50);
    }
    signal.throwIfAborted();
    if (!result && outputGap)
      throw lostResult(events, outputGap + ' Antigravity’s final result could not be verified.', partialAnswer());
    if (!result && accepted) {
      if (partial.text) events.record?.('partial-answer', 'last', partialAnswer());
      throw new UnknownOutcome('The agent accepted the assignment, then Antigravity ended before returning a result.');
    }
    if ((outcome && (outcome.code || outcome.sig)) || result?.status !== 'SUCCESS')
      throw Error(result?.error || stderr.trim().slice(-600) || 'Antigravity ended without a final answer.');
    const deniedActions = Array.isArray(result.denied_actions)
      ? result.denied_actions.filter(s => !antigravityDeniedToolReason(s?.action || s?.tool_name))
      : [];
    const asks = [];
    // Private headless `agy` CLI coupling: relies on this stderr phrase to detect actions skipped solely because headless mode cannot prompt.
    const needsPrompt = /permission that headless mode cannot prompt for/i.test(stderr);
    // The final summary names tools, not targets. Only retry calls that also match
    // the hook and the native ERROR step. Refuse a partial/ambiguous batch.
    if (needsPrompt && errors.size > 0 && errors.size === deniedActions.length) {
      const names = deniedActions.map(s => s.action);
      for (const [step, {action}] of errors) {
        const seen = state.seen.get(step);
        const index = names.indexOf(action?.name);
        if (!seen || !action || !matchesStep(action, seen.call) || index < 0 || seen.decision !== 'allow' ||
            state.nativeAsks.has(step)) break;
        names.splice(index,1);
        const description = permissionDescription(seen.call);
        if (!description || description.length > 6000) break;
        asks.push({action:seen.call, description, step});
      }
    }
    // A resumed CLI's result includes all preceding turns in this conversation.
    const usage = thread ? [...modelUsage.values()] : [readUsage(result)];
    return {result, errors, needsPrompt, deniedActions, usage, asks:asks.length === deniedActions.length ? asks : []};
  } finally {
    state.closed = true;
    settleActiveWaiters(state);
    clearTimeout(startup);
    events.harnessEnded?.();
    signal.removeEventListener('abort', abort);
    await stop();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

export async function runAntigravity(route, request, events, signal) {
  signal.throwIfAborted();
  const selection = agyModelRequest(route.model, route.effort);
  const model = selection?.model || route.model;
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', model];
  if (route.effort || selection?.effort) args.push('--effort', route.effort || selection.effort);
  const cwd = await beforePrompt('Antigravity', 'workspace path resolution', () => realpath(request.root), signal);
  const projectRoot = request.projectRoot === request.root ? cwd : request.projectRoot || cwd;
  let thread = request.thread, message = request.message, retry = [], state;
  const completed = [];
  let continuing = false;
  let usage = null;
  const zeroUsage = {input:0, cached:0, output:0};
  const onTool = async (call, pending, workspaces) => {
    const turnState = state;
    if (turnState?.declined) return 'deny';
    // PreToolUse can arrive slightly before the matching ACTIVE step_update on
    // stdout. Only the checked native child can supply that ACTIVE step.
    const step = await waitForActiveStep(turnState, call, pending, thread);
    pending?.throwIfAborted();
    if (turnState?.declined) return 'deny';
    if (turnState?.closed || turnState?.session !== call.conversationId || !matchesStep(step, call) ||
        turnState.seen.has(call.stepIdx)) return continuing ? 'deny' : 'allow';
    let decision = 'allow';
    const index = retry.findIndex(action => sameAction(action, call));
    if (index >= 0) {
      retry.splice(index,1);
      decision = 'auto_approve';
    } else if (retry.length || completed.some(action => sameAction(action, call))) {
      // A new model turn must not repeat work completed before a retry.
      decision = 'deny';
    } else {
      const mode = await fileApprovalMode(call, workspaces, turnState.mode, thread, projectRoot);
      if (mode === 'native') turnState.nativeAsks.add(call.stepIdx);
      else if (events.hasAgentApproval?.()) decision = 'auto_approve';
      else if (mode === 'default') {
        const description = permissionDescription(call);
        if (description && description.length <= 6000) {
          const approved = resolvePermissionResult(await events.permission(description, pending)).allowed;
          pending.throwIfAborted();
          decision = approved ? 'auto_approve' : 'deny';
          if (!approved) turnState.declined = maskSecrets(description);
        }
      }
    }
    turnState.seen.set(call.stepIdx,{call, decision});
    return decision;
  };
  const steering = antigravitySteering(events);
  const hook = await beforePrompt('Antigravity', 'approval hook setup',
    stop => openAntigravityApprovalHook(cwd, events.permission && onTool, stop, events.steering && steering.invocation,
      (bytes, reason) => recordOversized(events, bytes, 'native hook', reason)), signal);
  if (hook) args.push('--add-dir', hook.directory);
  const nativeEvents = {...events, thread(id, ...details) {
    steering.bind(id, Boolean(hook));
    events.thread(id, ...details);
  }};
  try {
    for (;;) {
      state = createTurnState();
      const turn = await nativeTurn({args, cwd, model, thread, message, events:nativeEvents, signal, state, priorUsage:usage || zeroUsage});
      steering.close();
      const {result, errors, needsPrompt, deniedActions, asks} = turn;
      const nextUsage = sumUsage(usage || zeroUsage, turn.usage);
      if (nextUsage) {
        usage = nextUsage;
        events.usage?.(usage);
      }
      if (state.declined) throw Error('Permission denied for ' + state.declined + '.');
      const reply = result.response?.trim();
      if (retry.length) throw Error('Antigravity did not retry the exact approved action. Check the assignment before continuing.');
      if (!needsPrompt && !errors.size && !deniedActions.length) {
        if (!reply) throw Error('Antigravity ended without a final answer.');
        return {reply:result.response, usage};
      }
      if (!asks.length) {
        const notice = needsPrompt ? 'Antigravity still requires approval in its own interface.' :
          'Antigravity blocked a tool under its own permission settings.';
        const reasons = [...errors].map(([step, {reason}]) => {
          const masked = maskSecrets(reason);
          events.record?.('permission-denied', String(step), masked);
          return masked;
        });
        const remaining = deniedActions.map(s => s?.action).filter(Boolean);
        for (const {action} of errors.values()) {
          const i = remaining.indexOf(action?.name);
          if (i >= 0) remaining.splice(i, 1);
        }
        if (remaining.length) {
          // Antigravity occasionally reports a headless-denied step as DONE while
          // still listing it in result.denied_actions. Recover the tool/target from seen.
          for (const [step, seen] of [...state.seen].reverse()) {
            if (errors.has(step)) continue;
            const i = remaining.indexOf(seen.call.name);
            if (i < 0) continue;
            remaining.splice(i, 1);
            const summary = maskSecrets(permissionDescription(seen.call)?.replace(/\n+/g, ' ') || seen.call.name).slice(0, 2000);
            events.record?.('permission-denied', String(step), summary);
            reasons.push(summary);
          }
          for (const action of remaining) reasons.push(action);
        }
        const reason = [notice,...reasons].join(' ');
        if (!reply) throw Error(reason);
        return {reply:reason + '\n\n' + result.response, usage};
      }
      if (reply) events.record?.('partial-answer', String(asks[0].step), result.response);
      for (const {action, description} of asks) {
        if (!resolvePermissionResult(await events.permission(description)).allowed)
          throw Error('Permission denied for ' + maskSecrets(description) + '.');
        retry.push(action);
      }
      completed.push(...state.completed.filter(call => !repeatableReads.has(call.name)));
      continuing = true;
      thread = state.session;
      message = 'The developer approved retrying this skipped Antigravity tool call. ' +
        asks.map(({step, action}) => action.name + ' at step ' + step).join(', ') +
        '. Repeat the skipped call with its exact previous arguments, then continue the assignment. Do not repeat completed work.';
    }
  } finally {
    steering.close();
    await hook?.close();
  }
}
