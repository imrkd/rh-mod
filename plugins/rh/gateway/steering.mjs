import { join, sep } from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { harnessDisplayName } from '../models.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const secretAnswerRefusal =
  'This agent is waiting on a secret question. Do not pass secrets through answer_agent; have the person answer it in the rh-mod Agents pane.';

export function isSecretQuestion(question) {
  const items = Array.isArray(question) ? question : question?.questions;
  return Array.isArray(items) && items.some((q) => q?.isSecret === true);
}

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

const noLongerWaiting = 'This agent is no longer waiting for an answer.';
const closedReason = (q) =>
  q?.answers != null
    ? 'This agent question already has an answer.'
    : !q || q.closed || q.state !== 'running' || q.discarded
      ? noLongerWaiting
      : '';

function validateAnswers(required, answers) {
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
  for (const q of required) {
    if (!q.options?.length || q.acceptsFreeText) continue;
    const match = answers.find((a) => a.id === q.id);
    const labels = q.options.map((o) => o.label);
    if (!labels.includes(match.answer))
      throw Error(
        'Answer for ' + q.id + ' must be one of the offered options: ' + labels.join(', ') + '.',
      );
  }
}

function loadOpenQuestion(db, root, { session, question }) {
  const read = db.prepare(
    `SELECT q.*,t.state,json_extract(j.route,'$.discarded') AS discarded
    FROM agent_questions q JOIN turns t ON q.turn=t.id
    JOIN agents j ON j.id=t.agent WHERE q.id=? AND (j.root=? OR instr(j.root,?)=1)`,
  );
  const args = [question, root, root.endsWith(sep) ? root : root + sep];
  const row = read.get(...args);
  if (!row) throw Error(noLongerWaiting);
  owned(db, row.turn, session);
  const reason = closedReason(row);
  if (reason) throw Error(reason);
  return { row, required: JSON.parse(row.questions), reread: () => read.get(...args) };
}

function secretChannelPath(home, id) {
  if (!home || !uuidPattern.test(String(id || '')))
    throw Error('This agent is no longer waiting for an answer.');
  return join(home, 'secret-channels', id + '.json');
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        req.destroy();
        reject(Error('Answer payload too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Error('Invalid answer payload.'));
      }
    });
    req.on('error', reject);
  });
}

// The harness supplies the question IDs. Answer only this outstanding request on this turn.
export async function askAgentQuestion(db, turn, questions, signal, { home, record } = {}) {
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
  if (!isSecretQuestion(items)) {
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

  // Secret answers travel strictly in memory over an authenticated loopback channel,
  // never through SQLite, logs, or Claude.
  if (!home) throw Error('A secret question requires a local data folder.');
  const token = randomBytes(32).toString('hex');
  const authorization = Buffer.from('Bearer ' + token);
  const maxBodyBytes = Math.min(2_200_000, items.length * 65536 + 16384);
  let settled = false;
  let result;
  let wake;
  const delivered = new Promise((resolve) => { wake = resolve; });

  const server = createServer(async (req, res) => {
    const key = Buffer.from(req.headers.authorization || '');
    if (req.method !== 'POST' || req.url !== '/' || key.length !== authorization.length ||
        !timingSafeEqual(key, authorization)) {
      res.writeHead(403).end();
      return;
    }
    let payload;
    try {
      payload = await readJsonBody(req, maxBodyBytes);
      validateAnswers(items, payload?.answers);
    } catch (error) {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error.message }));
      return;
    }
    if (settled) {
      res.writeHead(409, { 'content-type': 'application/json' }).end(
        JSON.stringify({ error: 'This agent question already has an answer.' }),
      );
      return;
    }
    const redactedRecord = JSON.stringify(
      Object.fromEntries(items.map((q) => [q.id, { answered: true, secret: true }])),
    );
    const changed = db
      .prepare(
        `UPDATE agent_questions SET answers=?, closed=1 WHERE id=? AND closed=0 AND answers IS NULL
      AND EXISTS(SELECT 1 FROM turns t JOIN agents j ON j.id=t.agent WHERE t.id=? AND t.state='running'
        AND json_extract(j.route,'$.discarded') IS NULL)`,
      )
      .run(redactedRecord, id, turn);
    if (!changed.changes) {
      const current = db.prepare('SELECT answers,closed FROM agent_questions WHERE id=?').get(id);
      const already = current?.answers != null;
      res.writeHead(already ? 409 : 410, { 'content-type': 'application/json' }).end(
        JSON.stringify({ error: already ? 'This agent question already has an answer.' : noLongerWaiting }),
      );
      return;
    }
    settled = true;
    record?.('secret-answered', id, 'Secret answered in the pane (value not stored).');
    const formatted = Object.fromEntries(payload.answers.map((a) => [a.id, { answers: [a.answer] }]));
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({ answered: true }),
      () => {
        result = formatted;
        wake();
      },
    );
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 10_000;
  server.maxConnections = 8;

  const channelDir = join(home, 'secret-channels');
  const channelFile = secretChannelPath(home, id);
  let inserted = false;
  try {
    await new Promise((ok, fail) => {
      server.once('error', fail);
      server.listen(0, '127.0.0.1', ok);
    });
    await mkdir(channelDir, { recursive: true, mode: 0o700 });
    await writeFile(channelFile, JSON.stringify({ port: server.address().port, token }), { mode: 0o600, flag: 'wx' });
    signal.throwIfAborted();
    const rowInserted = db.prepare(`INSERT INTO agent_questions(id,turn,questions)
      SELECT ?,t.id,? FROM turns t JOIN agents j ON j.id=t.agent WHERE t.id=? AND t.state='running'
        AND json_extract(j.route,'$.discarded') IS NULL`).run(id, JSON.stringify(items), turn);
    if (!rowInserted.changes) throw Error(noLongerWaiting);
    inserted = true;
    for (;;) {
      signal.throwIfAborted();
      if (result) return result;
      const row = db.prepare('SELECT closed FROM agent_questions WHERE id=?').get(id);
      if (!row || row.closed) throw Error('Agent question closed.');
      await Promise.race([delivered, delay(150, undefined, { signal })]);
    }
  } finally {
    if (inserted) db.prepare('UPDATE agent_questions SET closed=1 WHERE id=?').run(id);
    await rm(channelFile, { force: true }).catch(() => {});
    if (server.listening) {
      const closed = new Promise((done) => server.close(done));
      if (!settled) server.closeAllConnections();
      else setTimeout(() => server.closeAllConnections(), 200).unref();
      await closed;
    }
  }
}

export function answerAgent(db, root, { session, question, answers }) {
  const { row, required, reread } = loadOpenQuestion(db, root, { session, question });
  if (isSecretQuestion(required)) throw Error(secretAnswerRefusal);
  validateAnswers(required, answers);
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
  if (!changed.changes) throw Error(closedReason(reread()) || noLongerWaiting);
  return { answered: true };
}

export async function answerSecret(ctx, { session, question, answers }) {
  const { db, root, home } = ctx;
  const { row, required, reread } = loadOpenQuestion(db, root, { session, question });
  if (!isSecretQuestion(required)) throw Error('Use answer-agent for non-secret questions.');
  validateAnswers(required, answers);
  let channel;
  try {
    channel = JSON.parse(await readFile(secretChannelPath(home, row.id), 'utf8'));
  } catch {
    throw Error(closedReason(reread()) || noLongerWaiting);
  }
  if (!Number.isSafeInteger(channel?.port) || channel.port < 1 || typeof channel?.token !== 'string' || !channel.token)
    throw Error(closedReason(reread()) || noLongerWaiting);
  const payload = JSON.stringify({ answers });
  let status, bodyText;
  try {
    ({ status, bodyText } = await new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: channel.port,
          method: 'POST',
          path: '/',
          headers: {
            authorization: 'Bearer ' + channel.token,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            connection: 'close',
          },
          timeout: 5000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => resolve({ status: res.statusCode || 500, bodyText: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('timeout', () => req.destroy(Error('Timed out delivering secret answer.')));
      req.on('error', reject);
      req.end(payload);
    }));
  } catch {
    throw Error(closedReason(reread()) || noLongerWaiting);
  }
  if (status === 200) return { answered: true };
  let parsed;
  try { parsed = JSON.parse(bodyText); } catch { /* ignore */ }
  throw Error(parsed?.error || closedReason(reread()) || noLongerWaiting);
}
