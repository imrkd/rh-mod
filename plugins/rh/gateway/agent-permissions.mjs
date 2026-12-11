import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { maskSecrets } from '../activity-labels.js';
import { silenceMs } from './turn-lifecycle.mjs';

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

const SHORT_RULE_LIMIT = 120;
const RAW_INPUT_LIMIT = 8000;
const CONTROL_CHARS = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;
const cleanLine = (value) => String(value ?? '').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();

function fitRule(text) {
  const cleaned = cleanLine(text);
  return cleaned && cleaned.length <= SHORT_RULE_LIMIT ? cleaned : '';
}

function formatCommandPrefix(parts) {
  if (!Array.isArray(parts) || !parts.length || !parts.every((part) => typeof part === 'string')) return '';
  return cleanLine(parts.map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(' '));
}

function finalizeNativeChoices(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    if (!entry?.label || seen.has(entry.label)) continue;
    seen.add(entry.label);
    out.push({ id: 'native:' + out.length, ...entry });
  }
  return out;
}

export function publicPermissionChoices(choices = []) {
  return choices.map(({ id, label, replacesAssignment, shortRule, denies }) => ({
    id,
    label,
    ...(replacesAssignment ? { replacesAssignment: true } : {}),
    ...(shortRule ? { shortRule: true } : {}),
    ...(denies ? { denies: true } : {}),
  }));
}

export function resolvePermissionResult(result) {
  if (typeof result === 'object' && result !== null)
    return { allowed: Boolean(result.allowed), choice: typeof result.choice === 'string' ? result.choice : null };
  return { allowed: Boolean(result), choice: null };
}

export function codexCommandChoices(params = {}) {
  const available = Array.isArray(params.availableDecisions) ? params.availableDecisions : [];
  const rules = [];
  let hasSession = false;
  const addExecAmendment = (amendment) => {
    const shown = fitRule(formatCommandPrefix(amendment));
    if (!shown) return;
    rules.push({
      label: 'Codex: always allow commands starting with `' + shown + '`',
      shortRule: true,
      reply: { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } } },
    });
  };
  const addNetworkAmendment = (amendment) => {
    if (!amendment || typeof amendment.host !== 'string' || !['allow', 'deny'].includes(amendment.action)) return;
    const shown = fitRule(amendment.host);
    if (!shown) return;
    const denies = amendment.action === 'deny';
    rules.push({
      label: 'Codex: always ' + (denies ? 'deny' : 'allow') + ' host `' + shown + '`',
      shortRule: true,
      ...(denies ? { denies: true } : {}),
      reply: { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: amendment } } },
    });
  };
  if (available.length) {
    for (const item of available) {
      if (item === 'acceptForSession') hasSession = true;
      else if (item && typeof item === 'object') {
        if (item.acceptWithExecpolicyAmendment?.execpolicy_amendment)
          addExecAmendment(item.acceptWithExecpolicyAmendment.execpolicy_amendment);
        if (item.applyNetworkPolicyAmendment?.network_policy_amendment)
          addNetworkAmendment(item.applyNetworkPolicyAmendment.network_policy_amendment);
      }
    }
  } else {
    if (params.proposedExecpolicyAmendment) addExecAmendment(params.proposedExecpolicyAmendment);
    if (Array.isArray(params.proposedNetworkPolicyAmendments))
      for (const amendment of params.proposedNetworkPolicyAmendments) addNetworkAmendment(amendment);
  }
  const entries = [
    ...rules,
    ...(hasSession ? [{ label: 'Allow for this Codex session', replacesAssignment: true, reply: { decision: 'acceptForSession' } }] : []),
  ];
  const denyDecision = available.length && !available.includes('decline') && available.includes('cancel')
    ? 'cancel' : 'decline';
  return { choices: finalizeNativeChoices(entries), denyDecision };
}

export function codexFileChangeChoices() {
  return finalizeNativeChoices([
    { label: 'Allow for this Codex session', replacesAssignment: true, reply: { decision: 'acceptForSession' } },
  ]);
}

export function codexPermissionsChoices(params = {}, strictAutoReview = false) {
  return finalizeNativeChoices([
    {
      label: 'Allow for this Codex session',
      replacesAssignment: true,
      reply: {
        permissions: params.permissions,
        scope: 'session',
        ...(strictAutoReview ? { strictAutoReview: true } : {}),
      },
    },
  ]);
}

export function acpPermissionChoices(options = [], adapter = '') {
  const always = Array.isArray(options)
    ? options.find((o) => o?.kind === 'allow_always' && typeof o.optionId === 'string' && o.optionId)
    : null;
  if (!always) return [];
  const label = adapter === 'OpenCode' ? 'OpenCode: always allow this' : 'Always allow in ' + (adapter || 'harness');
  return finalizeNativeChoices([
    { label, reply: { outcome: { outcome: 'selected', optionId: always.optionId } } },
  ]);
}

function claudeDestination(destination) {
  switch (destination) {
    case 'session': return 'for this Claude session';
    case 'localSettings': return 'in local Claude settings';
    case 'projectSettings': return 'in project Claude settings';
    case 'userSettings': return 'in user Claude settings';
    default: return 'in Claude';
  }
}

function formatClaudeSuggestion(suggestion) {
  if (!suggestion || typeof suggestion !== 'object' || typeof suggestion.type !== 'string') return null;
  const dest = claudeDestination(suggestion.destination);
  if (['addRules', 'replaceRules', 'removeRules'].includes(suggestion.type)) {
    const rules = Array.isArray(suggestion.rules) ? suggestion.rules : [];
    const formatted = rules
      .filter((r) => r && typeof r.toolName === 'string' && r.toolName.trim())
      .map((r) => (typeof r.ruleContent === 'string' && r.ruleContent.trim()
        ? r.toolName.trim() + '(' + r.ruleContent.trim() + ')'
        : r.toolName.trim()));
    if (!formatted.length || formatted.length !== rules.length) return null;
    const shown = fitRule(formatted.join(', '));
    if (!shown) return null;
    const verb = suggestion.type === 'removeRules'
      ? 'remove rule'
      : suggestion.behavior === 'deny' ? 'deny' : suggestion.behavior === 'ask' ? 'ask for' : 'allow';
    const hasScopedContent = suggestion.type === 'addRules' &&
      rules.every((r) => typeof r.ruleContent === 'string' && r.ruleContent.trim());
    return {
      label: 'Claude: ' + verb + ' `' + shown + '` ' + dest,
      shortRule: Boolean(hasScopedContent),
    };
  }
  if (suggestion.type === 'setMode' && typeof suggestion.mode === 'string' && suggestion.mode.trim()) {
    const modePhrase = {
      acceptEdits: 'allow edits',
      auto: 'use auto mode',
      plan: 'switch to plan mode',
      default: 'use default mode',
      dontAsk: 'use dontAsk mode',
      bypassPermissions: 'bypass permissions',
    }[suggestion.mode] || ('set mode `' + cleanLine(suggestion.mode) + '`');
    return { label: 'Claude: ' + modePhrase + ' ' + dest, shortRule: false };
  }
  if (['addDirectories', 'removeDirectories'].includes(suggestion.type)) {
    const rawDirs = Array.isArray(suggestion.directories) ? suggestion.directories : [];
    const dirs = rawDirs.filter((d) => typeof d === 'string' && d.trim());
    if (!dirs.length || dirs.length !== rawDirs.length) return null;
    const shown = fitRule(dirs.join(', '));
    if (!shown) return null;
    const noun = dirs.length === 1 ? 'directory' : 'directories';
    const verb = suggestion.type === 'removeDirectories' ? 'remove ' + noun : 'allow ' + noun;
    return {
      label: 'Claude: ' + verb + ' `' + shown + '` ' + dest,
      shortRule: suggestion.type === 'addDirectories',
    };
  }
  return null;
}

export function claudePermissionChoices(suggestions, input) {
  if (!Array.isArray(suggestions) || !suggestions.length) return [];
  const entries = [];
  for (const suggestion of suggestions) {
    const described = formatClaudeSuggestion(suggestion);
    if (!described) continue;
    entries.push({
      ...described,
      reply: { behavior: 'allow', updatedInput: input || {}, updatedPermissions: [suggestion] },
    });
  }
  return finalizeNativeChoices(entries);
}

function formatFileChanges(changes) {
  if (!Array.isArray(changes)) return [];
  const lines = [];
  for (const change of changes) {
    const path = typeof change?.path === 'string' ? change.path.trim() : '';
    if (!path) continue;
    const kind = typeof change.kind === 'string' ? change.kind.trim()
      : typeof change.kind?.type === 'string' ? change.kind.type.trim() : '';
    const movePath = typeof change.kind?.move_path === 'string' ? change.kind.move_path.trim() : '';
    const target = kind === 'update' && movePath ? path + ' -> ' + movePath : path;
    lines.push(kind ? kind + ' ' + target : target);
  }
  return lines;
}

function summarizeRawInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '';
  let json;
  try {
    json = JSON.stringify(raw);
  } catch {
    return '';
  }
  if (!json || json === '{}') return '';
  if (json.length <= RAW_INPUT_LIMIT) return json;
  const head = Math.floor(RAW_INPUT_LIMIT * 3 / 4);
  const tail = RAW_INPUT_LIMIT - head;
  return json.slice(0, head) + '…' + json.slice(-tail);
}

// Only store the action the person is deciding. Never persist whole protocol requests or credentials.
export function describePermission(method, params, context = {}) {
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
  const fileChanges = formatFileChanges(context.fileChanges);
  let title = call.title || params.reason ||
    (method === 'item/fileChange/requestApproval' && fileChanges.length ? 'File changes' : method);
  if (operation && !title.toLowerCase().startsWith(operation.toLowerCase()))
    title = operation + ' · ' + title;
  const knownRaw = [
    raw.Path,
    raw.path,
    raw.file_path,
    raw.url,
    raw.pattern,
    raw.command,
    raw.CommandLine,
  ].map((v) => (Array.isArray(v) ? (v.length ? JSON.stringify(v) : '') : v))
    .filter((v) => typeof v === 'string' && v.trim());
  const rawSummary = knownRaw.length ? '' : summarizeRawInput(raw);
  const command = params.command || raw.command || raw.CommandLine;
  const fields = [
    title,
    ...fileChanges,
    ...(call.locations || []).map((l) => l.path),
    raw.Path,
    raw.path,
    raw.file_path,
    raw.url,
    raw.pattern,
    rawSummary,
    params.grantRoot,
    params.cwd,
    Array.isArray(command) ? JSON.stringify(command) : command,
  ];
  if (params.additionalPermissions) fields.push(JSON.stringify(params.additionalPermissions));
  if (params.networkApprovalContext) fields.push(JSON.stringify(params.networkApprovalContext));
  if (params.permissions) fields.push(JSON.stringify(params.permissions));
  if (context.autoReview) {
    const { status, riskLevel, rationale } = context.autoReview;
    const summary = [status, riskLevel ? riskLevel + ' risk' : ''].filter(Boolean).join(', ');
    const note = ['Codex auto-review' + (summary ? ' (' + summary + ')' : ''), rationale].filter(Boolean).join(': ');
    if (note) fields.push(note);
  }
  if (method === 'item/permissions/requestApproval' && context.strictAutoReview)
    fields.push('Codex strict auto-review is active for subsequent commands in this turn.');
  const agyReview = params._meta?.antigravity?.autoReview;
  if (typeof agyReview === 'string' && agyReview.trim()) fields.push(agyReview);
  else if (agyReview && typeof agyReview === 'object') {
    const detail = agyReview.reason || agyReview.rationale || agyReview.message;
    if (typeof detail === 'string' && detail.trim()) fields.push(detail);
  }
  if (typeof context.decisionReason === 'string' && context.decisionReason.trim())
    fields.push(context.decisionReason);
  const text = [...new Set(fields.filter((v) => typeof v === 'string' && v.trim()))]
    .map((v) => v.replace(CONTROL_CHARS, ' '))
    .join('\n');

  return text || 'Unspecified harness action';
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

const automaticAnswer = `UPDATE agent_permissions SET decision='auto', description=?, choices=NULL
  WHERE id=? AND decision IS NULL AND EXISTS (
    SELECT 1 FROM agent_permission_targets x JOIN turns t ON t.id=x.turn
    WHERE x.turn=agent_permissions.turn AND t.state='running' AND (x.assignment=1 OR EXISTS (SELECT 1 FROM agent_project_approvals a
      WHERE a.project=x.project AND a.adapter=x.adapter AND a.profile=x.profile)))`;

// Antigravity's native hook runs for every tool, including tools that need no approval.
// Consult existing grants without creating a permission request for those calls.
export function hasAgentApproval(db, target, turn) {
  const {project, adapter, profile} = target;
  return Boolean(db.prepare(`SELECT 1 FROM turns t WHERE t.id=? AND t.state='running'
    AND (EXISTS (SELECT 1 FROM agent_permission_targets x WHERE x.turn=t.id
      AND x.project=? AND x.adapter=? AND x.profile=? AND x.assignment=1)
    OR EXISTS (SELECT 1 FROM agent_project_approvals a WHERE a.project=? AND a.adapter=? AND a.profile=?))`)
    .get(turn, project, adapter, profile, project, adapter, profile));
}

export async function awaitPermission(db, target, turn, description, signal, record, nativeChoices = []) {
  signal.throwIfAborted();
  const bytes = Buffer.byteLength(description);
  if (bytes > 64000) throw Error('The agent’s permission description was too large to show (' +
    bytes.toLocaleString('en-US') + ' bytes). The action was not approved.');
  const {project, adapter, profile, label} = target;
  const id = randomUUID();
  const safeDescription = maskSecrets(description);
  const choices = Array.isArray(nativeChoices) && nativeChoices.length ? publicPermissionChoices(nativeChoices) : [];
  const choicesById = new Map(choices.map((choice) => [choice.id, choice]));
  const auto = db.prepare(automaticAnswer);
  const read = db.prepare('SELECT decision FROM agent_permissions WHERE id=?');
  db.exec('BEGIN IMMEDIATE');
  let automatic;
  try {
    db.prepare('INSERT OR IGNORE INTO agent_permission_targets(turn,project,adapter,profile,label) VALUES(?,?,?,?,?)')
      .run(turn, project, adapter, profile, label);
    const inserted = db.prepare(`INSERT INTO agent_permissions(id,turn,description,choices)
      SELECT ?,t.id,?,? FROM turns t JOIN agent_permission_targets x ON x.turn=t.id
      WHERE t.id=? AND t.state='running' AND x.project=? AND x.adapter=? AND x.profile=?`)
      .run(id, description, choices.length ? JSON.stringify(choices) : null, turn, project, adapter, profile);
    if (!inserted.changes) throw Error('This agent assignment or profile has changed.');
    automatic = Boolean(auto.run(safeDescription, id).changes);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  try {
    if (!automatic) record('permission-requested', id, safeDescription);
    for (;;) {
      signal.throwIfAborted();
      const decision = read.get(id)?.decision;
      if (decision === 'closed' || decision === undefined) throw Error('This permission request has closed.');
      if (decision) {
        const picked = choicesById.get(decision);
        if (picked) {
          record(picked.denies ? 'permission-denied' : 'permission-allowed', id, safeDescription);
          return { allowed: !picked.denies, choice: picked.id };
        }
        const event = {auto:'auto-allowed',allow:'allowed',deny:'denied'}[decision];
        if (!event) throw Error('Unrecognized agent permission decision.');
        record('permission-' + event, id, safeDescription);
        return { allowed: decision !== 'deny', choice: null };
      }
      await delay(200, undefined, {signal});
      signal.throwIfAborted();
      auto.run(safeDescription, id);
    }
  } finally {
    const closed = db.prepare("UPDATE agent_permissions SET decision='closed', description=?, choices=NULL WHERE id=? AND decision IS NULL")
      .run(safeDescription, id);
    if (closed.changes) record('permission-closed', id, safeDescription);
    else db.prepare('UPDATE agent_permissions SET description=?, choices=NULL WHERE id=? AND decision IS NOT NULL AND (description<>? OR choices IS NOT NULL)')
      .run(safeDescription, id, safeDescription);
  }
}

const pendingSQL = `SELECT p.id,p.turn,p.description,p.choices,j.id AS agentId,r.op AS requestId,x.adapter,x.project,x.profile,x.label,
    json_extract(j.route,'$.harness') AS agent
    FROM agent_permissions p JOIN agent_permission_targets x ON x.turn=p.turn
    JOIN turns t ON t.id=p.turn JOIN receipts r ON r.batch=t.batch
    JOIN agents j ON j.id=t.agent LEFT JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
    WHERE (j.root=? OR (?<>'' AND instr(j.root,?)=1)) AND r.root=j.root AND coalesce(o.session,'')=? AND p.decision IS NULL
    AND t.state='running' AND t.heartbeat>?`;

function parsePendingChoices(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatPendingRow(row) {
  const { choices: rawChoices, ...rest } = row;
  const choices = parsePendingChoices(rawChoices);
  return choices.length ? { ...rest, choices } : rest;
}

export function pendingPermissions(db, root, session, turn) {
  const args = [root, session || '', projectPrefix(root), session || '', Date.now() - silenceMs];
  const rows = turn === undefined
    ? db.prepare(pendingSQL + ' ORDER BY p.rowid').all(...args)
    : db.prepare(pendingSQL + ' AND p.turn=? ORDER BY p.rowid').all(...args, turn);
  return rows.map(formatPendingRow);
}

// An originating chat can also manage a project's children that it explicitly selected.
const visibleProjects = '(project=? OR instr(project,?)=1)';
const projectPrefix = root => root.endsWith(sep) ? root : root + sep;
export function permissionSettings(db, root, session) {
  return {
    project: root,
    pending: pendingPermissions(db, root, session),
    grants: db.prepare('SELECT id,project,adapter,label FROM agent_project_approvals WHERE ' +
      visibleProjects + ' ORDER BY project,adapter,label').all(root, projectPrefix(root)),
  };
}

export function revokeApproval(db, root, id) {
  if (!id || typeof id !== 'string') throw Error('Select a standing approval to revoke.');
  return db.prepare('DELETE FROM agent_project_approvals WHERE id=? AND ' + visibleProjects)
    .run(id, root, projectPrefix(root)).changes > 0;
}

const standardDecisions = new Set(['allow', 'deny', 'allow-assignment', 'approve-all']);

export function decidePermission(db, root, { id, requestId, decision, session = '' }) {
  const standard = standardDecisions.has(decision);
  const native = typeof decision === 'string' && /^native:\d+$/.test(decision);
  if (!standard && !native)
    throw Error('Unknown permission choice.');
  db.exec('BEGIN IMMEDIATE');
  try {
    const p = db.prepare(pendingSQL + ' AND p.id=? AND r.op=?')
      .get(root, session, projectPrefix(root), session, Date.now() - silenceMs, id, requestId);
    if (p) {
      const safeDescription = maskSecrets(p.description);
      if (native) {
        const offered = parsePendingChoices(p.choices);
        if (!offered.some((choice) => choice.id === decision))
          throw Error('Unknown permission choice.');
        db.prepare('UPDATE agent_permissions SET decision=?, description=?, choices=NULL WHERE id=?').run(decision, safeDescription, id);
      } else {
        if (decision === 'approve-all')
          db.prepare('INSERT INTO agent_project_approvals VALUES(?,?,?,?,?) ON CONFLICT(project,adapter,profile) DO UPDATE SET label=excluded.label')
            .run(randomUUID(),p.project,p.adapter,p.profile,p.label);
        if (decision === 'allow-assignment')
          db.prepare('UPDATE agent_permission_targets SET assignment=1 WHERE turn=?').run(p.turn);
        db.prepare('UPDATE agent_permissions SET decision=?, description=?, choices=NULL WHERE id=?')
          .run(decision === 'deny' ? 'deny' : 'allow', safeDescription, id);
      }
    }
    db.exec('COMMIT');
    return {applied:Boolean(p)};
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
