import { sep } from 'node:path';

// Only a spawn's own result establishes a native address. A follow-up can
// advance that address to another owned receipt, never replace its agent.
export function nativeTask(db, root, {action, session, nativeId, nativeIds, agentId, requestId, turnId, delivery}) {
  if (!session) throw Error('A Claude conversation is required.');
  if (action === 'attach') {
    if (!nativeId || !agentId || !requestId || !Number.isSafeInteger(turnId)) throw Error('An exact native task and turn are required.');
    const written = db.prepare(`INSERT INTO native_tasks(root,session,native_id,agent,op,turn)
      SELECT r.root,o.session,?,t.agent,r.op,t.id FROM receipts r
      JOIN receipt_owners o ON o.root=r.root AND o.op=r.op JOIN turns t ON t.batch=r.batch
      JOIN agents j ON j.id=t.agent AND j.root=r.root
      WHERE r.root=? AND o.session=? AND r.op=? AND t.id=? AND j.id=?
      ON CONFLICT(root,session,native_id) DO UPDATE SET op=excluded.op,turn=excluded.turn
      WHERE native_tasks.agent=excluded.agent AND native_tasks.turn<=excluded.turn`)
      .run(nativeId,root,session,requestId,turnId,agentId);
    // A plugin spawn does not notify the parent on its first turn. Resumes
    // advance the binding to a different turn, which can notify natively.
    if (written.changes && delivery === 'monitor')
      db.prepare('INSERT OR IGNORE INTO native_task_monitor_returns VALUES(?)').run(turnId);
  } else if (!['lookup','list'].includes(action)) throw Error('Unknown native task action.');
  const select = `SELECT n.native_id AS nativeId,n.agent AS agentId,n.op AS requestId,n.turn AS turnId,
    t.state,t.created,t.started,t.ended,c.state AS returnState,j.brief,
    CASE WHEN m.turn IS NULL THEN 'native' ELSE 'monitor' END AS delivery,
    EXISTS(SELECT 1 FROM json_each(j.route,'$.retiredNativeWorktrees') WHERE value=n.native_id) AS detached,
    json_extract(j.route,'$.taskSummary') AS summary,json_extract(j.route,'$.harness') AS harness,
    json_extract(j.route,'$.adapter') AS adapter,json_extract(j.route,'$.account') AS account,
    coalesce(j.model,json_extract(j.route,'$.model')) AS model
    FROM native_tasks n LEFT JOIN agents j ON j.id=n.agent
    LEFT JOIN receipts r ON r.root=n.root AND r.op=n.op
    LEFT JOIN turns t ON t.id=n.turn AND t.batch=r.batch LEFT JOIN chat_returns c ON c.batch=t.batch
    LEFT JOIN native_task_monitor_returns m ON m.turn=t.id
    WHERE n.root=? AND n.session=?`;
  if (action === 'list') return db.prepare(`${select} AND (t.state IN ('queued','running','stopping')
    OR n.native_id IN (SELECT value FROM json_each(?)))`).all(root,session,JSON.stringify(nativeIds || []));
  return db.prepare(`${select} AND ${nativeId ? 'n.native_id=?' : 'n.agent=?'} ORDER BY n.turn DESC LIMIT 1`)
    .get(root,session,nativeId || agentId || '') ?? null;
}

// The owner, request and batch are established in the scheduling transaction.
// Claim before touching Claude. A process lost after this point cannot know
// whether the host submitted its prompt; leave the result available for inspection.
export function chatReturn(db, root, { session, requestId, action, fromOffering }) {
  if (!session) throw Error('A Claude conversation is required.');
  const prefix = root.endsWith(sep) ? root : root + sep;
  const owned = `SELECT r.batch FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
    WHERE (r.root=? OR instr(r.root,?)=1) AND o.session=? AND r.op=?`;
  if (action === 'list') {
    return db
      .prepare(
        `SELECT r.op FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
      JOIN chat_returns c ON c.batch=r.batch
      WHERE (r.root=? OR instr(r.root,?)=1) AND o.session=? AND c.state='pending'
      ORDER BY r.rowid`,
      )
      .all(root, prefix, session)
      .map((r) => r.op);
  }
  if (action === 'dismiss') {
    // Refusal dismisses a pending receipt. A report which already owns the
    // claim can also dismiss it if a lower hook consumed the report.
    const changed = db.prepare(`UPDATE chat_returns SET state='dismissed' WHERE batch IN (${owned})
      AND state=?`).run(root, prefix, session, requestId, fromOffering ? 'offering' : 'pending');
    return { recorded: Boolean(changed.changes) };
  }
  if (action === 'claim') {
    const changed = db
      .prepare(
        `UPDATE chat_returns SET state='offering' WHERE batch IN (${owned})
      AND state='pending'
      AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.batch=chat_returns.batch
      AND t.state IN ('queued','running','stopping'))`,
      )
      .run(root, prefix, session, requestId);
    return { claimed: Boolean(changed.changes) };
  }
  if (!['submitted', 'saved', 'release'].includes(action)) throw Error('Unknown chat return action.');
  const changed = db
    .prepare(`UPDATE chat_returns SET state=? WHERE batch IN (${owned}) AND state='offering'`)
    .run(action === 'release' ? 'pending' : action, root, prefix, session, requestId);
  return { recorded: Boolean(changed.changes) };
}
