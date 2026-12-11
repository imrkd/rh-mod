import { steerOpenCode } from './opencode-steering.mjs';
import { acpStep } from '../activity-labels.js';
import { acpResult } from './agent-steps.mjs';
import { checkNativeWorkspace } from './native-workspace.mjs';
import { configureAcp } from './acp-options.mjs';
import { skillProbe } from './observations.mjs';
import { closeAntigravityEditorSession, openAntigravityEditorSession, UnverifiedAntigravityEditor } from './antigravity-editor.mjs';
import { UnknownOutcome } from './turn-lifecycle.mjs';
import { lostResult, recordOversized } from './oversized-output.mjs';
import { retainedText } from './text-preview.mjs';
import { builtins, pluginVersion } from './installed.mjs';
import { beforePrompt, editorStartupMs, HarnessSetupTimeout, nativeStartupMs } from './harness-deadline.mjs';
import { openHarnessSession } from './harness-session.mjs';
import { createHarnessRequests } from './harness-requests.mjs';
import { createAcpUsage } from './harness-usage.mjs';
import { CLIENT_CAPABILITIES, DEFAULT_MAX_LINE_BYTES, OversizedReply } from './wire.mjs';

export class OpenCodeInitializationClosed extends Error {}

const opencodeNoNestingPermission = { action: 'subagent', resource: '*', effect: 'deny' };
const opencodeNoNestingPolicy = { action: 'tool.use', resource: 'subagent:*', effect: 'deny' };

function opencodeConfigContent(raw) {
  let config = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed;
    } catch { /* Replace unparseable OPENCODE_CONFIG_CONTENT with our no-nesting config. */ }
  }
  return JSON.stringify({
    ...config,
    permissions: [...(Array.isArray(config.permissions) ? config.permissions : []), opencodeNoNestingPermission],
    policies: [...(Array.isArray(config.policies) ? config.policies : []), opencodeNoNestingPolicy],
  });
}

export async function runAcpSession(route, request, events, signal, editorSettings, editorSteering) {
  signal.throwIfAborted();
  const argv = builtins[route.adapter];
  if (!Array.isArray(argv) || !argv.length) throw Error('Unknown harness ' + route.adapter);
  if (!editorSettings) {
    // OpenCode compares the original checkout and the private worktree using
    // two native servers in sequence. Each gets its own full startup budget.
    const budget = route.adapter === 'OpenCode' ? 2 * nativeStartupMs + editorStartupMs : editorStartupMs;
    await beforePrompt(argv[0], 'workspace verification', (stop) => checkNativeWorkspace(route.adapter, request, stop), signal, budget);
  }
  const args = editorSettings ? [...argv.slice(1), '--process-per-session'] : argv.slice(1);
  if (editorSteering?.hook) args.push('--add-dir', editorSteering.hook.directory);
  const env = route.adapter === 'OpenCode'
    ? { OPENCODE_CONFIG_CONTENT: opencodeConfigContent(process.env.OPENCODE_CONFIG_CONTENT) }
    : undefined;

  let session = '',
    active = false,
    answerGap,
    accepted = false;

  const transport = await openHarnessSession({
    adapter: route.adapter,
    argv,
    args,
    env,
    root: request.root,
    bare: false,
    events,
    signal,
    onAbort: (activeConn) => {
      if (session) activeConn.notify('session/cancel', { sessionId: session });
    },
  });
  const { roots, conn, turnEnded, lost, abortable, publish, setup, isClosed } = transport;
  const acpText = retainedText(DEFAULT_MAX_LINE_BYTES);
  const acpUsage = createAcpUsage(events);
  const evidence = skillProbe((kind, key, body) => events.record?.(kind, key, body));
  const accept = () => {
    if (!accepted) {
      accepted = true;
      events.accepted?.();
    }
  };
  // An editor-protocol tool call arrives in parts: its name first, its target and result later.
  const toolCalls = new Map();
  const requests = createHarnessRequests({
    conn,
    codex: false,
    adapter: route.adapter,
    events,
    signal,
    turnEnded,
    isActive: () => active,
    isClosed,
    getSession: () => session,
  });
  const { handleRequest, cancelPermission, cancelPermissionsForTool, cancelAllPermissions } = requests;

  function onOversized({ kind, method, params, bytes, reason }) {
    events.harnessEvent?.();
    const p = params || {};
    if (session && p.sessionId && p.sessionId !== session) return;
    recordOversized(events, bytes, method || kind, reason);
    if (!active) return;
    if (kind === 'unclassified') {
      // It could have ended a tool, carried the answer, or settled a pending
      // prompt. Keep reading and give a silent agent the normal idle deadline.
      answerGap = reason;
      events.outputUncertain?.(reason);
    }
    if (kind !== 'notification' || method !== 'session/update') return;
    const u = p.update;
    if (u?._meta?.['opencode/child-session']) return;
    if (!u?.sessionUpdate || u.sessionUpdate === 'agent_message_chunk') {
      answerGap = reason + ' Part of the final answer may be missing.';
      events.outputUncertain?.(reason);
    } else if (['tool_call', 'tool_call_update'].includes(u.sessionUpdate)) {
      const step = u.toolCallId;
      if (typeof step !== 'string') {
        events.outputUncertain?.(reason);
        return;
      }
      events.steps?.started(step, acpStep({ ...toolCalls.get(step), ...u }, roots), { ifMissing: true });
      events.steps?.outputOmitted(step, bytes);
      if (['completed', 'failed', 'cancelled', 'rejected'].includes(u.status)) {
        cancelPermissionsForTool(step);
        toolCalls.delete(step);
        events.toolFinished?.(step);
        events.steps?.finished(step, { failed: u.status !== 'completed' });
      } else if (u.status) events.toolOpened?.(step);
      else events.outputUncertain?.(reason); // The discarded suffix might have ended this tool.
    }
  }

  const inFlightSteering = new Set();
  conn.attach({
    onOversized,
    onRequest: (r) =>
      void handleRequest(r).catch((error) => {
        if (!isClosed()) lost(error.message);
      }),
    onNotification: ({ method, params }) => {
      const p = params || {};
      if (method === '$/cancelRequest' && p.id !== undefined) {
        cancelPermission(p.id);
        return;
      }
      if (!active || method !== 'session/update' || p.sessionId !== session) return;
      const u = p.update || {};
      // The parent tool represents delegated work. Child updates can outlive
      // it or never send a terminal status and must not hold the main clock.
      if (u._meta?.['opencode/child-session']) return;
      if (['agent_message_chunk', 'agent_thought_chunk'].includes(u.sessionUpdate)) {
        cancelAllPermissions();
        events.modelResumed?.();
      }
      if (['tool_call', 'tool_call_update'].includes(u.sessionUpdate) && u.toolCallId) {
        if (['completed', 'failed', 'cancelled', 'rejected'].includes(u.status)) {
          cancelPermissionsForTool(u.toolCallId);
          events.toolFinished?.(u.toolCallId);
        } else if (u.sessionUpdate === 'tool_call' || ['pending', 'in_progress'].includes(u.status)) events.toolOpened?.(u.toolCallId);
      }
      if (['agent_message_chunk', 'tool_call', 'tool_call_update'].includes(u.sessionUpdate))
        accept();
      evidence.acp(u);
      acpUsage.onUpdate(u);
      if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text')
        acpText.add(u.content.text);
      if (['tool_call', 'tool_call_update'].includes(u.sessionUpdate) && u.toolCallId) {
        const given = ([, value]) => value != null && (typeof value !== 'object' || Object.keys(value).length > 0);
        const call = { ...toolCalls.get(u.toolCallId), ...Object.fromEntries(Object.entries(u).filter(given)) };
        toolCalls.set(u.toolCallId, call);
        events.steps?.started(u.toolCallId, acpStep(call, roots));
        if (['completed', 'failed', 'cancelled', 'rejected'].includes(u.status)) {
          toolCalls.delete(u.toolCallId);
          events.steps?.finished(u.toolCallId, u.status === 'completed' ? acpResult(u) : { failed: true });
        }
      }
    },
  });

  let initialized = false, fallingBack = false;
  try {
    if (signal.aborted) throw Error('Stopped.');
    const hello = await setup.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: CLIENT_CAPABILITIES,
      clientInfo: { name: 'rh-mod', version: pluginVersion },
    });
    initialized = true;
    if (hello.protocolVersion !== 1 && editorSettings)
      throw new UnverifiedAntigravityEditor('Unsupported Antigravity editor protocol.');
    else if (hello.protocolVersion !== 1)
      throw Error('Unsupported ACP version ' + hello.protocolVersion);
    publish(request.thread ? 'Continuing session' : 'Opening session');

    let opened;
    if (editorSettings) {
      // Opening owns cleanup until it returns a verified session. Do not
      // tear down the connection on abort while that close is in flight.
      opened = await openAntigravityEditorSession(conn, hello, request, editorSettings, signal);
    } else {
      let method = 'session/new';
      if (request.thread) {
        if (hello.agentCapabilities?.sessionCapabilities?.resume) method = 'session/resume';
        else if (hello.agentCapabilities?.loadSession) method = 'session/load';
        else throw Error(argv[0] + ' did not advertise same-session continuation.');
      }
      opened = await setup.request(method, {
        cwd: request.root, mcpServers: [], ...(request.thread ? { sessionId: request.thread } : {}),
      });
    }
    session = opened.sessionId || request.thread;
    if (!session || (request.thread && session !== request.thread))
      throw Error('Harness returned a different or missing session.');
    let model;
    try { model = await configureAcp(setup, session, opened, route); }
    catch (error) {
      if (editorSettings && !signal.aborted && !(error instanceof HarnessSetupTimeout))
        throw new UnverifiedAntigravityEditor(error.message);
      throw error;
    }
    signal.throwIfAborted();
    events.thread(session, model, model?.includes('/') ? model.split('/')[0] : undefined);
    editorSteering?.steering.bind(session, Boolean(editorSteering.hook));
    active = true;
    publish('Awaiting answer');
    events.dispatching?.();
    const prompt = (message) => conn.request('session/prompt', { sessionId: session, prompt: [{ type: 'text', text: message }] });
    const initial = prompt(request.message);
    const isOpen = () => active && !isClosed() && !signal.aborted;
    if (route.adapter === 'OpenCode')
      events.steering?.((message) => {
        const outcome = steerOpenCode(conn, request.root, session, message, isOpen);
        inFlightSteering.add(outcome);
        outcome.then(() => inFlightSteering.delete(outcome), () => inFlightSteering.delete(outcome));
        return outcome;
      });
    let result;
    try { result = await abortable(initial); }
    catch (error) {
      if (error instanceof OversizedReply)
        throw lostResult(events, error.message + ' The turn’s outcome could not be confirmed.', acpText.text);
      throw error;
    }
    active = false;
    turnEnded.abort();
    events.harnessEnded?.();
    if (result.stopReason !== 'end_turn')
      throw Error(
        requests.outcome() ||
          argv[0] + ' ended with ' + (result.stopReason || 'unknown status') + '.',
      );
    if (answerGap) throw lostResult(events, answerGap, acpText.text);
    let text = acpText.text;
    if (acpText.clipped) {
      const note = recordOversized(events, acpText.size, 'assembled answer');
      if (!text.trim()) throw lostResult(events, note);
      text = '[' + note + ' Only its beginning was retained.]\n\n' + text;
    }
    accept();
    if (!text.trim()) throw Error(requests.outcome() || 'Turn ended without an assistant answer.');
    return { reply: text, usage: acpUsage.turnUsage(result.usage), context: acpUsage.context() };
  } catch (error) {
    if (!initialized && editorSettings && !signal.aborted && !(error instanceof HarnessSetupTimeout))
      throw new UnverifiedAntigravityEditor(error.message);
    fallingBack = error instanceof UnverifiedAntigravityEditor;
    if (!initialized && route.adapter === 'OpenCode' && !signal.aborted &&
        conn.closed && error.message === conn.closeReason)
      throw new OpenCodeInitializationClosed(error.message);
    if (active && !signal.aborted && conn.closed && error.message === conn.closeReason) {
      const partial = acpText.text;
      if (answerGap) throw lostResult(events, answerGap + ' The turn’s outcome could not be confirmed.', partial);
      if (partial?.trim()) events.record?.('partial-answer', 'last', partial);
      throw new UnknownOutcome((accepted ? 'The agent accepted the assignment' : 'The assignment was sent') +
        ', then the connection closed before a final result. ' + error.message);
    }
    throw error;
  } finally {
    active = false;
    // EOF alone can let Antigravity prompt a finished conversation with a
    // restart notice on the next server start. Close the live session first.
    const closeFailed = await transport.close(
      editorSettings ? async () => Boolean(session) && !(await closeAntigravityEditorSession(conn, session)) : undefined,
    );
    await Promise.allSettled(inFlightSteering);
    if (closeFailed && fallingBack && !signal.aborted)
      throw Error('Antigravity did not confirm session/close. The assignment was not sent.');
  }
}
