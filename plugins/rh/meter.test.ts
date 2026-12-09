import { expect, test } from 'claude-code/testing';
import { meter, meterShare, timeLeft, elapsed, compactCount, clip } from './hooks/meter.js';
import { percentUsed } from './allowance-pace.js';

test('the allowance meter fills in proportion and never rounds a part-used allowance to full or empty', async () => {
  expect(meter(82, 22)).toEqual({ filled: '━'.repeat(18), empty: '╌'.repeat(4) });
  expect(meter(100, 22)).toEqual({ filled: '━'.repeat(22), empty: '' });
  expect(meter(0, 10)).toEqual({ filled: '', empty: '╌'.repeat(10) });
  expect(meter(1, 10).filled).toBe('━');
  expect(meter(99, 10).empty).toBe('╌');
  for (const width of [0, 1, 4, 10, 24]) {
    const drawn = meter(37, width);
    expect(Array.from(drawn.filled + drawn.empty)).toHaveLength(width);
  }
  expect(meterShare(0)).toEqual({ filled: 0, empty: 100 });
  expect(meterShare(100)).toEqual({ filled: 100, empty: 0 });
  expect(meterShare(1)).toEqual({ filled: 2, empty: 98 });
  expect(meterShare(99)).toEqual({ filled: 98, empty: 2 });
  expect(meterShare(44)).toEqual({ filled: 44, empty: 56 });
});

test('percentage used comes from either reported side and excludes credit balances', () => {
  expect(percentUsed({usedPercent:18})).toBe(18);
  expect(Math.round(percentUsed({remainingPercent:60.4}) * 10)).toBe(396);
  expect(percentUsed({usedPercent:140})).toBeUndefined();
  expect(percentUsed({limitResets:1})).toBeUndefined();
});

test('times and counts are written short', () => {
  const minute = 60000, hour = 60 * minute;
  expect(timeLeft(30000)).toBe('<1m');
  expect(timeLeft(38 * minute)).toBe('38m');
  expect(timeLeft(2 * hour + 38 * minute)).toBe('2h 38m');
  expect(timeLeft(hour + 8 * minute)).toBe('1h 08m');
  expect(timeLeft(28 * hour)).toBe('1d 4h');
  expect(timeLeft(70 * hour)).toBe('3 days');
  expect(timeLeft(-5)).toBe('');
  expect(elapsed(48000)).toBe('48s');
  expect(elapsed(134000)).toBe('2m 14s');
  expect(elapsed(3900000)).toBe('1h 05m');
  expect(compactCount(950)).toBe('950');
  expect(compactCount(18400)).toBe('18.4k');
  expect(compactCount(412000)).toBe('412k');
  expect(compactCount(1240000)).toBe('1.2M');
  // In a ledger column a total keeps as many digits as the rows it sums.
  expect(compactCount(16000, true)).toBe('16.0k');
  expect(compactCount(812000, true)).toBe('812k');
  expect(compactCount(1480300, true)).toBe('1.48M');
  expect(compactCount(14803000, true)).toBe('14.8M');
  expect(clip('Documentation', 6)).toBe('Docum…');
});
