import { CodexTurnUsage } from './wire.mjs';

const number = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);

// Track Codex thread token totals for live turn deltas and per-turn final usage.
export function createCodexUsage(isNewThread, events) {
  const usage = new CodexTurnUsage(isNewThread);
  const usageByTurn = new Map();

  return {
    onTokenUsage(p, active, observedTurn) {
      usage.total(p);
      if (active && observedTurn && observedTurn === p.turnId) {
        const current = usage.current(observedTurn);
        if (
          current &&
          number(current.input_tokens) !== null &&
          number(current.cached_input_tokens) !== null &&
          number(current.output_tokens) !== null
        ) {
          events.usage?.({
            input: current.input_tokens,
            cached: current.cached_input_tokens,
            output: current.output_tokens,
          });
        }
      }
    },
    onTurnStarted(id) {
      usage.turnStarted(id);
    },
    onTurnCompleted(id) {
      const used = usage.turnCompleted(id);
      if (used) usageByTurn.set(id, used);
    },
    turnUsage(turn) {
      const u = usageByTurn.get(turn);
      if (!u) return null;
      const reported = {
        input: number(u.input_tokens),
        cached: number(u.cached_input_tokens),
        output: number(u.output_tokens),
      };
      return Object.values(reported).some(Number.isFinite) ? reported : null;
    },
  };
}

// Track ACP session cost, context window occupancy, and turn token usage.
export function createAcpUsage(events) {
  let context = null;

  return {
    onUpdate(u) {
      if (u.sessionUpdate !== 'usage_update') return;
      if (
        Number.isFinite(u.cost?.amount) &&
        u.cost.amount >= 0 &&
        typeof u.cost.currency === 'string' &&
        /^[A-Z]{3}$/.test(u.cost.currency)
      ) {
        events.sessionCost?.(u.cost.amount, u.cost.currency);
      }
      if (number(u.used) !== null && number(u.size) !== null) {
        context = { used: u.used, size: u.size };
        events.context?.(context);
      }
    },
    turnUsage(u) {
      if (!u) return null;
      // ACP reports cache writes apart from input; count them as input, as Claude's usage does.
      const input = number(u.inputTokens);
      const reported = {
        input: input === null ? null : input + (number(u.cachedWriteTokens) ?? 0),
        cached: number(u.cachedReadTokens),
        output: number(u.outputTokens),
      };
      return Object.values(reported).some(Number.isFinite) ? reported : null;
    },
    context: () => context,
  };
}
