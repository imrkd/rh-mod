import { createHash } from 'node:crypto';

const agentIds = 'SELECT id FROM agents WHERE root=?';
const selected = `SELECT id FROM turns WHERE agent IN (${agentIds})`;
const batches = `SELECT batch FROM turns WHERE agent IN (${agentIds})`;

// Count what clearing one project's history removes: every agent record, and with it
// the worktree and branch of each. With a confirmation, also require that nothing is
// active and that the history is the one reviewed.
export function projectHistory(db, root, confirmation) {
  const rows = db.prepare(`SELECT j.id, count(t.id) turns, max(t.id) latest, max(t.ended) ended,
    max(CASE WHEN t.state IN ('running','queued','stopping') THEN 1 ELSE 0 END) active
    FROM agents j LEFT JOIN turns t ON t.agent=j.id WHERE j.root=? GROUP BY j.id ORDER BY j.id`).all(root);
  const agents = rows.length;
  const turns = rows.reduce((n, row) => n + row.turns, 0);
  const token = createHash('sha256').update(JSON.stringify([root, rows])).digest('hex');
  const busy = rows.some(row => row.active) || Boolean(
    db.prepare('SELECT 1 FROM run_owners WHERE root=? LIMIT 1').get(root)
  );
  const preview = { project: root, agents, turns, busy, token };
  if (confirmation === undefined) return preview;
  if (busy) throw Error('Finish or stop active assignments before clearing their history.');
  if (token !== confirmation) throw Error('Project activity changed. Review the current count before clearing it.');
  return preview;
}

// Delete the agent records for one project. The caller removes the files they point to first.
export function deleteProjectHistory(db, root) {
  // Keep only request deduplication data so a retry from an old chat cannot
  // launch a second agent after its reply has been cleared.
  db.prepare(`DELETE FROM receipt_owners WHERE root=? AND op IN
    (SELECT op FROM receipts WHERE root=? AND batch IN (${batches}))`).run(root, root, root);
  db.prepare(`UPDATE receipts SET batch='cleared' WHERE root=? AND batch IN (${batches})`).run(root, root);
  for (const [column, tables] of [
    ['turn_id', ['turn_evidence', 'turn_silence', 'turn_gateway_revisions', 'observations']],
    ['turn', ['agent_permissions', 'agent_permission_targets', 'turn_instructions', 'agent_questions', 'agent_block_notices', 'native_task_monitor_returns']],
  ]) {
    for (const table of tables) db.prepare(`DELETE FROM ${table} WHERE ${column} IN (${selected})`).run(root);
  }
  for (const table of ['chat_returns', 'run_bases'])
    db.prepare(`DELETE FROM ${table} WHERE batch IN (${batches})`).run(root);
  for (const table of ['agent_worktrees', 'session_cost', 'turns'])
    db.prepare(`DELETE FROM ${table} WHERE agent IN (${agentIds})`).run(root);
  db.prepare('DELETE FROM native_tasks WHERE root=?').run(root);
  db.prepare('DELETE FROM agents WHERE root=?').run(root);
}
