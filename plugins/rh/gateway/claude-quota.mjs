import { fiveHours, sevenDays } from './reading-shape.mjs';

const named = (value) => typeof value === 'string' && value ? value : undefined;
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100;
export const unexpired = (reading, at) => !reading.resetAt || reading.resetAt > at;

// The engine measures only the account-wide windows. In particular, its spend
// limit may be a gateway estimate, not a subscription figure.
export function claudeSessionReadings(limits, observedAt) {
  if (!Array.isArray(limits)) return [];
  return [['five_hour', 'Session', fiveHours], ['seven_day', 'Weekly', sevenDays]].flatMap(([kind, period, shape]) => {
    const window = limits.find(row => row?.kind === kind && percent(row.percentUsed));
    if (!window) return [];
    const resetAt = typeof window.resetsAt === 'string' ? Date.parse(window.resetsAt) : NaN;
    if (Number.isFinite(resetAt) && resetAt <= observedAt) return [];
    return [{period, ...shape, usedPercent:window.percentUsed, observedAt,
      ...(Number.isFinite(resetAt) ? {resetAt} : {})}];
  });
}

// Use shape, not the provider's wording ("Session" and "5 hours"), for the
// account-wide windows. A model or surface is a separate window.
export function mergeClaudeWindows(previous, next) {
  const byWindow = new Map();
  for (const row of [...previous, ...next]) {
    const key = JSON.stringify([row.window, row.windowMinutes, row.model?.name || row.model?.id, row.scope,
      row.window === 'other' ? row.period : null]);
    if (!byWindow.has(key) || row.observedAt >= byWindow.get(key).observedAt) byWindow.set(key, row);
  }
  return [...byWindow.values()];
}

// The native get_usage control returns named windows. Some versions also return
// the server's limits array. Avoid counting both representations of a window.
export function claudePlanReadings(plan, observedAt) {
  if (!plan) return null;
  const readings = [];
  const meters = Array.isArray(plan.limits) ? plan.limits : [];
  for (const row of meters) {
    if (!percent(row?.percent)) continue;
    const label = {session: 'Session', weekly_all: 'Weekly', weekly_scoped: 'Weekly'}[row.kind]
      || (typeof row.group === 'string' && row.group);
    if (!label) continue;
    const period = [label, row.scope?.model?.display_name, row.scope?.surface?.display_name].filter(Boolean).join(' · ');
    const resetAt = Date.parse(row.resets_at);
    if (Number.isFinite(resetAt) && resetAt <= observedAt) continue;
    const model = named(row.scope?.model?.display_name), scope = named(row.scope?.surface?.display_name);
    readings.push({period,
      ...({session:fiveHours, weekly_all:sevenDays, weekly_scoped:sevenDays}[row.kind] || {window:'other'}),
      ...(model ? {model:{name:model}} : {}), ...(scope ? {scope} : {}),
      usedPercent: row.percent, observedAt, ...(Number.isFinite(resetAt) ? {resetAt} : {})});
  }
  function window(value, period, shape) {
    if (!percent(value?.utilization)) return;
    const resetAt = Date.parse(value.resets_at);
    if (Number.isFinite(resetAt) && resetAt <= observedAt) return;
    if (readings.some(r => shape.model || shape.scope ? r.period === period
      : r.window === shape.window && !r.model && !r.scope)) return;
    readings.push({period, ...shape, usedPercent:value.utilization, observedAt,
      ...(Number.isFinite(resetAt) ? {resetAt} : {})});
  }
  window(plan.five_hour, '5 hours', fiveHours);
  window(plan.seven_day, 'Weekly', sevenDays);
  for (const scope of Array.isArray(plan.model_scoped) ? plan.model_scoped : [])
    if (scope?.display_name) window(scope, 'Weekly · ' + scope.display_name, {...sevenDays, model:{name:scope.display_name}});
  window(plan.seven_day_opus, 'Weekly · Opus', {...sevenDays, model:{id:'opus', name:'Opus'}});
  window(plan.seven_day_sonnet, 'Weekly · Sonnet', {...sevenDays, model:{id:'sonnet', name:'Sonnet'}});
  window(plan.seven_day_oauth_apps, 'Weekly · OAuth apps', {...sevenDays, scope:'OAuth apps'});
  const credits = plan.extra_usage;
  if (credits?.is_enabled === true && Number.isSafeInteger(credits.monthly_limit) && credits.monthly_limit >= 0 &&
      Number.isSafeInteger(credits.used_credits) && credits.used_credits >= 0 &&
      typeof credits.currency === 'string') {
    const currency = credits.currency.toUpperCase();
    if (Intl.supportedValuesOf('currency').includes(currency)) {
      const digits = new Intl.NumberFormat('en', {style: 'currency', currency}).resolvedOptions().maximumFractionDigits;
      readings.push({period: 'Monthly usage credits', window:'monthly', currency,
        balance: Math.max(0, credits.monthly_limit - credits.used_credits) / 10 ** digits, observedAt});
    }
  }
  // null means the plan has no usable format; an empty array means it reported no figures.
  return readings.length || Array.isArray(plan.limits) ? readings : null;
}
