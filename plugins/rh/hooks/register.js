import { conversationRows } from './conversation.js';
import { PANE, paneTabs } from './state.js';
import { toolReply } from './tools.js';
import { completeCommand, runCommand } from './commands.js';
import { composePrompt, endSession, paneClosed, startSession } from './session-hooks.js';
import { toolDefinitions } from './tool-definitions.js';
import { drawPane } from './pane.js';
import { drawAgentRow } from './agent-row.js';
import { drawAgentUse } from './agent-use.js';
import { registerAgentTypes } from './agent-types.js';
import { focusedPaneElement, setAgentScrollFollow, setFocusedPaneElement } from './pane-navigation.js';
import { catchFinishNotice, finishNotice } from './finish-notices.js';
import { withPersonActions } from './person-actions.js';
import { interceptAgent } from './agent-launch.js';
import { registerBashTidy } from './bash-tidy.js';
import { transcriptRows } from './agent-transcript.js';
import { measureAllowance, measureAllowanceAtStart } from './session-allowance.js';

export async function trackAgentScroll(_, e, next) {
  const result = await next(e);
  if (!result?.deny && e.origin.kind === 'person')
    setAgentScrollFollow(e.offset >= Math.max(0, e.contentRows - e.bodyRows));
  return result;
}

let sessionState = 'idle';
let activeSessionId;

async function beginSession($) {
  sessionState = 'active';
  const id = $.session.id().then(value => { if (sessionState === 'active') activeSessionId = value; }).catch(() => {});
  const started = startSession($), types = registerAgentTypes($);
  measureAllowanceAtStart($);
  await Promise.all([id, started, types]);
}

export function register(on) {
  sessionState = 'idle';
  activeSessionId = undefined;
  on('ui.focus', { requestId: PANE }, (_, e, next) => {
    setFocusedPaneElement(e.element);
    return next(e);
  });
  on('ui.scroll', { requestId: PANE, component: 'Pane' }, trackAgentScroll);
  for (const [key, direction] of [['left', -1], ['right', 1]]) {
    on('ui.key', { requestId: PANE, component: 'Pane', key }, async ($, e, next) => {
      const tabs = paneTabs(), index = tabs.indexOf(focusedPaneElement());
      if (index === -1) return next(e);
      await $.ui.focus({ requestId: PANE, key: tabs[(index + direction + tabs.length) % tabs.length] });
      return {};
    });
  }
  interceptAgent(on);
  registerBashTidy(on);
  on('prompt.compose', composePrompt);
  on('prompt.submit', ($, e, next) =>
    withPersonActions($, e, e => finishNotice($, e, next) ?? next(e))).catch(catchFinishNotice);
  on('session.end', async ($, e, next) => {
    const ending = e.sessionId || activeSessionId;
    sessionState = 'ended';
    activeSessionId = undefined;
    await endSession($, ending);
    return next(e);
  });
  on('ui.close', { id: PANE }, paneClosed);
  on('session.measure', measureAllowance);
  on('session.start', async ($, e, next) => {
    await beginSession($);
    return next(e);
  });
  on('classic.SessionStart', async ($, e, next) => {
    // /clear, /resume and /logout end the session without a new session.start; a fork moves
    // to a new id. The same id (as on `claude --resume`) is the session already set up.
    const restart = e.source !== 'compact' && (sessionState === 'ended' ||
      (sessionState === 'active' && Boolean(activeSessionId) && Boolean(e.session_id) && e.session_id !== activeSessionId));
    if (restart) {
      if (sessionState === 'active') await endSession($, activeSessionId);
      await beginSession($);
    }
    return next(e);
  });
  on('prompt.autocomplete', {text:/^\/rh(?:[ \t]|$)/i}, completeCommand);
  for (const [name] of toolDefinitions) on('tool.run', { tool: 'mcp__rh__' + name }, toolReply);
  on('command.run', { command: 'rh' }, runCommand);
  conversationRows(on);
  on('ui.render', { component: 'ToolUse' }, drawAgentUse);
  on('ui.render', { component: 'AgentRow' }, drawAgentRow);
  transcriptRows(on);
  on('ui.render', { component: 'Pane' }, drawPane);
}
