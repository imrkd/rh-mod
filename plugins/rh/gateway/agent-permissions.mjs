import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { silenceMs } from './turn-lifecycle.mjs';
import { derivePermissionRule } from './permission-rules.mjs';

export { derivePermissionRule };

// Handoff buffer for callers (such as claude-agent.mjs) that pass the string returned by
// describePermission directly to events.permission on the next line.
const recentRequests = new Map();
function rememberRequest(description, method, params) {
  if (recentRequests.size >= 64) recentRequests.delete(recentRequests.keys().next().value);
  recentRequests.set(description, { method, params });
}

export function permissionWaitMs(events, end) {
  const open = new Set();
  let since = 0,
    waited = 0;
  for (const e of events) {
    if (e.kind === 'permission-requested') {
      if (!open.size) since = e.at;
      open.add(e.event_key);
    } else if (open.delete(e.event_key) && !open.size) {
      waited += Math.max(0, e.at - since);
    }
  }
  return waited + (open.size ? Math.max(0, end - since) : 0);
}

// Only store the action the person is deciding. Never persist whole protocol requests or credentials.
export function describePermission(method, params = {}) {
  const call = params.toolCall || {};
  const raw = call.rawInput || {};
  const operation = {
    read: 'Read',
    edit: 'Edit',
    delete: 'Delete',
    move: 'Move',
    execute: 'Run',
    fetch: 'Fetch',
  }[call.kind];
  let title = call.title || params.reason || method;
  if (operation && !title.toLowerCase().startsWith(operation.toLowerCase()))
    title = operation + ' · ' + title;
  const command = params.command || raw.command || raw.CommandLine;
  const fields = [
    title,
    ...(call.locations || []).map((l) => l.path),
    ...(Array.isArray(params.paths) ? params.paths : []),
    raw.Path,
    raw.path,
    raw.file_path,
    raw.notebook_path,
    raw.url,
    raw.pattern,
    params.grantRoot,
    params.cwd,
    Array.isArray(command) ? JSON.stringify(command) : command,
  ];
  if (raw.dangerouslyDisableSandbox) fields.push('Run outside sandbox (dangerouslyDisableSandbox).');
  if (params.additionalPermissions) fields.push(JSON.stringify(params.additionalPermissions));
  if (params.networkApprovalContext) fields.push(JSON.stringify(params.networkApprovalContext));
  if (params.permissions) fields.push(JSON.stringify(params.permissions));
  if (method === 'item/permissions/requestApproval')
    fields.push('Codex keeps these permissions until this turn ends.');
  const text = [...new Set(fields.filter((v) => typeof v === 'string' && v.trim()))]
    .map((v) => v.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' '))
    .join('\n') || 'Unspecified harness action';

  rememberRequest(text, method, params);
  return text;
}

export function resolvePermissionSpec(spec, context = {}) {
  if (spec && typeof spec === 'object') {
    const description = String(spec.description || '');
    const rule = Object.hasOwn(spec, 'rule')
      ? (typeof spec.rule === 'string' && spec.rule.trim() ? spec.rule.trim() : null)
      : derivePermissionRule(spec.method, spec.params, context);
    return { description, rule };
  }
  const description = String(spec || '');
  const remembered = recentRequests.get(description);
  const rule = remembered ? derivePermissionRule(remembered.method, remembered.params, context) : null;
  return { description, rule };
}

// A standing answer belongs to the actual launch profile. Never put credentials or config
// contents in the database or expose them to the chat.
export function permissionTarget(project, route, profileDir, env = process.env) {
  const home = env.HOME || homedir();
  let label, identity;
  switch (route.adapter) {
    case 'Claude':
      label = route.account;
      identity = [profileDir, route.profileId, route.accountIdentity];
      if (!profileDir || !route.accountIdentity) throw Error('Verify the Claude account before answering its request.');
      break;
    case 'Codex':
      label = env.CODEX_HOME || 'Default Codex profile';
      identity = [resolve(project, env.CODEX_HOME || resolve(home, '.codex'))];
      break;
    case 'OpenCode':
      label = env.OPENCODE_CONFIG || env.OPENCODE_CONFIG_DIR || 'Default OpenCode profile';
      identity = [home, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.OPENCODE_CONFIG,
        env.OPENCODE_CONFIG_DIR, env.OPENCODE_CONFIG_CONTENT, env.OPENCODE_PERMISSION, env.OPENCODE_DISABLE_PROJECT_CONFIG];
      break;
    case 'agy':
      label = env.ANTIGRAVITY_APP_DATA_DIR || env.ANTIGRAVITY_GEMINI_DIR || env.GEMINI_HOME || 'Default Antigravity profile';
      identity = [home, env.ANTIGRAVITY_APP_DATA_DIR, env.ANTIGRAVITY_CONFIG_REL_DIR,
        env.ANTIGRAVITY_GEMINI_DIR, env.ANTIGRAVITY_EXECUTABLE_DATA_DIR,
        env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR, env.ANTIGRAVITY_PROJECT_ID, env.GEMINI_HOME];
      break;
    default:
      label = route.harness;
      identity = [home, route.adapter];
  }
  const profile = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return {project, adapter:route.adapter, profile, label};
}

const automaticAnswer = `UPDATE agent_permissions SET decision='auto'
  WHERE id=? AND decision IS NULL AND EXISTS (
    SELECT 1 FROM agent_permission_targets x JOIN turns t ON t.id=x.turn
    WHERE x.turn=agent_permissions.turn AND t.state='running' AND (
      x.assignment=1 OR (
        agent_permissions.rule IS NOT NULL AND EXISTS (
          SELECT 1 FROM agent_project_approvals a
          WHERE a.project=x.project AND a.adapter=x.adapter AND a.profile=x.profile AND a.rule=agent_permissions.rule
        )
      )
    )
  )`;

// Antigravity's native hook runs for every tool, including tools that need no approval.
// Consult existing grants without creating a permission request for those calls.
export function hasAgentApproval(db, target, turn, rule = null) {
  const {project, adapter, profile} = target;
  const scopedRule = typeof rule === 'string' && rule.trim() ? rule.trim() : null;
  return Boolean(db.prepare(`SELECT 1 FROM turns t WHERE t.id=? AND t.state='running'
    AND (EXISTS (SELECT 1 FROM agent_permission_targets x WHERE x.turn=t.id
      AND x.project=? AND x.adapter=? AND x.profile=? AND x.assignment=1)
    OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM agent_project_approvals a
      WHERE a.project=? AND a.adapter=? AND a.profile=? AND a.rule=?)))`)
    .get(turn, project, adapter, profile, scopedRule, project, adapter, profile, scopedRule));
}

export async function awaitPermission(db, target, turn, spec, signal, record, context) {
  signal.throwIfAborted();
  const { description, rule } = resolvePermissionSpec(spec, {
    projectRoot: context?.projectRoot || target.project,
    cwd: context?.cwd || target.project,
  });
  const bytes = Buffer.byteLength(description);
  if (bytes > 64000) throw Error('The agent’s permission description was too large to show (' +
    bytes.toLocaleString('en-US') + ' bytes). The action was not approved.');
  const {project, adapter, profile, label} = target;
  const id = randomUUID();
  const auto = db.prepare(automaticAnswer);
  const read = db.prepare('SELECT decision FROM agent_permissions WHERE id=?');
  db.exec('BEGIN IMMEDIATE');
  let automatic;
  try {
    db.prepare('INSERT OR IGNORE INTO agent_permission_targets(turn,project,adapter,profile,label) VALUES(?,?,?,?,?)')
      .run(turn, project, adapter, profile, label);
    const inserted = db.prepare(`INSERT INTO agent_permissions(id,turn,description,rule)
      SELECT ?,t.id,?,? FROM turns t JOIN agent_permission_targets x ON x.turn=t.id
      WHERE t.id=? AND t.state='running' AND x.project=? AND x.adapter=? AND x.profile=?`)
      .run(id, description, rule, turn, project, adapter, profile);
    if (!inserted.changes) throw Error('This agent assignment or profile has changed.');
    automatic = Boolean(auto.run(id).changes);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  try {
    if (!automatic) record('permission-requested', id, description);
    for (;;) {
      signal.throwIfAborted();
      const decision = read.get(id)?.decision;
      if (decision === 'closed' || decision === undefined) throw Error('This permission request has closed.');
      if (decision) {
        const event = {auto:'auto-allowed',allow:'allowed',deny:'denied'}[decision];
        if (!event) throw Error('Unrecognized agent permission decision.');
        record('permission-' + event, id, description);
        return decision !== 'deny';
      }
      await delay(200, undefined, {signal});
      signal.throwIfAborted();
      auto.run(id);
    }
  } finally {
    const closed = db.prepare("UPDATE agent_permissions SET decision='closed' WHERE id=? AND decision IS NULL").run(id);
    if (closed.changes) record('permission-closed', id, description);
  }
}

const pendingSQL = `SELECT p.id,p.turn,p.description,p.rule,j.id AS agentId,r.op AS requestId,x.adapter,x.project,x.profile,x.label,
    json_extract(j.route,'$.harness') AS agent
    FROM agent_permissions p JOIN agent_permission_targets x ON x.turn=p.turn
    JOIN turns t ON t.id=p.turn JOIN receipts r ON r.batch=t.batch
    JOIN agents j ON j.id=t.agent LEFT JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
    WHERE (j.root=? OR (?<>'' AND instr(j.root,?)=1)) AND r.root=j.root AND coalesce(o.session,'')=? AND p.decision IS NULL
    AND t.state='running' AND t.heartbeat>?`;

export function pendingPermissions(db, root, session, turn) {
  const args = [root, session || '', projectPrefix(root), session || '', Date.now() - silenceMs];
  return turn === undefined
    ? db.prepare(pendingSQL + ' ORDER BY p.rowid').all(...args)
    : db.prepare(pendingSQL + ' AND p.turn=? ORDER BY p.rowid').all(...args, turn);
}

// An originating chat can also manage a project's children that it explicitly selected.
const visibleProjects = '(project=? OR instr(project,?)=1)';
const projectPrefix = root => root.endsWith(sep) ? root : root + sep;
export function permissionSettings(db, root, session) {
  return {
    project: root,
    pending: pendingPermissions(db, root, session),
    grants: db.prepare('SELECT id,project,adapter,label,rule FROM agent_project_approvals WHERE ' +
      visibleProjects + ' ORDER BY project,adapter,label,rule').all(root, projectPrefix(root)),
  };
}

export function revokeApproval(db, root, id) {
  if (!id || typeof id !== 'string') throw Error('Select a standing approval to revoke.');
  return db.prepare('DELETE FROM agent_project_approvals WHERE id=? AND ' + visibleProjects)
    .run(id, root, projectPrefix(root)).changes > 0;
}

export function decidePermission(db, root, { id, requestId, decision, session = '' }) {
  if (!['allow', 'deny', 'allow-assignment', 'approve-all'].includes(decision))
    throw Error('Unknown permission choice.');
  db.exec('BEGIN IMMEDIATE');
  try {
    const p = db.prepare(pendingSQL + ' AND p.id=? AND r.op=?')
      .get(root, session, projectPrefix(root), session, Date.now() - silenceMs, id, requestId);
    if (p) {
      if (decision === 'approve-all') {
        if (!p.rule) throw Error('A standing approval cannot be saved for this request.');
        db.prepare(`INSERT INTO agent_project_approvals(id,project,adapter,profile,label,rule)
          VALUES(?,?,?,?,?,?) ON CONFLICT(project,adapter,profile,rule) DO UPDATE SET label=excluded.label`)
          .run(randomUUID(), p.project, p.adapter, p.profile, p.label, p.rule);
      }
      if (decision === 'allow-assignment')
        db.prepare('UPDATE agent_permission_targets SET assignment=1 WHERE turn=?').run(p.turn);
      db.prepare('UPDATE agent_permissions SET decision=? WHERE id=?')
        .run(decision === 'deny' ? 'deny' : 'allow', id);
    }
    db.exec('COMMIT');
    return {applied:Boolean(p)};
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
