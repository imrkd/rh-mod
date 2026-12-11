import { descendantPrefix, parseJson } from './database.mjs';

export function getReceipt(db, project, requestId) {
  return db.prepare(`SELECT r.batch,r.digest,o.session FROM receipts r
    LEFT JOIN receipt_owners o ON o.root=r.root AND o.op=r.op WHERE r.root=? AND r.op=?`).get(project, requestId);
}

export function getReceiptOp(db, root, batch) {
  return db.prepare('SELECT op FROM receipts WHERE root=? AND batch=?').get(root, batch)?.op;
}

export function hasReceipt(db, root, requestId) {
  return Boolean(db.prepare('SELECT 1 FROM receipts WHERE root=? AND op=?').get(root, requestId));
}

export function isClearedReceipt(db, root, requestId, digest) {
  return Boolean(db.prepare("SELECT 1 FROM receipts WHERE (root=? OR instr(root,?)=1) AND op=? AND digest=? AND batch='cleared'")
    .get(root, descendantPrefix(root), requestId, digest));
}

export function findOwnedReceipt(db, root, requestId, session = '') {
  return db.prepare(`SELECT r.root,r.batch,o.session FROM receipts r LEFT JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
    WHERE r.op=? AND (r.root=? OR (o.session=? AND instr(r.root,?)=1)) ORDER BY (r.root=?) DESC LIMIT 1`)
    .get(requestId, root, session || '', descendantPrefix(root), root);
}

export function findSessionOwnedReceipt(db, root, requestId, session) {
  return db.prepare(`SELECT r.root,r.batch FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
    WHERE r.op=? AND o.session=? AND (r.root=? OR instr(r.root,?)=1) ORDER BY (r.root=?) DESC LIMIT 1`)
    .get(requestId, session, root, descendantPrefix(root), root);
}

export function listReceiptTurns(db, receiptRoot, requestId) {
  return db.prepare(
    'SELECT t.id,t.agent,t.batch,t.state,t.created,t.started,t.ended,t.heartbeat ' +
      'FROM receipts r JOIN turns t ON t.batch=r.batch JOIN agents j ON j.id=t.agent ' +
      'WHERE r.root=? AND r.op=? ORDER BY t.id',
  ).all(receiptRoot, requestId);
}

export function getLaunchReceipt(db, batch) {
  return db.prepare(`SELECT t.agent AS id,t.id AS turnId,t.batch AS run,t.state,t.started,r.op AS receipt,
    coalesce(j.model,json_extract(j.route,'$.model')) AS model,
    json_extract(j.route,'$.harness') AS harness,json_extract(j.route,'$.taskSummary') AS summary
    FROM turns t JOIN agents j ON j.id=t.agent JOIN receipts r ON r.root=j.root AND r.batch=t.batch
    WHERE t.batch=? ORDER BY t.id`).all(batch);
}

export function insertRunBase(db, batch, origin) {
  db.prepare('INSERT INTO run_bases VALUES(?,?)').run(batch, JSON.stringify(origin));
}

export function getRunBase(db, batch) {
  return parseJson(db.prepare('SELECT origin FROM run_bases WHERE batch=?').get(batch)?.origin);
}

export function insertReceipt(db, { project, requestId, digest, batch, session, returnToChat, at, ownerPid = null, ownerStart = null }) {
  db.prepare('INSERT INTO receipts VALUES(?,?,?,?)').run(project, requestId, digest, batch);
  if (session) db.prepare('INSERT INTO receipt_owners VALUES(?,?,?)').run(project, requestId, session);
  if (session && returnToChat) db.prepare("INSERT INTO chat_returns VALUES(?,'pending')").run(batch);
  db.prepare('INSERT INTO run_owners(batch,root,created,owner_pid,owner_start) VALUES(?,?,?,?,?)')
    .run(batch, project, at, ownerPid, ownerStart);
}

export function getRunOwner(db, batch) {
  const row = db.prepare('SELECT owner_pid,owner_start FROM run_owners WHERE batch=?').get(batch);
  return row?.owner_pid ? { ownerPid: row.owner_pid, ownerStart: row.owner_start || null } : null;
}

export function claimRunOwner(db, batch, root, pid) {
  return db.prepare('UPDATE run_owners SET pid=? WHERE batch=? AND root=? AND pid IS NULL').run(pid, batch, root).changes;
}

export function deleteRunOwner(db, batch, pid) {
  if (pid !== undefined) db.prepare('DELETE FROM run_owners WHERE batch=? AND pid=?').run(batch, pid);
  else db.prepare('DELETE FROM run_owners WHERE batch=?').run(batch);
}

export function hasReceiptRunOwner(db, receiptRoot, requestId) {
  return Boolean(db.prepare('SELECT 1 FROM run_owners u JOIN receipts r ON r.batch=u.batch WHERE r.root=? AND r.op=?')
    .get(receiptRoot, requestId));
}

export function getChatReturnState(db, batch) {
  return db.prepare('SELECT state FROM chat_returns WHERE batch=?').get(batch)?.state;
}

export function markChatReturnInline(db, batch, project, session) {
  db.prepare(`UPDATE chat_returns SET state='inline' WHERE batch=? AND state='pending'
    AND EXISTS (
    SELECT 1 FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
    WHERE r.batch=chat_returns.batch AND r.root=? AND o.session=?)`).run(batch, project, session);
}

export function claimStoreReconcile(db, root, session, at, expireBefore) {
  if (db.prepare('SELECT 1 FROM store_reconciled WHERE root=? AND session=?').get(root, session)) return false;
  db.prepare('DELETE FROM store_reconciled WHERE at<?').run(expireBefore);
  return Boolean(db.prepare('INSERT OR IGNORE INTO store_reconciled(root,session,at) VALUES(?,?,?)').run(root, session, at).changes);
}
