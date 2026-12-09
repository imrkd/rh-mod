import { harnessDisplayName } from '../models.js';
import { agentRoute, isDelegatedAgent } from './agent-types.js';

// ToolUse has no separate label prop. Its input is a drawing-only copy: pass
// the display name to the host renderer and leave the actual Agent call alone.
export function drawAgentUse($, event, next) {
  const input = event.props.input;
  if (event.props.tool !== 'Agent' || !isDelegatedAgent(input?.subagent_type)) return next(event);
  const entry = agentRoute(input.subagent_type);
  if (!entry) return next(event);
  const name = entry.display + ' · ' + harnessDisplayName(entry.row.harness);
  return next({ ...event, props: { ...event.props, input: { ...input, subagent_type: name } } });
}
