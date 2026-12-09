// The one place the pane, native agent rows and lines in chat name a colour.
// Each role maps to one of Claude Code's theme names, so the mod follows the developer's light or
// dark theme. No screen names a theme key or a raw colour itself.
export const color = {
  heading: 'text',
  body: 'text',
  // Supporting text: counts, times, routes.
  dim: 'inactive',
  meterFilled: 'suggestion',
  meterEmpty: 'subtle',
  // A reading that could not be refreshed. Always drawn with words as well.
  stale: 'warning',
  // An agent waiting on the developer. Always drawn with ▲ and words as well.
  needsYou: 'warning',
  // Work that an action will destroy. Always drawn with words as well.
  caution: 'warning',
  working: 'suggestion',
  // Something the developer can press.
  action: 'suggestion',
  done: 'success',
  failed: 'error',
  added: 'success',
  removed: 'error',
  selectedTab: 'suggestion',
  selectedTabText: 'inverseText',
};
