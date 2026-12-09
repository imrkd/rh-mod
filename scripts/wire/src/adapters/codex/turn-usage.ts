// Subtract the thread's baseline at turn start from its total at completion. A resumed
// thread needs a baseline and a later reading before any token counts can be attributed;
// when no prior total was replayed before the turn, recover the baseline from the first
// in-turn notification's `total - last`.
// Input includes cached tokens and output already includes reasoning tokens.

import { boundedId, type TurnUsage } from '../../contract/session-usage.js';

/**
 * One `tokenUsage` breakdown, each figure as far as it is well formed (undefined: missing or invalid).
 * The input split needs both `input` and `cached`: without the cached figure it is unknown, never "no cache".
 */
interface CodexTokens { input: number | undefined; cached: number | undefined; output: number | undefined }

type TurnFigures = Pick<TurnUsage, 'input_tokens' | 'cached_input_tokens' | 'output_tokens'>;

const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

function breakdownOf(raw: unknown): CodexTokens | undefined {
  const b = record(raw);
  let input = count(b?.['inputTokens']);
  let cached = count(b?.['cachedInputTokens']);
  const output = count(b?.['outputTokens']);
  // More cached than input: the split is not the documented one, so neither is known.
  if (input !== undefined && cached !== undefined && cached > input) { input = undefined; cached = undefined; }
  return input === undefined && cached === undefined && output === undefined ? undefined : { input, cached, output };
}

/** `end - base` when both are known and it did not go down (a thread rewritten under us); else undefined. */
const delta = (end: number | undefined, base: number | undefined): number | undefined => (end !== undefined && base !== undefined && end >= base ? end - base : undefined);

/** Pre-turn cumulative baseline recovered from the first in-turn `total - last`, when well formed. */
function baselineFrom(total: CodexTokens, last: CodexTokens | undefined): CodexTokens | null {
  if (last === undefined) return null;
  let input = delta(total.input, last.input);
  let cached = delta(total.cached, last.cached);
  const output = delta(total.output, last.output);
  if (input !== undefined && cached !== undefined && cached > input) { input = undefined; cached = undefined; }
  return input === undefined && cached === undefined && output === undefined ? null : { input, cached, output };
}

export class CodexTurnUsage {
  /** The thread's total as last told; undefined: not known (a resumed thread before any total). */
  private held: CodexTokens | undefined;
  /** Each running turn's baseline (null: not known) and when it started. */
  private readonly started = new Map<string, { base: CodexTokens | null; at: number; told: boolean }>();

  /** The thread's model, once the open's reply names it; absent: not known, and left out. */
  model: string | undefined;

  /** `fresh`: a new thread, whose total starts at zero. */
  constructor(fresh: boolean, private readonly now: () => number = Date.now) {
    if (fresh) this.held = { input: 0, cached: 0, output: 0 };
  }

  private figures(base: CodexTokens | null, end: CodexTokens | undefined, told: boolean): TurnFigures {
    const figures: TurnFigures = {};
    if (base !== null && end !== undefined && told) {
      const input = delta(end.input, base.input), cached = delta(end.cached, base.cached), output = delta(end.output, base.output);
      // The input split only when both its figures are known: a missing cached figure leaves both out.
      if (input !== undefined && cached !== undefined && cached <= input) Object.assign(figures, { input_tokens: input - cached, cached_input_tokens: cached });
      if (output !== undefined) figures.output_tokens = output;
    }
    return figures;
  }

  /** A `thread/tokenUsage/updated`: the total held from now on (also a replayed one: it is baseline, not usage). */
  total(params: unknown): void {
    const p = record(params);
    const tokenUsage = record(p?.['tokenUsage']);
    const t = breakdownOf(tokenUsage?.['total']);
    if (t === undefined) return;
    const last = breakdownOf(tokenUsage?.['last']);
    const notifTurnId = typeof p?.['turnId'] === 'string' ? p['turnId'] : undefined;
    this.held = t;
    for (const [turnId, s] of this.started) {
      if (notifTurnId !== undefined && notifTurnId !== turnId) {
        // A late replay from an earlier turn supplies the pre-turn baseline, not this turn's usage.
        if (s.base === null && !s.told) s.base = t;
        continue;
      }
      if (s.base === null && !s.told) s.base = baselineFrom(t, last);
      s.told = true;
    }
  }

  turnStarted(turnId: string): void {
    if (!this.started.has(turnId)) this.started.set(turnId, { base: this.held ?? null, at: this.now(), told: false });
  }

  /** Current in-progress usage figures for a running turn, or undefined when none are known yet. */
  current(turnId: string): TurnFigures | undefined {
    const s = this.started.get(turnId);
    if (!s) return undefined;
    const figures = this.figures(s.base, this.held, s.told);
    return Object.keys(figures).length > 0 ? figures : undefined;
  }

  /** A `turn/completed`: the turn's record, or undefined for a turn not seen starting here. */
  turnCompleted(turnId: string): TurnUsage | undefined {
    const s = this.started.get(turnId);
    if (!s) return undefined;
    this.started.delete(turnId);
    const out: TurnUsage = { turn_id: boundedId(turnId), elapsed_ms: Math.max(0, this.now() - s.at) };
    const figures = this.figures(s.base, this.held, s.told);
    Object.assign(out, figures);
    if (this.model !== undefined) {
      out.model = this.model;
      if (Object.keys(figures).length > 0) out.model_usage = [{ model: this.model, ...figures }];
    }
    return out;
  }
}
