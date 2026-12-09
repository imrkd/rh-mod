import { readHostSession, hostSnapshot } from './host-session.js';
import { harnessesView, reportedCosts } from './harness-view.js';
import { completionLabel } from '../models.js';
import { outcomeText } from '../agent-status.js';
import { usageSummary } from './usage-text.js';
import { pending } from './run-reading.js';
import { gateway, publishQuota, startAgentAssignment, UnknownAgentStart, withinStartBudget } from './gateway.js';
import { restoreReturns, watchReturn } from './work-returns.js';
import { S, redraw, setNotice } from './state.js';

const trackedRuns = new Set();
let loopRead = 0;
let monitor;
let monitorFailures = 0;
let monitorSkip = 0;
let refreshing = false;
let watched = [];
let announce = [];
let usageRequest = 0;
let allowanceRequest = 0;
let catalogRequest = 0;
let accountsRequest = 0;
let liveAllowance;

export const observesProject = () => S.paneVisible && ['home', 'agents', 'agent'].includes(S.screen);
export const isMonitorActive = () => Boolean(monitor);
export function setAgents(items) {
  S.agents = items;
}
export function setClaudeAccounts(profiles, currentName) {
  if (Array.isArray(profiles)) S.claudeAccounts = profiles;
  if (typeof currentName === 'string') S.currentAccountName = currentName;
}
export function applyDisabledCatalog(disabledSet, accountTarget, harnessTarget) {
  S.installed = S.installed.map((entry) => {
    const key = entry.profileId ? accountTarget(entry.profileId) : harnessTarget(entry.name);
    if (!key) return entry;
    const { disabled: _prior, ...rest } = entry;
    return disabledSet.has(key) ? { ...rest, disabled: true } : rest;
  });
}
export function dropDisabledAllowances(item) {
  allowanceRequest++;
  const { checking: _checking, ...priorSample } = S.usageSample;
  const drop = (row) => item.id
    ? row.profileId === item.id && ['Claude', 'Claude Code'].includes(row.harness)
    : !row.profileId && row.harness === item.harness;
  S.usageSample = {
    ...priorSample,
    readings: (priorSample.readings || []).filter((row) => !drop(row)),
    samples: (priorSample.samples || []).filter((row) => !drop(row)),
  };
  publishQuota(S.usageSample.readings, undefined, S.usageSample.samples);
}
export function invalidateAllowancesForEnable() {
  allowanceRequest++;
  const { checking: _checking, ...priorSample } = S.usageSample;
  S.usageSample = { ...priorSample, at: 0 };
}
export function dropProfileAllowances(profileId) {
  allowanceRequest++;
  const { checking: _checking, ...priorSample } = S.usageSample;
  S.usageSample = {
    ...priorSample,
    at: 0,
    readings: (priorSample.readings || []).filter(row => row.profileId !== profileId),
    samples: (priorSample.samples || []).filter(row => row.profileId !== profileId),
  };
}
export function cancelAllowanceCheck() {
  allowanceRequest++;
  if (S.usageSample.checking) S.usageSample = { ...S.usageSample, checking: false };
}
export function pruneWatchedOnClose() {
  watched = watched.filter(id => announce.includes(id) || S.loopAgents.some(j => j.id === id && pending(j.state)));
}
export function resetAfterHistoryClear() {
  S.agents = [];
  watched = [];
  announce = [];
  clearLoop();
  allowanceRequest++;
  usageRequest++;
  S.usageSample = { session: S.usageSample.session, readings: S.usageSample.readings, at: 0 };
  S.chatUsage = undefined;
}
export function resetPaneData() {
  stopMonitor();
  refreshing = false;
  watched = [];
  announce = [];
  clearLoop();
  liveAllowance = undefined;
  allowanceRequest++;
  usageRequest++;
  catalogRequest++;
  accountsRequest++;
  S.installed = [];
  S.configuredModels = [];
  S.agents = [];
  S.agentRefreshFailed = false;
  S.chatUsage = undefined;
  S.usageSample = { session: '', readings: [], at: 0 };
  S.claudeAccounts = [];
  S.currentAccountName = '';
}
export async function readHost($) {
  try { await readHostSession($); } catch { /* Session telemetry is optional on older hosts. */ }
}
export async function readLoop($) {
  const request = ++loopRead;
  const active = await sessionAction($, 'active-loop', {runs:[...trackedRuns]});
  if (request !== loopRead) return;
  S.loopAgents = active;
  trackedRuns.clear();
  for (const item of active) trackedRuns.add(item.run || item.id);
  if (active.length) watch($, active);
}
export function clearLoop() {
  ++loopRead;
  S.loopAgents = [];
  trackedRuns.clear();
}
async function readSessionId($) {
  try { return (await $.session.id()) || ''; }
  catch { return ''; }
}
export async function catalogFor($) {
  const request = ++catalogRequest;
  const session = await readSessionId($);
  const data = await gateway($, 'catalog', {});
  if (request === catalogRequest && (!session || await readSessionId($) === session)) {
    S.installed = data.harnesses;
    S.configuredModels = data.models || [];
  }
  return data;
}
const runIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export async function recentAgents($, match, scope = 'pane') {
  const session = await $.session.id().catch(() => '');
  const recent = await gateway($, 'list', { session, scope });
  if (recent.length < 40 || scope === 'chat') return recent;
  // A directly requested run can be older than the recent project list.
  if (!runIdPattern.test(match || '') || recent.some(j => j.run === match)) return recent;
  return [...recent, ...await gateway($, 'list', { run: match, session })];
}
export async function refresh($, match) {
  const [items] = await Promise.all([recentAgents($, match), S.paneVisible && readChatUsage($)]);
  S.agents = items;
  if (S.screen === 'agent' && S.paneVisible) await updateAgentView($);
}
export function stopMonitor() {
  monitor?.cancel();
  monitor = undefined;
  monitorFailures = 0;
  monitorSkip = 0;
}
export function watch($, items, notify = false) {
  const final = items.at(-1);
  if (notify && final && pending(final.state) && !announce.includes(final.id))
    announce.push(final.id);
  for (const j of items) if (pending(j.state) && !watched.includes(j.id)) watched.push(j.id);
  if (S.paneVisible || items.some(j => pending(j.state))) monitorSkip = 0;
  if (monitor || (!S.paneVisible && !watched.length)) return;
  monitorFailures = 0;
  monitorSkip = 0;
  const timer = $.clock.every(2500, async () => {
    if (monitor !== timer || refreshing) return;
    if (monitorSkip > 0) { monitorSkip--; return; }
    refreshing = true;
    try {
      if (!observesProject() && !watched.length) return;
      if (observesProject() || watched.length) {
        await readLoop($);
        if (observesProject() || announce.length) await refresh($);
        S.agentRefreshFailed = false;
      }
      monitorFailures = 0;
      monitorSkip = 0;
      const finished = S.agents.filter((j) => announce.includes(j.id) && !pending(j.state));
      announce = announce.filter((id) => !finished.some((j) => j.id === id));
      if (finished.length)
        $.ui.toast(finished.map((j) => completionLabel(j) + ' ' + outcomeText(j.state)).join(' · '), { timeoutMs: 3500 });
      watched = watched.filter(id => S.loopAgents.some(j => j.id === id && pending(j.state)) ||
        (observesProject() && S.agents.some(j => j.id === id && pending(j.state))));
      redraw($);
    } catch {
      monitorFailures++;
      monitorSkip = Math.min(12, 1 << Math.min(monitorFailures - 1, 4));
      if (!S.paneVisible && monitorFailures >= 5) watched = [];
      S.agentRefreshFailed = true;
      redraw($);
    } finally {
      refreshing = false;
      if (monitor === timer && !S.paneVisible && !watched.length) stopMonitor();
    }
  });
  monitor = timer;
}
export async function submitAssignments($, action, body, deadline) {
  if (['start', 'followup', 'message-agent'].includes(action)) {
    body = { ...body, latestOnly:true };
    try {
      const session = body.session ?? (deadline === undefined ? await $.session.id() :
        await withinStartBudget($, deadline, () => $.session.id()));
      if (session) body = { returnToChat: true, inlineResult: Boolean(body.requestId), ...body, session };
    } catch {
      /* A surface without a session has no subscription reading. */
    }
  }
  const items = deadline === undefined ? await gateway($, action, body) :
    await startAgentAssignment($, body, deadline).catch(error => {
      if (error instanceof UnknownAgentStart && body.session && body.returnToChat)
        void restoreReturns($).catch(async err => {
          try { await $.ui.log('rh-mod: restore returns: ' + String(err?.message || err), {to:'debug'}); }
          catch { /* Debug log is optional. */ }
        });
      throw error;
    });
  if (!Array.isArray(items)) return items; // A correction to a running turn does not launch anything.
  if (deadline !== undefined) {
    // The Agent hook only has time to confirm acceptance. Refresh the UI off its critical path.
    if (body.session && items[0]) {
      if (body.returnToChat) {
        try { watchReturn($, body.session, items[0].receipt, items, true); } catch { /* The return receipt is durable. */ }
      }
      for (const item of items) trackedRuns.add(item.run || item.id);
      const ids = new Set(items.map(j => j.id));
      S.agents = [...items.map(j => ({ ...j, inSession:true })), ...S.agents.filter(j => !ids.has(j.id))];
      void (async () => {
        try {
          watch($, items);
          redraw($);
          await readLoop($);
          if (S.paneVisible) await refresh($);
          redraw($);
        } catch { S.agentRefreshFailed = true; }
      })();
    }
    return items;
  }
  if (body.session && items[0]) {
    for (const item of items) trackedRuns.add(item.run || item.id);
    if (body.requestId && !S.paneVisible) {
      const ids = new Set(items.map(j => j.id));
      S.agents = [...items.map(j => ({ ...j, inSession:true })), ...S.agents.filter(j => !ids.has(j.id))];
      watch($, items);
      try { await readLoop($); } catch { S.agentRefreshFailed = true; }
      redraw($);
      return items;
    }
  }
  try {
    if (!body.requestId) watchReturn($, await $.session.id(), items[0]?.receipt, items, true);
    await readLoop($);
    await refresh($);
    watch($, items, !body.requestId);
    redraw($);
  } catch {
    // The gateway already accepted the work. Keep the receipt if the UI is unavailable.
  }
  return items;
}
// Serialize refreshes and older-page requests so their offsets describe the same loaded window.
function agentRead(selected, work) {
  const read = selected.reads.catch(() => { /* Prior read errors already went to their caller; keep the queue running. */ }).then(work);
  selected.reads = read;
  return read;
}
function mergeAgentPage(selected, result, newer) {
  const ids = new Set(result.events.map(event => event.id));
  selected.events = newer
    ? [...selected.events.filter(event => !ids.has(event.id)), ...result.events]
    : [...result.events, ...selected.events.filter(event => !ids.has(event.id))];
  const turns = new Map(selected.turns.map(turn => [turn.turnId, turn]));
  for (const turn of result.turns) turns.set(turn.turnId, turn);
  selected.turns = [...turns.values()];
  selected.total = result.total;
  selected.nextOffset = selected.events.length < result.total ? selected.events.length : undefined;
}
async function refreshAgent($, selected) {
  const {id,run} = selected.agent;
  const known = new Set(selected.events.map(event => event.id));
  const before = JSON.stringify(selected.events.slice(-16));
  let latest, pages, changed;
  for (let attempt = 0; attempt < 3; attempt++) {
    let offset = 0, covered = 0, overlaps = false;
    latest = undefined; pages = []; changed = false;
    do {
      const result = await sessionAction($, 'activity', {run:run || id, agentId:id, kind:'all',
        includeStatus:offset === 0, includeSummary:offset === 0, offset});
      if (S.agentView !== selected) return;
      if (!result) throw Error('This agent’s activity is unavailable.');
      if (latest && result.total !== latest.total) { changed = true; break; }
      latest ||= result;
      pages.unshift(result);
      covered += result.events.length;
      overlaps ||= result.events.some(event => known.has(event.id));
      // A new step can sort before an existing reply. An overlap alone therefore
      // does not prove we crossed all the newly added events.
      const boundary = Math.max(0, latest.total - selected.total) + Math.min(selected.headCount || 16, known.size);
      if (!known.size || (overlaps && covered >= boundary)) break;
      offset = result.next_offset;
    } while (offset !== undefined);
    if (!changed) break;
  }
  if (changed) throw Error('Activity changed while loading. Try again.');
  // A burst can exceed a page; read back to the old window before joining it.
  for (const page of pages) mergeAgentPage(selected, page, true);
  selected.total = latest.total;
  selected.headCount = latest.events.length;
  selected.nextOffset = selected.events.length < latest.total ? selected.events.length : undefined;
  selected.summary = latest.summary || null;
  selected.agent = latest.agent || selected.agent;
  if (selected.follow && before !== JSON.stringify(selected.events.slice(-16))) selected.scrollPending = true;
}
// The open agent's record and a bounded, growing window of its activity.
export function updateAgentView($) {
  const selected = S.agentView;
  if (!selected) return Promise.resolve();
  return agentRead(selected, () => refreshAgent($, selected));
}
export function earlierAgentActivity($) {
  const selected = S.agentView;
  if (!selected) return Promise.resolve();
  return agentRead(selected, async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      await refreshAgent($, selected);
      if (S.agentView !== selected || selected.nextOffset === undefined) return;
      const {id,run} = selected.agent, total = selected.total;
      const page = await sessionAction($, 'activity', {run:run || id, agentId:id, kind:'all',
        includeSummary:false, offset:selected.nextOffset});
      if (S.agentView !== selected) return;
      if (!page) throw Error('This agent’s activity is unavailable.');
      if (page.total !== total) continue;
      selected.follow = false;
      selected.scrollPending = false;
      mergeAgentPage(selected, page, false);
      selected.scrollEarlierPending = true;
      return;
    }
    throw Error('Activity changed while loading. Choose Show earlier again.');
  });
}
export async function readChatUsage($) {
  const request = ++usageRequest;
  const reading = await sessionAction($, 'usage', {scope:'chat'}).catch(() => undefined);
  if (request === usageRequest && reading) S.chatUsage = reading;
}
export function clearSessionAllowance() { liveAllowance = undefined; }
function withLiveAllowance({readings, samples}, live) {
  const keep = row => !live.replace(row);
  return {readings:[...readings.filter(keep), ...live.readings], samples:[...samples.filter(keep), ...live.samples]};
}
export function acceptSessionAllowance($, session, result) {
  if (!Array.isArray(result.readings) || !result.readings.length || !Array.isArray(result.samples)) return;
  const prior = S.usageSample;
  if (prior.session === session && prior.claudeCheckedAt > result.checkedAt) return;
  const accounts = new Set(result.samples.map(s => s.profileId));
  const replace = row => row.harness === 'Claude Code' && accounts.has(row.profileId);
  liveAllowance = {session, checkedAt:result.checkedAt, readings:result.readings, samples:result.samples, replace};
  publishQuota(result.readings, replace, result.samples);
  if (S.usageSample.session !== session && S.usageSample.session) return;
  S.usageSample = {...prior, session, claudeCheckedAt:result.checkedAt,
    ...withLiveAllowance({...prior, samples:prior.samples || []}, liveAllowance)};
  if (Array.isArray(result.profiles)) S.claudeAccounts = result.profiles;
  if (typeof result.currentName === 'string') S.currentAccountName = result.currentName;
  if (S.paneVisible && S.screen === 'home') redraw($);
}
export async function loadAllowances($, refresh = false, deadline) {
  const session = await $.session.id().catch(() => '');
  if (!session) {
    allowanceRequest++;
    S.usageSample = {session:'', readings:[], at:0};
    return;
  }
  if (!refresh && S.usageSample.session === session && Date.now() - S.usageSample.at < 30000 &&
      S.usageSample.readings.every(w => !w.resetAt || w.resetAt > Date.now())) return;
  const request = ++allowanceRequest;
  const priorLive = liveAllowance;
  if (S.usageSample.session !== session) S.usageSample = {session, readings:[], at:0};
  if ((refresh || !S.usageSample.at) && S.screen === 'home') {
    S.usageSample.checking = true;
    redraw($);
  }
  try {
    const {readings, samples, profiles, claudeCheckedAt} =
      await gateway($, 'quota-reading', {session, refresh, includeProfiles:true}, deadline);
    if (request === allowanceRequest && S.usageSample.session === session && Array.isArray(readings)) {
      const sampled = {readings, samples:Array.isArray(samples) ? samples : []};
      const latest = liveAllowance?.session === session && liveAllowance !== priorLive &&
        (!claudeCheckedAt || liveAllowance.checkedAt > claudeCheckedAt);
      S.usageSample = {session, ...(latest ? withLiveAllowance(sampled, liveAllowance) : sampled),
        claudeCheckedAt:latest ? liveAllowance.checkedAt : claudeCheckedAt, at:Date.now()};
      publishQuota(S.usageSample.readings, undefined, S.usageSample.samples);
      if (!latest && Array.isArray(profiles)) S.claudeAccounts = profiles;
      // The reading has just asked Claude who is signed in. Draw the allowances, then read the name
      // kept for that login, which a reading does not carry.
      redraw($);
      const view = await gateway($, 'accounts', {session}, deadline).catch(() => null);
      if (view?.currentAccount && request === allowanceRequest) S.currentAccountName = view.currentAccount.name || '';
    }
  } catch {
    if (request === allowanceRequest && S.usageSample.session === session) {
      if (!S.usageSample.at) {
        const failed = {readings:[], samples:[{all:true, status:'failed'}]};
        S.usageSample = {session, ...(liveAllowance?.session === session ? withLiveAllowance(failed, liveAllowance) : failed), at:Date.now()};
        publishQuota(S.usageSample.readings, undefined, S.usageSample.samples);
      }
      if (refresh) setNotice('Could not refresh allowances.');
    }
  } finally {
    if (request === allowanceRequest && S.usageSample.checking) {
      S.usageSample.checking = false;
      redraw($);
    }
  }
}
export async function usageReading($, {run, scope = run ? 'run' : 'chat', deadline} = {}) {
  const [stats] = await Promise.all([
    sessionAction($, 'usage', {run, scope}),
    loadAllowances($, false, deadline),
    scope === 'chat' && readHost($),
  ]);
  return {stats, host:scope === 'chat' ? hostSnapshot() : undefined, scope};
}
export async function readUsageSummary($, run, {markdown = false, deadline} = {}) {
  const {stats, host, scope} = await usageReading($, {run, deadline});
  return usageSummary(stats, host, scope, {markdown, readings:S.usageSample.readings});
}
export const visibleUsageCosts = stats => reportedCosts(stats, S.usageSample.readings);
export async function sessionAction($, op, body, deadline) {
  return gateway($, op, { ...body, session: await $.session.id() }, deadline);
}
export async function readClaudeAccounts($) {
  const request = ++accountsRequest;
  const session = await readSessionId($);
  if (request !== accountsRequest) return;
  if (!session) { S.claudeAccounts = []; S.currentAccountName = ''; return; }
  const accounts = await gateway($, 'accounts', { session });
  if (request !== accountsRequest || await readSessionId($) !== session) return;
  S.claudeAccounts = accounts.profiles || [];
  S.currentAccountName = accounts.currentAccount?.name || '';
}
export const currentDirectory = () => harnessesView({installed:S.installed, accounts:S.claudeAccounts, currentName:S.currentAccountName,
  readings:S.usageSample.readings, samples:S.usageSample.samples, usage:S.chatUsage,
  sampled:S.usageSample.at > 0, checkedAt:S.usageSample.at});
export function matchingRun(list, match) {
  const found =
    match &&
    list.find(
      (j) =>
        j.run === match ||
        j.brief?.toLowerCase() === match.toLowerCase(),
    );
  if (match && !found) throw Error('No recent run named ' + match + '.');
  return (
    found?.run ||
    found?.id ||
    list.find((j) => pending(j.state))?.run ||
    list[0]?.run ||
    list[0]?.id ||
    ''
  );
}
export function conversationRun(list) {
  const attached = list.filter((j) => j.inSession);
  const candidates = list.some((j) => 'inSession' in j) ? attached : list;
  const agent = candidates.find(j => pending(j.state)) || candidates[0];
  return agent?.run || agent?.id || '';
}
