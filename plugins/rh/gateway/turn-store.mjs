import { maskSecrets } from '../activity-labels.js';
import { descendantPrefix } from './database.mjs';
import { utf8Prefix } from './text-preview.mjs';

export const isTerminalState = (state) => ['done', 'failed', 'stopped', 'unknown'].includes(state);

export function previewText(data, size, limit) {
  const { text, bytes } = utf8Prefix(data, limit);
  return { text, clipped: bytes < size };
}

export function listAgentTurns(db, agentId) {
  return db.prepare('SELECT id,batch,state,created,started,ended,heartbeat,usage,context,event,error FROM turns WHERE agent=? ORDER BY id')
    .all(agentId);
}

export function listAgentTurnsUpTo(db, agentId, turnId) {
  return db.prepare('SELECT id,state,created,started,ended,heartbeat,usage FROM turns WHERE agent=? AND id<=? ORDER BY id')
    .all(agentId, turnId);
}

export function getLatestTurn(db, agentId) {
  return db.prepare('SELECT id,state,heartbeat,created FROM turns WHERE agent=? ORDER BY id DESC LIMIT 1').get(agentId);
}

export function getAgentTurn(db, agentId, turnId) {
  return db.prepare('SELECT id,state,heartbeat,created FROM turns WHERE agent=? AND id=?').get(agentId, turnId);
}

export function countAgentTurns(db, agentId) {
  return db.prepare('SELECT count(*) AS total FROM turns WHERE agent=?').get(agentId).total;
}

export function getTurnState(db, turnId) {
  return db.prepare('SELECT state FROM turns WHERE id=?').get(turnId)?.state;
}

export function getTurnBrief(db, turnId) {
  return db.prepare('SELECT substr(input,1,320) AS brief FROM turns WHERE id=?').get(turnId).brief;
}

export function getCompletedTurnReply(db, agentId, turnId) {
  return db.prepare("SELECT CAST(reply AS BLOB) reply FROM turns WHERE agent=? AND id=? AND state='done'").get(agentId, turnId);
}

export function listAgentTurnReplies(db, agentId, turnId, { visibleTurnIds, latestOnly = false } = {}) {
  const mixed = Array.isArray(visibleTurnIds);
  return db.prepare(
    'SELECT id,state,heartbeat,created,usage,substr(CAST(input AS BLOB),1,64004) AS input,' +
      'substr(CAST(reply AS BLOB),1,64004) AS reply,length(CAST(reply AS BLOB)) AS bytes FROM turns WHERE agent=? AND id<=? ' +
      (mixed ? 'AND id IN (SELECT value FROM json_each(?)) ' : '') +
      (latestOnly ? 'ORDER BY id DESC LIMIT 1' : 'ORDER BY id'),
  ).all(agentId, turnId, ...(mixed ? [JSON.stringify(visibleTurnIds)] : []));
}

export function listBatchTurns(db, batch) {
  return db.prepare('SELECT agent AS agentId, id AS turnId FROM turns WHERE batch=?').all(batch);
}

export function getTurnAgentRoute(db, turnId) {
  return db.prepare('SELECT j.route,j.model FROM turns t JOIN agents j ON j.id=t.agent WHERE t.id=?').get(turnId);
}

export function getTurnForRunner(db, batch, root) {
  return db.prepare(
    'SELECT t.*,t.agent AS agentId,j.route,j.thread,j.model FROM turns t JOIN agents j ON j.id=t.agent WHERE t.batch=? AND j.root=?',
  ).get(batch, root);
}

export function getTurnResult(db, turnId, receiptRoot, answerLimit) {
  return db.prepare(
    'SELECT j.id AS agentId,j.route,substr(t.input,1,300) AS assignment,' +
      'substr(CAST(t.reply AS BLOB),1,?) AS reply,length(CAST(t.reply AS BLOB)) AS bytes,' +
      't.error,' +
      '(SELECT count(*) FROM turns x WHERE x.agent=j.id AND x.id<=t.id) AS turn ' +
      'FROM turns t JOIN agents j ON j.id=t.agent WHERE t.id=? AND j.root=?',
  ).get(answerLimit + 4, turnId, receiptRoot);
}

export function getTurnCompletionSummary(db, turnId, receiptRoot) {
  return db.prepare(`SELECT j.id,coalesce(nullif(j.model,''),json_extract(j.route,'$.model')) AS model,
    json_extract(j.route,'$.harness') AS harness,
    json_extract(j.route,'$.workspace') AS workspace
    FROM turns t JOIN agents j ON j.id=t.agent WHERE t.id=? AND j.root=?`).get(turnId, receiptRoot);
}

export function listTurnHistory(db, agentId, { inRoot, agentRoot, session = '', offset = 0 }) {
  return db.prepare(`SELECT t.id AS turn_id,t.state,substr(t.input,1,160) AS assignment,
    substr(t.reply,1,160) AS answer,g.revision FROM turns t
    LEFT JOIN turn_gateway_revisions g ON g.turn_id=t.id WHERE t.agent=? AND (? OR EXISTS (
      SELECT 1 FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
      WHERE r.batch=t.batch AND r.root=? AND o.session=?)) ORDER BY t.id DESC LIMIT 21 OFFSET ?`)
    .all(agentId, Number(inRoot), agentRoot, session, offset);
}

export function getBatchTurnsInRoot(db, batch, root) {
  return db.prepare(`SELECT t.id,t.agent,t.state,t.created,t.heartbeat FROM turns t JOIN agents j ON j.id=t.agent
    WHERE t.batch=? AND j.root=? LIMIT 2`).all(batch, root);
}

export function insertQueuedTurn(db, { agentId, batch, input, at }) {
  db.prepare("INSERT INTO turns(agent,batch,input,state,created) VALUES(?,?,?,'queued',?)")
    .run(agentId, batch, input, at);
}

export function failQueuedBatch(db, batch, error, at) {
  db.prepare("UPDATE turns SET state='failed',error=?,ended=?,event=NULL WHERE batch=? AND state='queued'").run(error, at, batch);
}

export function failQueuedTurn(db, turnId, error, at) {
  db.prepare("UPDATE turns SET state='failed',error=?,ended=?,event=NULL WHERE id=? AND state IN ('queued')").run(error, at, turnId);
}

export function startQueuedTurn(db, turnId, at, runnerRevision) {
  const { changes } = db.prepare(
    "UPDATE turns SET state='running',started=?,heartbeat=? WHERE id=? AND state IN ('queued')",
  ).run(at, at, turnId);
  if (changes && runnerRevision)
    db.prepare('INSERT OR REPLACE INTO turn_gateway_revisions VALUES(?,?)').run(turnId, runnerRevision);
  return changes;
}

export function requestStopTurn(db, turnId, at) {
  db.prepare("UPDATE turns SET state='stopping',heartbeat=? WHERE id=? AND state='running'").run(at, turnId);
  db.prepare("UPDATE turns SET state='stopped',ended=?,event=NULL WHERE id=? AND state IN ('queued')").run(at, turnId);
}

export function listActiveSessionTurns(db, root, session) {
  return db.prepare(`SELECT DISTINCT t.id FROM turns t
    JOIN agents j ON j.id=t.agent
    JOIN receipts r ON r.root=j.root AND r.batch=t.batch
    JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
    WHERE o.session=? AND (j.root=? OR instr(j.root,?)=1)
      AND t.state IN ('queued','running')`).all(session, root, descendantPrefix(root));
}

export function touchTurnHeartbeat(db, turnId, at) {
  db.prepare('UPDATE turns SET heartbeat=? WHERE id=?').run(at, turnId);
}

export function finishTurn(db, turnId, { state, error = null, at }) {
  return db.prepare("UPDATE turns SET state=?,error=?,ended=?,event=NULL WHERE id=? AND (?<>'done' OR state='running')")
    .run(state, error, at, turnId, state).changes;
}

export function saveTurnReply(db, turnId, reply, usage) {
  db.prepare("UPDATE turns SET reply=?,usage=coalesce(?,usage) WHERE id=? AND state='running'")
    .run(reply, usage ? JSON.stringify(usage) : null, turnId);
}

export function setTurnActivity(db, turnId, event) {
  db.prepare("UPDATE turns SET event=? WHERE id=? AND state IN ('running','stopping')").run(event, turnId);
}

export function setTurnUsage(db, turnId, usage) {
  db.prepare('UPDATE turns SET usage=? WHERE id=?').run(usage ? JSON.stringify(usage) : null, turnId);
}

export function setTurnContext(db, turnId, context) {
  db.prepare('UPDATE turns SET context=? WHERE id=?').run(JSON.stringify(context), turnId);
}

export function getTurnGatewayRevision(db, turnId) {
  return db.prepare('SELECT revision FROM turn_gateway_revisions WHERE turn_id=?').get(turnId)?.revision;
}

export function recordObservation(db, turnId, kind, key, body, at) {
  db.prepare('INSERT OR IGNORE INTO observations(turn_id,kind,event_key,body,at) VALUES(?,?,?,?,?)')
    .run(turnId, kind, key, String(body), at);
}

export function getPartialAnswer(db, turnId, limit) {
  const row = db.prepare(`SELECT substr(CAST(body AS BLOB),1,?) AS data,length(CAST(body AS BLOB)) AS size
    FROM observations WHERE turn_id=? AND kind='partial-answer' ORDER BY rowid DESC LIMIT 1`).get(limit + 4, turnId);
  return row ? previewText(row.data, row.size, limit) : null;
}

export function getLastObservationAt(db, turnId) {
  return db.prepare('SELECT MAX(at) AS at FROM observations WHERE turn_id=?').get(turnId)?.at;
}

export function listNativeProgressObservations(db, turnId, after) {
  return db.prepare(`SELECT rowid AS id,kind,substr(CAST(body AS BLOB),1,4004) AS data,length(CAST(body AS BLOB)) AS bytes
    FROM observations WHERE turn_id=? AND rowid>? AND kind IN ('commentary','tool-call','oversized-output') ORDER BY rowid LIMIT 8`)
    .all(turnId, after);
}

export function getPendingTurnPermission(db, turnId) {
  return db.prepare('SELECT description FROM agent_permissions WHERE turn=? AND decision IS NULL ORDER BY rowid LIMIT 1')
    .get(turnId);
}

export function hasPendingTurnPermission(db, turnId) {
  return Boolean(db.prepare('SELECT 1 FROM agent_permissions WHERE turn=? AND decision IS NULL').get(turnId));
}

export function closePendingTurnPermissions(db, turnId) {
  const rows = db.prepare('SELECT id, description FROM agent_permissions WHERE turn=? AND decision IS NULL').all(turnId);
  if (!rows.length) return;
  const close = db.prepare("UPDATE agent_permissions SET decision='closed', description=?, choices=NULL WHERE id=? AND decision IS NULL");
  for (const row of rows) close.run(maskSecrets(row.description), row.id);
}

export function getInstructionTurn(db, requestId) {
  return db.prepare('SELECT turn FROM turn_instructions WHERE id=?').get(requestId);
}

export function claimAgentQuestion(db, root, session, questionId) {
  const changed = db.prepare(`UPDATE agent_questions SET announced=1 WHERE id=? AND announced=0 AND closed=0 AND answers IS NULL
    AND turn IN (SELECT t.id FROM turns t JOIN receipts r ON r.batch=t.batch JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
    WHERE (r.root=? OR instr(r.root,?)=1) AND o.session=? AND t.state='running')`)
    .run(questionId, root, descendantPrefix(root), session);
  return Boolean(changed.changes);
}

export function claimInlineQuestion(db, questionId, turnId) {
  const claimed = db.prepare('UPDATE agent_questions SET announced=1 WHERE id=? AND turn=? AND announced=0 AND closed=0 AND answers IS NULL')
    .run(questionId, turnId);
  return Boolean(claimed.changes);
}
