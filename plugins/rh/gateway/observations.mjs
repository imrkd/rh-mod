import { basename, dirname, normalize } from 'node:path';
import { stepFacts } from './agent-steps.mjs';
import { utf8Prefix } from './text-preview.mjs';

const ACTIVITY_PAGE_SIZE = 16;
const MESSAGE_BYTES = 131072;
export const ACTIVITY_RESPONSE_BYTES = 1500000;

// Offsets are bytes so embedded NULs survive SQLite reads. Never split a UTF-8 character.
function messageChunk(content, offset = 0, limit = MESSAGE_BYTES) {
  const {text:body,bytes} = utf8Prefix(content.data, limit);
  const next = offset + bytes;
  return { body, ...(next < content.size ? { more: next } : {}) };
}

// The pane reads newest pages first, but each page is returned in assignment order.
// Bodies are selected only for the requested page, rather than materializing the transcript
// on every refresh. A page also carries the heading of every turn it intersects.
export function activityPage(db, root, run, agentId = '', owner = '', kind = 'all', offset = 0, budget = ACTIVITY_RESPONSE_BYTES) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Choose a nonnegative activity offset.');
  // A page can carry both the event and its turn heading, even when JSON
  // escaping expands every byte to six. Leave room for their references.
  const previewBytes = Math.max(4096, Math.min(MESSAGE_BYTES, Math.floor((budget - 8192) / 12)));
  const group = `CASE WHEN kind LIKE 'skill-%' THEN 'skills'
    WHEN kind LIKE 'permission-%' OR kind='agent-input-required' THEN 'permissions'
    WHEN kind='tool-call' THEN 'tools'
    WHEN kind IN ('assignment','follow-up','reply','commentary','partial-answer') THEN 'messages'
    ELSE 'other' END`;
  const base = `WITH firsts AS (
      SELECT j.id agentId,min(t.id) firstId FROM agents j JOIN turns t ON t.agent=j.id
      WHERE j.root=? GROUP BY j.id
    ), visible AS (
      SELECT t.id,t.agent agentId,t.created,t.started,t.ended,t.state,
        t.reply IS NOT NULL AND t.reply<>'' hasReply,t.error IS NOT NULL AND t.error<>'' hasError,t.id=f.id first,
        json_extract(j.route,'$.harness') agent
      FROM firsts x JOIN turns f ON f.id=x.firstId JOIN turns t ON t.agent=x.agentId JOIN agents j ON j.id=x.agentId
      WHERE f.batch=? AND (?='' OR x.agentId=?) AND (?='' OR EXISTS (
        SELECT 1 FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
        WHERE r.batch=t.batch AND r.root=j.root AND o.session=?))
    ), numbered AS (
      SELECT *,row_number() OVER (PARTITION BY agentId ORDER BY id) turn FROM visible
    ), events AS (
      SELECT id turnId,agentId,agent,turn,
        CASE WHEN first THEN 'assignment' ELSE 'follow-up' END kind,
        coalesce(started,created) at,'heading' eventKey,0 section,0 seq,NULL observationId
      FROM numbered
      UNION ALL
      SELECT t.id,t.agentId,t.agent,t.turn,o.kind,o.at,o.event_key,1,o.rowid,o.rowid
      FROM numbered t JOIN observations o ON o.turn_id=t.id
      WHERE o.kind NOT IN ('accepted','dispatching','edit-total','tool-step')
      UNION ALL
      SELECT id,agentId,agent,turn,'reply',coalesce(ended,started,created),'reply',2,0,NULL
      FROM numbered WHERE hasReply
      UNION ALL
      SELECT id,agentId,agent,turn,state,coalesce(ended,started,created),'error',3,0,NULL
      FROM numbered WHERE state IN ('failed','unknown') AND hasError
    )`;
  const args = [root, run, agentId, agentId, owner, owner];
  if (!db.prepare(base + ' SELECT 1 FROM numbered LIMIT 1').get(...args)) return null;
  const where = kind === 'all' || !kind ? '' : ` WHERE (${group})=?`;
  const filter = where ? [kind] : [];
  const total = db.prepare(base + ' SELECT count(*) total FROM events' + where).get(...args, ...filter).total;
  const order = agentId ? 'turnId DESC,at DESC,section DESC,seq DESC' : 'at DESC,turnId DESC,section DESC,seq DESC';
  const rows = db.prepare(base + ` SELECT * FROM events${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...args, ...filter, ACTIVITY_PAGE_SIZE, offset).reverse();
  const headers = new Map();
  for (const row of rows) if (!headers.has(row.turnId)) headers.set(row.turnId, row);
  const heading = db.prepare(`SELECT substr(CAST(input AS BLOB),1,?) data,length(CAST(input AS BLOB)) size,id=(SELECT min(id) FROM turns WHERE agent=?) first
    FROM turns WHERE id=?`);
  const turns = [...headers.values()].map(row => {
    const h = heading.get(previewBytes + 4, row.agentId, row.turnId), chunk = messageChunk(h, 0, previewBytes);
    return { agentId: row.agentId, turn: row.turn, turnId: row.turnId,
      kind: h.first ? 'assignment' : 'follow-up', ...chunk,
      ...(chunk.more ? { message: { turnId: row.turnId, kind: 'heading' } } : {}) };
  });
  const byTurn = new Map(turns.map(turn => [turn.turnId, turn]));
  const observation = db.prepare(`SELECT substr(CAST(o.body AS BLOB),1,?) data,length(CAST(o.body AS BLOB)) size,s.body stepBody FROM observations o
    LEFT JOIN observations s ON s.turn_id=o.turn_id AND s.kind='tool-step' AND s.event_key=o.event_key AND o.kind='tool-call'
    WHERE o.rowid=?`);
  const reply = db.prepare('SELECT substr(CAST(reply AS BLOB),1,?) data,length(CAST(reply AS BLOB)) size FROM turns WHERE id=?');
  const error = db.prepare('SELECT substr(CAST(error AS BLOB),1,?) data,length(CAST(error AS BLOB)) size FROM turns WHERE id=?');
  const items = rows.map(row => {
    const content = row.section === 0 ? byTurn.get(row.turnId)
      : row.section === 1 ? observation.get(previewBytes + 4, row.observationId)
        : (row.section === 2 ? reply : error).get(previewBytes + 4, row.turnId);
    const chunk = row.section === 0 ? { body: content.body, ...(content.more ? { more: content.more } : {}) } :
      messageChunk(content, 0, previewBytes);
    return { agentId: row.agentId, agent: row.agent, turn: row.turn, turnId: row.turnId,
      id: `${row.turnId}/${row.kind}/${row.eventKey}`, kind: row.kind, at: row.at, ...chunk,
      ...(content.stepBody ? { step: stepFacts(content.stepBody) } : {}),
      ...(chunk.more ? { message: content.message || { turnId: row.turnId, kind: row.kind, eventKey: row.eventKey } } : {}) };
  });
  // A page of many large messages must still fit through the host's process response.
  let bytes = 0;
  const kept = [], includedTurns = new Set();
  for (const item of items.reverse()) {
    const turn = byTurn.get(item.turnId);
    const size = Buffer.byteLength(JSON.stringify(item)) + (includedTurns.has(item.turnId) ? 0 : Buffer.byteLength(JSON.stringify(turn)));
    if (kept.length && bytes + size > budget) break;
    kept.push(item);
    includedTurns.add(item.turnId);
    bytes += size;
  }
  kept.reverse();
  return { run, total, events: kept, turns: turns.filter(turn => includedTurns.has(turn.turnId)),
    ...(offset + kept.length < total ? { next_offset: offset + kept.length } : {}) };
}

// Remaining text is fetched only after the person opens an exceptionally large message.
export function activityMessageChunk(db, root, run, agentId, owner, message, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(message?.turnId) || message.turnId < 1)
    throw Error('Choose a valid activity message and offset.');
  const allowed = db.prepare(`SELECT 1 FROM agents j JOIN turns t ON t.agent=j.id
    WHERE j.root=? AND j.id=? AND t.id=?
      AND (SELECT batch FROM turns WHERE agent=j.id ORDER BY id LIMIT 1)=?
      AND (?='' OR EXISTS (SELECT 1 FROM receipts r JOIN receipt_owners o ON o.root=r.root AND o.op=r.op
        WHERE r.batch=t.batch AND r.root=j.root AND o.session=?))`).get(root, agentId, message.turnId, run, owner, owner);
  if (!allowed) throw Error('This activity message is unavailable.');
  let content;
  if (message.kind === 'heading')
    content = db.prepare('SELECT substr(CAST(input AS BLOB),?,?) data,length(CAST(input AS BLOB)) size FROM turns WHERE id=?').get(offset + 1, MESSAGE_BYTES + 4, message.turnId);
  else if (message.kind === 'reply' && message.eventKey === 'reply')
    content = db.prepare('SELECT substr(CAST(reply AS BLOB),?,?) data,length(CAST(reply AS BLOB)) size FROM turns WHERE id=?').get(offset + 1, MESSAGE_BYTES + 4, message.turnId);
  else if (['failed', 'unknown'].includes(message.kind) && message.eventKey === 'error')
    content = db.prepare('SELECT substr(CAST(error AS BLOB),?,?) data,length(CAST(error AS BLOB)) size FROM turns WHERE id=? AND state=?')
      .get(offset + 1, MESSAGE_BYTES + 4, message.turnId, message.kind);
  else if (typeof message.kind === 'string' && typeof message.eventKey === 'string' &&
      !['accepted', 'dispatching', 'edit-total', 'tool-step'].includes(message.kind))
    content = db.prepare('SELECT substr(CAST(body AS BLOB),?,?) data,length(CAST(body AS BLOB)) size FROM observations WHERE turn_id=? AND kind=? AND event_key=?')
      .get(offset + 1, MESSAGE_BYTES + 4, message.turnId, message.kind, message.eventKey);
  if (!content || content.size === null) throw Error('This activity message is unavailable.');
  const chunk = messageChunk(content, offset);
  return { body: chunk.body, ...(chunk.more ? { next_offset: chunk.more } : {}) };
}

// Keep skill evidence at the granularity the harness vouches for, and never a tool's arguments.
// A step's label, recorded by agent-steps.mjs, keeps the one argument that names its target.
export function skillReadName(file) {
  if (typeof file !== 'string' || !file || file.includes('\0')) return '';
  const path = normalize(file).replaceAll('\\', '/');
  if (!/(^|\/)skills\/[^/]+\/SKILL\.md$/i.test(path)) return '';
  return basename(dirname(path)).slice(0, 140);
}

export function skillProbe(record) {
  const calls = new Map();
  const report = (id, paths) => {
    const seen = new Set();
    for (const file of paths) {
      const name = skillReadName(file);
      if (name && !seen.has(name)) {
        record('skill-opened', id + '/' + name, name);
        seen.add(name);
      }
    }
  };
  return {
    codex(item) {
      if (
        !item?.id ||
        item.type !== 'commandExecution' ||
        item.status !== 'completed' ||
        item.exitCode !== 0
      )
        return;
      report(
        item.id,
        (item.commandActions || []).filter((a) => a.type === 'read').map((a) => a.path),
      );
    },
    acp(u) {
      if (!u.toolCallId || !['tool_call', 'tool_call_update'].includes(u.sessionUpdate)) return;
      const prior = calls.get(u.toolCallId) || {};
      const call = {
        kind: u.kind ?? prior.kind,
        status: u.status ?? prior.status,
        path: u.rawInput?.filePath ?? u.rawInput?.path ?? prior.path,
        locations: u.locations?.map((loc) => loc.path) ?? prior.locations,
        tool: u._meta?.opencode?.tool ?? prior.tool,
        name: u.rawInput?.name ?? prior.name,
      };
      if (call.status === 'failed') {
        calls.delete(u.toolCallId);
        return;
      }
      if (call.status !== 'completed') {
        calls.set(u.toolCallId, call);
        return;
      }
      calls.delete(u.toolCallId);
      if (call.kind === 'read') {
        report(u.toolCallId, [call.path, ...(call.locations || [])]);
      }
      // OpenCode explicitly names this tool in its ACP metadata.
      if (
        call.tool === 'skill' &&
        typeof call.name === 'string' &&
        /^[\w./-]{1,140}$/.test(call.name)
      ) {
        record('skill-invoked', u.toolCallId + '/invoke', call.name);
      }
    },
  };
}
