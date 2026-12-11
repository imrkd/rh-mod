import { gateway, showNodeHelpOnce } from './gateway.js';
import { acceptSessionAllowance, clearSessionAllowance } from './pane-data.js';
import { hasAlternateClaudeAuth } from '../gateway/claude-auth-env.mjs';

let chat;
async function payerOf($) {
  const identity = await $.session.identity();
  if (identity?.kind === 'claude.ai' && identity.accountId) {
    const {kind, accountId, organizationId} = identity;
    return {kind, accountId, organizationId};
  }
  if (!identity?.deny) return;
  const [surfaces, info, helper, pin, env] = await Promise.all([
    $.session.surfaces(), $.session.info(), $.settings.read({key:'apiKeyHelper'}),
    $.settings.read({key:'forceLoginOrgUUID'}), $.settings.read({key:'env'}),
  ]);
  if (!surfaces.includes('terminal') || info?.isHosted !== false || info.isWorkspaceRemote ||
      !info.transcriptPath || helper || pin || hasAlternateClaudeAuth(env)) return;
  if ((await $.session.authorize())?.kind === 'bearer')
    return {kind:'native-profile', transcriptPath:info.transcriptPath};
}

function figures(rateLimits) {
  return (rateLimits || []).filter(r => r.kind === 'five_hour' || r.kind === 'seven_day')
    .map(({kind, percentUsed, resetsAt}) => ({kind, percentUsed, resetsAt})).sort((a,b) => a.kind.localeCompare(b.kind));
}
async function publish($, current, action, identity, limits, observedAt, deadline) {
  const result = await gateway($, 'claude-session-allowance', {
    action, session:current.id, publisher:current.publisher, identity, limits, observedAt,
  }, deadline, current.cwd);
  // After a login switch this chat's binding is refused for good; stop measuring.
  if (result.accountChanged) current.bound = false;
  if (!result.accepted || chat !== current) return false;
  current.snapshot = JSON.stringify(limits);
  acceptSessionAllowance($, current.id, result);
  return true;
}

export function measureAllowance($, e, next) {
  const current = chat;
  if (current && e.changed?.includes('rateLimits')) {
    const limits = figures(e.rateLimits), observedAt = Date.now();
    if (limits.length) current.written = current.written.then(async () => {
      // Measurements may queue during startup but can never open a binding.
      if (chat !== current || !current.bound || JSON.stringify(limits) === current.snapshot) return;
      const [id, identity] = await Promise.all([$.session.id(), payerOf($)]);
      if (identity && id === current.id && chat === current)
        await publish($, current, 'measure', identity, limits, observedAt, Date.now() + 7000);
    }).catch(() => { /* Observation never holds up a session. */ });
  }
  return next(e);
}

export async function endSessionAllowance($) {
  const ended = chat;
  chat = undefined;
  // Revocation does not wait for auth or the pane snapshot from an in-flight write.
  if (ended?.sent)
    await gateway($, 'claude-session-allowance', {
      action:'end', session:ended.id, publisher:ended.publisher,
    }, Date.now() + 750, ended.cwd).catch(() => { /* Session teardown must not fail if revocation times out or the gateway is gone. */ });
}

export function measureAllowanceAtStart($) {
  clearSessionAllowance();
  const current = chat = {publisher:Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)};
  const deadline = Date.now() + 7000;
  current.written = (async () => {
    const observed = $.session.usage().then(usage => ({limits:figures(usage.rateLimits), observedAt:Date.now()}))
      .catch(() => ({limits:[], observedAt:Date.now()}));
    const [id, cwd, identity, {limits, observedAt}] = await Promise.all([
      $.session.id(), $.session.root(), payerOf($), observed,
    ]);
    if (!id || !cwd || !identity || chat !== current || Date.now() >= deadline) return;
    Object.assign(current, {id, cwd, sent:true});
    current.bound = await publish($, current, 'bind', identity, limits, observedAt, deadline);
  })().catch(error => { showNodeHelpOnce($, error); /* A failed startup stays unbound. */ });
}
