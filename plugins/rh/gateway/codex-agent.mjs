import { randomUUID } from 'node:crypto';
import { codexStep } from '../activity-labels.js';
import { codexResult, unifiedCounts } from './agent-steps.mjs';
import { codexModels, requireSelection } from './model-list.mjs';
import { checkCodexConfig, checkNativeWorkspace } from './native-workspace.mjs';
import { skillProbe } from './observations.mjs';
import { UnknownOutcome } from './turn-lifecycle.mjs';
import { lostResult, recordOversized } from './oversized-output.mjs';
import { builtins, pluginVersion } from './installed.mjs';
import { beforePrompt, editorStartupMs } from './harness-deadline.mjs';
import { deferred, openHarnessSession } from './harness-session.mjs';
import { createHarnessRequests } from './harness-requests.mjs';
import { createCodexUsage } from './harness-usage.mjs';
import { OversizedReply, initializeParams, turnInterruptParams, turnStartParams } from './wire.mjs';

const codexToolTypes = new Set([
  'commandExecution', 'fileChange', 'webSearch', 'mcpToolCall', 'dynamicToolCall',
  'collabAgentToolCall', 'imageView', 'imageGeneration',
]);

export async function runCodexSession(route, request, events, signal) {
  signal.throwIfAborted();
  const argv = builtins.Codex;
  await beforePrompt(argv[0], 'workspace verification', (stop) => checkNativeWorkspace('Codex', request, stop), signal, editorStartupMs);

  let session = '',
    turn = '',
    active = false,
    observedTurn,
    answerGap,
    answerGapItem,
    completionGap,
    accepted = false;

  const transport = await openHarnessSession({
    adapter: 'Codex',
    argv,
    args: [
      ...argv.slice(1),
      '-c', 'agents.enabled=false',
      '--disable', 'multi_agent',
      '--disable', 'multi_agent_v2',
    ],
    root: request.root,
    bare: true,
    events,
    signal,
    onAbort: (activeConn) => {
      if (session && turn)
        void activeConn.request('turn/interrupt', turnInterruptParams(session, turn)).catch(() => {
          /* Connection may already be closed during abort; cancelled.reject still stops the turn. */
        });
    },
  });
  const { roots, conn, ended, turnEnded, lost, abortable, publish, setup, isClosed } = transport;
  const codexStarted = deferred();
  const messages = new Map(),
    completions = new Map(),
    codexResponses = new Set(),
    autoReviews = new Map(),
    fileChanges = new Map();
  const rememberFileChanges = (itemId, changes) => {
    if (!itemId || !Array.isArray(changes)) return;
    fileChanges.set(
      itemId,
      changes.filter((c) => c && typeof c === 'object').map(({ path, kind }) => ({ path, kind })),
    );
  };
  let strictAutoReview = false;
  const codexUsage = createCodexUsage(!request.thread, events);
  const evidence = skillProbe((kind, key, body) => events.record?.(kind, key, body));
  const accept = () => {
    if (!accepted) {
      accepted = true;
      events.accepted?.();
    }
  };
  const requests = createHarnessRequests({
    conn,
    codex: true,
    adapter: 'Codex',
    events,
    signal,
    turnEnded,
    isActive: () => active,
    isClosed,
    getSession: () => session,
    getTurn: () => turn,
    getAutoReview: (itemId) => (itemId ? autoReviews.get(itemId) : undefined),
    getFileChanges: (itemId) => (itemId ? fileChanges.get(itemId) : undefined),
    isStrictAutoReview: () => strictAutoReview,
  });
  const { handleRequest, cancelPermission, cancelPermissionsForTool, cancelAllPermissions } = requests;
  const belongsToTurn = (id) => Boolean(id && id === (turn || observedTurn));

  function onCodex(method, p) {
    if (p.threadId && session && p.threadId !== session) return;
    if (method === 'serverRequest/resolved' && p.requestId !== undefined) {
      cancelPermission(p.requestId);
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      codexUsage.onTokenUsage(p, active, observedTurn);
      return;
    }
    if (!active) return;
    const id = p.turnId || p.turn?.id;
    if (method === 'turn/started' && id && (!turn || turn === id)) {
      accept();
      codexUsage.onTurnStarted(id);
      observedTurn = id;
      codexStarted.resolve(id);
    }
    if (belongsToTurn(id)) {
      if (method === 'autoApprovalReview/strictReviewRequired') strictAutoReview = true;
      if (method === 'item/autoApprovalReview/completed' && p.targetItemId && p.review &&
          !['approved', 'inProgress'].includes(p.review.status))
        autoReviews.set(p.targetItemId, p.review);
      const modelItem = ['reasoning', 'agentMessage'].includes(p.item?.type) && ['item/started', 'item/completed'].includes(method);
      const modelDelta = method === 'item/agentMessage/delta' || method.startsWith('item/reasoning/');
      const response = modelItem ? p.item.id : modelDelta ? p.itemId : null;
      if (response && !codexResponses.has(response)) {
        codexResponses.add(response);
        cancelAllPermissions();
        events.modelResumed?.();
      }
      if (method === 'item/started' && p.item?.type === 'reasoning') events.steps?.thinking();
      if (method === 'item/fileChange/patchUpdated') rememberFileChanges(p.itemId, p.changes);
      if (method === 'item/started' && p.item?.id) {
        if (p.item.type === 'fileChange') rememberFileChanges(p.item.id, p.item.changes);
        if (codexToolTypes.has(p.item.type)) events.toolOpened?.(p.item.id);
        events.steps?.started(p.item.id, codexStep(p.item, roots));
      }
    }
    // Codex sends the turn's whole diff after each change. An empty one means nothing is changed any more.
    if (method === 'turn/diff/updated' && id && (!turn || turn === id))
      events.steps?.edits(String(p.diff ?? '').trim() ? unifiedCounts(p.diff) : { added: 0, removed: 0 });
    if (method === 'item/completed' && belongsToTurn(id)) {
      if (p.item?.id) {
        fileChanges.delete(p.item.id);
        cancelPermissionsForTool(p.item.id);
      }
      if (p.item?.id && codexToolTypes.has(p.item.type)) events.toolFinished?.(p.item.id);
      evidence.codex(p.item);
      if (p.item?.id) events.steps?.finished(p.item.id, codexResult(p.item));
      if (
        p.item?.type === 'agentMessage' &&
        p.item.phase === 'commentary' &&
        p.item.id &&
        p.item.text
      ) {
        events.record?.('commentary', p.item.id, p.item.text);
      }
    }
    if (
      method === 'item/completed' &&
      id &&
      p.item?.type === 'agentMessage' &&
      p.item.phase !== 'commentary'
    ) {
      messages.set(id, p.item.text);
      if (belongsToTurn(id) && p.item.text?.trim()) answerGap = answerGapItem = undefined;
    }
    if (method === 'turn/completed' && id) {
      codexUsage.onTurnCompleted(id);
      completions.set(id, p.turn);
      if (!turn && (!observedTurn || observedTurn === id)) codexStarted.resolve(id);
      if (id === turn) { active = false; turnEnded.abort(); events.harnessEnded?.(); ended.resolve(p.turn); }
    }
  }

  function onOversized({ kind, method, params, bytes, reason }) {
    events.harnessEvent?.();
    const p = params || {};
    const id = p.turnId || p.turn?.id;
    const currentId = turn || observedTurn;
    if ((session && p.threadId && p.threadId !== session) || (currentId && id && id !== currentId)) return;
    recordOversized(events, bytes, method || kind, reason);
    if (!active) return;
    if (kind === 'unclassified') {
      // It could have ended a tool, carried the answer, or settled a pending
      // prompt. Keep reading and give a silent agent the normal idle deadline.
      answerGap = reason;
      answerGapItem = undefined;
      events.outputUncertain?.(reason);
    }
    if (kind !== 'notification') return;
    if (method === 'turn/completed') {
      completionGap = reason + ' The turn’s outcome could not be confirmed.';
      ended.reject(new UnknownOutcome(completionGap));
      return;
    }
    if (method === 'turn/diff/updated') events.steps?.edits(null);
    const item = p.item;
    if (method === 'item/completed' && (!item?.type ||
      (item.type === 'agentMessage' && item.phase !== 'commentary'))) {
      answerGap = reason + ' The final answer may be missing.';
      answerGapItem = item?.id;
      events.outputUncertain?.(reason);
    }
    const step = item?.id ?? p.itemId;
    if (typeof step === 'string' && (codexToolTypes.has(item?.type) ||
      /^item\/(commandExecution|fileChange)\//.test(method))) {
      if (method === 'item/started' || method === 'item/completed')
        events.steps?.started(step, codexStep(item, roots), { ifMissing: true });
      events.steps?.outputOmitted(step, bytes);
      if (method === 'item/started') events.toolOpened?.(step);
      if (method === 'item/completed') {
        fileChanges.delete(step);
        cancelPermissionsForTool(step);
        events.toolFinished?.(step);
        events.steps?.finished(step, { failed: ['failed', 'declined'].includes(item?.status) });
      }
    } else if (method === 'item/completed' && codexToolTypes.has(item?.type)) events.outputUncertain?.(reason);
  }

  conn.attach({
    onOversized,
    onRequest: (r) =>
      void handleRequest(r).catch((error) => {
        if (!isClosed()) lost(error.message);
      }),
    onNotification: ({ method, params }) => onCodex(method, params || {}),
  });

  try {
    if (signal.aborted) throw Error('Stopped.');
    await setup.request('initialize', initializeParams(pluginVersion));
    conn.notify('initialized', {});
    publish(request.thread ? 'Continuing session' : 'Opening session');
    const codexConfig = (await checkCodexConfig(setup, request)) ||
      (await setup.request('config/read', { cwd: request.root }));
    const explicitReviewer = codexConfig?.config?.approvals_reviewer;
    const model = route.model;
    if (!request.thread) requireSelection(await codexModels(setup), model, route.effort, 'Codex');
    const configuration = {
      cwd: request.root,
      model,
      ...(!explicitReviewer ? { approvalsReviewer: 'auto_review' } : {}),
      ...(request.thread ? { threadId: request.thread, excludeTurns: true } : { ephemeral: false }),
    };
    const opened = await setup.request(request.thread ? 'thread/resume' : 'thread/start', configuration);
    session = opened.thread?.id;
    if (!session || (request.thread && session !== request.thread))
      throw Error('Codex returned a different or missing thread.');
    if (route.model && opened.model !== route.model)
      throw Error('Codex did not confirm the requested model.');
    signal.throwIfAborted();
    events.thread(session, opened.model, opened.modelProvider);
    active = true;
    events.dispatching?.();
    const result = await abortable(
      conn.request(
        'turn/start',
        turnStartParams(
          session,
          request.message,
          randomUUID(),
          route.effort ? { effort: route.effort } : {},
        ),
        { onReply: ({ result }) => { if (result?.turn?.id) turn = result.turn.id; } },
      ),
    ).catch(async (error) => {
      if (!(error instanceof OversizedReply)) throw error;
      // The acknowledgement is not the only proof that Codex accepted this
      // prompt. Its turn notifications can identify the same turn.
      events.outputUncertain?.(error.message);
      try {
        const id = await abortable(Promise.race([codexStarted.promise, ended.promise.then((t) => t.id)]));
        return { turn: { id } };
      } catch {
        signal.throwIfAborted();
        throw new UnknownOutcome(completionGap || error.message + ' Codex did not confirm the turn.');
      }
    });
    turn = result.turn?.id;
    if (!turn) throw Error('Codex did not accept the turn.');
    accept();
    events.steering?.(async (message, id) => {
      if (!active || completions.has(turn) || signal.aborted) return 'inactive';
      try {
        const ack = await conn.request('turn/steer', {
          threadId: session,
          expectedTurnId: turn,
          clientUserMessageId: id,
          input: [{ type: 'text', text: message, text_elements: [] }],
        });
        if (ack.turnId !== turn) throw Error('Codex acknowledged a different turn.');
        return 'accepted';
      } catch (error) {
        if (error instanceof OversizedReply) throw error;
        if (completions.has(turn) || /no active turn|expected.*turn.*(mismatch|different)|turn.*not active/i.test(error.message)) return 'inactive';
        throw error;
      }
    });
    if (completionGap) throw lostResult(events, completionGap, messages.get(turn));
    let done;
    try { done = completions.get(turn) || (await abortable(ended.promise)); }
    catch (error) {
      if (completionGap) throw lostResult(events, completionGap, messages.get(turn));
      throw error;
    }
    events.harnessEnded?.();
    if (done.status !== 'completed')
      throw Error([requests.outcome(), done.error?.message].filter(Boolean).join(' · ') || 'Codex turn ' + done.status);
    const finalItem = [...(done.items || [])]
      .reverse()
      .find((i) => i.type === 'agentMessage' && i.phase !== 'commentary');
    if (answerGap && (!finalItem?.text?.trim() || (answerGapItem && finalItem.id !== answerGapItem)))
      throw lostResult(events, answerGap, messages.get(turn));
    const text = (answerGap ? finalItem?.text : messages.get(turn) || finalItem?.text) || '';
    if (!text.trim()) throw Error(requests.outcome() || 'Turn ended without an assistant answer.');
    return { reply: text, usage: codexUsage.turnUsage(turn), context: null };
  } catch (error) {
    if (active && !signal.aborted && conn.closed && error.message === conn.closeReason) {
      const partial = messages.get(turn);
      if (answerGap) throw lostResult(events, answerGap + ' The turn’s outcome could not be confirmed.', partial);
      if (partial?.trim()) events.record?.('partial-answer', 'last', partial);
      throw new UnknownOutcome((accepted ? 'The agent accepted the assignment' : 'The assignment was sent') +
        ', then the connection closed before a final result. ' + error.message);
    }
    throw error;
  } finally {
    active = false;
    await transport.close();
  }
}
