import { sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { harnessDisplayName } from '../models.js';

export const steeringSchema = `
  CREATE TABLE IF NOT EXISTS turn_instructions (
    id TEXT PRIMARY KEY, turn INTEGER NOT NULL, session TEXT NOT NULL, message TEXT NOT NULL,
    state TEXT NOT NULL, detail TEXT
  );
  CREATE INDEX IF NOT EXISTS instructions_by_turn ON turn_instructions(turn);
  CREATE TABLE IF NOT EXISTS "agent_questions" (
    id TEXT PRIMARY KEY, turn INTEGER NOT NULL, questions TEXT NOT NULL, answers TEXT, announced INTEGER DEFAULT 0, closed INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS questions_by_turn ON agent_questions(turn);`;

export function turnOwner(db, turn) {
  return db
    .prepare(
      `SELECT o.session FROM turns t JOIN agents j ON j.id=t.agent
    JOIN receipts r ON t.batch=r.batch AND r.root=j.root
    JOIN receipt_owners o ON o.root=r.root AND o.op=r.op WHERE t.id=?`,
    )
    .get(turn)?.session;
}

function owned(db, turn, session) {
  if (!session || turnOwner(db, turn) !== session)
    throw Error('Use the Claude conversation that assigned this turn.');
}

export function instructionReceipts(db, turn) {
  return db
    .prepare('SELECT id,state,detail FROM turn_instructions WHERE turn=? ORDER BY rowid')
    .all(turn);
}

export function queueInstruction(db, agent, { turn, message, requestId, session }) {
  // The pane names the agent only. Its latest turn is the one that can still be steered.
  turn ??= db.prepare('SELECT MAX(id) AS id FROM turns WHERE agent=?').get(agent.id)?.id;
  const target = db.prepare('SELECT state FROM turns WHERE agent=? AND id=?').get(agent.id, turn);
  if (!target) throw Error('Choose a turn belonging to this agent.');
  owned(db, turn, session);
  const adapter = JSON.parse(agent.route).adapter;
  if (!['Codex', 'OpenCode', 'agy'].includes(adapter))
    throw Error('Active steering requires a live Codex, OpenCode or Antigravity agent. Send a follow-up after this agent finishes.');
  const id = requestId || randomUUID();
  const read = db.prepare('SELECT * FROM turn_instructions WHERE id=?');
  db.prepare(
    `INSERT OR IGNORE INTO turn_instructions(id,turn,session,message,state)
    SELECT ?,id,?,?,CASE WHEN state='running' THEN 'pending' ELSE 'inactive' END FROM turns WHERE id=?`,
  ).run(id, session, message, turn);
  const prior = read.get(id);
  if (prior.turn !== turn || prior.message !== message || prior.session !== session)
    throw Error('This request ID already names a different instruction.');
  return { id, turn };
}

export async function waitForInstruction(db, { id, turn }) {
  const read = db.prepare('SELECT state,detail FROM turn_instructions WHERE id=?');
  const deadline = Date.now() + 2400;
  for (;;) {
    let { state, detail } = read.get(id);
    if (['pending', 'sending'].includes(state)) {
      const running =
        db.prepare('SELECT state FROM turns WHERE id=?').get(turn)?.state === 'running';
      const hasRunner =
        !running &&
        db
          .prepare('SELECT 1 FROM run_owners u JOIN turns t ON t.batch=u.batch WHERE t.id=?')
          .get(turn);
      if (!running && !hasRunner) {
        const final = state === 'pending' ? 'inactive' : 'unconfirmed';
        db.prepare('UPDATE turn_instructions SET state=? WHERE id=? AND state=?').run(
          final,
          id,
          state,
        );
        continue;
      }
      if (Date.now() < deadline) {
        await delay(80);
        continue;
      }
    }
    return { instruction: id, turn, state, ...(detail ? { detail } : {}) };
  }
}

export function steer(db, agent, input) {
  return waitForInstruction(db, queueInstruction(db, agent, input));
}

// Only the process driving this turn can send on its open transport. Claim once, even after a crash.
export function instructionDelivery(db, turn) {
  let deliver,
    busy = false,
    current;
  const update = db.prepare(
    "UPDATE turn_instructions SET state=?,detail=? WHERE id=? AND state='sending'",
  );
  async function poll() {
    if (!deliver || busy) return;
    const row = db
      .prepare(
        "SELECT id,message FROM turn_instructions WHERE turn=? AND state='pending' ORDER BY rowid LIMIT 1",
      )
      .get(turn);
    if (
      !row ||
      !db
        .prepare("UPDATE turn_instructions SET state='sending' WHERE id=? AND state='pending'")
        .run(row.id).changes
    )
      return;
    busy = true;
    try {
      const outcome = await deliver(row.message, row.id);
      if (typeof outcome === 'string') update.run(outcome, null, row.id);
      else update.run(outcome.state, outcome.detail, row.id);
    } catch (error) {
      update.run('unconfirmed', String(error.message).slice(0, 300), row.id);
    } finally {
      busy = false;
    }
  }
  return {
    attach(fn) {
      deliver = fn;
    },
    poll() {
      if (!busy) current = poll();
    },
    async close() {
      deliver = undefined;
      await current;
      db.prepare(
        "UPDATE turn_instructions SET state='inactive' WHERE turn=? AND state='pending'",
      ).run(turn);
    },
  };
}

export function pendingQuestion(db, turn, unannounced = false) {
  const row = db
    .prepare(
      `SELECT q.id,q.questions,j.brief,j.route,j.model FROM agent_questions q
      JOIN turns t ON t.id=q.turn JOIN agents j ON j.id=t.agent
      WHERE q.turn=? AND q.closed=0 AND q.answers IS NULL AND json_extract(j.route,'$.discarded') IS NULL` +
        (unannounced ? ' AND q.announced=0' : '') +
        ' ORDER BY q.rowid LIMIT 1',
    )
    .get(turn);
  if (!row) return;
  const route = JSON.parse(row.route);
  const title = route.taskSummary || row.brief.trim().replace(/\s+/g, ' ').slice(0, 100) || 'Agent assignment';
  return {
    id: row.id,
    agent: { title, harness: harnessDisplayName(route.adapter || route.harness), model: row.model || route.model },
    questions: JSON.parse(row.questions),
  };
}

// The harness supplies the question IDs. Answer only this outstanding request on this turn.
export async function askAgentQuestion(db, turn, questions, signal) {
  if (!turnOwner(db, turn))
    throw Error('An agent question needs an originating Claude conversation.');
  if (
    !Array.isArray(questions) ||
    !questions.length ||
    questions.some((q) => typeof q?.id !== 'string' || !q.id || typeof q.question !== 'string' || !q.question.trim() ||
      (q.options != null && (!Array.isArray(q.options) || q.options.some(o =>
        typeof o?.label !== 'string' || typeof o.description !== 'string')))) ||
    new Set(questions.map(q => q.id)).size !== questions.length
  )
    throw Error('Invalid agent question.');
  const bytes = Buffer.byteLength(JSON.stringify(questions));
  if (questions.length > 32 || bytes > 12000)
    throw Error('The agent’s question request was too large to show (' + questions.length + ' questions, ' +
      bytes.toLocaleString('en-US') + ' bytes).');
  // Codex's request is single-select. A question with no choices is free text;
  // with choices, Codex explicitly supplies isOther for custom answers.
  const items = questions.map(q => ({
    id: q.id, header: q.header, question: q.question, options: q.options ?? [],
    multiSelect: false, acceptsFreeText: !q.options?.length || q.isOther === true,
    ...(q.isSecret ? { isSecret: true } : {}),
  }));
  const id = randomUUID();
  signal.throwIfAborted();
  const inserted = db.prepare(`INSERT INTO agent_questions(id,turn,questions)
    SELECT ?,t.id,? FROM turns t JOIN agents j ON j.id=t.agent WHERE t.id=? AND t.state='running'
      AND json_extract(j.route,'$.discarded') IS NULL`).run(id, JSON.stringify(items), turn);
  if (!inserted.changes) throw Error('This agent is no longer waiting for an answer.');
  try {
    for (;;) {
      signal.throwIfAborted();
      const row = db.prepare('SELECT answers,closed FROM agent_questions WHERE id=?').get(id);
      if (!row || row.closed) throw Error('Agent question closed.');
      if (row.answers) return JSON.parse(row.answers);
      await delay(150, undefined, { signal });
    }
  } finally {
    db.prepare('UPDATE agent_questions SET closed=1 WHERE id=?').run(id);
  }
}

export function answerAgent(db, root, { session, question, answers }) {
  const read = db.prepare(
    `SELECT q.*,t.state,json_extract(j.route,'$.discarded') AS discarded
    FROM agent_questions q JOIN turns t ON q.turn=t.id
    JOIN agents j ON j.id=t.agent WHERE q.id=? AND (j.root=? OR instr(j.root,?)=1)`,
  );
  const args = [question, root, root.endsWith(sep) ? root : root + sep];
  const row = read.get(...args);
  const noLongerWaiting = 'This agent is no longer waiting for an answer.';
  const closedReason = q => q?.answers != null ? 'This agent question already has an answer.'
    : !q || q.closed || q.state !== 'running' || q.discarded ? noLongerWaiting : '';
  if (!row) throw Error(noLongerWaiting);
  owned(db, row.turn, session);
  const reason = closedReason(row);
  if (reason) throw Error(reason);
  const required = JSON.parse(row.questions);
  if (
    !Array.isArray(answers) ||
    answers.length !== required.length ||
    required.some(
      (q) =>
        !answers.some(
          (a) =>
            a?.id === q.id &&
            typeof a.answer === 'string' &&
            a.answer.trim() &&
            a.answer.length <= 64000,
        ),
    )
  )
    throw Error('Provide one answer for each question ID.');
  const formatted = JSON.stringify(
    Object.fromEntries(answers.map((a) => [a.id, { answers: [a.answer] }])),
  );
  const changed = db
    .prepare(
      `UPDATE agent_questions SET answers=? WHERE id=? AND closed=0 AND answers IS NULL
    AND EXISTS(SELECT 1 FROM turns t JOIN agents j ON j.id=t.agent WHERE t.id=? AND t.state='running'
      AND json_extract(j.route,'$.discarded') IS NULL)`,
    )
    .run(formatted, question, row.turn);
  if (!changed.changes) throw Error(closedReason(read.get(...args)) || noLongerWaiting);
  return { answered: true };
}
