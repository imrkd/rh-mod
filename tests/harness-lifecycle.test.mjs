import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { gatewayProject } from './support/gateway-project.mjs';
import { register } from '../plugins/rh/hooks/register.js';
import { ownerProcessAlive, processStart } from '../plugins/rh/gateway/turn-lifecycle.mjs';

const peer = fileURLToPath(new URL('./fixtures/harness-lifecycle.mjs', import.meta.url));
const gatewayEntry = fileURLToPath(new URL('../plugins/rh/gateway/agents.mjs', import.meta.url));
const pluginRoot = fileURLToPath(new URL('../plugins/rh', import.meta.url));
const session = 'lifecycle-chat';

async function fixture(t) {
  const project = await gatewayProject(t);
  const bin = join(project.dir,'bin','codex');
  await project.write('bin/codex', `#!/bin/sh\nexec "${process.execPath}" "${peer}" "$@"\n`, project.dir);
  await chmod(bin, 0o700);
  const clock = join(project.dir, 'clock.mjs');
  await project.write('clock.mjs', `
    const timer = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) =>
      timer(fn, ms === 900000 ? Number(process.env.FIXTURE_IDLE_MS || 1500) :
        ms === 15000 || ms === 45000 ? (process.env.FIXTURE_WORKSPACE_DELAY ? (ms === 15000 ? 400 : 1800) : 1300) : ms, ...args);
  `, project.dir);
  const nodeOptions = project.env.NODE_OPTIONS + ' --import=' + clock;
  const start = async (message, {workspace='project', harness='Codex', model='test', hang, waitMs=8000, env} = {}) => {
    const [agent] = await project.call('start', {
      message, route:{harness, model, workspace},
      session, requestId:message, waitMs,
    }, {NODE_OPTIONS:nodeOptions, FIXTURE_SETUP_HANG:hang, ...env});
    return agent;
  };
  return {...project, start};
}

for (const [harness, model, method] of [
  ['OpenCode','test','session/new'],
  ['OpenCode','zai/glm-5.3','session/set_config_option'],
  ['agy','test','init'],
]) {
  test(harness + ' times out waiting for ' + method, async t => {
    const f = await fixture(t);
    const agent = await f.start('Bound the setup', {harness, model, hang:method});
    assert.equal(agent.state, 'failed');
    assert.ok(agent.error.includes(method), agent.error);
    const methods = (await f.events()).map(e => e.method);
    if (harness === 'agy') {
      assert.deepEqual(methods.filter(m => m.startsWith('antigravity-')), ['antigravity-prompt']);
      assert(!f.database().prepare("SELECT 1 FROM observations WHERE kind='accepted'").get());
      assert.equal(agent.turns.at(-1).reply, '');
    } else assert(!methods.includes('session/prompt'));
  });
}

for (const method of ['initialize','config/read','model/list','thread/start']) {
  test('a Codex setup deadline names ' + method + ' and never sends the assignment', async t => {
    const f = await fixture(t);
    const agent = await f.start('Do not dispatch', {workspace:'worktree', hang:method});
    t.after(async () => { if (agent.state === 'running') await f.call('stop', {agentId:agent.id}); });
    assert.equal(agent.state, 'failed');
    assert.ok(agent.error.includes(method), agent.error);
    assert(!(await f.events()).some(e => e.method === 'turn/start'));
  });
}

test('OpenCode gives both native configuration servers time to answer', async t => {
  const f = await fixture(t);
  const agent = await f.start('Verify both OpenCode contexts', {harness:'OpenCode', workspace:'worktree',
    env:{FIXTURE_WORKSPACE_DELAY:'320'}});
  assert.equal(agent.state, 'done', agent.error);
  const serves = (await f.events()).filter(e => e.method === 'workspace-serve');
  assert.equal(serves.length, 2);
  assert.equal(serves[0].cwd, f.root);
  assert.notEqual(serves[1].cwd, f.root);
});

test('a long-silent running agent is no longer stopped', async t => {
  const f = await fixture(t);
  // clock.mjs would fire any 15-minute (900000ms) idle watchdog at 1500ms; the silent fixture stays quiet for 3200ms.
  const agent = await f.start('silent harness', {workspace:'worktree'});
  assert.equal(agent.state, 'done', agent.error);
  assert.equal(agent.turns.at(-1).reply, 'Fixture answer.');
  assert.equal((await f.events()).some(e => e.method === 'turn/interrupt'), false);
});

test('a waiting permission request finishes once approved', async t => {
  const f = await fixture(t);
  const agent = await f.start('wait for permission', {waitMs:0});
  t.after(async () => { await f.call('stop', {agentId:agent.id}).catch(() => {}); });
  let pending;
  for (let i = 0; i < 30 && !pending; i++) {
    pending = (await f.call('permissions', {session})).pending[0];
    if (!pending) await sleep(50);
  }
  assert(pending);
  assert.equal((await f.call('status', {agentId:agent.id, session})).state, 'running');
  assert((await f.call('permission-answer', {id:pending.id, requestId:'wait for permission', decision:'allow', session})).applied);
  assert.equal((await f.call('status', {agentId:agent.id, session, waitMs:3000})).state, 'done');
});

test('a waiting question finishes once answered', async t => {
  const f = await fixture(t);
  const agent = await f.start('wait for answer', {waitMs:0});
  t.after(async () => { await f.call('stop', {agentId:agent.id}).catch(() => {}); });
  let question;
  for (let i = 0; i < 30 && !question; i++) {
    question = (await f.call('status', {agentId:agent.id, session})).question;
    if (!question) await sleep(50);
  }
  assert(question);
  assert.equal((await f.call('status', {agentId:agent.id, session})).state, 'running');
  assert((await f.call('answer-agent', {question:question.id, answers:[{id:'format',answer:'Text'}], session})).answered);
  assert.equal((await f.call('status', {agentId:agent.id, session, waitMs:3000})).state, 'done');
});

test('a Codex question resolved by serverRequest/resolved clears while the turn is still running', async t => {
  const f = await fixture(t);
  const resolveFile = join(f.dir, 'resolve-question');
  const agent = await f.start('resolved question', {waitMs:0, env:{FIXTURE_RESOLVE_FILE:resolveFile}});
  t.after(async () => { await f.call('stop', {agentId:agent.id}).catch(() => {}); });
  let status;
  for (let i = 0; i < 40 && !status?.question; i++) {
    status = await f.call('status', {agentId:agent.id, session});
    if (!status.question) await sleep(50);
  }
  assert(status.question, 'question should be pending');
  assert.equal(status.awaitingAnswer, true);

  await f.write('resolve-question', 'go', f.dir);
  for (let i = 0; i < 30 && status.question; i++) {
    await sleep(50);
    status = await f.call('status', {agentId:agent.id, session});
  }
  assert.equal(status.state, 'running');
  assert.equal(status.question, undefined, 'resolved question should no longer be pending');
  assert.equal(status.awaitingAnswer, undefined);

  await f.call('message-agent', {agentId:agent.id, session, message:'finish turn'});
  const done = await f.call('status', {agentId:agent.id, session, waitMs:3000});
  assert.equal(done.state, 'done', done.error);
  assert.equal((await f.events()).some(e => e.method === 'fixture:question-reply'), false);
});

test('session.end stops that chat’s running and waiting agents, preserves partial work, and leaves other chats alone', async t => {
  const project = await gatewayProject(t);
  await project.write('base.txt', 'base\n');
  project.commit('Base');

  const chatA = 'chat-a';
  const chatB = 'chat-b';

  // Chat A: one running worktree agent with an edit, and one agent waiting on a permission request.
  const runningA = await project.startOpen('fixture:partial Edit in chat A', { session: chatA });
  t.after(() => project.call('stop', { agentId: runningA.id, session: chatA }).catch(() => {}));
  await project.write('draft.txt', 'partial work from chat A\n', runningA.tree);

  const [waitingA] = await project.call('start', {
    message: 'fixture:permission Wait in chat A',
    route: { harness: 'OpenCode', model: 'test', workspace: 'project' },
    session: chatA,
    requestId: 'wait-perm-a',
  });
  t.after(() => project.call('stop', { agentId: waitingA.id, session: chatA }).catch(() => {}));
  let pendingPerm;
  for (let i = 0; i < 60 && !pendingPerm; i++) {
    pendingPerm = (await project.call('permissions', { session: chatA })).pending[0];
    if (!pendingPerm) await sleep(50);
  }
  assert.ok(pendingPerm, 'waiting agent in chat A should have an open permission request');

  // Chat B: one running worktree agent that must remain untouched when chat A ends.
  const runningB = await project.startOpen('Still running in chat B', { session: chatB });
  t.after(() => project.finish(runningB).catch(() => {}));

  const hooks = new Map();
  register((event, ...handlers) => {
    hooks.set(event, handlers.at(-1));
    return { catch() {} };
  });
  const $ = {
    plugin: { root: pluginRoot },
    session: { id: async () => chatA, root: async () => project.root },
    clock: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    process: {
      run: (argv, init = {}) => new Promise((resolve, reject) => {
        const child = execFile(argv[0], argv.slice(1), {
          cwd: init.cwd || project.root,
          env: project.env,
          timeout: init.timeoutMs || 15000,
        }, (error, stdout, stderr) => {
          if (error && error.code === undefined) return reject(error);
          resolve({ exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
        });
        if (init.stdin !== undefined) child.stdin.end(init.stdin);
      }),
    },
  };

  await hooks.get('session.end')($, { sessionId: chatA, reason: 'clear' }, async e => e);

  const stoppedA = await project.call('status', { agentId: runningA.id, session: chatA, waitMs: 5000 });
  assert.equal(stoppedA.state, 'stopped');
  assert.equal(stoppedA.work?.incomplete, true);
  assert.ok(stoppedA.work?.files?.includes('draft.txt'), JSON.stringify(stoppedA.work));

  const stoppedWaitingA = await project.call('status', { agentId: waitingA.id, session: chatA, waitMs: 5000 });
  assert.equal(stoppedWaitingA.state, 'stopped');
  assert.deepEqual((await project.call('permissions', { session: chatA })).pending, []);

  // Chat B's agent is still running and can finish normally.
  const stillB = await project.call('status', { agentId: runningB.id, session: chatB });
  assert.equal(stillB.state, 'running');
  const finishedB = await project.finish(runningB);
  assert.equal(finishedB.state, 'done', finishedB.error);
});

test('the detached runner stops its agent when the recorded owner process is gone and guards against PID reuse', async t => {
  // Unit check for PID-reuse start-time comparison.
  const myStart = await processStart(process.pid);
  assert.ok(myStart, 'processStart should return a start token for a live process');
  assert.equal(await ownerProcessAlive(process.pid, myStart), true);
  assert.equal(await ownerProcessAlive(process.pid, 'different-start-time'), false);

  // End-to-end check: spawn a separate owner process that starts a worktree agent, then SIGKILL it.
  const project = await gatewayProject(t);
  await project.write('base.txt', 'base\n');
  project.commit('Base');

  const ownerScript = `
    import { execFileSync } from 'node:child_process';
    const out = execFileSync(process.execPath, ['--no-warnings', process.argv[1], 'start'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      input: JSON.stringify({
        session: 'owner-crash-chat',
        requestId: 'owner-crash-req',
        message: 'fixture:partial keep waiting',
        route: { harness: 'Codex', model: 'test', workspace: 'worktree' },
        waitMs: 0,
      }),
    });
    process.stdout.write(out.trim() + '\\n');
    setInterval(() => {}, 10000);
  `;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', ownerScript, gatewayEntry], {
    cwd: project.root,
    env: project.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { owner.kill('SIGKILL'); } catch {} });

  const startedLine = await new Promise((resolve, reject) => {
    let buf = '', err = '';
    owner.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) resolve(buf.slice(0, nl));
    });
    owner.stderr.on('data', chunk => { err += chunk.toString('utf8'); });
    owner.once('exit', code => reject(Error('owner exited early (' + code + '): ' + err)));
  });
  const [agent] = JSON.parse(startedLine);
  t.after(() => project.call('stop', { agentId: agent.id, session: 'owner-crash-chat' }).catch(() => {}));

  // Wait until the fixture harness has accepted the turn and written partial.txt in its worktree.
  let active = agent;
  for (let i = 0; i < 80 && !(active.usage && active.state === 'running'); i++) {
    active = await project.call('status', { agentId: agent.id, session: 'owner-crash-chat', waitMs: 100 });
  }
  assert.equal(active.state, 'running');

  const db = project.database();
  const recordedOwner = db.prepare('SELECT owner_pid, owner_start FROM run_owners WHERE batch=?').get(agent.run);
  assert.equal(recordedOwner?.owner_pid, owner.pid);
  assert.ok(recordedOwner?.owner_start);

  // Kill the owning process abruptly (without session.end) and wait for the detached runner to stop the agent.
  owner.kill('SIGKILL');
  await new Promise(resolve => owner.once('exit', resolve));

  let stopped;
  for (let i = 0; i < 60; i++) {
    stopped = await project.call('status', { agentId: agent.id, session: 'owner-crash-chat' });
    if (stopped.state !== 'running' && stopped.state !== 'stopping') break;
    await sleep(150);
  }
  assert.equal(stopped.state, 'stopped', JSON.stringify(stopped));
  assert.equal(stopped.work?.incomplete, true);
  assert.deepEqual(stopped.work?.files, ['partial.txt']);
  assert.equal(db.prepare('SELECT 1 FROM run_owners WHERE batch=?').get(agent.run), undefined);
});
