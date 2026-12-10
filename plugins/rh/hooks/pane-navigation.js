import { signInNotice } from './claude-accounts.js';
import { accountTarget, harnessTarget } from '../disabled-harnesses.js';
import { applyDisabledHarnesses, refreshAgentTypes } from './agent-types.js';
import { harnessesSummary } from './harness-view.js';
import { gateway } from './gateway.js';
import { watchPermission } from './work-returns.js';
import { managePermissions, askPermission } from './permissions.js';
import { S, redraw, PANE, setNotice } from './state.js';
import {
  applyDisabledCatalog, cancelAllowanceCheck, catalogFor, currentDirectory,
  dropDisabledAllowances, dropProfileAllowances, invalidateAllowancesForEnable,
  loadAllowances, readChatUsage, readClaudeAccounts, recentAgents,
  resetAfterHistoryClear, sessionAction, setAgents, setClaudeAccounts,
  stopMonitor, updateAgentView, watch,
} from './pane-data.js';
import { readNamedAgents } from './named-agents.js';
import { namedAgentSnapshot, namedAgentName } from './named-agent-store.js';

let pendingFocus = '';
let focusedElement;
let homeSampleTimer;
const tabFor = (screen) => ['agents', 'agent'].includes(screen) ? 'agents'
  : ['settings', 'clear-history'].includes(screen) ? 'settings' : 'home';
export function setFocusedPaneElement(element) {
  focusedElement = element;
}
export const focusedPaneElement = () => focusedElement;
export const isHomeSamplingActive = () => Boolean(homeSampleTimer);
export function requestFocus(key) {
  pendingFocus = key || '';
}
export function consumeFocus(key) {
  if (!key || pendingFocus !== key) return false;
  pendingFocus = '';
  return true;
}
export function setAgentScrollFollow(follow) {
  if (S.screen === 'agent' && S.agentView) S.agentView.follow = follow;
}
export function toggleEarlierAgents($) {
  S.showEarlierAgents = !S.showEarlierAgents;
  redraw($);
}
export function toggleAgentSteps($) {
  S.agentStepsOpen = !S.agentStepsOpen;
  redraw($);
}
export function toggleAgentReply($) {
  S.replyOpen = !S.replyOpen;
  redraw($);
}
export function markAgentFollowUpSent(agentId) {
  S.agentDraft.followUp = '';
  S.replyOpen = false;
  if (S.agentView?.agent.id === agentId) {
    S.agentView.follow = true;
    S.agentView.scrollPending = true;
  }
}
export function setNamedDraft($, value) {
  const opening = Boolean(value && !S.namedDraft);
  setNotice('');
  S.namedDraft = value;
  if (opening) requestFocus('named-name');
  redraw($);
}
export function finishNamedAgentEdit(namedAgents) {
  S.namedAgents = namedAgents;
  S.namedDraft = undefined;
}
export async function refreshSettingsNamedAgents($) {
  if (S.screen === 'settings' && S.paneVisible) {
    S.namedAgents = await readNamedAgents($).catch(() => undefined);
    redraw($);
  }
}
export async function revokePermissionGrant($, settings, id) {
  if (await $.session.id() !== settings.session || S.permissionSettings !== settings) return;
  const updated = await gateway($, 'permissions', { session: settings.session, revoke: id });
  if (await $.session.id() !== settings.session || S.permissionSettings !== settings) return;
  S.permissionSettings = { project: updated.project, grants: updated.grants, session: settings.session };
  setNotice('Standing permission revoked.');
}
export function markPaneClosed() {
  cancelPendingPaneFallback();
  S.paneVisible = false;
  S.panePending = false;
  S.agentDraft.answers = {};
  focusedElement = undefined;
  stopHomeSampling();
}
export function resetPaneNavigation() {
  stopHomeSampling();
  cancelPendingPaneFallback();
  clearScreenLoads();
  openingPanes.clear();
  pendingFocus = '';
  focusedElement = undefined;
  S.screen = 'home';
  S.paneVisible = false;
  S.panePending = false;
  S.busy = false;
  setNotice('');
  S.showEarlierAgents = false;
  S.agentView = undefined;
  S.agentStepsOpen = false;
  S.replyOpen = false;
  S.agentDraft = { answers: {}, steer: '', followUp: '' };
  S.historyPreview = undefined;
  S.accountDraft = undefined;
  S.permissionSettings = undefined;
  S.namedAgents = undefined;
  S.namedDraft = undefined;
  S.settingsLoading = false;
}
export function show($, next, focus = tabFor(next)) {
  S.screen = next;
  if (S.screen !== 'home') stopHomeSampling();
  requestFocus(focus);
  setNotice('');
  redraw($);
}
export async function navigate($, work) {
  setNotice('');
  try {
    await work();
  } catch (error) {
    setNotice(String(error.message || error));
  } finally {
    redraw($);
  }
}
export async function act($, work) {
  if (S.busy) return;
  S.busy = true;
  setNotice('');
  redraw($);
  try {
    await work();
  } catch (error) {
    setNotice(String(error.message || error));
  } finally {
    S.busy = false;
    redraw($);
  }
}
const screenLoads = new Map();
function loadOnce(key, work) {
  const active = screenLoads.get(key);
  if (active) return active;
  let promise;
  promise = (async () => {
    try {
      return await work(() => screenLoads.get(key) === promise);
    } finally {
      if (screenLoads.get(key) === promise) screenLoads.delete(key);
    }
  })();
  screenLoads.set(key, promise);
  return promise;
}
export function clearScreenLoads() {
  screenLoads.clear();
}
// The Agents tab. Select it immediately, then read its current items.
export function selectAgents($) {
  S.showEarlierAgents = false;
  show($, 'agents');
}
export function loadAgents($) {
  return loadOnce('agents', async (isCurrent) => {
    await Promise.all([recentAgents($).then(items => { setAgents(items); }), readChatUsage($)]);
    if (isCurrent() && S.screen === 'agents') redraw($);
  });
}
export async function openAgents($) {
  selectAgents($);
  await loadAgents($);
}
// Put one agent on the Agent screen. `intent` is `answer` to start in its answer field.
export function showAgent($, agent, intent = '') {
  S.agentView = { agent, events: [], turns: [], total: 0, summary: null, follow: true,
    scrollPending: true, expanded: new Set(), messages: new Map(), reads: Promise.resolve() };
  S.agentStepsOpen = true;
  S.replyOpen = false;
  S.agentDraft = { answers: {}, steer: '', followUp: '' };
  show($, 'agent', intent === 'answer' ? 'answer-0' : 'agents');
}
// Open an agent by ID. With `review`, its permission request comes up in the native dialog.
export async function loadAgent($, id, intent = '') {
  await loadOnce('agent:' + id, async (isCurrent) => {
    if (S.agentView?.agent.id !== id) {
      const known = [...S.agents, ...S.loopAgents].find((j) => j.id === id) ||
        await sessionAction($, 'status', { agentId: id, latestOnly: true });
      showAgent($, known, intent);
    }
    await updateAgentView($);
    if (isCurrent() && S.screen === 'agent') redraw($);
  });
  if (intent !== 'review' || S.agentView?.agent.id !== id) return;
  await reviewPermission($, S.agentView.agent.id);
}
export async function openAgent($, id, intent = '') {
  const known = [...S.agents, ...S.loopAgents].find((j) => j.id === id) ||
    await sessionAction($, 'status', { agentId: id, latestOnly: true });
  showAgent($, known, intent);
  await loadAgent($, known.id, intent);
}
export async function openSecretAnswerPane($, session, agentId, question) {
  if (!agentId) return false;
  const known = [...S.agents, ...S.loopAgents].find((j) => j.id === agentId);
  const current = {
    id: agentId,
    brief: question?.agent?.title || '',
    summary: question?.agent?.title || '',
    harness: question?.agent?.harness || '',
    adapter: question?.agent?.harness || '',
    model: question?.agent?.model || '',
    inSession: true,
    ...known,
    state: 'running',
    awaitingAnswer: true,
    awaitingSecretAnswer: true,
    asks: (question?.questions || []).map((q) => q.question).join('\n\n'),
    question,
  };
  showAgent($, current, 'answer');
  const opened = await openPane($, true);
  if ((await $.session.id().catch(() => '')) !== session) return false;
  if (opened.isPlaced) {
    await loadAgent($, agentId, 'answer').catch(() => {});
    return true;
  }
  $.ui.toast('An agent needs a secret answer. Open /rh agents to answer in the pane.');
  return false;
}
export function permissionControls($, harness) {
  return managePermissions($, (session, request, id) => watchPermission($, session, request, id), harness);
}
// Bring an agent's pending permission request up in the chat that assigned it.
export async function reviewPermission($, agentId) {
  const session = await $.session.id();
  const {pending: requests} = await gateway($, 'permissions', {session});
  const request = requests.find((r) => r.agentId === agentId);
  if (!request) { setNotice('Open the Claude conversation that assigned this agent to review its request.'); return; }
  watchPermission($, session, request.requestId, request.id);
  await askPermission($, session, request.requestId, request);
}
export function stopHomeSampling() {
  homeSampleTimer?.cancel();
  homeSampleTimer = undefined;
}
export function scheduleHomeSample($, delay) {
  stopHomeSampling();
  const timer = $.clock.after(delay, async () => {
    if (S.screen !== 'home' || homeSampleTimer !== timer) return;
    await loadAllowances($);
    if (S.screen !== 'home' || homeSampleTimer !== timer) return;
    redraw($);
    scheduleHomeSample($, 60000);
  });
  homeSampleTimer = timer;
}
export async function readHomeSummary($, deadline, markdown = false) {
  const [agents] = await Promise.all([
    recentAgents($, '', 'chat').then(rows => rows.filter(row => row.inSession !== false)).catch(() => []),
    catalogFor($),
    loadAllowances($, false, deadline),
    readChatUsage($),
  ]);
  return harnessesSummary(currentDirectory(), agents, {markdown});
}
export function selectHome($) {
  show($, 'home');
}
async function debugLog($, label, error) {
  try { await $.ui.log(label + ': ' + String(error?.message || error), {to:'debug'}); }
  catch { /* Debug log is optional when no UI is attached. */ }
}
export function loadInBackground($, work) {
  void work().catch(error => {
    setNotice(String(error?.message || error));
    redraw($);
  });
}
export function loadHome($) {
  return loadOnce('home', async (isCurrent) => {
    await Promise.all([
      catalogFor($),
      readClaudeAccounts($).catch(error => debugLog($, 'loadHome accounts', error)),
      recentAgents($).then(items => { setAgents(items); }).catch(error => debugLog($, 'loadHome agents', error)),
      readChatUsage($),
    ]);
    if (!isCurrent() || S.screen !== 'home') return;
    redraw($);
    scheduleHomeSample($, 1);
  });
}
export async function openHome($) {
  selectHome($);
  await loadHome($);
}
export async function toggleHarness($, item) {
  const nextDisabled = !item.disabled;
  const target = item.id ? { profileId: item.id } : { harness: item.harness };
  const result = await gateway($, 'set-harness-disabled', { ...target, disabled: nextDisabled });
  const disabledSet = new Set(result.disabled || []);
  if (Array.isArray(result.profiles)) {
    setClaudeAccounts(result.profiles);
    if (item.id && S.accountDraft?.account?.id === item.id) {
      const updated = result.profiles.find((p) => p.id === item.id);
      if (updated) S.accountDraft.account = updated;
    }
  }
  applyDisabledCatalog(disabledSet, accountTarget, harnessTarget);
  if (nextDisabled) {
    dropDisabledAllowances(item);
    redraw($);
    await applyDisabledHarnesses($, result.disabled || [], result.disabledNames || {}, false);
  } else {
    invalidateAllowancesForEnable();
    redraw($);
    await applyDisabledHarnesses($, result.disabled || [], result.disabledNames || {}, true);
    if (S.screen === 'home') scheduleHomeSample($, 1);
  }
}
export async function openHistory($) {
  S.historyPreview = await gateway($, 'project-history', {});
  show($, 'clear-history');
}
export async function clearHistory($) {
  let result;
  try {
    result = await gateway($, 'project-history', {confirm: S.historyPreview.token});
  } catch (error) {
    S.historyPreview = await gateway($, 'project-history', {});
    throw error;
  }
  resetAfterHistoryClear();
  S.agentView = undefined;
  S.historyPreview = undefined;
  await openHome($);
  const kept = result.leftover?.filter((item) => item.path).map((item) => item.path);
  setNotice('Cleared project activity for ' + result.project + '.' +
    (kept?.length ? ' Kept ' + kept.join(', ') + '.' : ''));
}
async function readPermissionSettings($) {
  const session = await $.session.id();
  const result = await gateway($, 'permissions', { session });
  if (Array.isArray(result.grants) && session === await $.session.id())
    S.permissionSettings = { project: result.project, grants: result.grants, session };
}
export function selectSettings($) {
  S.namedDraft = undefined;
  S.namedAgents = undefined;
  S.permissionSettings = undefined;
  S.settingsLoading = true;
  show($, 'settings');
}
export function loadSettings($) {
  return loadOnce('settings', async (isCurrent) => {
    S.settingsLoading = true;
    try {
      await Promise.allSettled([
        readNamedAgents($).then(value => { S.namedAgents = value; }),
        readPermissionSettings($),
      ]);
    } finally {
      if (isCurrent()) {
        S.settingsLoading = false;
        if (S.screen === 'settings') redraw($);
      }
    }
  });
}
export async function openSettings($) {
  selectSettings($);
  await loadSettings($);
}
export function startAccountForm($) {
  S.accountDraft = { name: '', directory: '', linking: false };
  show($, 'add-account');
}
export function openAccountDetails($, account) {
  S.accountDraft = { account, name: account.name };
  show($, 'account');
}
// The account this session is signed in to has one thing to edit, its name.
export function openCurrentAccountName($) {
  S.accountDraft = { current: true, name: S.currentAccountName };
  show($, 'account');
}
export async function saveCurrentAccountName($, draft) {
  if (!draft.name.trim()) throw Error('Enter a name.');
  await manageClaudeAccount($, 'name-current', { name: draft.name });
  draft.name = S.currentAccountName;
  setNotice('Name saved.');
}
export async function removeCurrentAccountName($, draft) {
  await manageClaudeAccount($, 'name-current', { name: '' });
  draft.name = S.currentAccountName;
  setNotice('Name removed.');
}
async function manageClaudeAccount($, action, fields) {
  if (fields.name && (await namedAgentSnapshot($)).items.some(row => row.name === namedAgentName(fields.name)))
    throw Error('A named agent already has this name. Choose a different account name.');
  const result = await gateway($, 'claude-account', { action, ...fields });
  if (['add', 'rename', 'check', 'forget'].includes(action))
    dropProfileAllowances(result.added || fields.id);
  // An allowance read still in flight would bring back the name from before this save.
  if (action === 'name-current') cancelAllowanceCheck();
  setClaudeAccounts(result.profiles, result.currentAccount?.name || '');
  if (['add', 'rename', 'check', 'forget'].includes(action))
    await refreshAgentTypes($).catch(error => debugLog($, 'refresh agent types', error));
  return result;
}
export async function leaveAccountForm($, draft) {
  if (!['account', 'add-account'].includes(S.screen) || S.accountDraft !== draft) return;
  S.accountDraft = undefined;
  await openHome($);
}
export async function submitAccount($, draft) {
  const name = draft.name.trim(), directory = draft.directory.trim();
  if (!name) throw Error('Enter an account name.');
  if (draft.linking && !directory) throw Error('Enter the existing Claude profile folder.');
  if (!draft.attempt && !draft.linking) {
    const result = await manageClaudeAccount($, 'begin-login', { name });
    draft.attempt = result.attempt;
    draft.manual = result.manual;
    return;
  }
  const source = draft.linking ? { directory } : { attempt: draft.attempt };
  await manageClaudeAccount($, 'add', { name, ...source });
  await leaveAccountForm($, draft);
  setNotice(name + ' is connected.');
}
export async function updateAccount($, draft, action) {
  const result = await manageClaudeAccount($, action, {
    id: draft.account.id, ...(action === 'rename' ? { name: draft.name } : {}),
  });
  if (action === 'forget') {
    const removed = draft.account.name;
    await leaveAccountForm($, draft);
    setNotice(removed + ' removed.');
    return;
  }
  draft.account = result.profiles.find(p => p.id === draft.account.id);
  if (action === 'rename') draft.name = draft.account.name;
  draft.manual = result.manual;
  draft.showManual = false;
  // The gateway says sign-in has started. This screen says which of its links comes next.
  setNotice(action === 'login' ? signInNotice('Check again') : result.message || (action === 'rename' ? 'Name saved.' : ''));
}
const PENDING_PANE_FALLBACK_MS = 3000;
let paneFallbackTimer;
export function cancelPendingPaneFallback() {
  paneFallbackTimer?.cancel();
  paneFallbackTimer = undefined;
}
export function stopPaneTimers(_$) {
  stopMonitor();
  stopHomeSampling();
  cancelPendingPaneFallback();
  S.paneVisible = false;
  S.panePending = false;
}
export function schedulePendingPaneFallback($, readText, delay = PENDING_PANE_FALLBACK_MS) {
  cancelPendingPaneFallback();
  const sessionPromise = $.session.id().catch(() => '');
  const timer = $.clock.after(delay, async () => {
    if (paneFallbackTimer !== timer) return;
    paneFallbackTimer = undefined;
    if (S.paneVisible || !S.panePending) return;
    const expectedSession = await sessionPromise;
    if (expectedSession && await $.session.id().catch(() => '') !== expectedSession) return;
    try {
      const text = await readText();
      if (!text || S.paneVisible || !S.panePending) return;
      if (expectedSession && await $.session.id().catch(() => '') !== expectedSession) return;
      await $.ui.log(text, { to: 'transcript' });
    } catch { /* Transcript output is optional when no UI is attached. */ }
  });
  paneFallbackTimer = timer;
}
const openingPanes = new Set();
export async function openPane($, focus = false) {
  if (focus && !pendingFocus) requestFocus(tabFor(S.screen));
  cancelPendingPaneFallback();
  const token = {};
  openingPanes.add(token);
  let opened, failed = false;
  try {
    opened = await $.ui.open({
      id: PANE,
      title: 'rh-mod',
      rows: 22,
      columns: 62,
      closeOnEscape: true,
      ...(focus ? { focus: true } : {}),
    });
  } catch (error) {
    failed = true;
    opened = { isPlaced: false, reason: String(error?.message || error) };
  } finally {
    openingPanes.delete(token);
  }
  const placed = Boolean(opened?.isPlaced);
  const reason = placed ? '' : String(opened?.reason || '');
  S.paneVisible = placed;
  S.panePending = !placed && !failed;
  if (placed) watch($, S.agents);
  else if (reason) await debugLog($, 'openPane', reason);
  return reason ? { ...opened, isPlaced: false, reason } : { ...opened, isPlaced: placed };
}
// When a pane is first drawn after waiting unplaced, starting, or reloading, resume live updates and load its screen.
export function panePlaced($) {
  cancelPendingPaneFallback();
  if (S.paneVisible || openingPanes.size) return;
  if (!pendingFocus) requestFocus(tabFor(S.screen));
  S.paneVisible = true;
  S.panePending = false;
  watch($, S.agents);
  if (S.screen === 'home') loadInBackground($, () => loadHome($));
  else if (S.screen === 'agents') loadInBackground($, () => loadAgents($));
  else if (S.screen === 'agent' && S.agentView) loadInBackground($, () => loadAgent($, S.agentView.agent.id));
  else if (S.screen === 'settings') loadInBackground($, () => loadSettings($));
}
