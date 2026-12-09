import { sep } from 'node:path';

// Read waiting state independently of whether Claude has received a question or
// a permission dialog is open. Only the chat that owns a turn can see its blocks.
const ownedBlocks = `WITH owned AS (
  SELECT t.id,t.state,j.route,j.brief,r.op AS requestId
  FROM receipt_owners o JOIN receipts r ON r.root=o.root AND r.op=o.op
  JOIN turns t ON t.batch=r.batch JOIN agents j ON j.id=t.agent AND j.root=r.root
  WHERE o.session=? AND (r.root=? OR instr(r.root,?)=1)
), running AS (
  SELECT id,requestId,coalesce(json_extract(route,'$.taskSummary'),substr(brief,1,100)) AS title,
    json_extract(route,'$.harness') AS harness FROM owned
  WHERE state='running' AND json_extract(route,'$.discarded') IS NULL
), active AS (
  SELECT q.id,r.id AS turn,r.requestId,r.title,r.harness,'question' AS kind,
    json_extract(q.questions,'$[0].question') AS detail,json_array_length(q.questions) AS count
  FROM running r JOIN agent_questions q ON q.turn=r.id WHERE q.closed=0 AND q.answers IS NULL
  UNION ALL
  SELECT p.id,r.id,r.requestId,r.title,r.harness,'permission',p.description,1
  FROM running r JOIN agent_permissions p ON p.turn=r.id WHERE p.decision IS NULL
), withdrawn AS (
  SELECT q.id FROM agent_questions q JOIN owned o ON o.id=q.turn
  WHERE q.announced=1 AND q.answers IS NULL AND NOT EXISTS(SELECT 1 FROM active a WHERE a.id=q.id)
) `;

export function agentBlocks(db, root, { session, requests = [], action = 'read', id }) {
  if (!session) throw Error('A Claude conversation is required.');
  const args = [session, root, root.endsWith(sep) ? root : root + sep];
  const read = sql => db.prepare(ownedBlocks + sql);
  if (action === 'notify') {
    // Claim before calling the host. Two polls, or a reloaded host, must not
    // send a second alert to a terminal that cannot replace the first one.
    return { claimed: !!read(`INSERT OR IGNORE INTO agent_block_notices(id,turn)
      SELECT id,turn FROM active WHERE id=?`).run(...args, id).changes };
  }
  if (action === 'cancel') {
    read(`UPDATE agent_block_notices SET cleared=1 WHERE id=? AND turn IN (SELECT id FROM owned)
      AND NOT EXISTS(SELECT 1 FROM active a WHERE a.id=agent_block_notices.id)`).run(...args, id);
    return {};
  }
  if (action === 'withdraw') {
    return { claimed: !!read(`UPDATE agent_questions SET announced=2
      WHERE id=? AND id IN (SELECT id FROM withdrawn)`).run(...args, id).changes };
  }
  if (action !== 'read') throw Error('Unknown agent block action.');
  const pending = read(`SELECT a.id,a.title,a.harness,a.kind,substr(a.detail,1,400) AS detail,a.count
    FROM active a LEFT JOIN agent_block_notices n ON n.id=a.id
    WHERE n.id IS NULL AND a.requestId IN (SELECT value FROM json_each(?))`).all(...args, JSON.stringify(requests));
  const resolved = read(`SELECT n.id FROM agent_block_notices n JOIN owned o ON o.id=n.turn
    WHERE n.cleared=0 AND NOT EXISTS(SELECT 1 FROM active a WHERE a.id=n.id)`).all(...args).map(r => r.id);
  const open = read(`SELECT 1 FROM active a
    LEFT JOIN agent_block_notices n ON n.id=a.id LEFT JOIN agent_questions q ON q.id=a.id
    WHERE n.cleared=0 OR q.announced=1 LIMIT 1`).get(...args);
  return { pending, resolved, open: !!open, withdrawn: read('SELECT id FROM withdrawn').all(...args).map(r => r.id) };
}
