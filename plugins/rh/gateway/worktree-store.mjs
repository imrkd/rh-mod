import { descendantPrefix, parseJson } from './database.mjs';

export function getWorktreeWithRoute(db, agentId) {
  return db.prepare('SELECT w.space,j.route,j.root FROM agent_worktrees w JOIN agents j ON j.id=w.agent WHERE w.agent=?')
    .get(agentId);
}

export function getStoredSpace(db, agentId) {
  return parseJson(db.prepare('SELECT space FROM agent_worktrees WHERE agent=?').get(agentId)?.space);
}

export function getPresentSpace(db, agentId) {
  const space = getStoredSpace(db, agentId);
  return space?.removed ? null : space;
}

export function insertWorktree(db, agentId, space) {
  db.prepare('INSERT INTO agent_worktrees(agent,space) VALUES(?,?)').run(agentId, JSON.stringify(space));
}

export function storeSpace(db, agentId, space) {
  db.prepare('UPDATE agent_worktrees SET space=? WHERE agent=?').run(JSON.stringify(space), agentId);
}

export function setWorktreePreparation(db, agentId, preparation) {
  db.prepare("UPDATE agent_worktrees SET space=json_set(space,'$.preparation',json(?)) WHERE agent=?")
    .run(JSON.stringify(preparation), agentId);
}

export function markWorktreeExamined(db, agentId, turnId, { onlyIfUnremovedAndOlder = false } = {}) {
  if (onlyIfUnremovedAndOlder) {
    db.prepare(
      "UPDATE agent_worktrees SET space=json_remove(json_set(space,'$.examined',?),'$.captureFailedTurn','$.captureFailedReason') WHERE agent=? AND json_extract(space,'$.removed') IS NULL AND coalesce(json_extract(space,'$.examined'),0)<?",
    ).run(turnId, agentId, turnId);
    return;
  }
  db.prepare(
    "UPDATE agent_worktrees SET space=json_remove(json_set(space,'$.examined',?),'$.captureFailedTurn','$.captureFailedReason') WHERE agent=?",
  ).run(turnId, agentId);
}

export function markWorktreeCaptureFailed(db, agentId, turnId, reason = '', { onlyIfUnremovedAndOlder = false } = {}) {
  const note = String(reason || 'capture failed').slice(0, 300);
  if (onlyIfUnremovedAndOlder) {
    db.prepare(
      "UPDATE agent_worktrees SET space=json_set(space,'$.examined',?,'$.captureFailedTurn',?,'$.captureFailedReason',?) WHERE agent=? AND json_extract(space,'$.removed') IS NULL AND coalesce(json_extract(space,'$.examined'),0)<?",
    ).run(turnId, turnId, note, agentId, turnId);
    return;
  }
  db.prepare(
    "UPDATE agent_worktrees SET space=json_set(space,'$.examined',?,'$.captureFailedTurn',?,'$.captureFailedReason',?) WHERE agent=? AND json_extract(space,'$.removed') IS NULL",
  ).run(turnId, turnId, note, agentId);
}

export function getTurnEvidenceData(db, turnId) {
  return parseJson(db.prepare('SELECT data FROM turn_evidence WHERE turn_id=?').get(turnId)?.data);
}

export function getTurnEvidenceDetail(db, turnId) {
  return db.prepare(
    'SELECT t.agent,e.data,w.space,t.state,t.error,j.route FROM turn_evidence e JOIN turns t ON t.id=e.turn_id JOIN agents j ON j.id=t.agent JOIN agent_worktrees w ON w.agent=t.agent WHERE e.turn_id=?',
  ).get(turnId);
}

export function getTurnEvidenceFileCount(db, turnId) {
  return db.prepare(
    "SELECT json_extract(data,'$.turnFileCount') AS turnFiles, json_extract(data,'$.fileCount') AS files FROM turn_evidence WHERE turn_id=?",
  ).get(turnId);
}

export function getPriorTurnEvidence(db, agentId, firstTurn, turnId) {
  const row = db.prepare(
    'SELECT e.turn_id,e.data FROM turn_evidence e JOIN turns t ON t.id=e.turn_id WHERE t.agent=? AND t.id>=? AND t.id<? ORDER BY t.id DESC LIMIT 1',
  ).get(agentId, firstTurn, turnId);
  return row && { turn: row.turn_id, evidence: parseJson(row.data) };
}

export function getPreviousTurnWithEvidence(db, agentId, turnId) {
  return db.prepare(
    'SELECT t.id,t.state,e.data FROM turns t LEFT JOIN turn_evidence e ON e.turn_id=t.id WHERE t.agent=? AND t.id<? ORDER BY t.id DESC LIMIT 1',
  ).get(agentId, turnId);
}

export function getLatestRecordedEvidence(db, agentId) {
  const row = db.prepare('SELECT e.turn_id,e.data FROM turn_evidence e JOIN turns t ON t.id=e.turn_id WHERE t.agent=? ORDER BY t.id DESC LIMIT 1')
    .get(agentId);
  return row && { turn: row.turn_id, evidence: parseJson(row.data) };
}

export function saveTurnEvidence(db, turnId, data, { ignoreExisting = false } = {}) {
  db.prepare('INSERT OR ' + (ignoreExisting ? 'IGNORE' : 'REPLACE') + ' INTO turn_evidence VALUES(?,?)')
    .run(turnId, JSON.stringify(data));
}

export function markTurnEvidenceIncomplete(db, turnId) {
  db.prepare("UPDATE turn_evidence SET data=json_set(data,'$.incomplete',json('true')) WHERE turn_id=?").run(turnId);
}

export function isUnfinishedTurnUnexamined(db, agentId, turnId) {
  return Boolean(db.prepare(`SELECT 1 FROM agent_worktrees w
    WHERE w.agent=? AND ?=(SELECT MAX(id) FROM turns WHERE agent=w.agent)
      AND json_extract(w.space,'$.removed') IS NULL
      AND coalesce(json_extract(w.space,'$.examined'),0)<?
      AND NOT EXISTS (SELECT 1 FROM turn_evidence e WHERE e.turn_id=?)`).get(agentId, turnId, turnId, turnId));
}

export function listUnfinishedUnexaminedTurns(db, project, session = '') {
  return db.prepare(`SELECT t.id,t.agent FROM turns t JOIN agents j ON j.id=t.agent JOIN agent_worktrees w ON w.agent=t.agent
    WHERE (j.root=? OR (?<>'' AND instr(j.root,?)=1 AND EXISTS (
      SELECT 1 FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
      WHERE r.root=j.root AND r.batch=t.batch AND o.session=?)))
      AND t.id=(SELECT MAX(id) FROM turns WHERE agent=t.agent)
      AND t.state IN ('stopped','failed','unknown') AND json_extract(w.space,'$.removed') IS NULL
      AND coalesce(json_extract(w.space,'$.examined'),0)<t.id
      AND NOT EXISTS (SELECT 1 FROM turn_evidence e WHERE e.turn_id=t.id)`)
    .all(project, session, descendantPrefix(project), session);
}

export function listOwedTidyAgents(db, project) {
  return db.prepare(`SELECT w.agent FROM agent_worktrees w JOIN agents j ON j.id=w.agent
    WHERE j.root=? AND json_extract(w.space,'$.removed') IS NOT NULL AND json_extract(w.space,'$.branchTip') IS NOT NULL`).all(project);
}

export function hasActiveAgentTurn(db, agentId) {
  return Boolean(
    db.prepare("SELECT 1 FROM turns WHERE agent=? AND state IN ('queued','running','stopping') LIMIT 1").get(agentId),
  );
}

export function hasTurnDispatched(db, turnId) {
  return Boolean(db.prepare("SELECT 1 FROM observations WHERE turn_id=? AND kind='dispatching' LIMIT 1").get(turnId));
}

export function listMergedTidyCandidates(db, project) {
  return db.prepare(`SELECT w.agent FROM agent_worktrees w JOIN agents j ON j.id=w.agent
    WHERE j.root=? AND json_extract(w.space,'$.removed') IS NULL
      AND json_extract(j.route,'$.discarded') IS NULL
      AND (SELECT state FROM turns WHERE agent=w.agent ORDER BY id DESC LIMIT 1) IN ('done','failed','stopped')`).all(project);
}

export function listUneditedFinishedAgents(db, root) {
  return db.prepare(`SELECT w.agent FROM agent_worktrees w JOIN agents j ON j.id=w.agent
    WHERE j.root=? AND json_extract(w.space,'$.removed') IS NULL AND json_extract(w.space,'$.branchTip') IS NULL
      AND (SELECT state FROM turns WHERE agent=w.agent ORDER BY id DESC LIMIT 1) IN ('done','failed','stopped','unknown')`).all(root);
}

export function listBoundNativeWorktrees(db, agentId) {
  return db.prepare(`SELECT DISTINCT n.root,n.native_id,c.state AS delivery FROM native_tasks n
    JOIN agents j ON j.id=n.agent AND j.root=n.root LEFT JOIN turns t ON t.id=n.turn LEFT JOIN chat_returns c ON c.batch=t.batch
    WHERE n.agent=? AND json_extract(j.route,'$.workspace')='worktree' AND NOT EXISTS (
      SELECT 1 FROM native_tasks other WHERE other.root=n.root AND other.native_id=n.native_id AND other.agent!=n.agent)`).all(agentId);
}

export function findNativeTaskAgent(db, root, session, requestId) {
  return db.prepare('SELECT agent FROM native_tasks WHERE root=? AND session=? AND op=?').get(root, session, requestId);
}
