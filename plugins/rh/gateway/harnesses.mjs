import { checkNativeWorkspace } from './native-workspace.mjs';
import { runAntigravity } from './antigravity-agent.mjs';
import { openAntigravityApprovalHook } from './antigravity-approval-hook.mjs';
import { antigravitySteering } from './antigravity-steering.mjs';
import { antigravityEditorSettings, UnverifiedAntigravityEditor } from './antigravity-editor.mjs';
import { runClaude } from './claude-agent.mjs';
import { runCodexSession } from './codex-agent.mjs';
import { OpenCodeInitializationClosed, runAcpSession } from './acp-agent.mjs';
import { recordOversized } from './oversized-output.mjs';
import { beforePrompt, withHarnessIdleLimit } from './harness-deadline.mjs';

export async function runHarness(route, request, events, signal) {
  return withHarnessIdleLimit(events, signal, (tracked, stop) => runRoute(route, request, tracked, stop));
}

async function runRoute(route, request, events, signal) {
  if (route.adapter === 'Claude') {
    if (!request.profileDir) throw Error('Verify this Claude profile before starting an agent.');
    return runClaude(route, request, events, signal, request.profileDir);
  }
  if (route.adapter === 'Codex') {
    return runCodexSession(route, request, events, signal);
  }
  if (route.adapter === 'agy') {
    await beforePrompt('Antigravity', 'workspace verification', (stop) => checkNativeWorkspace('agy', request, stop), signal);
    const settings = /^gemini-/i.test(route.model) &&
      await beforePrompt('Antigravity', 'editor settings verification',
        () => antigravityEditorSettings(request.thread, request.projectRoot || request.root), signal);
    if (settings) {
      const steering = antigravitySteering(events);
      const hook = events.steering && await beforePrompt('Antigravity', 'approval hook setup',
        (stop) => openAntigravityApprovalHook(request.root, null, stop, steering.invocation,
          (bytes, reason) => recordOversized(events, bytes, 'invocation hook', reason)), signal);
      try { return await runAcpSession(route, request, events, signal, settings, { hook, steering }); }
      catch (error) {
        if (!(error instanceof UnverifiedAntigravityEditor) || signal.aborted) throw error;
      } finally {
        steering.close();
        await hook?.close();
      }
    }
    return runAntigravity(route, request, events, signal);
  }
  try {
    return await runAcpSession(route, request, events, signal);
  } catch (error) {
    if (!(error instanceof OpenCodeInitializationClosed) || signal.aborted) throw error;
    // Parallel first launches can collide while OpenCode creates its own database.
    // Only a closed initialize exchange is retried. No session or prompt was sent.
    return runAcpSession(route, request, events, signal);
  }
}
