import { canonicalHarnessName, harnessDisplayName } from '../models.js';
import { gateway } from './gateway.js';

const ACTION_LIMIT = 6000;

export function permissionChoices(permission) {
  const native = Array.isArray(permission?.choices)
    ? permission.choices.filter((c) => typeof c?.id === 'string' && typeof c?.label === 'string')
    : [];
  if (isActionHidden(permission?.description)) {
    const safeNative = native.filter((c) => c.shortRule);
    return [
      { label: 'Deny', decision: 'deny' },
      { label: 'Allow once', decision: 'allow' },
      ...safeNative.map((c) => ({ label: c.label, decision: c.id })),
    ];
  }
  const hasSessionReplacement = native.some((c) => c.replacesAssignment);
  return [
    { label: 'Allow once', decision: 'allow' },
    ...native.map((c) => ({ label: c.label, decision: c.id })),
    ...(hasSessionReplacement ? [] : [{ label: 'Allow for this assignment', decision: 'allow-assignment' }]),
    { label: 'Always allow for this project', decision: 'approve-all' },
    { label: 'Deny', decision: 'deny' },
  ];
}

const automaticDialogs = new Map();
const activeDialogs = new Set();
const activeMenus = new Set();
export const permissionDialogOpen = () => activeDialogs.size > 0 || activeMenus.size > 0;
export function resetPermissionDialogs() {
  automaticDialogs.clear();
  activeDialogs.clear();
  activeMenus.clear();
}
export function askPermission($, session, requestId, permission, { automatic = false } = {}) {
  if (automatic && automaticDialogs.has(permission.id)) return automaticDialogs.get(permission.id);
  const token = {};
  activeDialogs.add(token);
  const answer = requestChoice($, session, requestId, permission).finally(() => {
    activeDialogs.delete(token);
    if (automatic && automaticDialogs.get(permission.id) === answer) automaticDialogs.delete(permission.id);
  });
  if (automatic) automaticDialogs.set(permission.id, answer);
  return answer;
}

function destination(permission) {
  return [...new Set([harnessDisplayName(permission.adapter),permission.label].filter(Boolean))].join(' · ');
}

function agentName(permission) {
  return [...new Set([permission.agent, permission.adapter].map(harnessDisplayName).filter(Boolean))].join(' · ');
}

// A dialog cannot hold an action of any length. Show its start and its end, and say what is left out,
// so the person knows they are deciding on a part and can deny it to have the agent split it.
export function shownAction(description, limit = ACTION_LIMIT) {
  const text = String(description || '');
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 3 / 4), tail = limit - head;
  return text.slice(0, head) + '\n… ' + (text.length - limit).toLocaleString('en-US') +
    ' characters not shown …\n' + text.slice(-tail);
}

const isActionHidden = (description, limit = ACTION_LIMIT) => String(description || '').length > limit;

async function askChoice($, title, options) {
  try {
    return await $.ui.ask(title, options);
  } catch {
    // Dismissing Claude's dialog leaves the request or approval in place.
  }
}

export function permissionHandle(permission) {
  const id = String(permission?.id || '');
  return id.length <= 12 ? id : id.slice(0, 8);
}

export function permissionPrompt(permission) {
  const who = agentName(permission) || 'Agent';
  const hidden = isActionHidden(permission.description);
  const action = shownAction(permission.description);
  const where = permission.project ? ' in `' + permission.project + '`' : '';
  const hasShortRule = hidden && Array.isArray(permission?.choices) && permission.choices.some((c) => c?.shortRule);
  const notice = hidden
    ? '\nPart of this action is hidden because it exceeds ' + ACTION_LIMIT.toLocaleString('en-US') +
      ' characters. ' + (hasShortRule
        ? 'Broad standing approvals are not offered while part of the action is hidden.'
        : 'Standing approvals are not offered while part of the action is hidden.')
    : '';
  return who + ' wants to run `' + action + '`' + where + notice;
}

async function chooseDecision($, session, prompt, items) {
  if (items.length <= 4) {
    const answer = await askChoice($, prompt, { header: 'Permission', options: items.map((c) => c.label) });
    if ((await $.session.id()) !== session) return { status: 'chat_changed' };
    return { status: 'picked', item: items.find((c) => c.label === answer) };
  }
  // Claude's native question dialog accepts at most four choices. Keep the one-time
  // and deny choices on the first page alongside the top native option.
  const truncated = items[0].decision === 'deny';
  const firstPage = truncated
    ? [items[0], items[1], items[2], { label: 'More choices', more: true }]
    : [items[0], items[1], { label: 'More choices', more: true }, items.at(-1)];
  const overflow = truncated ? items.slice(3) : items.slice(2, -1);
  let page = 0;
  for (;;) {
    let shown;
    if (page === 0) {
      shown = firstPage;
    } else {
      const start = (page - 1) * 2;
      const more = overflow.length - start > 3;
      const slice = overflow.slice(start, start + (more ? 2 : 3));
      shown = [...slice, ...(more ? [{ label: 'More choices', more: true }] : []), { label: 'Back', back: true }];
    }
    const answer = await askChoice($, prompt, { header: 'Permission', options: shown.map((c) => c.label) });
    if ((await $.session.id()) !== session) return { status: 'chat_changed' };
    const picked = shown.find((c) => c.label === answer);
    if (!picked) return { status: 'picked', item: undefined };
    if (picked.more) { page++; continue; }
    if (picked.back) { page--; continue; }
    return { status: 'picked', item: picked };
  }
}

async function requestChoice($, session, requestId, permission) {
  const items = permissionChoices(permission);
  const outcome = await chooseDecision($, session, permissionPrompt(permission), items);
  if (outcome.status === 'chat_changed') return { status: 'chat_changed' };
  const picked = outcome.item;
  if (!picked) {
    $.ui.toast('No choice recorded. Ask Claude to show waiting requests.');
    return { status: 'unanswered' };
  }
  const result = await gateway($, 'permission-answer', { session, id: permission.id, requestId, decision: picked.decision });
  if (!result.applied) {
    $.ui.toast('This agent request has already closed.');
    return { status: 'closed' };
  }
  return { status: 'applied', choice: picked.label };
}

async function chooseEntry($, session, entries) {
  if (entries.length === 1) return entries[0];
  // Claude's native question dialog accepts up to four choices.
  for (let start = 0; start < entries.length; start += 3) {
    const more = entries.length - start > 4;
    const page = entries.slice(start, start + (more ? 3 : 4));
    const options = page.map(entry => entry.label);
    if (more) options.push('More permissions');
    const answer = await askChoice($, 'Which agent permission do you want to review?', options);
    if (await $.session.id() !== session) return;
    if (!more || answer !== 'More permissions') return page.find(entry => entry.label === answer);
  }
}

function requestEntry(request, i) {
  return {request, label:['Request ' + (i + 1), agentName(request), request.agentId.slice(0, 8),
    request.description.replace(/\s+/g, ' ').slice(0, 120)].join(' · ')};
}

export async function reviewAgentPermission($, onPending, agentId) {
  const token = {};
  activeMenus.add(token);
  try {
    const session = await $.session.id();
    if (!session) return {status:'no_owning_chat'};
    const {pending} = await gateway($, 'permissions', {session});
    if (await $.session.id() !== session) return {status:'chat_changed'};
    const matches = agentId ? pending.filter(p => {
      const id = p.agentId;
      return id === agentId || (agentId.length >= 8 && id.startsWith(agentId));
    }) : pending;
    if (!matches.length) return {status:'no_pending_request'};
    const entry = await chooseEntry($, session, matches.map(requestEntry));
    if (await $.session.id() !== session) return {status:'chat_changed'};
    if (!entry) return {status:'unanswered'};
    const p = entry.request;
    onPending(session, p.requestId, p.id);
    const id = p.agentId;
    return {agent_id:id, ...await askPermission($, session, p.requestId, p)};
  } finally {
    activeMenus.delete(token);
  }
}

export async function askAgentQuestion($, agent, title) {
  const q = agent?.question;
  const item = q?.questions?.length === 1 ? q.questions[0] : null;
  const rawOptions = item?.options || [];
  const labels = rawOptions.map(o => o?.label).filter(Boolean);
  if (!item || item.multiSelect || rawOptions.length > 4 || labels.length < 2 || labels.length > 4)
    return { status: 'no_choices' };
  const session = await $.session.id();
  if (!session) return { status: 'no_owning_chat' };
  const who = [harnessDisplayName(agent.harness || agent.adapter || 'Agent'), title].filter(Boolean).join(' · ');
  const answer = await askChoice($, who + ' — ' + item.question, {
    header: (item.header || 'Question').slice(0, 12),
    options: labels,
  });
  if ((await $.session.id()) !== session) return { status: 'chat_changed' };
  if (!answer || !answer.trim()) return { status: 'unanswered' };
  try {
    await gateway($, 'answer-agent', { session, question: q.id, answers: [{ id: item.id, answer: answer.trim() }] });
  } catch (error) {
    if (/no longer waiting for an answer|already has an answer|question closed/i.test(String(error?.message || error)))
      return { status: 'closed' };
    throw error;
  }
  return { status: 'answered', answer: answer.trim() };
}

const directDecisions = new Map([
  ['allow-once', { decision: 'allow', label: 'Allow once' }],
  ['deny', { decision: 'deny', label: 'Deny' }],
]);

export async function decidePermissionById($, token, verb) {
  const choice = directDecisions.get(String(verb || '').toLowerCase());
  if (!choice) return 'Use /rh permissions <request-id> allow-once|deny.';
  const session = await $.session.id();
  const { pending = [] } = await gateway($, 'permissions', { session });
  const needle = String(token || '').trim().toLowerCase();
  const exact = pending.filter(p => p.id.toLowerCase() === needle || String(p.requestId || '').toLowerCase() === needle);
  const matches = exact.length ? exact
    : needle.length >= 4 ? pending.filter(p => p.id.toLowerCase().startsWith(needle)) : [];
  if (!matches.length) return 'No pending permission matching ' + token + '. Run /rh permissions to see open requests.';
  if (matches.length > 1) return 'More than one pending permission matches ' + token + '. Use a longer request ID.';
  const p = matches[0];
  const result = await gateway($, 'permission-answer', { session, id: p.id, requestId: p.requestId, decision: choice.decision });
  if (!result.applied) return 'This agent request has already closed.';
  return choice.label + ' · ' + agentName(p) + ' (' + p.agentId.slice(0, 8) + ').';
}

export async function managePermissions($, onPending, selected) {
  const token = {};
  activeMenus.add(token);
  try {
    const session = await $.session.id();
    const {pending, grants} = await gateway($, 'permissions', {session});
    if (await $.session.id() !== session) return 'Agent permissions';
    const harness = canonicalHarnessName(selected)?.toLowerCase();
    const matches = entry => !harness || entry.adapter.toLowerCase() === harness;
    const entries = [
      ...pending.filter(matches).map(requestEntry),
      ...grants.filter(matches).map((grant, i) => ({
        grant,
        label: 'Approval ' + (i + 1) + ' · ' + destination(grant) + ' · ' + grant.project,
      })),
    ];
    if (!entries.length) return 'No pending requests or standing approvals for ' +
      (selected ? harnessDisplayName(canonicalHarnessName(selected)) + ' in this project.' : 'this project.');
    const entry = await chooseEntry($, session, entries);
    if (await $.session.id() !== session) return 'Agent permissions';
    if (!entry) return 'No choice recorded; pending requests left unchanged.';
    if (entry.request) {
      const p = entry.request;
      onPending(session, p.requestId, p.id);
      const outcome = await askPermission($, session, p.requestId, p);
      if (outcome?.status === 'applied')
        return outcome.choice + ' · ' + agentName(p) + ' (' + p.agentId.slice(0, 8) + ').';
      if (outcome?.status === 'closed') return 'This agent request has already closed.';
      if (outcome?.status === 'unanswered') return 'No choice recorded; request left pending.';
      return 'Agent permissions';
    }
    const grant = entry.grant;
    const answer = await askChoice($, destination(grant) + '\n' + grant.project, ['Revoke standing approval', 'Keep approval']);
    if (await $.session.id() !== session) return 'Agent permissions';
    if (answer !== 'Revoke standing approval')
      return answer === 'Keep approval' ? 'Standing approval kept.' : 'No choice recorded; standing approval kept.';
    await gateway($, 'permissions', {session, revoke:grant.id});
    return 'Standing approval revoked.';
  } finally {
    activeMenus.delete(token);
  }
}
