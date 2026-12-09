// A handle is the shortest unique prefix in the chat, starting at four cells.
export function agentHandles(agents) {
  const ids = [...new Set(agents.map(agent => agent.id))];
  return new Map(ids.map(id => {
    for (let length = 4; length <= 8; length++) {
      const prefix = id.slice(0, length);
      if (!ids.some(other => other !== id && other.toLowerCase().startsWith(prefix.toLowerCase()))) return [id, prefix];
    }
    return [id, id];
  }));
}

export const waiting = agent => agent.state === 'running' && Boolean(agent.awaitingAnswer || agent.awaitingPermission);
export const byAttention = (a, b) => Number(waiting(b)) - Number(waiting(a)) ||
  (b.started || b.created || 0) - (a.started || a.created || 0);
