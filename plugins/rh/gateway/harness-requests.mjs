import { maskSecrets } from '../activity-labels.js';
import {
  acpPermissionChoices,
  codexCommandChoices,
  codexFileChangeChoices,
  codexPermissionsChoices,
  describePermission,
  publicPermissionChoices,
  resolvePermissionResult,
} from './agent-permissions.mjs';

// Handle inbound permission and question requests from Codex app-server and ACP
// harnesses, tracking pending prompts so tool completions or model resumes cancel them.
export function createHarnessRequests({
  conn,
  codex,
  adapter = '',
  events,
  signal,
  turnEnded,
  isActive,
  isClosed,
  getSession,
  getTurn,
  getAutoReview,
  getFileChanges,
  isStrictAutoReview,
}) {
  const pendingRequests = new Map();
  let permissionOutcome = '';

  const cancelPermission = (id) => {
    const entry = pendingRequests.get(id);
    if (!entry) return;
    pendingRequests.delete(id);
    entry.ctl.abort();
  };

  const cancelPermissionsForTool = (toolId) => {
    if (!toolId) return;
    for (const [id, entry] of pendingRequests) {
      if (entry.toolId === toolId) cancelPermission(id);
    }
  };

  const cancelAllPermissions = () => {
    for (const id of [...pendingRequests.keys()]) cancelPermission(id);
  };

  const finishRejectedAcpTool = (call) => {
    if (call?.toolCallId && !call._meta?.['opencode/child-session']) events.toolFinished?.(call.toolCallId);
  };

  async function handleRequest(r) {
    const p = r.params || {};
    const acp = r.method === 'session/request_permission';
    const active = isActive();
    const session = getSession();
    const turn = getTurn?.() || '';
    if (r.method === 'item/tool/requestUserInput') {
      if (!codex || !active || p.threadId !== session || (turn && p.turnId !== turn))
        return conn.replyError(r.id, -32602, 'Question does not belong to the active turn.');
      const reqCtl = new AbortController();
      pendingRequests.set(r.id, { ctl: reqCtl, toolId: p.itemId });
      const reqSignal = AbortSignal.any([turnEnded.signal, reqCtl.signal]);
      try {
        const answers = await events.question(p.questions, reqSignal);
        if (!isClosed() && !signal.aborted && !reqSignal.aborted) conn.reply(r.id, { answers });
      } catch (error) {
        if (!isClosed() && !signal.aborted && !reqSignal.aborted) conn.replyError(r.id, -32603, error.message);
      } finally {
        pendingRequests.delete(r.id);
      }
      return;
    }
    const execution = [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
    ].includes(r.method);
    const scoped = r.method === 'item/permissions/requestApproval';
    if (!acp && !execution && !scoped) {
      const reason = 'This harness request is not supported: ' + r.method;
      if (active) {
        events.record?.('agent-input-required', String(r.id), reason);
        permissionOutcome = reason;
      }
      return conn.replyError(r.id, -32601, reason);
    }
    if (!active || (acp ? p.sessionId : p.threadId) !== session ||
        (!acp && turn && p.turnId && p.turnId !== turn))
      return conn.replyError(
        r.id,
        -32602,
        'Permission request does not belong to this active turn.',
      );
    const reqCtl = new AbortController();
    const toolId = acp ? p.toolCall?.toolCallId : p.itemId;
    pendingRequests.set(r.id, { ctl: reqCtl, toolId });
    const reqSignal = AbortSignal.any([turnEnded.signal, reqCtl.signal]);
    try {
      const allow = acp && p.options?.find((o) => o.kind === 'allow_once');
      const deny = acp && p.options?.find((o) => o.kind === 'reject_once');
      if (acp && !allow)
        throw Error('The harness did not offer a one-time approval for this action.');
      if (execution && p.availableDecisions?.length && !p.availableDecisions.includes('accept'))
        throw Error('Codex did not offer a one-time approval for this action.');
      const strictAutoReview = Boolean(codex && isStrictAutoReview?.());
      const autoReview = codex ? getAutoReview?.(p.itemId) : undefined;
      const fileChanges = codex && r.method === 'item/fileChange/requestApproval'
        ? getFileChanges?.(p.itemId)
        : undefined;
      let nativeChoices = [], denyDecision = 'decline';
      if (acp) {
        nativeChoices = acpPermissionChoices(p.options, adapter);
      } else if (scoped) {
        nativeChoices = codexPermissionsChoices(p, strictAutoReview);
      } else if (r.method === 'item/fileChange/requestApproval') {
        nativeChoices = codexFileChangeChoices();
      } else {
        ({ choices: nativeChoices, denyDecision } = codexCommandChoices(p));
      }
      const description = describePermission(r.method, p, { autoReview, strictAutoReview, fileChanges });
      // Waiting is shown from the pending request. A decision does not replace the current step.
      const answer = resolvePermissionResult(
        await events.permission(description, reqSignal, publicPermissionChoices(nativeChoices)),
      );
      if (isClosed() || signal.aborted || reqSignal.aborted) return;
      const picked = answer.choice ? nativeChoices.find((choice) => choice.id === answer.choice) : null;
      const approved = picked ? !picked.denies : answer.allowed;
      permissionOutcome = approved ? '' : 'Permission denied for ' + maskSecrets(description);
      if (picked) {
        if (acp && !approved) finishRejectedAcpTool(p.toolCall);
        conn.reply(r.id, picked.reply);
      } else if (acp) {
        if (!approved) finishRejectedAcpTool(p.toolCall);
        const option = approved ? allow : deny;
        conn.reply(r.id, {
          outcome: option
            ? { outcome: 'selected', optionId: option.optionId }
            : { outcome: 'cancelled' },
        });
      } else if (scoped) {
        conn.reply(r.id, {
          permissions: approved ? p.permissions : {},
          scope: 'turn',
          ...(approved && strictAutoReview ? { strictAutoReview: true } : {}),
        });
      } else conn.reply(r.id, { decision: approved ? 'accept' : denyDecision });
    } catch (error) {
      if (isClosed() || signal.aborted || reqSignal.aborted) return;
      if (acp) finishRejectedAcpTool(p.toolCall);
      permissionOutcome = error.message;
      events.record?.('permission-error', String(r.id), permissionOutcome);
      conn.replyError(r.id, -32603, permissionOutcome);
    } finally {
      pendingRequests.delete(r.id);
    }
  }

  return {
    handleRequest,
    cancelPermission,
    cancelPermissionsForTool,
    cancelAllPermissions,
    outcome: () => permissionOutcome,
  };
}
