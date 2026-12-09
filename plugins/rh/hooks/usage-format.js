import { tokenFields } from '../token-usage.js';
import { compactCount } from './meter.js';

export function tokenTotal(usage, missing = 'tokens not reported') {
  if (!Number.isFinite(usage?.tokens)) return usage?.running ? '–' : missing;
  return (usage.partial ? '≥' : '') + compactCount(usage.tokens, true) + ' tok';
}

export const turnsText = n => n === 1 ? '1 turn' : n + ' turns';
export const tokenLabels = ['in', 'out', 'cached'];
export function tokenCells(usage) {
  const unreported = usage.running && !Number.isFinite(usage.tokens) ? '–' : '?';
  return tokenFields.map(key => Number.isFinite(usage[key]) ? compactCount(usage[key], true) : unreported);
}

export const unsplitNote = 'Input includes cache where not split.';
