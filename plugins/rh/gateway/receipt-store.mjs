import { descendantPrefix, parseJson } from './database.mjs';

export function getReceipt(db, project, requestId) {
  return db.prepare('SELECT batch,digest,session FROM receipts WHERE root=? AND op=?').get(project, requestId);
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
  return db.prepare(`SELECT root,batch,session FROM receipts
    WHERE op=? AND (root=? OR (session=? AND instr(root,?)=1)) ORDER BY (root=?) DESC LIMIT 1`)
    .get(requestId, root, session || '', descendantPrefix(root), root);
}

export function findSessionOwnedReceipt(db, root, requestId, session) {
  return db.prepare(`SELECT root,batch FROM receipts
    WHERE op=? AND session=? AND (root=? OR instr(root,?)=1) ORDER BY (root=?) DESC LIMIT 1`)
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

export function insertReceipt(db, { project, requestId, digest, batch, session, at, ownerPid = null, ownerStart = null, origin = null }) {
  db.prepare('INSERT INTO receipts(root,op,digest,batch,session) VALUES(?,?,?,?,?)')
    .run(project, requestId, digest, batch, session || null);
  db.prepare('INSERT INTO run_owners(batch,root,created,owner_pid,owner_start,origin) VALUES(?,?,?,?,?,?)')
    .run(batch, project, at, ownerPid, ownerStart, origin ? JSON.stringify(origin) : null);
}

export function getRunOwner(db, batch) {
  const row = db.prepare('SELECT owner_pid,owner_start,origin FROM run_owners WHERE batch=?').get(batch);
  if (!row) return null;
  return {
    ownerPid: row.owner_pid || null,
    ownerStart: row.owner_start || null,
    origin: parseJson(row.origin),
  };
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

export function claimStoreReconcile(db, root, session, at, expireBefore) {
  if (db.prepare('SELECT 1 FROM store_reconciled WHERE root=? AND session=?').get(root, session)) return false;
  db.prepare('DELETE FROM store_reconciled WHERE at<?').run(expireBefore);
  return Boolean(db.prepare('INSERT OR IGNORE INTO store_reconciled(root,session,at) VALUES(?,?,?)').run(root, session, at).changes);
}
