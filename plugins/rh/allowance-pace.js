export const CLAUDE_LAST_KNOWN_MS = 15 * 60000;

// A cached pane or model description may be drawn after its gateway sample ages.
export const isLastKnownReading = (reading, now) => Boolean(reading.lastKnown) ||
  (reading.harness === 'Claude Code' && now - reading.observedAt >= CLAUDE_LAST_KNOWN_MS);

export function percentUsed(reading) {
  const used = Number.isFinite(reading.usedPercent) ? reading.usedPercent
    : Number.isFinite(reading.remainingPercent) ? 100 - reading.remainingPercent : undefined;
  return Number.isFinite(used) && used >= 0 && used <= 100 ? used : undefined;
}

export const formatPercent = value => String(Number(value.toFixed(1))) + '%';
export const formatAllowance = used => formatPercent(used) + ' used';
