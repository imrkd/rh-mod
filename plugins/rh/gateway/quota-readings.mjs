import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { withCodexAppServer } from './codex-app-server.mjs';
import { installedHarnesses } from './installed.mjs';
import { fiveHours, sevenDays, timedWindow } from './reading-shape.mjs';
import { isSignedOutText, signedOutMessage } from '../signed-out.js';

const exec = promisify(execFile);
const percent = (value) => Number.isFinite(value) && value >= 0 && value <= 100;
function duration(minutes) {
  if (minutes % 1440 === 0) return minutes / 1440 + (minutes === 1440 ? ' day' : ' days');
  if (minutes % 60 === 0) return minutes / 60 + (minutes === 60 ? ' hour' : ' hours');
  return minutes + (minutes === 1 ? ' minute' : ' minutes');
}

export function codexReadings(data, observedAt) {
  const groups = Object.entries(data?.rateLimitsByLimitId || {});
  // The single-bucket field mirrors the default entry in the multi-bucket view.
  if (!groups.length && data?.rateLimits) groups.push([data.rateLimits.limitId || 'codex', data.rateLimits]);
  const readings = [];
  for (const [id, group] of groups) {
    const allowance = group.limitName || (id === 'codex' ? 'Codex account' : id);
    // The app-server names a limit without saying what it covers, so a named limit is a scope.
    const scope = id === 'codex' ? {} : {scope:allowance};
    for (const window of [group.primary, group.secondary]) {
      if (!percent(window?.usedPercent) || !Number.isSafeInteger(window.windowDurationMins) || window.windowDurationMins <= 0) continue;
      const resetAt = window.resetsAt * 1000;
      if (resetAt && resetAt <= observedAt) continue;
      readings.push({ harness: 'Codex', allowance, period: duration(window.windowDurationMins),
        ...timedWindow(window.windowDurationMins), ...scope, usedPercent: window.usedPercent, observedAt, ...(resetAt ? { resetAt } : {}) });
    }
  }
  // Resets the account may spend to start its limits afresh. They belong to the account, not to one limit.
  const resets = data?.rateLimitResetCredits?.availableCount;
  if (Number.isSafeInteger(resets) && resets > 0)
    readings.push({harness:'Codex', allowance:'Codex account', window:'resets', limitResets:resets, observedAt});
  return readings;
}

export function agyReadings(data, observedAt) {
  if ((data?.status != null && data.status !== 'SUCCESS') || !Array.isArray(data?.command?.data?.groups))
    return null;
  const readings = [];
  for (const group of data.command.data.groups) {
    if (!group?.name) continue;
    for (const bucket of group.buckets || []) {
      const fraction = bucket.remaining_fraction;
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1 || !bucket.window) continue;
      // An unused window has not started, and agy gives it the epoch as its reset time.
      const parsed = Date.parse(bucket.reset_time);
      const resetAt = parsed > 0 ? parsed : NaN;
      if (resetAt <= observedAt) continue;
      readings.push({ harness: 'agy', allowance: group.name, period: ({ weekly: '7 days', '5h': '5 hours' })[bucket.window] || bucket.window,
        ...(({ weekly: sevenDays, '5h': fiveHours })[bucket.window] || {window:'other'}), model: {name:group.name},
        usedPercent: Number((100 - fraction * 100).toFixed(2)),
        remainingPercent: Number((fraction * 100).toFixed(2)), observedAt, ...(resetAt ? { resetAt } : {}) });
    }
  }
  return readings;
}

export function agySample(data, observedAt) {
  const rows = agyReadings(data, observedAt);
  if (rows !== null) return { rows, signedOut: false };
  const detail = [data?.error, data?.message, data?.command?.error].filter((v) => typeof v === 'string').join(' ');
  return { rows: null, signedOut: isSignedOutText(detail) };
}

// OpenCode answers with no data when this folder is not signed in to a Console workspace.
export const openCodeSample = (envelope, root, observedAt) => ({
  rows:openCodeReadings(envelope, root, observedAt),
  signedOut:envelope?.location?.directory === root && envelope.data === null,
});

// OpenCode resolves the Console workspace and credentials for the current directory.
// Its local API reports reset times in milliseconds and budget amounts in USD.
export function openCodeReadings(envelope, root, observedAt) {
  const info = envelope?.data;
  if (envelope?.location?.directory !== root || !info?.workspace?.id) return [];
  const readings = [];
  const workspace = info.workspace.name || info.workspace.id;
  const base = {harness:'OpenCode', observedAt};
  for (const [key, period, shape] of [['rolling','5 hours',fiveHours], ['weekly','7 days',sevenDays],
    ['monthly','Monthly',{window:'monthly'}]]) {
    const meter = info.go?.[key];
    if (percent(meter?.percent) && Number.isSafeInteger(meter.resetsAt) && meter.resetsAt > observedAt) {
      readings.push({...base, allowance:workspace + ' · Go', period, ...shape, usedPercent:meter.percent, resetAt:meter.resetsAt});
    }
  }
  for (const budget of Array.isArray(info.budgets) ? info.budgets : []) {
    if (!Number.isFinite(budget?.limit) || budget.limit < 0 ||
        !Number.isSafeInteger(budget.resetsAt) || budget.resetsAt <= observedAt) continue;
    const models = Array.isArray(budget.models) ? budget.models : [];
    const label = workspace + (budget.shared ? ' · Shared budget' : ' · Budget');
    const one = (model) => ({model:{...(model.modelID ? {id:model.modelID} : {}), ...(model.name ? {name:model.name} : {})}});
    const push = (scope, spent, covers) => {
      if (Number.isFinite(spent) && spent >= 0)
        readings.push({...base, allowance:scope ? label + ' · ' + scope : label, period:'Monthly', window:'monthly', ...covers,
          balance:Math.max(0, budget.limit - spent), currency:'USD', resetAt:budget.resetsAt});
    };
    if (budget.per === 'model') {
      for (const model of models) if (model?.name || model?.modelID) push(model.name || model.modelID, model.spent, one(model));
    } else if (budget.per === 'set' && budget.coverage === 'all') push('', budget.spent);
    else if (budget.per === 'set' && budget.coverage === 'models') {
      const covered = models.filter(m => m?.name || m?.modelID), names = covered.map(m => m.name || m.modelID);
      if (names.length) push(names.join(', '), budget.spent, names.length === 1 ? one(covered[0]) : {scope:names.join(', ')});
    }
  }
  return readings;
}

// The app-server reports both the ChatGPT user and the selected workspace. A
// display name, plan tier, or default config directory cannot identify a payer.
async function codexAccountInfo(conn) {
  let data;
  try {
    data = await conn.request('account/read', {refreshToken:false});
  } catch (error) {
    if (isSignedOutText(error?.message)) return { id: null, signedOut: true, requiresAuth: true };
    return { id: null, signedOut: false, requiresAuth: null };
  }
  if (data && data.account == null && data.requiresOpenaiAuth === true) {
    return { id: null, signedOut: true, requiresAuth: true };
  }
  const user = data?.userId, workspace = data?.workspaceRouting?.chatgptAccountId;
  const id = data?.account?.type === 'chatgpt' && typeof user === 'string' && user &&
    typeof workspace === 'string' && workspace
    ? createHash('sha256').update(JSON.stringify([user,workspace])).digest('hex') : null;
  return { id, signedOut: false, requiresAuth: data?.requiresOpenaiAuth ?? null };
}

export async function sampleCodex(conn, previous, session) {
  const before = await codexAccountInfo(conn);
  if (before.signedOut) return {account:null, rows:[], status:'signed out'};
  let data;
  try {
    data = await conn.request('account/rateLimits/read', {});
  } catch (error) {
    if (before.requiresAuth !== false && isSignedOutText(error?.message))
      return {account:null, rows:[], status:'signed out'};
    const now = Date.now();
    const after = await codexAccountInfo(conn);
    if (after.signedOut) return {account:null, rows:[], status:'signed out'};
    if (!session || !before.id || before.id !== previous?.account || before.id !== after.id)
      return {account:null, rows:[], status:'failed'};
    const rows = previous.rows.filter(r => r.harness === 'Codex' && Number.isFinite(r.observedAt) &&
      now - r.observedAt <= 86400000 && (!r.resetAt || r.resetAt > now));
    return {account:before.id, rows:rows.map(r => ({...r, lastKnown:true})), status:rows.length ? 'last-known' : 'failed'};
  }
  const after = await codexAccountInfo(conn);
  if (after.signedOut) return {account:null, rows:[], status:'signed out'};
  if (before.id !== after.id) return {account:null, rows:[], status:'failed'};
  const rows = codexReadings(data, Date.now());
  return {account:after.id, rows, status:rows.length ? 'ok' : 'none'};
}

// Resolves to {readings, samples}. Each sample is {harness, source, status} for one
// source that was asked; a harness that is not installed has no sample.
export async function quotaReadings(db, root, session, refresh, budget, disabled, auth) {
  const started = Date.now();
  const stored = db.prepare('SELECT sampled,readings FROM quota_samples WHERE root=? AND session=?').get(root, session);
  const sample = stored && JSON.parse(stored.readings);
  // A sample stored before readings carried `window` is dropped and read again.
  const previous = sample && Array.isArray(sample.rows) && Array.isArray(sample.samples) ? sample : null;
  const harnesses = await installedHarnesses();
  const active = (name) => harnesses.some(h => h.name === name && h.found) && !disabled?.isHarnessDisabled(name);
  const activeNames = ['Codex', 'agy', 'OpenCode'].filter(active);
  if (!refresh && session && previous && started - stored.sampled < 30000 &&
      previous.rows.every(w => !w.resetAt || w.resetAt > started) &&
      activeNames.every(name => previous.samples.some(s => s.harness === name))) {
    const enabled = (item) => !disabled?.isHarnessDisabled(item.harness);
    return { readings: previous.rows.filter(enabled), samples: previous.samples.filter(enabled) };
  }
  const [codex, agy, openCode] = await Promise.all([
    active('Codex') ? withCodexAppServer(conn => sampleCodex(conn, previous, session), budget)
      .catch(error => (isSignedOutText(error?.message) ? { account: null, rows: [], status: 'signed out' } : null)) : null,
    active('agy') ? exec('agy', ['usage', '--json'], {timeout:budget ?? 7000, killSignal:'SIGKILL', maxBuffer:1024 * 1024})
      .then(({stdout}) => agySample(JSON.parse(stdout), Date.now()))
      .catch(error => {
        if (error?.killed) return { rows: null, signedOut: false };
        let parsed = null;
        if (typeof error?.stdout === 'string' && error.stdout.trim()) {
          try { parsed = agySample(JSON.parse(error.stdout), Date.now()); } catch { /* Fall through to text check. */ }
        }
        if (parsed?.signedOut) return parsed;
        return { rows: null, signedOut: isSignedOutText([error?.stderr, error?.stdout].filter(Boolean).join('\n')) };
      }) : undefined,
    // OpenCode's Console lookup has its own 15-second deadline after local startup.
    active('OpenCode') ? exec('opencode', ['api','--standalone','GET','/api/experimental/usage/limits'],
      {cwd:root, timeout:budget ?? 25000, killSignal:'SIGKILL', maxBuffer:1024 * 1024})
      .then(({stdout}) => {
        const envelope = JSON.parse(stdout);
        const parsed = openCodeSample(envelope, root, Date.now());
        if (!parsed.rows.length && isSignedOutText(envelope?.error || envelope?.message || ''))
          return { rows: [], signedOut: true, consoleOnly: false };
        if (!parsed.rows.length && parsed.signedOut)
          return { rows: [], signedOut: false, consoleOnly: true };
        return { rows: parsed.rows, signedOut: false, consoleOnly: false };
      })
      .catch(error => {
        if (error?.killed) return null;
        if (isSignedOutText([error?.stderr, error?.stdout].filter(Boolean).join('\n')))
          return { rows: [], signedOut: true, consoleOnly: false };
        return null;
      }) : undefined,
  ]);
  // agy reports named allowance groups, without an account identifier to
  // recheck on a failed refresh. Only its successful samples are published.
  const external = [...(codex?.rows || []), ...(agy?.rows || []), ...(openCode?.rows || [])];
  const signedOutSample = (harness, source) => ({ harness, source, status: 'signed out', error: signedOutMessage(harness) });
  const codexSample = active('Codex')
    ? (codex?.status === 'signed out'
      ? [signedOutSample('Codex', 'app-server')]
      : [{ harness: 'Codex', source: 'app-server', status: codex?.status || 'failed' }])
    : [];
  const agySamples = agy === undefined ? []
    : agy.signedOut ? [signedOutSample('agy', 'usage-command')]
    : [{ harness: 'agy', source: 'usage-command', status: !agy.rows ? 'failed' : agy.rows.length ? 'ok' : 'none' }];
  const openCodeSamples = openCode === undefined ? []
    : !openCode ? [{ harness: 'OpenCode', source: 'usage-limits', status: 'failed' }]
    : openCode.signedOut ? [signedOutSample('OpenCode', 'usage-limits')]
    : openCode.consoleOnly ? [{ harness: 'OpenCode', source: 'usage-limits', status: 'console-signed-out' }]
    : [{ harness: 'OpenCode', source: 'usage-limits', status: openCode.rows.length ? 'ok' : 'none' }];
  const samples = [...codexSample, ...agySamples, ...openCodeSamples];
  for (const item of samples) {
    if (item.status === 'signed out') auth?.set(item.harness, 'signed out');
    else if (item.status !== 'failed' && item.status !== 'console-signed-out') auth?.set(item.harness, 'ready');
  }
  db.prepare(`INSERT INTO quota_samples VALUES(?,?,?,?) ON CONFLICT(root,session)
    DO UPDATE SET sampled=excluded.sampled,readings=excluded.readings WHERE excluded.sampled>=sampled`)
    .run(root, session, started, JSON.stringify({account:codex?.account || null, rows:external, samples}));
  return {readings:external, samples};
}
