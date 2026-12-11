// Claude Code credits every TaskStop to Claude, including the one rh-mod makes after the
// person presses Stop in /rh. Remember those stops so the task notice can say who stopped it.
const pressed = new Set();   // rh-mod agent IDs the person stopped from the pane
const notices = new Set();   // native task IDs whose stop notice should name the person

export const notePersonStop = agentId => { pressed.add(agentId); };
export function carryPersonStop(agentId, nativeId) {
  if (pressed.delete(agentId)) notices.add(nativeId);
}
export const takePersonStopNotice = nativeId => notices.delete(nativeId);
export const personStopContext = 'The person stopped this agent from the /rh pane. Claude did not stop it.';
