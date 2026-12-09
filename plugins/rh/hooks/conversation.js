import { toolTitles } from './tool-definitions.js';

function output(value) {
  try {
    if (Array.isArray(value) && value[0]?.type === 'text') value = value[0].text;
    if (typeof value === 'string') value = JSON.parse(value);
    return value;
  } catch {
    return null;
  }
}

export function conversationRows(on) {
  on('ui.render', { component: 'ToolUse' }, ($, e, next) => {
    const p = e.props;
    if (!p.tool?.startsWith('mcp__rh__') || p.isExpanded || p.isErrored || p.isInterrupted)
      return next(e);
    const name = p.tool.split('__').pop(),
      input = p.input || {};
    const data = output(p.output);
    if (data?.error) return next(e);
    let label = toolTitles[name];
    if (name === 'open_view') {
      label = 'Open ' + (input.view || 'view');
    }
    if (!label) return next(e);
    return $.ui.resolve(e).Text({ children: label, dimColor: true });
  });
  on('ui.render', { component: 'ToolResult' }, ($, e, next) => {
    const p = e.props;
    if (!p.tool?.startsWith('mcp__rh__') || p.isExpanded || p.isErrored) return next(e);
    const data = output(p.output);
    if (!data || data.error) return next(e);
    // The model receives the entire receipt. Its tool row already identifies the action.
    return $.ui.resolve(e).Box({ children: [] });
  });
}
