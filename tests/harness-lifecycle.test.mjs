import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { gatewayProject } from './support/gateway-project.mjs';
import { service } from '../plugins/rh/hooks/tools.js';
import { withHarnessIdleLimit } from '../plugins/rh/gateway/harness-deadline.mjs';

function controlledClock() {
  let now = 0;
  const timers = new Map();
  return {
    now:() => now,
    after(fn, ms) { const timer = Symbol(); timers.set(timer, {fn, at:now+ms}); return timer; },
    cancel:timer => timers.delete(timer),
    advance(ms) {
      const until = now + ms;
      for (const [id, {fn, at}] of [...timers].sort((a,b) => a[1].at-b[1].at)) {
        if (timers.has(id) && at <= until) { now = at; timers.delete(id); fn(); }
      }
      now = until;
    },
  };
}

test('the idle clock records the greatest live interval and ignores time taken by setup, tools and permission', async () => {
  const clock = controlledClock(), minute = 60000;
  let longest, approve;
  const events = {longestSilence:ms => { longest = ms; }, permission:() => new Promise(resolve => { approve = resolve; })};
  await withHarnessIdleLimit(events, new AbortController().signal, async (tracked, signal) => {
    clock.advance(30 * minute); // Preparing the workspace.
    tracked.dispatching();
    clock.advance(5 * minute);
    tracked.harnessEvent();
    clock.advance(12 * minute);
    tracked.toolOpened('slow');
    clock.advance(40 * minute);
    tracked.toolFinished('slow');
    const permission = tracked.permission();
    clock.advance(60 * minute);
    approve(true);
    await permission;
    clock.advance(6 * minute);
    tracked.harnessEnded();
    clock.advance(45 * minute);
    assert.equal(signal.aborted, false);
  }, clock);
  assert.equal(longest, 12 * minute);
});

test('a lost tool end no longer suppresses the exact idle deadline once model output resumes', async () => {
  const clock = controlledClock();
  let longest;
  await assert.rejects(withHarnessIdleLimit({longestSilence:ms => { longest = ms; }}, new AbortController().signal,
    async (tracked, signal) => {
      tracked.dispatching();
      tracked.toolOpened('stale');
      clock.advance(1200000);
      assert.equal(signal.aborted, false);
      tracked.modelResumed();
      clock.advance(899999);
      assert.equal(signal.aborted, false);
      clock.advance(1);
      signal.throwIfAborted();
    }, clock), /The agent sent nothing for 15 minutes and was stopped\./);
  assert.equal(longest, 900000);
});

const peer = fileURLToPath(new URL('./fixtures/harness-lifecycle.mjs', import.meta.url));
const stopped = 'The agent sent nothing for 15 minutes and was stopped.';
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
  const followUp = async (agent, message) => {
    const [turn] = await project.call('followup', {agentId:agent.id, session, message, waitMs:6500},
      {NODE_OPTIONS:nodeOptions, FIXTURE_IDLE_MS:'4700'});
    return turn;
  };
  const $ = {
    plugin:{root:'/fixture'},
    session:{id:async () => session, root:async () => project.root},
    process:{run:async (argv, {stdin}) => ({
      exitCode:0, stdout:JSON.stringify(await project.call(argv.at(-1), JSON.parse(stdin))),
    })},
  };
  const activity = (agent, options) => service($, 'activity', {agent_id:agent.id, ...options});
  return {...project, start, followUp, activity};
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
    assert.equal((await f.activity(agent)).longest_silence_seconds, 0);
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

test('silence fails the turn, interrupts Codex, and preserves its unfinished edits', async t => {
  const f = await fixture(t);
  const agent = await f.start('silent harness', {workspace:'worktree'});
  assert.equal(agent.state, 'failed');
  assert.equal(agent.error, stopped);
  assert((await f.events()).some(e => e.method === 'turn/interrupt'));
  const gap = (await f.activity(agent)).longest_silence_seconds;
  assert(gap > 0, String(gap));
  const db = f.database();
  const evidence = JSON.parse(db.prepare('SELECT data FROM turn_evidence').get().data);
  assert.equal(evidence.incomplete, true);
  assert.deepEqual(evidence.files, ['unfinished.txt']);
});

test('ongoing reasoning lets an agent exceed the idle limit and activity records only the short gaps', async t => {
  const f = await fixture(t);
  const talking = await f.start('talking harness');
  assert.equal(talking.state, 'done');
  const short = (await f.activity(talking)).longest_silence_seconds;
  assert(short > 0, String(short));
  assert(!(await f.events()).some(e => e.method === 'turn/interrupt'));

  const quiet = await f.followUp(talking, 'quiet then talking harness');
  assert.equal(quiet.state, 'done');
  const gap = (await f.activity(quiet)).longest_silence_seconds;
  assert(gap > 0, String(gap)); // Exact intervals are exercised with the controlled clock above.
  const history = await f.activity(quiet, {show:'turns'});
  assert.deepEqual(history.turns.map(turn => [turn.turn_id, turn.harness, turn.model, turn.longest_silence_seconds]), [
    [quiet.turnId, 'Codex', 'test', gap],
    [talking.turnId, 'Codex', 'test', short],
  ]);
});

test('an open tool can outlast the limit, and silence after it finishes cannot', async t => {
  const f = await fixture(t);
  const completed = await f.start('long tool');
  assert.equal(completed.state, 'done');
  const agent = await f.start('long tool then silence');
  assert.equal(agent.state, 'failed');
  assert.equal(agent.error, stopped);
  const methods = (await f.events()).map(e => e.method);
  assert.equal(methods.filter(m => m === 'fixture:tool-finished').length, 2);
  assert(methods.lastIndexOf('fixture:tool-finished') < methods.indexOf('turn/interrupt'));
});

test('the idle limit stays paused while a permission request waits for the person', async t => {
  const f = await fixture(t);
  const agent = await f.start('wait for permission', {waitMs:0});
  t.after(async () => { await f.call('stop', {agentId:agent.id}).catch(() => {}); });
  let pending;
  for (let i = 0; i < 30 && !pending; i++) {
    pending = (await f.call('permissions', {session})).pending[0];
    if (!pending) await sleep(50);
  }
  assert(pending);
  await sleep(2300);
  assert.equal((await f.call('status', {agentId:agent.id, session})).state, 'running');
  assert((await f.call('permission-answer', {id:pending.id, requestId:'wait for permission', decision:'allow', session})).applied);
  assert.equal((await f.call('status', {agentId:agent.id, session, waitMs:3000})).state, 'done');
});

test('the idle limit stays paused while a question waits for the person', async t => {
  const f = await fixture(t);
  const agent = await f.start('wait for answer', {waitMs:0});
  t.after(async () => { await f.call('stop', {agentId:agent.id}).catch(() => {}); });
  let question;
  for (let i = 0; i < 30 && !question; i++) {
    question = (await f.call('status', {agentId:agent.id, session})).question;
    if (!question) await sleep(50);
  }
  assert(question);
  await sleep(2300);
  assert.equal((await f.call('status', {agentId:agent.id, session})).state, 'running');
  assert((await f.call('answer-agent', {question:question.id, answers:[{id:'format',answer:'Text'}], session})).answered);
  assert.equal((await f.call('status', {agentId:agent.id, session, waitMs:3000})).state, 'done');
});

test('a Codex question resolved by serverRequest/resolved clears while the turn is still running', async t => {
  const f = await fixture(t);
  const resolveFile = join(f.dir, 'resolve-question');
  const agent = await f.start('resolved question', {waitMs:0, env:{FIXTURE_IDLE_MS:'10000', FIXTURE_RESOLVE_FILE:resolveFile}});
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

for (const [harness, message] of [
  ['Codex','foreign tool with wrong turn'], ['Codex','foreign tool without a turn'],
  ['Codex','missing tool end then model output'], ['Codex','blank lines only'],
  ['OpenCode','fixture:acp-orphan child'], ['OpenCode','fixture:acp-orphan main'],
  ['agy','fixture:lost-tool'],
]) test(harness + ' stops after ' + message, async t => {
  const f = await fixture(t);
  const agent = await f.start(message, {harness});
  assert.equal(agent.state, 'failed');
  assert.equal(agent.error, stopped);
  const methods = (await f.events()).map(e => e.method);
  assert(methods.includes({Codex:'turn/interrupt', OpenCode:'session/cancel', agy:'antigravity-prompt'}[harness]));
});

test('OpenCode stops after a refused tool that never reports a terminal update', async t => {
  const f = await fixture(t);
  const agent = await f.start('fixture:permission fixture:denied-quiet', {harness:'OpenCode', waitMs:0});
  t.after(async () => { await f.call('stop', {agentId:agent.id}).catch(() => {}); });
  let pending;
  for (let i = 0; !pending && i < 40; i++) {
    pending = (await f.call('permissions', {session})).pending[0];
    if (!pending) await sleep(35);
  }
  assert(pending);
  assert((await f.call('permission-answer', {id:pending.id, requestId:pending.requestId, decision:'deny', session})).applied);
  const ended = await f.call('status', {agentId:agent.id, session, waitMs:6500});
  assert.equal(ended.state, 'failed');
  assert.equal(ended.error, stopped);
});
