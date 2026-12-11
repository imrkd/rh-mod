import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { descendantPrefix } from './database.mjs';
import { closePendingTurnPermissions } from './turn-store.mjs';

// A batch has one local runner. Its PID is used only to establish absence.
// A quiet or reused PID cannot prove that a prompt failed, or authorize a replay.
export const silenceMs = 90000;

export function observedState(turn, time = Date.now()) {
  if (
    ['running', 'stopping', 'queued'].includes(turn.state) &&
    time - (turn.heartbeat || turn.created) > silenceMs
  )
    return 'unknown';
  return turn.state;
}

export class UnknownOutcome extends Error {}

function processGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e.code === 'ESRCH';
  }
}

async function readProcessStatus(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return { alive: false, start: null };
  try {
    process.kill(pid, 0);
  } catch {
    return { alive: false, start: null };
  }
  if (process.platform === 'linux') {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      if (end === -1) return { alive: true, start: null };
      const fields = stat.slice(end + 2).split(' ');
      if (fields[0] === 'Z') return { alive: false, start: null };
      return { alive: true, start: fields[19] || null };
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ESRCH') return { alive: false, start: null };
      return { alive: true, start: null };
    }
  }
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'stat=,lstart=', '-p', String(pid)], {
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 2000,
    }, (error, stdout) => {
      if (error) {
        if (error.code === 'ENOENT' || error.killed) return resolve({ alive: true, start: null });
        return resolve({ alive: false, start: null });
      }
      const match = String(stdout || '').trim().match(/^(\S+)\s+(.+)$/);
      if (!match) return resolve({ alive: false, start: null });
      if (match[1].includes('Z')) return resolve({ alive: false, start: null });
      resolve({ alive: true, start: match[2].trim() || null });
    });
  });
}

export async function processStart(pid) {
  const status = await readProcessStatus(pid);
  return status.alive ? status.start : null;
}

export async function ownerProcessAlive(pid, expectedStart) {
  const status = await readProcessStatus(pid);
  if (!status.alive) return false;
  if (expectedStart && status.start && status.start !== expectedStart) return false;
  return true;
}

function interrupted(turn) {
  if (turn.savedReply)
    return [
      'unknown',
      'The agent’s answer was saved. The gateway exited before it finished recording edits.',
    ];
  if (turn.accepted)
    return [
      'unknown',
      'The gateway exited after the agent accepted the assignment. Its final outcome is unknown.',
    ];
  if (turn.sent)
    return [
      'unknown',
      'The gateway exited during dispatch. The agent may have received the assignment.',
    ];
  return [
    'failed',
    'The gateway exited before sending this assignment.',
  ];
}

// Read-only views can reconcile local records. Reconciliation never starts an agent.
export function reconcileRunners(db, root, time = Date.now()) {
  const runners = db.prepare('SELECT batch,pid,created FROM run_owners WHERE root=? OR instr(root,?)=1').all(root, descendantPrefix(root));
  for (const { batch, pid, created } of runners) {
    if (pid === null ? time - created < silenceMs : !processGone(pid)) continue;
    db.exec('BEGIN IMMEDIATE');
    try {
      // A delayed child may have claimed the batch since the initial read.
      const claimed = db
        .prepare('DELETE FROM run_owners WHERE batch=? AND pid IS ? AND created=?')
        .run(batch, pid, created);
      if (claimed.changes) {
        db.prepare(`UPDATE turn_instructions SET state=CASE state WHEN 'pending' THEN 'inactive' ELSE 'unconfirmed' END
          WHERE state IN ('pending','sending') AND turn IN (SELECT id FROM turns WHERE batch=?)`).run(batch);
        db.prepare('UPDATE agent_questions SET closed=1 WHERE closed=0 AND turn IN (SELECT id FROM turns WHERE batch=?)').run(batch);
        const unfinished = db
          .prepare(
            `SELECT t.id,t.reply IS NOT NULL AS savedReply,
          EXISTS(SELECT 1 FROM observations o WHERE o.turn_id=t.id AND o.kind='dispatching') sent,
          EXISTS(SELECT 1 FROM observations o WHERE o.turn_id=t.id AND o.kind='accepted') accepted
          FROM turns t WHERE t.batch=? AND t.state IN ('queued','running','stopping')`,
          )
          .all(batch);
        const close = db.prepare(
          'UPDATE turns SET state=?,error=?,ended=coalesce(heartbeat,created),event=NULL WHERE id=?',
        );
        for (const turn of unfinished) {
          close.run(...interrupted(turn), turn.id);
          closePendingTurnPermissions(db, turn.id);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}
