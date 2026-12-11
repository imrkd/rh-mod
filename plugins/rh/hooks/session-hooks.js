import { forgetPersonActions } from './person-actions.js';
import { resetHostSession } from './host-session.js';
import { forgetReturns, resetWorkReturns } from './work-returns.js';
import { forgetFinishNotices } from './finish-notices.js';
import { resetNativeTasks, restoreNativeTasks } from './native-tasks.js';
import { resetAgentLaunches } from './agent-launch.js';
import { resetBashTidy } from './bash-tidy.js';
import { resetAgentSubmission } from './agent-submission.js';
import { resetAgentRows } from './agent-row.js';
import { resetPermissionDialogs } from './permissions.js';
import { stopAgentTypes } from './agent-types.js';
import { endSessionAllowance } from './session-allowance.js';
import { S, redraw } from './state.js';
import { pruneWatchedOnClose, readLoop, resetPaneData } from './pane-data.js';
import { markPaneClosed, resetPaneNavigation } from './pane-navigation.js';
import { registerTools } from './tools.js';
import { commandHint } from './command-menu.js';
import { gateway, resetNodeHelp, showNodeHelpOnce } from './gateway.js';

// Point Claude to the skill before it picks an external agent type.
export const systemPromptLine =
  'Open the rh:working-with-agents skill before choosing an agent type for Codex, OpenCode, Antigravity, or a saved Claude account. These agents run in the background and return their answers here.';
export async function composePrompt($, e, next) {
  const result = await next(e);
  if (e.traits?.includes('bare')) return result;
  return {
    ...result,
    sections: [...result.sections, { id: 'rh:working-with-agents', text: systemPromptLine, scope: 'session' }],
  };
}
export function paneClosed($, e, next) {
  markPaneClosed();
  pruneWatchedOnClose();
  return next(e);
}
export async function startSession($) {
  resetNodeHelp();
  resetHostSession();
  resetPaneNavigation();
  resetPaneData();
  resetAgentRows();
  resetPermissionDialogs();
  resetWorkReturns();
  resetAgentLaunches();
  resetBashTidy();
  resetAgentSubmission();
  forgetPersonActions();
  await Promise.all([forgetFinishNotices($), resetNativeTasks($)]);
  await $.command.register({
    name: 'rh',
    description: 'Open the Harnesses pane',
    argumentHint: commandHint,
    immediate: true,
  });
  await registerTools($);
  await restoreNativeTasks($).catch(async error => {
    showNodeHelpOnce($, error);
    try { await $.ui.log('rh-mod native: restore tasks: ' + String(error?.message || error), {to:'debug'}); }
    catch { /* Debug log is optional. */ }
  });
  try {
    await readLoop($);
    if (S.loopAgents.length) redraw($);
  } catch (error) { showNodeHelpOnce($, error); /* The host may have no active project yet. */ }
}
async function stopSessionAgents($, session) {
  if (!session) return;
  await gateway($, 'stop-session', { session }, Date.now() + 2000).catch(() => {
    /* Session teardown must not fail if the gateway is unavailable or times out. */
  });
}
export async function endSession($, session) {
  resetNodeHelp();
  stopAgentTypes();
  resetPaneNavigation();
  resetPaneData();
  resetHostSession();
  resetAgentRows();
  resetPermissionDialogs();
  forgetReturns(session);
  resetAgentLaunches(session);
  resetBashTidy();
  resetAgentSubmission(session);
  forgetPersonActions(session);
  await Promise.all([
    forgetFinishNotices($, session),
    resetNativeTasks($, session),
    stopSessionAgents($, session),
    endSessionAllowance($),
  ]);
}
