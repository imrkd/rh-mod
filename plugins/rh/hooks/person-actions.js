// The person can stop, steer, answer or follow up an agent from /rh, where Claude does not see it.
// Claude Code then reports the result as if Claude had acted (a stop reads "stopped by Claude").
// Every such action is queued here and attached to Claude's next prompt in that session.
const queued = new Map();
const clip = text => {
  const line = String(text).replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return line.length > 500 ? line.slice(0, 499) + '…' : line;
};
const agentLabel = view => '“' + clip(view.title || 'agent') + '” (' + clip(view.carrier || 'agent') + ')';

export async function notePersonAction($, view, action, text) {
  const session = await $.session.id().catch(() => undefined);
  if (!session) return;
  const line = action + ' ' + agentLabel(view) + (text === undefined ? '' : ': ' + clip(text));
  queued.set(session, [...(queued.get(session) || []), line]);
}

export function personActionsContext(lines) {
  return 'The person did this in the /rh pane, not Claude:\n' + lines.map(line => '- ' + line).join('\n');
}

// Attach queued actions to the prompt on its way down. A prompt that is dropped keeps them queued.
export async function withPersonActions($, e, inner) {
  const session = await $.session.id().catch(() => undefined);
  const lines = session && queued.get(session);
  if (!lines?.length) return inner(e);
  queued.delete(session);
  let delivered = false;
  try {
    const result = await inner({...e, context:[...(e.context || []), personActionsContext(lines)]});
    delivered = !result?.drop;
    return result;
  } finally {
    if (!delivered) queued.set(session, [...lines, ...(queued.get(session) || [])]);
  }
}

export function forgetPersonActions(session) {
  if (session === undefined) queued.clear();
  else queued.delete(session);
}
