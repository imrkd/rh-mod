import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { appendFile, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gatewayProject } from './support/gateway-project.mjs';
import { compact } from '../plugins/rh/hooks/run-reading.js';

test('activity distinguishes each runner’s startup code from the gateway now on disk', async t => {
  const plugin = await mkdtemp(join(tmpdir(), 'rh-mod-code-'));
  t.after(() => rm(plugin, {recursive:true, force:true}));
  await cp(new URL('../plugins/rh/', import.meta.url), plugin, {recursive:true});
  const directory = join(plugin, 'gateway');
  const project = await gatewayProject(t, {entrypoint:join(directory, 'agents.mjs')});
  const agent = await project.startOpen('Hold this turn');
  const activity = async () => compact((await project.call('activity', {
    agentId:agent.id, run:agent.run, includeStatus:true,
  })).agent);
  try {
    const started = await activity();
    assert.equal(started.state, 'running');
    assert.match(started.gateway_revision || '', /^sha256:[a-f0-9]{64}$/);
    assert.equal(started.gateway_code_changed, false);

    await appendFile(join(directory, 'agent-steps.mjs'), '\n// Fixture: a different deployment\n');
    const stillRunning = await activity();
    assert.equal(stillRunning.gateway_revision, started.gateway_revision);
    assert.equal(stillRunning.gateway_code_changed, true);
    assert.equal((await project.finish(agent)).state, 'done');

    const newer = await project.followUp(agent, 'Now use the code on disk');
    assert.equal(newer.state, 'done', newer.error);
    const current = await activity();
    assert.match(current.gateway_revision || '', /^sha256:[a-f0-9]{64}$/);
    assert.notEqual(current.gateway_revision, started.gateway_revision);
    const history = await project.call('turns', {agentId:agent.id});
    assert.deepEqual(history.turns.map(turn => turn.gateway_revision), [current.gateway_revision, started.gateway_revision]);
  } finally {
    // Also release the turn when the baseline fails at the first missing field.
    await project.finish(agent);
  }
});
