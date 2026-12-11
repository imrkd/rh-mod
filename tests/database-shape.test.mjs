import './support/container-only.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { gatewayProject } from './support/gateway-project.mjs';

test('The gateway reopens its database, keeps turns, and refuses an incompatible schema without changing it', async t => {
  const project = await gatewayProject(t);
  assert.deepEqual(await project.call('list'), []);
  const agent = await project.start('Answer normally.');
  assert.equal(agent.state, 'done', agent.error);
  assert.equal((await project.call('status', {agentId:agent.id})).turns[0].reply, 'Codex fixture answer');
  const db = project.database();
  db.exec('ALTER TABLE turns ADD COLUMN unexpected TEXT');
  await assert.rejects(project.call('status', {agentId:agent.id}), /move aside the incompatible rh-mod database/);
});
