import { compactCount, timeLeft } from './meter.js';

const finite = (n) => Number.isFinite(n) && n >= 0;
const rateLimitLabels = { five_hour: 'Session', seven_day: 'Week', spend_limit: 'Spend limit' };

let session = '', usage = {}, generation = 0;
export function resetHostSession() {
  generation++;
  session = '';
  usage = {};
}

export async function readHostSession($) {
  const started = generation;
  const id = await $.session.id().catch(() => '');
  if (started !== generation) return;
  if (session && id && id !== session) {
    resetHostSession();
    return readHostSession($);
  }
  session = id || session;
  const measured = await $.session.usage().catch(() => null);
  if (started !== generation || !measured) return;
  const { context, rateLimits, promptCache } = measured;
  const contextUsage =
    context && [context.tokens, context.window, context.percent].some(finite)
      ? {
          ...(finite(context.tokens) ? { tokens: context.tokens } : {}),
          ...(finite(context.window) ? { window: context.window } : {}),
          ...(finite(context.percent) ? { percent: context.percent } : {}),
        }
      : null;
  usage = {
    context: contextUsage,
    rateLimits: Array.isArray(rateLimits)
      ? rateLimits
          .filter((r) => r && typeof r.kind === 'string' && r.kind && finite(r.percentUsed))
          .map(({ kind, percentUsed, resetsAt }) => ({
            kind,
            percentUsed,
            ...(typeof resetsAt === 'string' && resetsAt ? { resetsAt } : {}),
          }))
      : [],
    promptCache:
      promptCache && typeof promptCache.isWarm === 'boolean'
        ? {
            isWarm: promptCache.isWarm,
            ...(finite(promptCache.expiresAt) ? { expiresAt: promptCache.expiresAt } : {}),
            ...(typeof promptCache.ttl === 'string' && promptCache.ttl ? { ttl: promptCache.ttl } : {}),
            ...(finite(promptCache.recacheTokens) ? { recacheTokens: promptCache.recacheTokens } : {}),
          }
        : null,
  };
}

export function hostSnapshot() {
  return { usage };
}

export function hostUsageItems(raw, now = Date.now()) {
  const u = raw || {};
  const items = [];
  const c = u.context;
  if (c && [c.tokens, c.window, c.percent].some(finite)) {
    const tokens = finite(c.tokens) ? compactCount(c.tokens, true) : '';
    const window = finite(c.window) ? compactCount(c.window, true) : '';
    const detail =
      tokens && window
        ? tokens + ' / ' + window
        : tokens
          ? tokens + ' tokens'
          : window
            ? '— / ' + window
            : '';
    items.push({
      kind: 'context',
      label: 'Context',
      ...(finite(c.percent) ? { percent: c.percent } : {}),
      detail,
    });
  }
  for (const r of Array.isArray(u.rateLimits) ? u.rateLimits : []) {
    if (!r || typeof r.kind !== 'string' || !r.kind || !finite(r.percentUsed)) continue;
    const resetAt = typeof r.resetsAt === 'string' ? Date.parse(r.resetsAt) : NaN;
    if (Number.isFinite(resetAt) && resetAt <= now) continue;
    const reset = Number.isFinite(resetAt) ? timeLeft(resetAt - now) : '';
    const label =
      rateLimitLabels[r.kind] ||
      r.kind.replace(/_/g, ' ').replace(/^./, (ch) => ch.toUpperCase());
    items.push({
      kind: 'rateLimit',
      label,
      percent: r.percentUsed,
      reset,
    });
  }
  const cache = u.promptCache;
  if (cache && typeof cache.isWarm === 'boolean') {
    const remaining = finite(cache.expiresAt) ? cache.expiresAt - now : NaN;
    const warm = cache.isWarm && (!Number.isFinite(remaining) || remaining > 0);
    const expires = warm && Number.isFinite(remaining) ? timeLeft(remaining) : '';
    const recache = !warm && finite(cache.recacheTokens) && cache.recacheTokens > 0
      ? compactCount(cache.recacheTokens, true)
      : '';
    const detail = warm
      ? 'warm' + (expires ? ' · expires in ' + expires : cache.ttl ? ' · ' + cache.ttl + ' TTL' : '')
      : 'cold' + (recache ? ' · ' + recache + ' to recache' : '');
    items.push({ kind: 'promptCache', label: 'Prompt cache', detail });
  }
  return items;
}
