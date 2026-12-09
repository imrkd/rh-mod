// The thin allowance meter and the short figures drawn beside it.
export const FILLED = '━';
export const EMPTY = '╌';
// The pane and native agent row use terminal cells, not UTF-16 offsets.
const segmenter = new Intl.Segmenter(undefined, {granularity:'grapheme'});
const parts = value => Array.from(segmenter.segment(String(value ?? '')), part => part.segment);
const wide = n => n >= 0x1100 && (n <= 0x115f || n === 0x2329 || n === 0x232a ||
  (n >= 0x2e80 && n <= 0xa4cf && n !== 0x303f) || (n >= 0xac00 && n <= 0xd7a3) ||
  (n >= 0xf900 && n <= 0xfaff) || (n >= 0xfe10 && n <= 0xfe19) ||
  (n >= 0xfe30 && n <= 0xfe6f) || (n >= 0xff00 && n <= 0xff60) ||
  (n >= 0xffe0 && n <= 0xffe6) || (n >= 0x1b000 && n <= 0x1b2ff) ||
  (n >= 0x1f200 && n <= 0x1f251) || (n >= 0x20000 && n <= 0x3fffd));
const partCells = part => /^[\p{Mark}\p{Default_Ignorable_Code_Point}]+$/u.test(part) ? 0 :
  /\p{Emoji_Presentation}|\uFE0F/u.test(part) || wide(part.codePointAt(0)) ? 2 : 1;
export const cells = value => parts(value).reduce((sum, part) => sum + partCells(part), 0);
export function takeCells(value, width) {
  let size = 0, result = '';
  for (const {segment:part} of segmenter.segment(String(value ?? ''))) {
    size += partCells(part);
    if (size > width) break;
    result += part;
  }
  return result;
}
// Preserve paragraph breaks and split long words without dropping code points.
export function wrapLines(value, width, limit = Infinity) {
  const lines = [];
  for (let rest of String(value || '').replace(/\r/g, '').split('\n')) {
    for (;;) {
      const line = takeCells(rest, Math.max(2, width));
      if (line.length === rest.length) { lines.push(line); break; }
      const space = line.lastIndexOf(' ');
      const split = space > 0 && cells(line.slice(0, space)) >= Math.floor(width / 2);
      lines.push(split ? line.slice(0, space) : line);
      if (lines.length >= limit) return lines;
      rest = rest.slice(split ? space + 1 : line.length);
    }
    if (lines.length >= limit) return lines;
  }
  return lines;
}
export function clip(value, width) {
  if (cells(value) <= width) return String(value ?? '');
  if (width <= 0) return '';
  return takeCells(value, width - 1).trimEnd() + '…';
}

// Partial readings always keep at least one cell of each kind.
export function meter(used, width) {
  const size = Math.max(0, Math.floor(width));
  let filled = Math.round((size * Math.min(100, Math.max(0, used))) / 100);
  if (size > 1 && used > 0) filled = Math.max(1, filled);
  if (size > 1 && used < 100) filled = Math.min(size - 1, filled);
  return { filled: FILLED.repeat(filled), empty: EMPTY.repeat(size - filled) };
}

// Proportions (0..100) for a box-drawn allowance bar; partial readings keep a visible sliver of each side.
export function meterShare(used) {
  const clamped = Math.min(100, Math.max(0, Number(used) || 0));
  if (clamped <= 0) return { filled: 0, empty: 100 };
  if (clamped >= 100) return { filled: 100, empty: 0 };
  const filled = Math.min(98, Math.max(2, Math.round(clamped)));
  return { filled, empty: 100 - filled };
}

// Time until a reset: "38m", "2h 38m", "1d 4h", "3 days".
export function timeLeft(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return minutes + 'm';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + 'h ' + String(minutes % 60).padStart(2, '0') + 'm';
  if (hours < 48) return '1d ' + (hours - 24) + 'h';
  return Math.round(hours / 24) + ' days';
}

// Time an agent or a step has run: "48s", "2m 14s", "1h 05m".
export function elapsed(ms) {
  const seconds = Math.max(0, Math.floor((ms || 0) / 1000));
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ' + String(seconds % 60).padStart(2, '0') + 's';
  return Math.floor(seconds / 3600) + 'h ' + String(Math.floor((seconds % 3600) / 60)).padStart(2, '0') + 'm';
}

// Claude's agent list uses unpadded units and keeps seconds even after an hour.
export function agentRowElapsed(ms) {
  const seconds = Math.max(0, Math.floor((ms || 0) / 1000));
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm ' + (seconds % 60) + 's';
  if (seconds < 86400)
    return Math.floor(seconds / 3600) + 'h ' + Math.floor((seconds % 3600) / 60) + 'm ' + (seconds % 60) + 's';
  return Math.floor(seconds / 86400) + 'd ' + Math.floor((seconds % 86400) / 3600) + 'h ' +
    Math.floor((seconds % 3600) / 60) + 'm';
}
// A token count short enough for a header: 950, 18.4k, 412k, 1.2M.
// In a ledger column every figure keeps three digits (16.0k, 1.48M), so a total is never
// coarser than the rows above it.
export function compactCount(value, ledger = false) {
  if (!Number.isFinite(value)) return '';
  const short = (n, unit) => (n >= 100 ? String(Math.round(n))
    : ledger ? n.toFixed(n < 10 && unit === 'M' ? 2 : 1) : n.toFixed(1).replace(/\.0$/, '')) + unit;
  if (value < 1000) return String(Math.round(value));
  if (value < 999500) return short(value / 1000, 'k');
  return short(value / 1000000, 'M');
}
