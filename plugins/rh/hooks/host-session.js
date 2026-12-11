const finite = (n) => Number.isFinite(n) && n >= 0;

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
