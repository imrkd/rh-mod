import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gatewayProject } from './support/gateway-project.mjs';

test('The gateway refuses the earlier turns shape on open without changing it', async t => {
  const project = await gatewayProject(t);
  await mkdir(project.store);
  const file = join(project.store, 'activity.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  // The preceding build had two more columns, including a required pos.
  db.exec(`CREATE TABLE turns(id INTEGER PRIMARY KEY,agent TEXT NOT NULL,batch TEXT NOT NULL,input TEXT NOT NULL,state TEXT NOT NULL,
    created INTEGER NOT NULL,started INTEGER,ended INTEGER,heartbeat INTEGER,reply TEXT,usage TEXT,context TEXT,event TEXT,error TEXT,
    pos INTEGER NOT NULL,source TEXT)`);
  const message = `Quit Claude Code and move aside the incompatible rh-mod database at "${file}" to start fresh without its agent history, saved Claude account links, or standing approvals.`;
  await assert.rejects(project.call('list'), error => {
    assert.equal(error.message.trim(), message);
    return true;
  });
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name), ['turns']);
});

test('The gateway reopens a database made by this build and keeps its turns', async t => {
  const project = await gatewayProject(t);
  assert.deepEqual(await project.call('list'), []);
  const agent = await project.start('Answer normally.');
  assert.equal(agent.state, 'done', agent.error);
  assert.equal((await project.call('status', {agentId:agent.id})).turns[0].reply, 'Codex fixture answer');
  const db = project.database();
  db.exec('ALTER TABLE turns ADD COLUMN unexpected TEXT');
  // The same table names and saved data no longer make this the same schema.
  await assert.rejects(project.call('status', {agentId:agent.id}), /move aside the incompatible rh-mod database/);
});

test('The gateway adds a table this build introduces and refuses one it does not know', async t => {
  const project = await gatewayProject(t);
  const agent = await project.start('Answer normally.');
  assert.equal(agent.state, 'done', agent.error);
  const db = project.database();
  const tableNames = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table' AND name IN
    ('agent_block_notices','disabled_harnesses','native_task_monitor_returns','preferences','turn_request_input') ORDER BY name`).all();
  assert.deepEqual(tableNames.map(row => row.name), ['agent_block_notices', 'disabled_harnesses', 'native_task_monitor_returns']);
  // A store made before a build added a table lacks it. Nothing stored has to change.
  db.exec('DROP TABLE agent_block_notices');
  db.exec('DROP TABLE disabled_harnesses');
  assert.equal((await project.call('status', {agentId:agent.id})).turns[0].reply, 'Codex fixture answer');
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='agent_block_notices'").get().n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='disabled_harnesses'").get().n, 1);
  db.exec('CREATE TABLE left_behind(id TEXT PRIMARY KEY)');
  await assert.rejects(project.call('status', {agentId:agent.id}), /move aside the incompatible rh-mod database/);
});
