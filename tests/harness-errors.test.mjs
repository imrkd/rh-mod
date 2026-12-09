import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { gatewayProject } from './support/gateway-project.mjs';
import { openHarnessSession } from '../plugins/rh/gateway/harness-session.mjs';

test('a harness failure is stored and returned as the harness wrote it, cut to length', async t => {
  const project = await gatewayProject(t);
  const error = 'Your limit is used up. Add balance at https://example.test/console/org_01ABCDEF23456789/billing?credits=1 ' +
    `or write to alice@example.com. Could not read ${project.env.HOME}/.gemini/config.json.`;
  const [agent] = await project.call('start', {
    message:'fixture:failed-agent', requestId:'failure', session:'owner', returnToChat:true,
    route:{harness:'OpenCode', model:'test'}, waitMs:8000,
  }, {RH_MOD_TEST_HARNESS_ERROR:error});
  assert.equal(agent.state, 'failed');
  assert.equal(agent.error, error);
  assert.equal(project.database().prepare('SELECT error FROM turns WHERE agent=?').get(agent.id).error, error);
  const returned = await project.call('completion', {requests:['failure'], session:'owner'});
  assert.equal(returned.agents[0].error, error);
  const long = 'x'.repeat(5000);
  const [followed] = await project.call('followup', {
    agentId:agent.id, message:'fixture:failed-agent', requestId:'followup', session:'owner', waitMs:8000,
  }, {RH_MOD_TEST_HARNESS_ERROR:long});
  assert.equal(followed.error, long.slice(0, 900));
});

test('openHarnessSession keeps the tail of stderr when reporting a process exit', async () => {
  const ctl = new AbortController();
  const session = await openHarnessSession({
    adapter: 'Codex',
    argv: [process.execPath],
    args: ['-e', 'process.stderr.write("noise ".repeat(400) + "\\nFATAL: late error\\n"); process.exit(1);'],
    root: process.cwd(),
    bare: true,
    events: {},
    signal: ctl.signal,
  });
  try {
    await assert.rejects(session.ended.promise, /FATAL: late error/);
  } finally {
    await session.close();
  }
});
