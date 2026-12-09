import { steeringSchema } from './steering.mjs';
import { sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { accountSchema } from './claude-accounts.mjs';
import { disabledHarnessSchema } from './disabled-harnesses.mjs';
import { harnessAuthSchema } from './harness-auth.mjs';
import { lockSchema } from './store-locks.mjs';
import { priceCacheSchema } from './model-prices.mjs';
import { scoreCacheSchema } from './model-scores.mjs';
import { storeRefusal } from '../store-refusal.js';

// A turn is one prompt in an agent's session. A batch identifies the request and runner for
// one turn. A run is the assignment transcript across turns, keyed by the first turn's batch.
const schema = `CREATE TABLE IF NOT EXISTS "agents"(id TEXT PRIMARY KEY,root TEXT NOT NULL,brief TEXT NOT NULL,route TEXT NOT NULL,thread TEXT,model TEXT);
CREATE TABLE IF NOT EXISTS turns(id INTEGER PRIMARY KEY,agent TEXT NOT NULL,batch TEXT NOT NULL,input TEXT NOT NULL,state TEXT NOT NULL,
 created INTEGER NOT NULL,started INTEGER,ended INTEGER,heartbeat INTEGER,reply TEXT,usage TEXT,context TEXT,event TEXT,error TEXT);
CREATE INDEX IF NOT EXISTS agents_by_root ON agents(root);
CREATE INDEX IF NOT EXISTS turns_by_agent ON turns(agent,id);
CREATE UNIQUE INDEX IF NOT EXISTS turns_by_batch ON turns(batch);
CREATE TABLE IF NOT EXISTS run_owners(batch TEXT PRIMARY KEY,root TEXT NOT NULL,created INTEGER NOT NULL,pid INTEGER);
CREATE INDEX IF NOT EXISTS run_owners_by_root ON run_owners(root);
CREATE TABLE IF NOT EXISTS chat_returns(batch TEXT PRIMARY KEY,state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS native_tasks(root TEXT NOT NULL,session TEXT NOT NULL,native_id TEXT NOT NULL,
 agent TEXT NOT NULL,op TEXT NOT NULL,turn INTEGER NOT NULL,PRIMARY KEY(root,session,native_id));
CREATE TABLE IF NOT EXISTS native_task_monitor_returns(turn INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS run_bases(batch TEXT PRIMARY KEY, origin TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS "agent_worktrees"(agent TEXT PRIMARY KEY, space TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS turn_evidence(turn_id INTEGER PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS turn_silence(turn_id INTEGER PRIMARY KEY, model TEXT NOT NULL, milliseconds INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS turn_gateway_revisions(turn_id INTEGER PRIMARY KEY, revision TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS "agent_permissions"(id TEXT PRIMARY KEY,turn INTEGER NOT NULL,description TEXT NOT NULL,rule TEXT,decision TEXT);
CREATE INDEX IF NOT EXISTS pending_agent_permissions ON agent_permissions(turn) WHERE decision IS NULL;
CREATE TABLE IF NOT EXISTS agent_block_notices(id TEXT PRIMARY KEY,turn INTEGER NOT NULL,cleared INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS "agent_permission_targets"(turn INTEGER PRIMARY KEY,project TEXT NOT NULL,adapter TEXT NOT NULL,profile TEXT NOT NULL,label TEXT NOT NULL,assignment INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS "agent_project_approvals"(id TEXT PRIMARY KEY,project TEXT NOT NULL,adapter TEXT NOT NULL,profile TEXT NOT NULL,label TEXT NOT NULL,rule TEXT NOT NULL,UNIQUE(project,adapter,profile,rule));
CREATE TABLE IF NOT EXISTS receipt_owners(root TEXT NOT NULL,op TEXT NOT NULL,session TEXT NOT NULL,PRIMARY KEY(root,op));
CREATE TABLE IF NOT EXISTS observations(turn_id INTEGER NOT NULL, kind TEXT NOT NULL, event_key TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL,
 PRIMARY KEY(turn_id,kind,event_key));
CREATE TABLE IF NOT EXISTS quota_samples(root TEXT NOT NULL,session TEXT NOT NULL,sampled INTEGER NOT NULL,readings TEXT NOT NULL,PRIMARY KEY(root,session));
CREATE TABLE IF NOT EXISTS session_cost(agent TEXT PRIMARY KEY, amount REAL NOT NULL, currency TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS store_reconciled(root TEXT NOT NULL,session TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(root,session));
CREATE TABLE IF NOT EXISTS receipts(root TEXT,op TEXT,digest TEXT NOT NULL,batch TEXT NOT NULL,PRIMARY KEY(root,op));`;

const create = db => {
  for (const sql of [schema, steeringSchema, accountSchema, disabledHarnessSchema, harnessAuthSchema, lockSchema]) db.exec(sql);
};
const shape = db => db.prepare(`SELECT type,name,sql FROM sqlite_schema
  WHERE type IN ('table','index','view') AND name NOT GLOB 'sqlite_*' ORDER BY type,name`).all();
const key = row => row.type + ':' + row.name;
let expected;
function verify(file, rows) {
  if (!expected) {
    const reference = new DatabaseSync(':memory:');
    try {
      create(reference);
      const required = shape(reference);
      reference.exec(priceCacheSchema);
      reference.exec(scoreCacheSchema);
      expected = { required, definitions: new Map(shape(reference).map(row => [key(row), row.sql])) };
    } finally { reference.close(); }
  }
  // The two model caches are created on first use. When present they must
  // match too. SQLite's own DDL includes keys, constraints, indexes and views.
  // A table, index or view this build adds is created below: nothing stored has to change for
  // it. One that differs, or that this build does not know, is refused.
  if (rows.some(row => expected.definitions.get(key(row)) !== row.sql)) throw Error(storeRefusal(file));
  const present = new Set(rows.map(key));
  return expected.required.some(row => !present.has(key(row)));
}

export async function openDatabase(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const rows = shape(db);
    const incomplete = rows.length > 0 && verify(file, rows);
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal')
          db.exec('PRAGMA journal_mode=wal');
        break;
      } catch (error) {
        if (![5, 6].includes(error.errcode) || Date.now() >= deadline) throw error;
        await delay(25);
      }
    }
    if (!rows.length || incomplete) {
      db.exec('BEGIN IMMEDIATE');
      // Commands opening the same store cannot see a half-created schema.
      const current = shape(db);
      if (!current.length || verify(file, current)) create(db);
      db.exec('COMMIT');
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function asyncTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = await fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export const descendantPrefix = (root) => (root.endsWith(sep) ? root : root + sep);

export const parseJson = (text) => (text ? JSON.parse(text) : null);
