// A turn's outcome state and human-facing label.
export const outcomeState = (state) => ['done', 'failed', 'stopped', 'unknown',
  'queued', 'running', 'stopping'].includes(state) ? state : 'unknown';
export const outcomeLabel = (state) => ({ done: 'Done', failed: 'Failed', stopped: 'Stopped',
  unknown: 'Outcome unconfirmed' })[outcomeState(state)] || outcomeState(state);
export const outcomeGlyph = (state) => ({ done: '✓', failed: '×', stopped: '■', unknown: '?' })[outcomeState(state)] || '';
export const outcomeText = (state) => {
  const glyph = outcomeGlyph(state);
  return (glyph ? glyph + ' ' : '') + outcomeLabel(state);
};
