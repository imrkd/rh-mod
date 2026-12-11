import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, lstat, mkdtemp, mkdir, readdir, rename, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { agentView } from '../plugins/rh/hooks/screen-agent.js';
const gatewayEntry = fileURLToPath(
  new URL('../plugins/rh/gateway/agents.mjs', import.meta.url),
);
const fixture = fileURLToPath(new URL('./stdio-fixture.mjs', import.meta.url));
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
async function withFixture(t, { agyPicker = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rh-mod-stdio-')),
    bin = join(dir, 'bin'),
    root = join(dir, 'project'),
    log = join(dir, 'events');
  await Promise.all([mkdir(bin), mkdir(root), writeFile(log, '')]);
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=test@local.invalid',
      'commit',
      '-qm',
      'Initial',
      '--allow-empty',
    ],
    { cwd: root },
  );
  for (const [name, cmd] of [
    ['Codex', 'codex'],
    ['agy', 'agy'],
    ['OpenCode', 'opencode'],
  ])
    await writeFile(
      join(bin, cmd),
      '#!/bin/sh\nexec ' +
        quote(process.execPath) +
        ' ' +
        quote(fixture) +
        ' ' +
        quote(name) +
        ' "$@"\n',
      { mode: 0o700 },
    );
  const env = {
    HOME: dir,
    TMPDIR: dir,
    CLAUDE_CONFIG_DIR: join(dir, 'claude'),
    RH_MOD_HOME: join(dir, 'rh-mod'),
    PATH: bin + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
    RH_MOD_TEST_LOG: log,
    NODE_OPTIONS: '--import=' + fileURLToPath(new URL('./support/no-network-fetch.mjs', import.meta.url)),
    ...(agyPicker ? { RH_MOD_TEST_AGY_PICKER: '1' } : {}),
  };
  const call = (op, body = {}, project = root) =>
    new Promise((ok, fail) => {
      const proc = execFile(
        process.execPath,
        ['--no-warnings', gatewayEntry, op],
        { env, cwd: project, timeout: 9000 },
        (err, stdout, stderr) => (err ? fail(Error(stderr)) : ok(JSON.parse(stdout))),
      );
      proc.stdin.end(JSON.stringify(body));
    });
  t.after(() => rm(dir, { recursive: true, force: true }));
  await call('list');
  return {
    call,
    root,
    bin,
    dbFile: join(env.RH_MOD_HOME, 'activity.sqlite'),
    env,
    events: async () =>
      (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse),
  };
}
// What rh-mod has left in a fixture repository and in its store. Worktrees are named by agent ID.
async function leftovers(root, dbFile) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const list = (folder) => readdir(join(dirname(dbFile), folder)).then((names) => names.sort(), () => []);
  return {
    registered: git('worktree', 'list', '--porcelain').split('\n')
      .filter((line) => line.startsWith('worktree ')).slice(1).map((line) => basename(line)).sort(),
    refs: git('for-each-ref', '--format=%(refname)', 'refs/rh').split('\n').filter(Boolean),
    branches: git('for-each-ref', '--format=%(refname:short)', 'refs/heads/rh').split('\n').filter(Boolean),
    worktrees: await list('worktrees'),
    removed: await list('removed'),
  };
}
// A turn that stays open until `finish`, so a test can edit the agent's worktree the way its
// harness would. An agent that ends a turn without edits has no worktree left to edit.
async function openTurn({ call, root, dbFile, events }, action, body) {
  const gate = join(dirname(root), 'gate-' + randomUUID());
  const [agent] = await call(action, { ...body, message: body.message + ' fixture:until=' + gate, summary: body.message });
  for (let i = 0; i < 150 && !(await events()).some((event) => JSON.stringify(event).includes(gate)); i++)
    await new Promise((next) => setTimeout(next, 40));
  return {
    id: agent.id,
    tree: join(dirname(dbFile), 'worktrees', agent.id),
    finish: async () => {
      await writeFile(gate, '');
      const ended = await call('status', { agentId: agent.id, waitMs: 6000 });
      assert.equal(ended.state, 'done', ended.error);
      return ended;
    },
  };
}
const resultBranch = (agent) => 'rh/agent-' + agent.id.slice(0, 8);
test('three built-in harnesses start, report only available usage, and follow up on the same provider session', async (t) => {
  const { call, events } = await withFixture(t);
  for (const harness of ['Codex', 'agy', 'OpenCode']) {
    const [j] = await call('start', {
      requestId: harness + '-first',
      summary: 'Check API contracts',
      message: 'Review the API',
      route: { harness, model: 'test', workspace: 'project' },
      waitMs: 4000,
    });
    assert.equal(j.state, 'done');
    assert.equal(j.turns[0].reply, harness + ' fixture answer');
    if (harness === 'agy') assert.equal(j.usage, null);
    else assert.deepEqual(j.usage, { input: 140, cached: 40, output: 25 });
    if (harness === 'OpenCode') assert.equal(j.context.used, 205);
    const [follow] = await call('followup', {
      requestId: harness + '-next',
      agentId: j.id.slice(0, 8),
      message: 'Explain that answer',
      waitMs: 4000,
    });
    assert.equal(j.summary,'Check API contracts');
    const livePanel = await call('activity',{run:j.run,agentId:j.id,includeStatus:true});
    assert.equal(livePanel.agent.summary,'Check API contracts');
    assert.equal(livePanel.agent.turns[0].message,'Explain that answer');
    assert.ok(livePanel.events.some(e=>e.agentId === j.id && e.kind === 'reply'));
    assert.equal(follow.id, j.id);
    assert.equal(follow.turnCount, 2);
    const firstReturn = await call('completion', { requests: [harness + '-first'] });
    const nextReturn = await call('completion', { requests: [harness + '-next'] });
    assert.equal(firstReturn.agents[0].assignment, 'Review the API');
    assert.equal(nextReturn.agents[0].assignment, 'Explain that answer');
    const history = await call('turns', { agentId: j.id });
    assert.deepEqual(history.turns.map((t) => t.turn_id), [nextReturn.agents[0].turn_id, firstReturn.agents[0].turn_id]);
    assert.equal(history.turns[1].answer, j.turns[0].reply);
    assert.equal(firstReturn.agents[0].agentId, nextReturn.agents[0].agentId);
    assert.equal(firstReturn.agents[0].answer, j.turns[0].reply);
    if (harness === 'OpenCode') {
      assert.equal(follow.usageTotal.reported, 2);
      assert.deepEqual([follow.usageTotal.input, follow.usageTotal.cached, follow.usageTotal.output, follow.usageTotal.tokens],
        [280, 80, 50, 330]);
      const {sessionCosts} = await call('usage', {run:j.run});
      assert.equal(sessionCosts[0].amount, 0.04);
      assert.equal(sessionCosts[0].currency, 'USD');
    }
    if (harness === 'agy') assert.equal(follow.usageTotal.tokens, null);
    const scoped = await call('list', { run: j.run });
    assert.deepEqual(
      scoped.map(({ id, turnCount }) => [id, turnCount]),
      [[j.id, 2]],
    );
    assert.deepEqual(await call('list', { run: 'missing' }), []);
    assert.equal(follow.state, 'done');
    const method = { Codex: 'thread/resume', agy: 'antigravity-prompt', OpenCode: 'session/resume' }[
      harness
    ];
    assert(
      (await events()).some(
        (e) =>
          e.method === method &&
          (e.params.sessionId || e.params.threadId) === 'test-thread-' + harness,
      ),
    );
  }
});
test('run usage keeps independent assignments distinct and counts follow-ups on the original assignment', async t => {
  const {call} = await withFixture(t);
  const route = {harness:'OpenCode', model:'test', workspace:'project'};
  const [a] = await call('start', {message:'Check the CLI', route:route, waitMs:4000});
  const [b] = await call('start', {message:'Check the README', route:{...route, model:'zai/glm-5.3'}, waitMs:4000});
  const [follow] = await call('followup', {agentId:a.id, message:'Explain the CLI result', waitMs:4000});
  assert.deepEqual([a.state, b.state, follow.state], ['done', 'done', 'done']);
  const assignment = await call('usage', {run:a.run});
  assert.deepEqual(assignment.agents.map(w => [w.agentId, w.assignment, w.turns]), [[a.id, 'Check the CLI', 2]]);
  assert.deepEqual(assignment.sessionCosts.map(c => c.agentId), [a.id]);
  assert.equal(assignment.tokens, 330);
  const run = await call('usage');
  assert.equal(run.tokens, 495);
  assert.equal(run.running, 0);
  assert.deepEqual(run.ledger.total, {input:420, cached:120, output:75});
  assert.equal(run.ledger.unsplitInput, false);
  assert.equal(run.ledger.harnesses.length, 1);
  assert.equal(run.ledger.harnesses[0].harness, 'OpenCode');
  assert.equal(run.ledger.harnesses[0].unattributed, null);
  assert.deepEqual(
    run.ledger.harnesses[0].models.toSorted((a,b) => a.model.localeCompare(b.model)).map(({model,input,cached,output,turns,running}) =>
      ({model,input,cached,output,turns,running})),
    [
      {model:'test', input:280, cached:80, output:50, turns:2, running:0},
      {model:'zai/glm-5.3', input:140, cached:40, output:25, turns:1, running:0},
    ],
  );
});

test('native Antigravity usage distinguishes unreported cache reads from a reported zero', async t => {
  const {call} = await withFixture(t);
  const route = {harness:'agy', model:'test', workspace:'project'};
  for (const [fixture, cached] of [['fixture:usage', null], ['fixture:usage fixture:zero-cache', 0]]) {
    const [agent] = await call('start', {message:'Read the notes ' + fixture, route, waitMs:4000});
    assert.equal(agent.state, 'done');
    assert.deepEqual(agent.usage, {input:160, cached, output:20});
    const usage = await call('usage', {run:agent.run});
    assert.equal(usage.reported, 1);
    const model = usage.ledger.harnesses[0].models[0];
    assert.deepEqual([model.model, model.input, model.cached, model.output, model.tokens, model.turns, model.running, model.partial],
      ['test', 160, cached, 20, 180, 1, 0, false]);
    assert.deepEqual(usage.ledger.total, {input:160, cached, output:20});
  }
});

test('chat usage counts its own turns, including work outside recent project history', async t => {
  const {call, root, dbFile} = await withFixture(t);
  const session = 'resumed-chat';
  const step = {harness:'OpenCode', model:'test', workspace:'project'};
  const start = owner => call('start', {message:'Review this', route:step, session:owner, waitMs:4000});
  const [own] = await start(session);
  const [unowned] = await start();
  for (const agent of [own, unowned])
    assert.equal((await call('followup', {agentId:agent.id, session, message:'Continue', waitMs:4000}))[0].state, 'done');
  const projectRoot = await realpath(root);
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  try {
    const agent = db.prepare("INSERT INTO agents(id,root,brief,route) VALUES(?,?,'Other work',?)");
    const turn = db.prepare("INSERT INTO turns(agent,batch,input,state,created,started,ended,usage) VALUES(?,?,'','done',1,1,2,?)");
    const receipt = db.prepare("INSERT INTO receipts(root,op,digest,batch) VALUES(?,?,'test',?)");
    const owner = db.prepare('INSERT INTO receipt_owners(root,op,session) VALUES(?,?,?)');
    function seed(path, chat) {
      const id = randomUUID();
      agent.run(id, path, JSON.stringify({harness:'Codex'}));
      turn.run(id, id, JSON.stringify({inputTotal:1,output:0}));
      receipt.run(path, id, id);
      owner.run(path, id, chat);
    }
    for (let i = 0; i < 31; i++) seed(projectRoot, 'older-chat');
    seed(projectRoot + '-other', session);
  } finally { db.close(); }
  const chat = await call('usage', {scope:'chat', session});
  assert.equal(chat.runs, 2);
  assert.equal(chat.turns, 3);
  assert.equal(chat.tokens, 495);
  assert.deepEqual(chat.ledger.total, {input:420,cached:120,output:75});
  assert.deepEqual(chat.sessionCosts.map(cost => cost.agentId), [own.id]);
  const older = await call('usage', {scope:'chat', session:'older-chat'});
  assert.equal(older.tokens, 31);
  // When the store has no model, keep the counts at harness level.
  const [codex] = older.ledger.harnesses;
  assert.deepEqual(codex.models, []);
  assert.equal(codex.harness, 'Codex');
  assert.equal(codex.unattributed.tokens, 31);
  assert.equal(codex.unattributed.partial, false);
  assert.deepEqual(older.ledger.total, {input:31,cached:null,output:0});
  assert.equal(older.ledger.unsplitInput, true);
  assert.equal((await call('usage')).tokens, 30);
  for (const id of ['', 'fresh-chat'])
    assert.equal((await call('usage', {scope:'chat', session:id})).turns, 0);
});

test('clearing project history preserves other projects and request deduplication, and removes the agent files', async t => {
  const {call, root, dbFile, events} = await withFixture(t);
  const sibling = join(dirname(root), 'second', 'project');
  await mkdir(sibling, {recursive:true});
  execFileSync('git', ['init', '-q'], { cwd: sibling });
  const step = {harness:'OpenCode', model:'test', workspace:'project'};
  const request = {requestId:'shared-id', session:'owner', returnToChat:true, message:'Read this fixture:partial fixture:commit', route:step, waitMs:4000};
  const [agent] = await call('start', {...request, route:{...step, workspace:'worktree'}});
  const [other] = await call('start', request, sibling);
  assert.deepEqual(await leftovers(root, dbFile), { registered: [agent.id], refs: [],
    worktrees: [agent.id], branches: [resultBranch(agent)], removed: [] });
  assert.equal(agent.state, 'done');
  assert.equal(other.state, 'done');
  const first = await call('project-history');
  assert.deepEqual([first.agents, first.turns, first.busy], [1,1,false]);
  await assert.rejects(call('project-history', {confirm:first.token}, sibling), /changed/);
  const follow = {agentId:agent.id, requestId:'continue', session:'owner', message:'Continue', waitMs:4000};
  const [second] = await call('followup', follow);
  assert.equal(second.state,'done');
  await assert.rejects(call('project-history', {confirm:first.token}), /changed/);
  const preview = await call('project-history');
  assert.equal(preview.turns, 2);
  assert.notEqual(preview.token, first.token);

  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  t.after(() => db.close());
  const ownTurn = agent.turnId;
  db.prepare("UPDATE turns SET state='running' WHERE id=?").run(ownTurn);
  assert.equal((await call('project-history')).busy,true);
  await assert.rejects(call('project-history', {confirm:preview.token}), /active assignments before/);
  db.prepare("UPDATE turns SET state='done' WHERE id=?").run(ownTurn);
  const requestsBefore = (await events()).length;
  const silence = db.prepare('SELECT milliseconds FROM turn_silence WHERE turn_id=?');
  assert(silence.get(ownTurn));
  const recordNotice = db.prepare('INSERT INTO agent_block_notices(id,turn,cleared) VALUES (?,?,1)');
  const recordMonitor = db.prepare('INSERT INTO native_task_monitor_returns(turn) VALUES (?)');
  for (const turn of [ownTurn, other.turnId]) {
    recordNotice.run('notice-' + turn, turn);
    recordMonitor.run(turn);
  }
  for (const [record, cwd] of [[agent, root], [other, sibling]]) {
    const binding = await call('native-task', {action:'attach', session:'owner', nativeId:'native-task',
      agentId:record.id, requestId:request.requestId, turnId:record.turnId}, cwd);
    assert.equal(binding.agentId, record.id);
  }
  // Merge the agent's branch so Settings Clear's non-explicit rule removes the clean merged worktree.
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', 'merge', '-q', '--no-edit', agent.work.worktreeBranch], { cwd: root });
  const before = await call('project-history');
  const cleared = await call('project-history', {confirm:before.token});
  assert.equal(cleared.cleared, 2);
  assert.deepEqual(await call('list'), []);
  assert.equal((await call('usage')).turns, 0);
  assert.deepEqual(await call('chat-return', {action:'list', session:'owner'}), []);
  assert.deepEqual(await call('completion', {requests:['shared-id'],session:'owner'}), {requestId:'shared-id',cleared:true});
  await assert.rejects(call('start', {...request, route:{...step,workspace:'worktree'}}), /history.*cleared/);
  await assert.rejects(call('followup', follow), /history.*cleared/);
  assert.equal((await events()).length, requestsBefore);
  assert.equal(db.prepare('SELECT count(*) n FROM observations WHERE turn_id=?').get(ownTurn).n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM turn_evidence WHERE turn_id=?').get(ownTurn).n, 0);
  assert.equal(silence.get(ownTurn), undefined);
  assert(silence.get(other.turnId));
  for (const table of ['agent_block_notices', 'native_task_monitor_returns'])
    assert.deepEqual(db.prepare(`SELECT turn FROM ${table}`).all().map(row => row.turn), [other.turnId]);
  assert.deepEqual(db.prepare('SELECT turn FROM native_tasks').all().map(row => row.turn), [other.turnId]);
  assert.equal(await call('native-task', {action:'lookup', session:'owner', nativeId:'native-task'}), null);
  assert.deepEqual(await leftovers(root, dbFile), { registered: [], refs: [], worktrees: [], branches: [], removed: [] });
  assert.equal((await call('list', {}, sibling))[0].id, other.id);
  assert.equal((await call('usage', {}, sibling)).tokens, 165);
  assert.equal((await call('start', request, sibling))[0].id, other.id);
});

test('the same request launches once even when retried concurrently', async (t) => {
  const { call, events } = await withFixture(t);
  const request = {
    message: 'Original brief',
    requestId: 'one-delivery',
    route: { harness: 'OpenCode', model: 'test' },
    waitMs: 4000,
  };
  const [a, b] = await Promise.all([call('start', request), call('start', request)]);
  assert.deepEqual(
    a.map((j) => j.id),
    b.map((j) => j.id),
  );
  assert(a.every((j) => j.state === 'done'));
  const sent = (await events()).filter(e => e.method === 'session/prompt');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].params.prompt[0].text, request.message);
  await assert.rejects(call('start', { ...request, message: 'Different' }), /different assignment/);
});
test('a stop cancels the active turn', async (t) => {
  const { call } = await withFixture(t);
  const [j] = await call('start', {
    route: { harness: 'Codex', model: 'test' },
    message: 'keep waiting',
    waitMs: 300,
  });
  // The fixture reports usage after accepting the turn. Process startup may exceed the first wait.
  let active = j;
  const deadline = Date.now() + 4000;
  while (!active.usage && Date.now() < deadline)
    active = await call('status', { agentId: j.id, waitMs: 100 });
  assert.equal(active.state, 'running');
  assert.equal(active.usage?.input, 140);
  await call('stop', { agentId: j.id });
  const stopped = await call('status', { agentId: j.id, waitMs: 3000 });
  assert.equal(stopped.state, 'stopped');
});

test('a startup rejection, an unacknowledged dispatch and loss after acceptance report different evidence', async (t) => {
  const { call, bin, events } = await withFixture(t);
  for (const [harness, message, pattern] of [
    ['Codex', 'fixture:disconnect-at-dispatch', /assignment was sent/],
    ['Codex', 'fixture:close-output', /agent accepted/],
    ['OpenCode', 'fixture:close-output', /agent accepted/],
    ['agy', 'fixture:close-output', /agent accepted/],
  ]) {
    const request = {
      requestId: harness + message,
      message,
      route: { harness, model: 'test', workspace: 'project' },
      waitMs: 4000,
    };
    const [agent] = await call('start', request);
    assert.equal(agent.state, 'unknown', JSON.stringify(agent));
    assert.match(agent.error, pattern);
    assert.equal(agent.turns[0].reply, '');
    assert.equal((await call('start', request))[0].id, agent.id);
    const returned = (await call('completion', { requests: [request.requestId] })).agents[0];
    assert.equal(returned.state, 'unknown');
    assert.equal(returned.partialOutput, harness === 'Codex' ? undefined : 'Partial assessment');
  }
  await writeFile(join(bin, 'agy'), '#!/bin/sh\nexit 23\n', { mode: 0o700 });
  const [agent] = await call('start', {
    message: 'never sent',
    route: { harness: 'agy', model: 'test', workspace: 'project' },
    waitMs: 3500,
  });
  assert.equal(agent.state, 'failed');
  assert.equal(
    (await events()).filter((e) => ['turn/start', 'session/prompt', 'antigravity-prompt'].includes(e.method)).length,
    4,
  );
  // OpenCode can exit during its very first initialize while a sibling creates its database.
  // Once a prompt has been sent the disconnect cases above must still dispatch exactly once.
  const opencode = join(bin, 'opencode');
  const launcher = await readFile(opencode, 'utf8');
  const first = quote(join(bin, 'first-open'));
  await writeFile(opencode, launcher.replace('#!/bin/sh\n',
    '#!/bin/sh\nif mkdir ' + first + ' 2>/dev/null; then exit 1; fi\n'));
  const [recovered] = await call('start', {
    route: { harness: 'OpenCode', model: 'test', workspace: 'project' }, message: 'Review after initialization.', waitMs: 4000,
  });
  assert.equal(recovered.state, 'done', recovered.error);
  assert.equal((await events()).filter((e) => ['turn/start', 'session/prompt', 'antigravity-prompt'].includes(e.method)).length, 5);
});

test('killing the local runner closes outstanding approvals, preserves evidence and never replays a prompt', async (t) => {
  const { call, dbFile, root, events } = await withFixture(t);
  const req = {
    requestId: 'interrupted',
    session: 'owner',
    returnToChat: true,
    message: 'fixture:permission',
    route: { harness: 'OpenCode', model: 'test', workspace: 'project' },
  };
  const [agent] = await call('start', req);
  let permission;
  for (let i = 0; !permission && i < 45; i++) {
    [permission] = (await call('permissions', { session: 'owner' })).pending;
    if (!permission) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(permission);
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  t.after(() => db.close());
  const owner = db
    .prepare('SELECT pid FROM run_owners WHERE root=? AND batch=?')
    .get(await realpath(root), agent.run);
  assert.ok(owner?.pid > 1 && owner.pid !== process.pid);
  process.kill(owner.pid, 'SIGKILL');
  const status = await call('status', { agentId: agent.id, waitMs: 4000 });
  assert.equal(status.state, 'unknown');
  assert.match(status.error, /gateway exited after the agent accepted/);
  assert.equal((await call('permissions', { session: 'owner' })).pending.length, 0);
  assert.deepEqual(
    await call('permission-answer', {
      session: 'owner',
      requestId: req.requestId,
      id: permission.id,
      decision: 'approve-all',
    }),
    { applied: false },
  );
  assert.deepEqual((await call('permissions', {session:'owner'})).grants, []);
  const result = await call('completion', { requests: [req.requestId], session: 'owner' });
  assert.deepEqual(
    result.agents.map((w) => w.state),
    ['unknown'],
  );
  assert.equal((await call('start', req))[0].id, agent.id);
  const sent = (await events()).filter((e) => ['session/prompt', 'turn/start'].includes(e.method));
  assert.equal(sent.length, 1);
  assert.equal(
    (await call('activity', { run: agent.run })).events.filter((e) => e.kind === 'unknown').length,
    1,
  );
});

test('a fresh chat process recovers only its own pending returns and two readers cannot both wake it', async (t) => {
  const { call, events } = await withFixture(t);
  const session = 'same-chat',
    requestId = 'background-review';
  const req = {
    session,
    requestId,
    returnToChat: true,
    message: 'Check the guide',
    route: { harness: 'OpenCode', model: 'test', workspace: 'project' },
    waitMs: 4000,
  };
  const [j] = await call('start', req);
  const op = (action, owner = session) =>
    call('chat-return', { session: owner, requestId, action });
  assert.deepEqual(await op('list', 'other-chat'), []);
  assert.deepEqual(await op('claim', 'other-chat'), { claimed: false });
  assert.equal(await call('completion', { session: 'other-chat', requests: [requestId] }), null);
  assert.deepEqual(await op('list'), [requestId]);
  const claims = await Promise.all([op('claim'), op('claim')]);
  assert.deepEqual(claims.map((v) => v.claimed).sort(), [false, true]);
  // Crash in the ambiguous host-submit window. Another process never submits it again.
  assert.deepEqual(await op('list'), []);
  assert.equal((await op('claim')).claimed, false);
  const recovered = await call('status', { agentId: j.id });
  assert.equal(recovered.returnState, 'offering');
  assert.match(recovered.turns[0].reply, /fixture answer/);
  assert.equal((await op('submitted', 'other-chat')).recorded, false);
  assert.equal((await op('submitted')).recorded, true);
  assert.equal((await call('status', { agentId: j.id })).returnState, 'submitted');
  await call('start', { ...req, requestId: 'inline', inlineResult: true });
  await call('start', { ...req, requestId: 'native-subagent', returnToChat: false });
  assert.deepEqual(await op('list'), []);
  assert.equal((await events()).filter((e) => e.method === 'session/prompt').length, 3);
});

test('an assignment and follow-up settle their runner receipts', async (t) => {
  const { call, dbFile } = await withFixture(t);
  const session = 'fable';
  const [agent] = await call('start', {
    session, requestId: 'plain', returnToChat: true, summary: 'Review the draft', message: 'Review the draft.',
    route: { harness: 'Codex', model: 'test', workspace: 'project' }, waitMs: 6000,
  });
  assert.equal(agent.state, 'done');
  const [next] = await call('followup', { session, requestId: 'plain-next', agentId: agent.id, message: 'Explain that.', waitMs: 6000 });
  assert.equal(next.turnCount, 2);
  assert.equal((await call('completion', { session, requests: ['plain'] })).agents[0].answer, 'Codex fixture answer');
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) n FROM run_owners').get().n, 0);
});
test('a launch lost between commit and spawn stays unsent, even if its child starts late', async (t) => {
  const { call, root, env, dbFile, events } = await withFixture(t);
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  t.after(() => db.close());
  const batch = randomUUID(),
    agent = randomUUID(),
    created = Date.now() - 100000;
  const project = await realpath(root);
  db.prepare('INSERT INTO agents(id,root,brief,route) VALUES(?,?,?,?)').run(
    agent,
    project,
    'Lost launch',
    JSON.stringify({ harness: 'OpenCode', adapter: 'OpenCode', workspace: 'project' }),
  );
  db.prepare(
    "INSERT INTO turns(agent,batch,input,state,created) VALUES(?,?,'Lost launch','queued',?)",
  ).run(agent, batch, created);
  db.prepare('INSERT INTO run_owners(batch,root,created) VALUES(?,?,?)').run(
    batch,
    project,
    created,
  );
  const result = await call('status', { agentId: agent });
  assert.equal(result.state, 'failed');
  assert.match(result.error, /before sending/);
  execFileSync(process.execPath, ['--no-warnings', gatewayEntry, 'work', batch], { env, cwd: root });
  assert.equal((await events()).length, 0);
});

test('only a successful structured skill read produces an open receipt', async () => {
  const { skillProbe } = await import('../plugins/rh/gateway/observations.mjs');
  const seen = [],
    probe = skillProbe((...event) => seen.push(event));
  const read = {
    type: 'commandExecution',
    id: 'codex1',
    exitCode: 0,
    status: 'completed',
    commandActions: [{ type: 'read', path: '/project/.agents/skills/review/SKILL.md' }],
  };
  probe.codex({ ...read, status: 'inProgress' });
  probe.codex({ ...read, exitCode: 1 });
  probe.codex({...read, commandActions:[{type:'read', path:'/project/policy.md'}]});
  probe.codex(read);
  const tool = {
    sessionUpdate: 'tool_call',
    toolCallId: 'a',
    kind: 'read',
    status: 'in_progress',
    rawInput: { path: '.agents/skills/extra/SKILL.md' },
  };
  probe.acp(tool);
  probe.acp({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'failed' });
  probe.acp({ ...tool, toolCallId: 'b' });
  probe.acp({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed' });
  probe.acp({ ...tool, toolCallId: 'c', kind: 'edit', status: 'completed' });
  assert.deepEqual(seen, [
    ['skill-opened', 'codex1/review', 'review'],
    ['skill-opened', 'b/extra', 'extra'],
  ]);
});

test('model routing respects an explicit provider, prefers an owner connection and reports a real ambiguity', async () => {
  const { routeStep, selectAcpModel } = await import('../plugins/rh/models.js');
  assert.deepEqual(
    ['astra', 'Astra 6.2', 'gpt-6.2-astra'].map(
      (model) => routeStep({ model, effort: 'high' }).adapter,
    ),
    ['Codex', 'Codex', 'Codex'],
  );
  assert.equal(routeStep({ model: 'gemini-example' }).adapter, 'agy');
  assert.deepEqual(routeStep({ model: 'glm' }), routeStep({ model: 'GLM 5.3' }));
  assert.equal(routeStep({ model: 'other/v1-model' }).adapter, 'OpenCode');
  assert.equal(selectAcpModel('glm-5.3', 'zai', ['broker/glm-5.3', 'zai/glm-5.3']), 'zai/glm-5.3');
  assert.equal(
    selectAcpModel('broker/glm-5.3', 'zai', ['broker/glm-5.3', 'zai/glm-5.3']),
    'broker/glm-5.3',
  );
  assert.equal(selectAcpModel('glm-5.3', 'zai', ['broker/glm-5.3']), 'broker/glm-5.3');
  assert.throws(
    () => selectAcpModel('glm-5.3', 'zai', ['a/glm-5.3', 'b/glm-5.3']),
    /Choose a provider/,
  );
});

test('agy accepts its CLI ID, display label and shortcut, and preserves an explicit carrier', async () => {
  const { routeStep } = await import('../plugins/rh/models.js');
  for (const step of [
    { model: 'Neon', effort: 'high' },
    { model: 'gemini-4-neon-high' },
    { harness: 'Gemini 4 Neon (High)' },
    { harness: 'agy', model: 'Gemini 4 Neon (High)' },
  ]) {
    const route = routeStep(step);
    assert.deepEqual([route.adapter, route.model, route.effort], ['agy', 'gemini-4-neon', 'high']);
    assert.deepEqual(routeStep(route), route);
  }
  const hydrogen = routeStep({ model: 'Gemini 4 Hydrogen (XHigh)' });
  assert.deepEqual(
    [hydrogen.adapter, hydrogen.model, hydrogen.effort],
    ['agy', 'gemini-4-hydrogen', 'xhigh'],
  );
  assert.throws(() => routeStep({ model: 'Neon (High)', effort: 'low' }), /Choose one effort/);
  assert.equal(
    routeStep({ harness: 'OpenCode', model: 'gemini-4-neon-high' }).model,
    'gemini-4-neon-high',
  );
  assert.equal(routeStep({ model: 'other/gemini-4-neon-high' }).adapter, 'OpenCode');
});

test('agy selects the model, then its thinking level, before the assignment and the follow-up', async (t) => {
  const { call, events } = await withFixture(t, { agyPicker: true });
  assert.equal((await call('catalog')).agyPicker, undefined);
  const pick = (await call('catalog', { agyPicker: true })).agyPicker.models[0];
  assert.deepEqual(pick, {
    model: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    efforts: ['low', 'medium', 'high', 'xhigh'],
  });
  const [agent] = await call('start', {
    requestId: 'neon-review',
    route: { model: 'Gemini 4 Neon (XHigh)', workspace: 'project' },
    message: 'Review the plan.',
    waitMs: 4000,
  });
  assert.equal(agent.state, 'done', agent.error);
  assert.deepEqual([agent.model, agent.effort], ['gemini-4-neon', 'xhigh']);
  const receipt = await call('completion', { requests: ['neon-review'] });
  assert.equal(receipt.agents[0].answer, 'agy fixture answer');
  const [next] = await call('followup', { agentId: agent.id, message: 'Explain.', waitMs: 4000 });
  assert.equal(next.state, 'done', next.error);
  assert.equal(next.turnCount, 2);
  const writes = (await events()).filter(e => e.method === 'antigravity-prompt');
  assert.deepEqual(writes.map(e => [e.params.model, e.params.effort]), [
    ['gemini-4-neon', 'xhigh'], ['gemini-4-neon', 'xhigh'],
  ]);
  const [invalid] = await call('start', {
    route: { model: 'Neon', effort: 'max', workspace: 'project' },
    message: 'Invalid level',
    waitMs: 4000,
  });
  assert.equal(invalid.state, 'failed');
  assert.match(invalid.error, /Available: low, medium, high, xhigh/);
  assert.equal((await events()).filter(e => e.method === 'antigravity-prompt').length, 2);
});

test('follow-ups reuse their worktree and accumulate edits on the agent branch', async (t) => {
  const { call, root } = await withFixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const [agent] = await call('start', {
    message: 'fixture:partial fixture:commit',
    route: { harness: 'Codex', model: 'test', workspace: 'worktree' },
    waitMs: 6000,
  });
  const [next] = await call('followup', {
    agentId: agent.id,
    message: 'fixture:revise fixture:commit',
    waitMs: 6000,
  });
  assert.equal(agent.work.worktreePath, next.work.worktreePath);
  assert.equal(agent.work.worktreeBranch, next.work.worktreeBranch);
  assert.deepEqual(next.work.files, ['partial.txt', 'revision.txt']);
  git('merge', '-q', '--no-edit', next.work.worktreeBranch);
  assert.equal(await readFile(join(root, 'partial.txt'), 'utf8'), 'Work so far\n');
  assert.equal(await readFile(join(root, 'revision.txt'), 'utf8'), 'Second turn\n');
});

test('a writing agent in a named child repo isolates on the child repo branch and will not escape the project', async (t) => {
  const { root, call } = await withFixture(t);
  const child = join(root, 'a child');
  await mkdir(child);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', ...args], { cwd: child, encoding: 'utf8' }).trim();
  git('init', '-q');
  await writeFile(join(child, 'committed.md'), 'Committed child file\n');
  git('add', 'committed.md');
  git('commit', '-qm', 'Child');
  await writeFile(join(child, 'draft.md'), 'My untracked draft\n');
  const [agent] = await call('start', {
    directory: 'a child',
    message: 'fixture:revise fixture:commit',
    route: { harness: 'Codex', model: 'test', workspace: 'worktree' },
    waitMs: 6000,
  });
  assert.equal(await readFile(join(agent.work.worktreePath, 'committed.md'), 'utf8'), 'Committed child file\n');
  await assert.rejects(readFile(join(agent.work.worktreePath, 'draft.md')), { code: 'ENOENT' });
  assert.deepEqual(agent.work.files, ['revision.txt']);
  git('merge', '-q', '--no-edit', agent.work.worktreeBranch);
  assert.equal(await readFile(join(child, 'revision.txt'), 'utf8'), 'Second turn\n');
  assert.equal(await readFile(join(child, 'draft.md'), 'utf8'), 'My untracked draft\n');
  await assert.rejects(readFile(join(root, 'revision.txt')), { code: 'ENOENT' });
  await assert.rejects(
    call('start', { directory: '..', message: 'x', route: { harness: 'Codex', model: 'test', workspace: 'worktree' } }),
    /inside this Claude workspace/,
  );
});

const nothingLeft = { registered: [], refs: [], branches: [], worktrees: [], removed: [] };

test('discarding an agent removes its worktree, branch, and shared copies, and later requests say so', async (t) => {
  const { call, root, dbFile } = await withFixture(t);
  const store = dirname(dbFile);
  await writeFile(join(root, 'notes.md'), 'Shared notes\n');
  const [held] = await call('start', { message: 'fixture:partial keep waiting',
    route: { harness: 'Codex', model: 'test', workspace: 'worktree' } });
  let active;
  for (let i = 0; i < 35 && !active?.usage; i++) active = await call('status', { agentId: held.id, waitMs: 100 });
  assert.ok(active.usage);
  await assert.rejects(call('discard', { agentId: held.id }), /is running\. Stop it or wait/);
  await call('stop', { agentId: held.id });
  const stopped = await call('status', { agentId: held.id, waitMs: 6000 });
  assert.equal(stopped.state, 'stopped');

  const [writer] = await call('start', { message: 'fixture:revise', session: 'owner', requestId: 'to-discard', waitMs: 6000,
    route: { harness: 'OpenCode', model: 'test', workspace: 'worktree' } });
  assert.equal(writer.state, 'done', writer.error);
  const {path} = await call('reply-file', {agentId:writer.id, turnId:writer.turnId, session:'owner'});
  assert.equal(await readFile(path, 'utf8'), 'OpenCode fixture answer');
  assert.deepEqual(await readdir(join(store, 'shared', 'recipients')), [writer.id]);
  const both = [held.id, writer.id].sort();
  assert.deepEqual(await leftovers(root, dbFile), { registered: both, worktrees: both, removed: [],
    refs: [], branches: [resultBranch(held), resultBranch(writer)].sort() });
  await assert.rejects(call('discard', { agentId: writer.id, session: 'another chat' }), /conversation that assigned it/);

  const discarded = await call('discard', { agentId: writer.id, session: 'owner' });
  assert.deepEqual([discarded.agentId, discarded.removed], [writer.id, true]);
  assert.deepEqual(await leftovers(root, dbFile), { registered: [held.id], worktrees: [held.id], removed: [],
    refs: [], branches: [resultBranch(held)] });
  assert.deepEqual(await readdir(join(store, 'shared', 'recipients')), []);
  await assert.rejects(readFile(join(root, 'revision.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(join(root, 'notes.md'), 'utf8'), 'Shared notes\n');

  const status = await call('status', { agentId: writer.id, session: 'owner' });
  assert.ok(status.removalRequestedAt);
  assert.equal(status.turns[0].reply, 'OpenCode fixture answer');
  await assert.rejects(call('followup', { agentId: writer.id, session: 'owner', message: 'Continue' }), /worktree and branch were removed/);
  assert.equal((await call('discard', { agentId: writer.id, session: 'owner' })).removed, true);

  // Discarding is also the way out for a stopped agent whose partial edits are not wanted.
  assert.equal((await call('discard', { agentId: held.id })).removed, true);
  assert.deepEqual(await leftovers(root, dbFile), nothingLeft);
});

test('clearing history removes clean merged worktrees and keeps dirty or unmerged ones', async (t) => {
  const { call, root, dbFile } = await withFixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const writer = (message) => call('start', { message, waitMs: 6000,
    route: { harness: 'Codex', model: 'test', workspace: 'worktree' } }).then(([agent]) => agent);
  const merged = await writer('fixture:revise fixture:commit');
  git('merge', '-q', '--no-edit', merged.work.worktreeBranch);
  const proposed = await writer('fixture:partial');
  // An agent that changed nothing has no worktree left.
  await writer('Inspect the files.');
  const preview = await call('project-history');
  assert.deepEqual([preview.agents, preview.turns], [3, 3]);
  assert.deepEqual((await leftovers(root, dbFile)).registered, [proposed.id]);
  assert.deepEqual((await leftovers(root, dbFile)).branches, [resultBranch(proposed)]);

  const cleared = await call('project-history', { confirm: preview.token });
  assert.equal(cleared.cleared, 3);
  assert.equal(cleared.leftover?.length, 1);
  assert.equal(cleared.leftover[0].path, proposed.work.worktreePath);
  assert.deepEqual((await leftovers(root, dbFile)).registered, [proposed.id]);
  assert.deepEqual((await leftovers(root, dbFile)).branches, [resultBranch(proposed)]);
  assert.deepEqual(await call('list'), []);
  assert.equal(await readFile(join(root, 'revision.txt'), 'utf8'), 'Second turn\n');
  await assert.rejects(readFile(join(root, 'partial.txt')), { code: 'ENOENT' });
});

test('a worktree removed by hand is reported by name, and the agent can still be merged or discarded', async (t) => {
  const { call, root, dbFile } = await withFixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const writer = (message) => call('start', { message, waitMs: 6000,
    route: { harness: 'Codex', model: 'test', workspace: 'worktree' } }).then(([agent]) => agent);
  const first = await writer('fixture:partial');
  const second = await writer('fixture:revise fixture:commit');
  await rm(first.work.worktreePath, { recursive: true });
  await rm(second.work.worktreePath, { recursive: true });

  const [next] = await call('followup', { agentId: first.id, message: 'fixture:revise', waitMs: 6000 });
  assert.equal(next.state, 'failed');
  assert.match(next.error, /worktree is missing: .*Its removal was not recorded\. Discard the agent/);
  assert.doesNotMatch(next.error, /ENOENT|Could not record/);
  assert.equal((await call('discard', { agentId: first.id })).removed, true);

  git('merge', '-q', '--no-edit', second.work.worktreeBranch);
  assert.equal(await readFile(join(root, 'revision.txt'), 'utf8'), 'Second turn\n');
  assert.equal((await call('discard', { agentId: second.id })).removed, true);
  assert.deepEqual(await leftovers(root, dbFile), nothingLeft);
});

test('one read-only model tool returns exact routes, independent carriers and native effort levels', async (t) => {
  const {call,events} = await withFixture(t,{agyPicker:true});
  const gemini = await call('list-models',{harness:'Antigravity',query:'NeOn'});
  assert.deepEqual(gemini.models,[{harness:'agy',model:'gemini-4-neon',name:'Gemini 4 Neon',alias:'Neon',efforts:['low','medium','high','xhigh'],price:{input:3,output:15},score:{value:67,source:'Artificial Analysis Engineering Index',date:'2026-12-06'},intelligence:{value:62,source:'Artificial Analysis Intelligence Index',date:'2026-12-06'},arena_web:{value:62.3,source:'Design Arena',date:'2026-12-06'}}]);
  assert.deepEqual(gemini.sources,{agy:'picker'});
  const codex = await call('list-models',{harness:'Codex',query:'Astra'});
  assert.equal(codex.models[0].model,'gpt-6.2-astra');
  assert.deepEqual(codex.models[0].efforts,['high']);
  assert.deepEqual(codex.models[0].price,{input:8,output:40});
  const oc = await call('list-models',{harness:'OpenCode',query:'glm53'});
  assert.deepEqual(oc.models.map((m)=>m.model),['relay/glm-5.3','zai/glm-5.3']);
  assert.deepEqual(oc.models.map((m)=>m.name),['GLM 5.3 (relay)','GLM 5.3 (zai)']);
  assert.deepEqual(oc.models[0].price,{input:1.4,output:4.4});
  assert.deepEqual(oc.models[1].price,{input:1.7,output:4.8});
  assert.deepEqual(oc.models.map(m => [m.score,m.intelligence,m.arena_web]), Array(2).fill([
    {value:38,source:'Artificial Analysis Engineering Index',date:'2026-12-06'},
    {value:32,source:'Artificial Analysis Intelligence Index',date:'2026-12-06'},
    {value:54.2,source:'Design Arena',date:'2026-12-06'},
  ]));
  assert.equal((await call('list')).length,0);
  assert(!(await events()).some((e)=>['thread/start','session/new','session/prompt','turn/start'].includes(e.method)));
});

test('an action too long for the dialog is still asked, and the dialog says what it leaves out', async (t) => {
  const {call} = await withFixture(t,{agyPicker:true});
  const [agent] = await call('start',{requestId:'long',session:'owner',message:'fixture:permission-long',route:{harness:'OpenCode',model:'test'}});
  let permission;
  for (let i = 0; !permission && i < 60; i++) {
    permission = (await call('completion',{requests:['long'],session:'owner'}))?.permission;
    if (!permission) await new Promise(ok => setTimeout(ok, 60));
  }
  assert.ok(permission, 'the agent was failed instead of asking');
  assert.ok(permission.description.length > 9000);
  const {shownAction} = await import('../plugins/rh/hooks/permissions.js');
  const shown = shownAction(permission.description);
  assert.ok(shown.length < 6100 && shown.startsWith(permission.description.slice(0, 4500)) && shown.endsWith(permission.description.slice(-1500)));
  assert.match(shown, new RegExp('… ' + (permission.description.length - 6000).toLocaleString('en-US') + ' characters not shown …'));
  assert.equal(shownAction('short'), 'short');
  assert.equal((await call('permission-answer',{requestId:'long',id:permission.id,decision:'allow',session:'owner'})).applied, true);
  assert.equal((await call('status',{agentId:agent.id,waitMs:4000})).state, 'done');
});

test('agent permissions wait for the owner, resume the same prompt, and remember the project policy', async (t) => {
  const {call,events} = await withFixture(t,{agyPicker:true});
  const owner='owner-chat';
  const start = async (id, harness='OpenCode') => (await call('start',{requestId:id,session:owner,message:'fixture:permission',route:{harness, model: 'test'}}))[0];
  const pending = async(id) => {
    for(let i=0;i<40;i++) {
      const r=await call('completion',{requests:[id],session:owner});
      if(r?.permission) return r.permission;
      await new Promise((ok)=>setTimeout(ok,60));
    }
    throw Error('Agent did not ask');
  };
  const result = async(agent) => await call('status',{agentId:agent.id,waitMs:4000});
  const first=await start('one'), permission=await pending('one');
  assert.match(permission.description,/\/other-project\/guide.md/);
  assert.equal((await call('permissions',{session:'different'})).pending.length,0);
  assert.equal((await call('permissions',{session:owner})).pending.length,1);
  const decide = (requestId,id,decision,session=owner) => call('permission-answer',{requestId,id,decision,session});
  assert.equal((await decide('one',permission.id,'allow','different')).applied,false);
  assert.equal((await events()).filter((e)=>e.method==='permission-result').length,0);
  assert.equal((await decide('one',permission.id,'allow')).applied,true);
  assert.equal((await decide('one',permission.id,'deny')).applied,false);
  assert.equal((await result(first)).turns[0].reply,'Permission fixture answer');
  assert.equal((await events()).filter((e)=>e.method==='session/prompt').length,1);
  const second=await start('two'), p2=await pending('two');
  await decide('two',p2.id,'deny');
  assert.match((await result(second)).error,/Permission denied.*Read file/);
  const activity=await call('activity',{run:second.run});
  assert(activity.events.some((e)=>e.kind==='permission-denied'));
  assert(activity.events.some((e)=>e.kind==='failed'));
  const third=await start('three'), p3=await pending('three');
  await decide('three',p3.id,'approve-all');
  assert.equal((await result(third)).state,'done');
  const automatic=await start('four');
  assert.equal((await result(automatic)).state,'done');
  assert((await call('activity',{run:automatic.run})).events.some((e)=>e.kind==='permission-auto-allowed'));
  const codex=await start('codex','Codex'), cp=await pending('codex');
  assert.match(cp.description,/git status/);
  await decide('codex',cp.id,'allow');
  assert.equal((await result(codex)).state,'done');
  const [follow] = await call('followup', { agentId: codex.id, session: owner, message: 'Summarize your result.', waitMs: 4000 });
  assert.equal(follow.state, 'done', follow.error);
  for (const method of ['thread/start', 'thread/resume']) {
    const { params } = (await events()).find(e => e.method === method);
    for (const key of ['sandbox', 'config', 'approvalPolicy'])
      assert.equal(Object.hasOwn(params, key), false, key);
    assert.equal(params.approvalsReviewer, 'auto_review');
  }
  const [grant] = (await call('permissions',{session:owner})).grants;
  await call('permissions',{session:owner,revoke:grant.id});
  const stop=await start('stop'), sp=await pending('stop');
  await call('stop',{agentId:stop.id,session:owner}); assert.equal((await result(stop)).state,'stopped');
  assert.equal((await decide('stop',sp.id,'allow')).applied,false);

});
test('standing approval follows the selected project and native profile across chats', async t => {
  const {call, root, env} = await withFixture(t);
  await Promise.all(['app','app-next'].map(dir => mkdir(join(root,dir))));
  const start = async (id, directory, session) => (await call('start', {
    directory, session, requestId:id, message:'fixture:permission', route:{harness:'Codex',model:'test'},
    waitMs:3500,
  }))[0];
  async function answer(id, session, decision) {
    const {pending} = await call('permissions',{session});
    const p = pending.find(row => row.requestId === id);
    assert.ok(p, 'expected a fresh permission request from ' + id);
    assert.equal((await call('permission-answer',{id:p.id,requestId:id,session,decision})).applied,true);
    return p;
  }
  env.CODEX_HOME = join(env.HOME,'profile-one');
  const first = await start('first','app','first-chat');
  const p = await answer('first','first-chat','approve-all');
  assert.equal(p.project, await realpath(join(root,'app')));
  assert.equal((await call('status',{agentId:first.id,waitMs:3000})).state,'done');
  assert.equal((await start('next','app','different-chat')).state,'done');
  const sibling = await start('sibling','app-next','different-chat');
  await answer('sibling','different-chat','deny');
  assert.match((await call('status',{agentId:sibling.id,waitMs:3000})).error,/denied/i);
  env.CODEX_HOME = join(env.HOME,'profile-two');
  const other = await start('other','app','different-chat');
  await answer('other','different-chat','deny');
  assert.match((await call('status',{agentId:other.id,waitMs:3000})).error,/denied/i);
  const {grants:[grant]} = await call('permissions',{session:'first-chat'});
  assert.equal(grant.project,p.project);
  assert.deepEqual((await call('permissions',{revoke:grant.id}, join(root,'app-next'))).grants,[]);
  assert.equal((await call('permissions',{})).grants.length,1);
  await call('permissions',{revoke:grant.id},join(root,'app'));
  assert.deepEqual((await call('permissions',{})).grants,[]);
});

test('waiting for human permissions is left out of the spend duration', async () => {
  const {permissionWaitMs} = await import('../plugins/rh/gateway/agent-permissions.mjs');
  const events = [
    {at:2000,kind:'permission-requested',event_key:'a'},
    {at:1202000,kind:'permission-requested',event_key:'b'},
    {at:2402000,kind:'permission-allowed',event_key:'a'},
    {at:3002000,kind:'permission-denied',event_key:'b'},
  ];
  assert.equal(3002500 - permissionWaitMs(events,3002500),2500);
  assert.equal(permissionWaitMs(events.slice(0,3),3002000),3000000);
});

test('dispatch requires an available selected model and leaves the harness profile in effect', async (t) => {
  const { call, events } = await withFixture(t);
  const start = (step) => call('start', { message: 'Inspect the project.', route: step, waitMs: 4000 });
  await assert.rejects(start({ harness: 'Codex' }), /model/);
  assert.deepEqual(await call('list'), []);
  const [rejected] = await start({ harness: 'Codex', model: 'not-available' });
  assert.equal(rejected.state, 'failed');
  assert.match(rejected.error, /Available models include.*test/);
  assert(!(await events()).some(e => e.method === 'turn/start'));
  const [agent] = await start({ harness: 'Codex', model: 'test' });
  assert.equal(agent.state, 'done', agent.error);
  const config = (await events()).find(e => e.method === 'thread/start');
  assert.deepEqual(Object.keys(config.params).sort(), ['approvalsReviewer', 'cwd', 'ephemeral', 'model']);
  assert.equal(config.params.approvalsReviewer, 'auto_review');
});

test('a full answer can be materialized through status or the Agent pane’s file route', async (t) => {
  const { call } = await withFixture(t);
  const step = { harness: 'Codex', model: 'test', workspace: 'project' };
  const [writer] = await call('start', { message: 'fixture:long-answer', route: step, waitMs: 4000 });
  assert.equal(writer.turns[0].reply.length, 64000);
  assert.equal(writer.turns[0].truncated, true);
  const full = await call('status', { agentId: writer.id, fullAnswer: true });
  assert.equal(await readFile(full.turns[0].answerFile, 'utf8'), 'A'.repeat(79000) + ' final passage');
  const original = await call('reply-file', {agentId:writer.id,turnId:writer.turnId});
  assert.equal(await readFile(original.path, 'utf8'), 'A'.repeat(79000) + ' final passage');
  assert.equal(full.turns[0].answerFile, original.path);
});

test('message-agent corrects the active turn, then continues the same agent when finished', async t => {
  const { call, events } = await withFixture(t);
  const [agent] = await call('start', { route: { harness: 'Codex', model: 'test' },
    summary: 'Review the export API', message: 'keep waiting', session: 'owner', requestId: 'original' });
  const input = { agentId: agent.id, requestId: 'correction', message: 'Use the new format', session: 'owner' };
  for (let i = 0; i < 40 && !(await events()).some(e => e.method === 'turn/start'); i++)
    await new Promise(resolve => setTimeout(resolve, 75));
  await assert.rejects(call('message-agent', { ...input, session: 'other' }), /conversation/);
  const receipt = await call('message-agent', input);
  assert.equal(receipt.state, 'accepted');
  assert.equal(receipt.turn, agent.turnId);
  const corrected = await call('status', { agentId: agent.id, waitMs: 3000 });
  assert.equal(corrected.turns[0].reply, 'Applied Use the new format');
  assert.equal(corrected.summary, 'Review the export API');
  assert.deepEqual(await call('message-agent', input), receipt);
  const follow = { ...input, requestId: 'next', message: 'Show an example', summary: 'Example', waitMs: 3000 };
  const [resumed] = await call('message-agent', follow);
  assert.equal(resumed.id, agent.id);
  assert.notEqual(resumed.turnId, agent.turnId);
  assert.equal(resumed.state, 'done');
  assert.equal(resumed.summary, 'Example');
  const [retry] = await call('message-agent', follow);
  assert.equal(retry.turnId, resumed.turnId);
  assert.equal((await events()).filter(e => e.method === 'turn/steer').length, 1);
});

test('follow-ups keep the task title unless the caller explicitly renames it', async t => {
  const { call, events } = await withFixture(t);
  const session = 'owner';
  const [original] = await call('start', { route:{harness:'Codex', model:'test'}, session,
    summary:'Rewrite the shipped skill and its notes', message:'fixture:fail', waitMs:3000 });
  assert.equal(original.state, 'failed');
  const request = {session, agentId:original.id, waitMs:3000};
  const [nativeOrPane] = await call('followup', { ...request, message:'Your turn was stopped so check the notes again' });
  assert.equal(nativeOrPane.summary, original.summary);
  assert.equal(nativeOrPane.turns.at(-1).message, 'Your turn was stopped so check the notes again');
  const [tool] = await call('message-agent', { ...request, message:'Check the final caller', waitMs:0 });
  assert.equal(tool.summary, original.summary);
  await call('status', { ...request, agentId:original.id });

  const [held] = await call('followup', { ...request, message:'Keep working; keep waiting', waitMs:0 });
  for (let i = 0; i < 40 && !(await events()).some(e => e.method === 'turn/start' && e.params.input[0].text === 'Keep working; keep waiting'); i++)
    await new Promise(resolve => setTimeout(resolve, 75));
  try {
    const receipt = await call('message-agent', { ...request, summary:'Check the public interface',
      message:'Use the new format', requestId:'rename-via-correction' });
    assert.equal(receipt.state, 'accepted');
    const corrected = await call('status', { ...request, agentId:original.id });
    assert.equal(corrected.turnId, held.turnId);
    assert.equal(corrected.summary, 'Check the public interface');
    const [last] = await call('followup', { ...request, message:'Report the result' });
    assert.equal(last.summary, 'Check the public interface');
  } finally {
    const last = await call('status', { ...request, agentId:original.id, waitMs:0 });
    if (last.state === 'running') await call('stop', { ...request, agentId:original.id });
  }
});

test('an expired launch deadline does not commit an assignment or start a harness', async t => {
  const { call, events } = await withFixture(t);
  await assert.rejects(call('start', { route: { harness: 'Codex', model: 'test' },
    message: 'Do not start', session: 'owner', requestId: 'expired', acceptBefore: Date.now() - 1 }),
    /could not confirm the agent start in time/);
  assert.deepEqual(await call('list'), []);
  assert.deepEqual(await events(), []);
});

const agentLaunch = (requestId, message = 'Answer') => ({
  agentLaunch: true, route: { harness: 'Codex', model: 'test' },
  session: 'owner', returnToChat: true, requestId, message, acceptBefore: Date.now() + 4500,
});

test('an Agent launch replies with compact metadata and is recoverable by its owned request ID', async t => {
  const { call } = await withFixture(t);
  const req = agentLaunch('large-brief', 'begin ' + '\x01'.repeat(63000) + ' end');
  const [agent] = await call('start', req);
  assert.ok(agent.id);
  assert.equal(agent.receipt, req.requestId);
  assert.ok(JSON.stringify(agent).length < 1024);
  const lookup = { requestId: req.requestId, session: req.session, acceptBefore: req.acceptBefore };
  const [recovered] = await call('agent-start-status', lookup);
  assert.equal(recovered.id, agent.id);
  assert.equal(recovered.receipt, req.requestId);
  assert.notEqual((await call('status', { agentId: agent.id, waitMs: 3000 })).state, 'queued');
  await assert.rejects(call('agent-start-status', { ...lookup, session: 'other' }), /conversation/);
});

test('a failed Agent runner spawn leaves no pending return or recoverable start', async t => {
  const { call, env, root, events } = await withFixture(t);
  const preload = join(root, 'refuse-spawn.mjs');
  await writeFile(preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = cp.spawn;
    cp.spawn = (cmd, args, options) => spawn(args[2] === 'work' ? '/missing-executable' : cmd, args, options);
    syncBuiltinESMExports();
  `);
  env.NODE_OPTIONS = '--import=' + pathToFileURL(preload).href;
  const req = agentLaunch('failed-spawn');
  assert.match((await call('start', req)).refused, /ENOENT/);
  assert.deepEqual(await call('chat-return', { session: 'owner', action: 'list' }), []);
  assert.equal(await call('agent-start-status', { ...req, acceptBefore: Date.now() - 1 }), null);
  assert.deepEqual(await events(), []);
});

test('missing the commit cutoff after spawning cannot leave a detached runner with an assignment', async t => {
  const { call, env, root, events } = await withFixture(t);
  const preload = join(root, 'late-spawn.mjs');
  await writeFile(preload, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = cp.spawn;
    cp.spawn = (...args) => {
      const child = spawn(...args);
      if (args[1][2] === 'work') child.once('spawn', () => { Date.now = () => Number.MAX_SAFE_INTEGER; });
      return child;
    };
    syncBuiltinESMExports();
  `);
  env.NODE_OPTIONS = '--import=' + pathToFileURL(preload).href;
  const req = agentLaunch('past-cutoff');
  assert.match((await call('start', req)).refused, /could not confirm the agent start in time/);
  assert.equal(await call('agent-start-status', { ...req, acceptBefore: Date.now() - 1 }), null);
  assert.deepEqual(await call('list'), []);
  assert.deepEqual(await events(), []);
});

test('message-agent uses the state at its write boundary when a queued turn starts running', async t => {
  const { call, env, root, dbFile } = await withFixture(t);
  const { id, turn } = await seedMessageTarget(root, dbFile, 'queued');
  const preload = join(root, 'start-at-write.mjs');
  await writeFile(preload, `
    import { DatabaseSync } from 'node:sqlite';
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (process.argv[2] === 'message-agent' && sql === 'BEGIN IMMEDIATE')
        this.prepare("UPDATE turns SET state='running',heartbeat=? WHERE id=? AND state='queued'").run(Date.now(), ${turn});
      return exec.call(this, sql);
    };
  `);
  env.NODE_OPTIONS = '--import=' + pathToFileURL(preload).href;
  const receipt = await call('message-agent', { agentId: id, session: 'owner', message: 'Steer this turn' });
  assert.equal(receipt.turn, turn);
  assert.equal(receipt.state, 'pending');
});

async function seedMessageTarget(root, dbFile, state, blocked) {
  const id = randomUUID(), batch = randomUUID(), project = await realpath(root), now = Date.now();
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  try {
    db.prepare("INSERT INTO agents(id,root,brief,route) VALUES(?,?,?,?)")
      .run(id, project, 'brief', JSON.stringify({ harness: 'Codex', adapter: 'Codex', model: 'test', workspace: 'worktree' }));
    const turn = Number(db.prepare("INSERT INTO turns(agent,batch,input,state,created,heartbeat) VALUES(?,?,'brief',?,?,?)")
      .run(id, batch, state, now, now).lastInsertRowid);
    db.prepare('INSERT INTO receipts VALUES(?,?,?,?)').run(project, batch, 'digest', batch);
    db.prepare('INSERT INTO receipt_owners VALUES(?,?,?)').run(project, batch, 'owner');
    db.prepare('INSERT OR IGNORE INTO store_reconciled VALUES(?,?,?)').run(project, 'owner', now);
    if (blocked === 'lock')
      db.prepare('INSERT INTO store_locks VALUES(?,?,?)').run('worktree:' + id, process.pid, now);
    if (blocked === 'permission')
      db.prepare('INSERT INTO agent_permissions(id,turn,description,decision) VALUES(?,?,?,NULL)').run('read-' + id, turn, 'Read');
    if (blocked === 'question')
      db.prepare('INSERT INTO agent_questions(id,turn,questions) VALUES(?,?,?)').run('question-' + id, turn, '[]');
    return { id, turn };
  } finally { db.close(); }
}

test('message-agent reports queued and stopping before looking at a held worktree lock', async t => {
  const { call, root, dbFile } = await withFixture(t);
  for (const state of ['queued', 'stopping']) {
    const { id } = await seedMessageTarget(root, dbFile, state, 'lock');
    await assert.rejects(call('message-agent', { agentId: id, session: 'owner', message: 'Follow up' }),
      new RegExp('This agent is ' + state));
  }
});

test('message-agent refuses turns waiting for permission or an answer without queuing instructions', async t => {
  const { call, root, dbFile } = await withFixture(t);
  for (const [blocked, reason] of [['permission', /permission decision.*review_agent_permission/], ['question', /answer.*answer_agent/]]) {
    const { id, turn } = await seedMessageTarget(root, dbFile, 'running', blocked);
    await assert.rejects(call('message-agent', { agentId: id, session: 'owner', message: 'Steer' }), reason);
    const db = new DatabaseSync(dbFile);
    db.exec('PRAGMA busy_timeout=5000');
    try { assert.equal(db.prepare('SELECT 1 FROM turn_instructions WHERE turn=?').get(turn), undefined); }
    finally { db.close(); }
  }
});

test('an assignment receipt includes a 25,000-character answer', async t => {
  const { call, dbFile } = await withFixture(t);
  const step = { harness: 'Codex', model: 'test' };
  const [single] = await call('start', { route: step, requestId: 'single', message: 'Answer', waitMs: 6000 });
  assert.equal(single.state, 'done');
  const answer = '0123456789'.repeat(2499) + 'last line!';
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  try {
    db.prepare('UPDATE turns SET reply=? WHERE id=?').run(answer, single.turnId);
  } finally { db.close(); }
  const [returned] = (await call('completion', { requests: ['single'] })).agents;
  assert.equal(returned.answer, answer);
  assert.equal(returned.truncated, undefined);
});

test('a large single-agent answer is capped for chat but recoverable in full through activity', async t => {
  const { call, dbFile } = await withFixture(t);
  const [agent] = await call('start', { route: { harness: 'Codex', model: 'test' },
    session: 'owner', requestId: 'long-answer', returnToChat: true, message: 'Answer', waitMs: 6000 });
  assert.equal(agent.state, 'done');
  const answer = 'a'.repeat(70000) + ' final';
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  try { db.prepare('UPDATE turns SET reply=? WHERE id=?').run(answer, agent.turnId); }
  finally { db.close(); }
  const query = { requests: ['long-answer'], session: 'owner' };
  const [returned] = (await call('completion', query)).agents;
  assert.equal(returned.answer.length, 30000);
  assert.equal(returned.truncated, true);
  const [compact] = (await call('completion', { ...query, omitAnswer: true })).agents;
  assert.equal(compact.agentId, agent.id);
  assert.equal(compact.answer, undefined);
  const { turns: [full] } = await call('status', { agentId: agent.id, session: 'owner', latestOnly: true, fullAnswer: true });
  assert.equal(await readFile(full.answerFile, 'utf8'), answer);
});

test('only the owning conversation can steer the pinned turn and retry the same instruction', async t => {
  const {call,events} = await withFixture(t);
  const [agent] = await call('start',{route:{harness:'Codex',model:'test',workspace:'project'},
    message:'keep waiting',session:'owner',requestId:'assignment'});
  const input = {agentId:agent.id,turn:agent.turnId,requestId:'direction',message:'Use the new format',session:'owner'};
  for (let i=0;i<40 && !(await events()).some(e=>e.method === 'turn/start');i++)
    await new Promise(resolve=>setTimeout(resolve,75));
  await assert.rejects(call('steer',{...input,session:'other'}),/conversation/);
  assert.equal((await call('steer',input)).state,'accepted');
  assert.equal((await call('steer',input)).state,'accepted');
  assert.equal((await events()).filter(e=>e.method === 'turn/steer').length,1);
  assert.equal((await call('status',{agentId:agent.id,waitMs:3000})).turns[0].reply,'Applied Use the new format');
  assert.equal((await call('steer',{...input,requestId:'late'})).state,'inactive');
});

test('an agent question goes to its owning conversation and a sibling can finish independently', async t => {
  const {call} = await withFixture(t);
  const route = {harness:'Codex',model:'test',workspace:'project'};
  const [agent] = await call('start',{route:route,message:'fixture:question',session:'owner',requestId:'needs-input',waitMs:3000});
  const [sibling] = await call('start',{route:route,message:'independent',session:'owner',requestId:'sibling',waitMs:3000});
  assert.equal(sibling.state,'done');
  const {question} = await call('completion',{requests:['needs-input'],session:'owner'});
  assert.deepEqual(question.questions,[{id:'format',header:'Format',question:'What format should I use?',options:[],multiSelect:false,acceptsFreeText:true}]);
  assert.equal(await call('completion',{requests:['needs-input'],session:'other'}),null);
  assert.equal((await call('status',{agentId:agent.id,session:'other'})).question,undefined);
  // The Agents list carries the question's words for the chat that owns it, and for no other.
  const asking = async session => (await call('list',{session,scope:'pane'})).find(row => row.id === agent.id);
  assert.deepEqual([(await asking('owner')).awaitingAnswer,(await asking('owner')).asks],[true,question.questions[0].question]);
  assert.deepEqual([(await asking('other')).awaitingAnswer,(await asking('other')).asks],[undefined,undefined]);
  const args = {question:question.id,answers:[{id:'format',answer:'Markdown'}]};
  await assert.rejects(call('answer-agent',{...args,session:'other'}),/conversation/);
  assert.equal((await call('answer-agent',{...args,session:'owner'})).answered,true);
  assert.equal((await call('status',{agentId:agent.id,waitMs:3000})).turns[0].reply,'Agent used Markdown');
  await assert.rejects(call('followup',{agentId:agent.id,message:'follow up',session:'other'}),/conversation/);
  const [inline] = await call('start',{route:route,message:'fixture:question',session:'owner',
    requestId:'inline-question',inlineResult:true,returnToChat:true,waitMs:3000});
  assert.equal(inline.question.questions[0].id,'format');
  assert.equal(await call('completion',{requests:['inline-question'],session:'owner'}),null);
  await call('answer-agent',{...args,session:'owner',question:inline.question.id});
  await call('status',{agentId:inline.id,waitMs:3000});
});

test('question handoff keeps the agent identity and every choice, and accepts one complete reply', async t => {
  const { call, events } = await withFixture(t);
  const route = { harness:'Codex', model:'test', workspace:'project' }, session = 'owning-chat';
  const [agent] = await call('start', { route, session, requestId:'batch-question', summary:'Draft release note',
    message:'fixture:question-large', waitMs:3000 });
  const { question } = await call('completion', { requests:['batch-question'], session });
  const [format, section] = question.questions;
  assert.deepEqual(question.agent, {title:'Draft release note',harness:'Codex',model:'test'});
  assert.deepEqual(format.options.map(o => [o.label,o.description]), [
    ['Markdown','Use Markdown for the release note.'], ['Plain text','Use Plain text for the release note.'],
    ['HTML','Use HTML for the release note.'], ['PDF','Use PDF for the release note.'], ['JSON','Use JSON for the release note.'],
  ]);
  assert.equal(format.multiSelect, false);
  assert.equal(format.acceptsFreeText, true);
  assert.equal(section.acceptsFreeText, true);
  assert.deepEqual(section.options, []);
  assert.match(section.question, /\nKeep the release note .*Use the exact section title\.$/s);
  assert.equal((await call('list',{session,scope:'chat'})).find(row => row.id === agent.id).asks,
    format.question + '\n\n' + section.question);

  const [peer] = await call('start', {route,session,requestId:'peer-question',summary:'Draft a separate note',
    message:'fixture:question-card',waitMs:3000});
  const requests = ['batch-question','peer-question'];
  assert.equal((await call('completion',{session,requests})).question.id,question.id);
  await call('claim-question',{session,question:question.id});
  const otherQuestion = (await call('completion',{session,requests})).question;
  assert.equal(otherQuestion.agent.title,'Draft a separate note');
  assert.equal(otherQuestion.questions[0].acceptsFreeText,false);

  const send = answers => call('answer-agent',{session,question:question.id,answers});
  await assert.rejects(send([{id:'format',answer:'JSON'}]), /one answer for each question ID/);
  const answers = [{id:'format',answer:'JSON'},{id:'section',answer:'First release'}];
  const calls = await Promise.allSettled([send(answers),send(answers)]);
  assert.equal(calls.filter(c => c.status === 'fulfilled').length, 1);
  assert.match(calls.find(c => c.status === 'rejected').reason.message, /already has an answer/);
  assert.equal((await call('status',{agentId:agent.id,session,waitMs:3000})).turns[0].reply, 'Agent used JSON');
  const sent = (await events()).filter(e => e.method === 'question-result');
  assert.deepEqual(sent.map(event => event.params), [{answers:{format:{answers:['JSON']},section:{answers:['First release']}}}]);
  assert.equal((await call('status',{session,agentId:peer.id})).question.id,otherQuestion.id);
  await assert.rejects(
    call('answer-agent',{session,question:otherQuestion.id,answers:[{id:'format',answer:'RST'}]}),
    /option/i,
  );
  await call('answer-agent',{session,question:otherQuestion.id,answers:[{id:'format',answer:'HTML'}]});
  assert.equal((await call('status',{agentId:peer.id,session,waitMs:3000})).turns[0].reply,'Agent used HTML');
});

test('blocks are owned, claimed once, and close on decision, stop, failure or discard', async t => {
  const { call } = await withFixture(t);
  const route = {harness:'Codex',model:'test',workspace:'project'}, session = 'block-owner';
  const start = async (requestId, message) => (await call('start', {route,session,requestId,message,waitMs:3000}))[0];
  const [questionAgent, permissionAgent] = await Promise.all([
    start('asks', 'fixture:question-options'), start('permission', 'fixture:permission'),
  ]);
  const requests = ['asks','permission'];
  const read = () => call('agent-blocks',{session,requests});
  const update = (action,id) => call('agent-blocks',{session,action,id});
  const {pending} = await read();
  assert.deepEqual(pending.map(block => block.kind), ['question','permission']);
  const [question, permission] = pending;
  assert.equal(question.count, 2);
  assert.deepEqual((await call('agent-blocks',{session:'other',requests})).pending, []);
  assert.equal((await call('agent-blocks',{session:'other',action:'notify',id:permission.id})).claimed,false);
  for (const block of pending) {
    assert.equal((await update('notify',block.id)).claimed,true);
    assert.equal((await update('notify',block.id)).claimed,false);
  }
  assert.deepEqual((await read()).pending, []);
  assert.equal((await call('claim-question',{session,question:question.id})).claimed,true);
  await call('permission-answer',{session,requestId:'permission',id:permission.id,decision:'deny'});
  assert.deepEqual((await read()).resolved, [permission.id]);
  await update('cancel',permission.id);
  await call('stop',{session,agentId:questionAgent.id});
  const late = id => call('answer-agent',{session,question:id,answers:[]});
  await assert.rejects(late(question.id), /agent is no longer waiting/);
  assert.deepEqual((await read()).resolved, [question.id]);
  assert.deepEqual((await read()).withdrawn, [question.id]);
  assert.equal((await update('withdraw',question.id)).claimed,true);
  assert.deepEqual((await read()).withdrawn, []);
  await update('cancel',question.id);
  assert.deepEqual((await read()).resolved, []);
  await call('status',{session,agentId:questionAgent.id,waitMs:3000});
  await call('discard',{session,agentId:questionAgent.id});
  await assert.rejects(late(question.id), /agent is no longer waiting/);
  await call('status',{session,agentId:permissionAgent.id,waitMs:3000});

  const failing = await start('failing-question','fixture:question-fails');
  const failedQuestion = (await call('completion',{session,requests:['failing-question']})).question;
  assert.equal((await update('notify',failedQuestion.id)).claimed,true);
  await call('claim-question',{session,question:failedQuestion.id});
  let failed;
  const deadline = Date.now() + 6000;
  do {
    failed = await call('status',{session,agentId:failing.id});
    if (failed.state !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 120));
  } while (Date.now() < deadline);
  assert.equal(failed.state, 'failed');
  assert.deepEqual((await read()).resolved, [failedQuestion.id]);
  assert.deepEqual((await read()).withdrawn, [failedQuestion.id]);
  await assert.rejects(late(failedQuestion.id), /agent is no longer waiting/);
});

test('reattaching restores simultaneous owned assignments and the peer that finished during them', async t => {
  const {call,dbFile,root} = await withFixture(t);
  const db = new DatabaseSync(dbFile), project = await realpath(root);
  db.exec('PRAGMA busy_timeout=5000');
  const save = (name,session,state,created,ended) => {
    const id = randomUUID(), batch = randomUUID();
    const route = JSON.stringify({harness:name,adapter:'Codex',model:'test'});
    db.prepare("INSERT INTO agents(id,root,brief,route) VALUES(?,?,?,?)").run(id,project,name,route);
    db.prepare("INSERT INTO turns(agent,batch,input,state,created,started,ended) VALUES(?,?,'',?,?,?,?)")
      .run(id,batch,state,created,created,ended);
    db.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(project,id,'digest',batch);
    db.prepare("INSERT INTO receipt_owners VALUES(?,?,?)").run(project,id,session);
    return batch;
  };
  const old = save('Old closed agent','here','done',10,20);
  save('Stale runner','here','running',15,null);
  const now = Date.now();
  save('Older active','here','queued',now-3000,null);
  save('Failed peer','here','failed',now-2700,now-2200);
  save('Other active','there','queued',now-2850,null);
  save('Other failed','there','failed',34,48);
  save('New active','here','queued',now-2000,null);
  assert.deepEqual((await call('active-loop',{session:'here'})).map(j=>j.brief), ['Older active','Failed peer','New active']);
  assert.deepEqual((await call('active-loop',{session:'here',runs:[old]})).map(j=>j.brief), ['Older active','Failed peer','New active']);
  assert.deepEqual(await call('active-loop',{session:'new'}), []);
  db.prepare("UPDATE turns SET state='done', ended=60 WHERE state='queued'").run();
  assert.deepEqual(await call('active-loop',{session:'here'}), []);
  db.close();
});

test('a chat sees and answers its agents after Claude changes into a project subdirectory', async t => {
  const {call, dbFile, root} = await withFixture(t);
  const child = join(root,'probes'), sibling = root + '-separate';
  await Promise.all([mkdir(child), mkdir(sibling)]);
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  t.after(() => db.close());
  const now = Date.now(), session = 'original-chat';
  async function assignment(directory, owner, harness) {
    const agent = randomUUID(), batch = randomUUID(), request = randomUUID(), permission = randomUUID();
    const project = await realpath(directory);
    db.prepare("INSERT INTO agents(id,root,brief,route) VALUES(?,?,?,?)")
      .run(agent,project,harness,JSON.stringify({harness,adapter:harness,model:'test'}));
    const turn = db.prepare("INSERT INTO turns(agent,batch,input,state,created,started,heartbeat) VALUES(?,?,'','running',?,?,?)")
      .run(agent,batch,now,now,now).lastInsertRowid;
    db.prepare("INSERT INTO receipts VALUES(?,?,?,?)").run(project,request,'digest',batch);
    db.prepare("INSERT INTO receipt_owners VALUES(?,?,?)").run(project,request,owner);
    db.prepare("INSERT INTO chat_returns VALUES(?,'pending')").run(batch);
    db.prepare("INSERT INTO agent_permission_targets VALUES(?,?,?,?,?,0)").run(turn,project,harness,'profile',harness);
    db.prepare("INSERT INTO agent_permissions(id,turn,description,decision) VALUES(?,?,?,NULL)").run(permission,turn,'Run check');
    return {agent,batch,request,turn,permission};
  }
  const codex = await assignment(root,session,'Codex'), antigravity = await assignment(child,session,'agy');
  const foreign = await assignment(child,'other-chat','Codex'), outside = await assignment(sibling,session,'Codex');
  const active = await call('active-loop',{session,runs:[foreign.batch,outside.batch]});
  assert.deepEqual(active.map(j => [j.id,j.awaitingPermission,j.inSession]),[[codex.agent,true,true],[antigravity.agent,true,true]]);
  assert.deepEqual((await call('list',{session,scope:'chat'})).map(j=>j.id),[antigravity.agent,codex.agent]);
  assert.deepEqual((await call('list',{session,run:antigravity.batch})).map(j=>j.id),[antigravity.agent]);
  assert.deepEqual((await call('activity',{session,run:antigravity.batch})).events.map(e=>e.agentId),[antigravity.agent]);
  assert.equal((await call('usage',{session,run:antigravity.batch})).turns,1);
  assert.equal(await call('activity',{session,run:foreign.batch}),null);
  assert.equal((await call('status',{session,agentId:antigravity.agent})).inSession,true);
  await assert.rejects(call('status',{session,agentId:foreign.agent}),/not found/);
  assert.deepEqual((await call('permissions',{session})).pending.map(p=>p.id),[codex.permission,antigravity.permission]);
  const decide = (item) => call('permission-answer',{session,requestId:item.request,id:item.permission,decision:'allow'});
  assert.equal((await decide(foreign)).applied,false);
  assert.equal((await decide(outside)).applied,false);
  assert.equal((await decide(antigravity)).applied,true);
  db.prepare("UPDATE turns SET state='done', ended=?, reply='Complete' WHERE id IN (?,?)").run(now+1,antigravity.turn,codex.turn);
  assert.deepEqual(await call('active-loop',{session}),[]);
  assert.deepEqual((await call('active-loop',{session,runs:[antigravity.batch]})).map(j=>j.state),['done']);
  assert.deepEqual(await call('chat-return',{session,action:'list'}),[codex.request,antigravity.request]);
  const [returned] = (await call('completion',{session,requests:[antigravity.request]})).agents;
  assert.equal(returned.answer,'Complete');
  assert.equal((await call('chat-return',{session,action:'claim',requestId:antigravity.request})).claimed,true);

  // A later follow-up can belong to a different chat. Only its owner sees it as current.
  const follow = randomUUID(), op = randomUUID(), childRoot = await realpath(child);
  db.prepare("INSERT INTO turns(agent,batch,input,reply,state,created,started,ended) VALUES(?,?,'My follow-up','New reply','done',?,?,?)")
    .run(antigravity.agent,follow,now+2,now+3,now+4);
  db.prepare('INSERT INTO receipts VALUES(?,?,?,?)').run(childRoot,op,'digest',follow);
  db.prepare('INSERT INTO receipt_owners VALUES(?,?,?)').run(childRoot,op,'followup-chat');
  const other = {session:'followup-chat',agentId:antigravity.agent};
  const latest = await call('status',other);
  assert.deepEqual(latest.turns.map(t=>t.reply),['New reply']);
  assert.equal(latest.brief,'My follow-up');
  assert.equal(latest.turnCount,1);
  assert.equal(await readFile((await call('reply-file', {agentId:antigravity.agent, session, turnId:antigravity.turn})).path, 'utf8'), 'Complete');
  assert.deepEqual((await call('turns',other)).turns.map(t=>t.answer),['New reply']);
  await assert.rejects(call('reply-file', {...other, turnId:antigravity.turn}), /not found|assigned by this conversation/);
  assert.equal(await readFile((await call('reply-file', {...other, turnId:latest.turnId})).path, 'utf8'), 'New reply');
  await assert.rejects(call('followup', {...other, message:'Continue the session'}), /turns from another conversation/);

  const selected = await call('activity',{session:other.session,run:antigravity.batch,agentId:antigravity.agent});
  assert.deepEqual(selected.events.map(e=>e.body),['My follow-up','New reply']);
  assert.equal(await call('activity',{session:other.session,run:antigravity.batch}),null);
  assert.equal((await call('list',{session,scope:'chat'})).some(j=>j.id===antigravity.agent),false);
});

test('the owning parent chat can control a subdirectory agent and resume its original project', async t => {
  const {call, root, dbFile, events} = await withFixture(t);
  const child = join(root, 'nested');
  await mkdir(child);
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA busy_timeout=5000');
  t.after(() => db.close());
  const session = 'parent-chat';
  const route = {harness:'Codex',model:'test',workspace:'project'};
  const start = async (message, requestId, waitMs = 3000) => (await call('start', {route, session, message, requestId, waitMs}, child))[0];
  const asking = await start('fixture:question', 'ask');
  const {question} = await call('completion', {session, requests:['ask']});
  const claim = {session, question:question.id};
  assert.equal((await call('claim-question', {...claim, session:'foreign'})).claimed, false);
  assert.equal((await call('claim-question', claim)).claimed, true);
  assert.equal((await call('claim-question', claim)).claimed, false);
  const answer = {...claim, answers:[{id:'format', answer:'Markdown'}]};
  await assert.rejects(call('answer-agent', {...answer, session:'foreign'}));
  assert.equal((await call('answer-agent', answer)).answered,true);
  assert.equal((await call('status',{session,agentId:asking.id, waitMs:3000})).turns[0].reply,'Agent used Markdown');

  await writeFile(join(child,'input.md'), 'Selected in child.');
  const follow = {session, agentId:asking.id, message:'Read input.md in the assigned directory',
    requestId:'original-project', returnToChat:true, waitMs:3000};
  await assert.rejects(call('followup', {...follow, session:'foreign'}));
  const [next] = await call('followup', follow);
  assert.equal(next.state,'done');
  assert.equal(next.turnCount,2);
  assert.equal((await call('followup', follow))[0].turnId,next.turnId);
  assert.equal((await call('completion',{session,requests:[follow.requestId]})).agents[0].turn_id,next.turnId);
  const receipt = db.prepare('SELECT root FROM receipts WHERE op=?').get(follow.requestId);
  assert.equal(receipt.root, await realpath(child));
  assert.ok((await readFile((await call('reply-file',{session,agentId:asking.id,turnId:next.turnId})).path,'utf8')).length);
  await assert.rejects(call('reply-file',{session:'foreign',agentId:asking.id,turnId:asking.turnId}));

  const steered = await start('keep waiting', 'steered', 0);
  const instruction = {session,agentId:steered.id,turn:steered.turnId,message:'Use the new format',requestId:'steering'};
  for (let i=0; i<60 && !(await events()).some(e => e.method === 'turn/start' && e.params?.input?.[0]?.text.includes('keep waiting')); i++)
    await new Promise(resolve=>setTimeout(resolve,50));
  await assert.rejects(call('steer',{...instruction,session:'foreign'}));
  assert.equal((await call('steer',instruction)).state,'accepted');
  assert.equal((await call('steer',instruction)).state,'accepted');
  assert.equal((await call('status',{session,agentId:steered.id,waitMs:3000})).state,'done');
  assert.equal((await events()).filter(e=>e.method==='turn/steer').length,1);

  const stopped = await start('keep waiting', 'stopped', 0);
  await assert.rejects(call('stop',{session:'foreign',agentId:stopped.id}));
  await call('stop',{session,agentId:stopped.id});
  assert.equal((await call('status',{session,agentId:stopped.id,waitMs:3000})).state,'stopped');
  assert.equal((await call('stop',{session,agentId:stopped.id})).state,'stopped');

  // A proposal from the nested checkout lives on a branch in that checkout.
  execFileSync('git', ['init','-q'], {cwd:child});
  execFileSync('git', ['add','input.md'], {cwd:child});
  execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@local.invalid','commit','-qm','Child input'], {cwd:child});
  const [writer] = await call('start', {session, route:{...route,workspace:'worktree'},
    message:'fixture:partial fixture:commit', waitMs:4500}, child);
  assert.equal(writer.state,'done');
  assert.ok(writer.work.worktreeBranch);
  await assert.rejects(call('discard',{session:'foreign', agentId:writer.id}));
  execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@local.invalid','merge','-q','--no-edit',writer.work.worktreeBranch], {cwd:child});
  assert.equal(await readFile(join(child,'partial.txt'),'utf8'),'Work so far\n');
  await assert.rejects(readFile(join(root,'partial.txt')), {code:'ENOENT'});
});

test('retrying a follow-up from a parent workspace after clearing a descendant project reports cleared history', async t => {
  const { call, root } = await withFixture(t);
  const child = join(root, 'nested');
  await mkdir(child);
  const session = 'parent-chat';
  const [agent] = await call('start', {
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
    session,
    message: 'Start in child',
    requestId: 'child-start',
    waitMs: 3000,
  }, child);
  assert.equal(agent.state, 'done', agent.error);
  const follow = {
    session,
    agentId: agent.id,
    message: 'Continue from parent',
    requestId: 'child-followup',
    waitMs: 3000,
  };
  const [second] = await call('followup', follow);
  assert.equal(second.state, 'done', second.error);
  const preview = await call('project-history', {}, child);
  await call('project-history', { confirm: preview.token }, child);
  await assert.rejects(call('followup', follow), /The history for that request was cleared\./);
});

test('a secret question refuses answer-agent, delivers directly via answer-secret, and never stores the secret', async t => {
  const { call, events, dbFile } = await withFixture(t);
  const store = dirname(dbFile);
  const route = { harness: 'Codex', model: 'test', workspace: 'project' };
  const secretValue = 'ghp_SecretTokenValue987654321XYZ';
  const [agent] = await call('start', {
    route,
    message: 'fixture:question-secret',
    session: 'owner',
    requestId: 'needs-secret',
    waitMs: 3000,
  });
  assert.equal(agent.state, 'running');
  const receipt = await call('completion', { requests: ['needs-secret'], session: 'owner' });
  assert.equal(receipt.agentId, agent.id);
  assert.equal(receipt.question.questions[0].isSecret, true);
  assert.equal(receipt.question.questions[0].id, 'token');
  const listed = (await call('list', { session: 'owner', scope: 'pane' })).find((row) => row.id === agent.id);
  assert.equal(listed.awaitingAnswer, true);
  assert.equal(listed.awaitingSecretAnswer, true);

  // Claude's answer_agent path must refuse secret questions and point to the pane.
  await assert.rejects(
    call('answer-agent', { session: 'owner', question: receipt.question.id, answers: [{ id: 'token', answer: secretValue }] }),
    /secret.*pane/i,
  );
  // Steering a turn waiting on a secret question must not tell Claude to use answer_agent.
  await assert.rejects(
    call('message-agent', { session: 'owner', agentId: agent.id, message: 'Continue' }),
    /secret.*pane/i,
  );
  // Wrong session cannot answer via answer-secret either.
  await assert.rejects(
    call('answer-secret', { session: 'other', question: receipt.question.id, answers: [{ id: 'token', answer: secretValue }] }),
    /conversation/,
  );

  // Direct pane channel delivers the secret to Codex without writing it to SQLite.
  assert.equal(
    (await call('answer-secret', { session: 'owner', question: receipt.question.id, answers: [{ id: 'token', answer: secretValue }] })).answered,
    true,
  );
  await assert.rejects(
    call('answer-secret', { session: 'owner', question: receipt.question.id, answers: [{ id: 'token', answer: secretValue }] }),
    /already has an answer|no longer waiting/,
  );

  const finished = await call('status', { agentId: agent.id, session: 'owner', waitMs: 3000 });
  assert.equal(finished.state, 'done', finished.error);
  assert.equal(finished.turns[0].reply, 'Authenticated with secret (' + secretValue.length + ' chars)');

  // Harness received the exact secret value.
  const sent = (await events()).filter((e) => e.method === 'question-result');
  assert.deepEqual(sent.map((e) => e.params), [{ answers: { token: { answers: [secretValue] } } }]);

  // The activity store (SQLite main file and WAL) must never contain the secret value.
  for (const suffix of ['', '-wal', '-shm']) {
    const file = join(store, 'activity.sqlite' + suffix);
    const raw = await readFile(file).catch(() => null);
    if (raw) assert.equal(raw.includes(secretValue), false, 'Secret leaked into ' + file);
  }
  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  t.after(() => db.close());
  const qRow = db.prepare('SELECT answers, closed FROM agent_questions WHERE id=?').get(receipt.question.id);
  assert.equal(qRow.closed, 1);
  assert.ok(qRow.answers && !qRow.answers.includes(secretValue), 'Question record marks answered without value: ' + qRow.answers);
  assert.equal(JSON.parse(qRow.answers).token.answered, true);
  assert.equal(JSON.parse(qRow.answers).token.secret, true);

  // Activity events show the secret as answered without revealing its value.
  const act = await call('activity', { run: agent.run, agentId: agent.id, session: 'owner' });
  assert.ok(act.events.some((e) => e.kind === 'secret-answered'), JSON.stringify(act.events));
  assert.equal(JSON.stringify(act).includes(secretValue), false);

  // Ephemeral secret channel file is cleaned up after delivery.
  await assert.rejects(readFile(join(store, 'secret-channels', receipt.question.id + '.json')), { code: 'ENOENT' });
});
