import { descendantPrefix } from './database.mjs';

export function findAgent(db, root, agentId, session = '', selected = {}) {
  if (typeof agentId !== 'string' || !/^[0-9a-f-]{4,36}$/i.test(agentId))
    throw Error('Use an agent ID from activity.');
  let target = 't.id=(SELECT MAX(id) FROM turns WHERE agent=j.id)';
  const selector = [];
  if (selected.turn !== undefined) {
    target = 't.agent=j.id AND t.id=?';
    selector.push(selected.turn);
  }
  const rows = db.prepare(`SELECT * FROM agents j WHERE id LIKE ? AND (root=? OR
    (?<>'' AND instr(root,?)=1 AND EXISTS (
      SELECT 1 FROM turns t JOIN receipts r ON r.batch=t.batch AND r.root=j.root
      JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
      WHERE ${target} AND o.session=?))) LIMIT 2`)
    .all(agentId + '%', root, session, descendantPrefix(root), ...selector, session);
  if (rows.length !== 1)
    throw Error(rows.length ? 'That agent ID is ambiguous.' : 'Agent not found in this project.');
  return rows[0];
}

export function getAgent(db, agentId) {
  return db.prepare('SELECT id,root,brief,route,thread,model FROM agents WHERE id=?').get(agentId);
}

export function getAgentInProject(db, agentId, project) {
  return db.prepare('SELECT id,route FROM agents WHERE id=? AND root=?').get(agentId, project);
}

export function agentExists(db, agentId) {
  return Boolean(db.prepare('SELECT 1 FROM agents WHERE id=?').get(agentId));
}

export function agentPrefixExists(db, prefix) {
  return Boolean(db.prepare('SELECT 1 FROM agents WHERE id LIKE ?').get(prefix + '%'));
}

export function listProjectAgentIds(db, root) {
  return db.prepare('SELECT id FROM agents WHERE root=?').all(root).map((row) => row.id);
}

export function insertAgent(db, { id, root, brief, route }) {
  db.prepare('INSERT INTO agents(id,root,brief,route) VALUES(?,?,?,?)').run(id, root, brief, JSON.stringify(route));
}

export function setAgentTaskSummary(db, agentId, summary) {
  db.prepare("UPDATE agents SET route=json_set(route,'$.taskSummary',?) WHERE id=?").run(summary, agentId);
}

export function updateAgentThread(db, agentId, { thread, model, provider }) {
  db.prepare("UPDATE agents SET thread=?,model=?,route=json_set(route,'$.observedProvider',?) WHERE id=?")
    .run(thread, model, provider, agentId);
}

export function setAgentAccountIdentity(db, agentId, identity) {
  db.prepare("UPDATE agents SET route=json_set(route,'$.accountIdentity',?) WHERE id=?").run(identity, agentId);
}

export function markAgentDiscarded(db, agentId, at) {
  db.prepare("UPDATE agents SET route=json_set(route,'$.discarded',?) WHERE id=? AND json_extract(route,'$.discarded') IS NULL")
    .run(at, agentId);
}

export function appendRetiredNativeWorktree(db, agentId, nativeId) {
  db.prepare(`UPDATE agents SET route=json_set(route,'$.retiredNativeWorktrees',
    json_insert(coalesce(json_extract(route,'$.retiredNativeWorktrees'),'[]'),'$[#]',?)) WHERE id=?`)
    .run(nativeId, agentId);
}

export function recordSessionCost(db, agentId, amount, currency) {
  db.prepare('INSERT OR REPLACE INTO session_cost VALUES(?,?,?)').run(agentId, amount, currency);
}

export function listAgentsByRun(db, directory, run) {
  return db.prepare(
    'SELECT j.id FROM agents j JOIN turns t ON t.agent=j.id WHERE j.root=? AND t.batch=? ' +
      'AND t.id=(SELECT MIN(id) FROM turns WHERE agent=j.id) ORDER BY t.id',
  ).all(directory, run);
}

export function listProjectAgents(db, root) {
  return db.prepare(
    'SELECT j.id,MAX(t.id) AS latest FROM agents j JOIN turns t ON t.agent=j.id WHERE j.root=? GROUP BY j.id ORDER BY latest DESC LIMIT 40',
  ).all(root);
}

export function listSessionAgents(db, root, session) {
  return db.prepare(`SELECT DISTINCT j.id,t.id AS latest FROM receipt_owners o
    JOIN receipts r ON r.root=o.root AND r.op=o.op JOIN turns t ON t.batch=r.batch
    JOIN agents j ON j.id=t.agent AND j.root=r.root
    WHERE o.session=? AND (j.root=? OR instr(j.root,?)=1)
      AND t.id=(SELECT MAX(id) FROM turns WHERE agent=j.id)
    ORDER BY latest DESC LIMIT 40`).all(session, root, descendantPrefix(root));
}

export function listActiveChatAgents(db, root, session, since) {
  return db.prepare(`SELECT j.id,t.id AS turnId,t.heartbeat,t.started,t.created
    FROM agents j
    JOIN turns t ON t.id=(SELECT MAX(id) FROM turns WHERE agent=j.id)
    WHERE (j.root=? OR instr(j.root,?)=1)
      AND t.state IN ('queued','running','stopping')
      AND coalesce(t.heartbeat,t.created)>=?
      AND EXISTS (
        SELECT 1 FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
        WHERE r.root=j.root AND r.batch=t.batch AND o.session=?)
    ORDER BY t.id DESC LIMIT 40`).all(root, descendantPrefix(root), since, session);
}

export function listActiveLoopAgentIds(db, root, session, since, runs) {
  return db.prepare(`WITH latest AS (
    SELECT j.id, f.batch AS run, f.id AS firstId, t.created, t.ended,
      (t.state IN ('queued','running','stopping') AND coalesce(t.heartbeat,t.created)>=?) AS active
    FROM agents j
    JOIN turns f ON f.id=(SELECT MIN(id) FROM turns WHERE agent=j.id)
    JOIN turns t ON t.id=(SELECT MAX(id) FROM turns WHERE agent=j.id)
    WHERE (j.root=? OR instr(j.root,?)=1) AND EXISTS (
      SELECT 1 FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
      WHERE r.root=j.root AND r.batch=t.batch AND o.session=?)
  ), relevant AS (
    SELECT DISTINCT run FROM latest WHERE active OR ended >= (SELECT MIN(created) FROM latest WHERE active)
      OR (NOT EXISTS (SELECT 1 FROM latest WHERE active) AND run IN (SELECT value FROM json_each(?)))
  ) SELECT id FROM latest JOIN relevant USING (run) ORDER BY firstId`)
    .all(since, root, descendantPrefix(root), session, JSON.stringify(runs || []));
}
