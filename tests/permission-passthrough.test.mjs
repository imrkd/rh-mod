import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { permissionChoices } from '../plugins/rh/hooks/permissions.js';

const gatewayEntry = fileURLToPath(new URL('../plugins/rh/gateway/agents.mjs', import.meta.url));
const noNet = fileURLToPath(new URL('./support/no-network-fetch.mjs', import.meta.url));

async function createFixture(t, binaries) {
  const dir = await mkdtemp(join(tmpdir(), 'rh-mod-perm-pass-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  const root = join(dir, 'project');
  const claudeMain = join(dir, 'claude-main');
  const claudeSaved = join(dir, 'claude-saved');
  const log = join(dir, 'events.ndjson');
  await Promise.all([bin, root, claudeMain, claudeSaved].map((p) => mkdir(p, { recursive: true })));
  await writeFile(log, '');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', 'commit', '-qm', 'Initial', '--allow-empty'], { cwd: root });
  for (const [name, script] of Object.entries(binaries)) {
    const file = join(bin, name);
    await writeFile(file, '#!' + process.execPath + '\n' + script);
    await chmod(file, 0o700);
  }
  const env = {
    HOME: dir,
    TMPDIR: dir,
    CLAUDE_CONFIG_DIR: claudeMain,
    RH_MOD_HOME: join(dir, 'rh-mod'),
    PATH: bin + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
    RH_MOD_TEST_LOG: log,
    NODE_OPTIONS: '--import=' + noNet,
  };
  const call = (op, body = {}, extraEnv = {}) =>
    new Promise((ok, fail) => {
      const child = execFile(
        process.execPath,
        ['--no-warnings', gatewayEntry, op],
        { env: { ...env, ...extraEnv }, cwd: root, timeout: 12000 },
        (err, stdout, stderr) => (err ? fail(Error((stderr || err.message).trim())) : ok(JSON.parse(stdout))),
      );
      child.stdin.end(JSON.stringify(body));
    });
  const events = async () =>
    (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const waitPending = async (session) => {
    for (let i = 0; i < 80; i++) {
      const { pending } = await call('permissions', { session });
      if (pending.length) return pending[0];
      await delay(40);
    }
    throw Error('Timed out waiting for pending permission.');
  };
  const db = () => {
    const conn = new DatabaseSync(join(env.RH_MOD_HOME, 'activity.sqlite'));
    conn.exec('PRAGMA busy_timeout=5000');
    return conn;
  };
  return { dir, root, claudeMain, claudeSaved, env, call, events, waitPending, db };
}

const codexPeer = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = (row) => appendFileSync(process.env.RH_MOD_TEST_LOG, JSON.stringify(row) + '\\n');
const send = (msg) => console.log(JSON.stringify(msg));
const notify = (method, params) => send({ method, params });
const threadId = 'codex-thread-1';
const turnId = 'codex-turn-1';
const explicitReviewer = process.env.FIXTURE_CODEX_REVIEWER || null;

for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (!m.method) {
    if (m.id === 'perm-req') {
      log({ event: 'perm-reply', result: m.result, error: m.error });
      if (m.result?.decision === 'decline') {
        notify('turn/completed', { threadId, turn: { id: turnId, status: 'failed', error: { message: 'Declined' } } });
      } else {
        notify('item/completed', {
          threadId, turnId,
          item: { id: 'ans', type: 'agentMessage', phase: 'final_answer', text: 'Codex done' },
        });
        notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      }
    }
    continue;
  }
  log({ method: m.method, params: m.params });
  const reply = (result) => send({ id: m.id, result });
  if (m.method === 'initialize') reply({ userAgent: 'fixture' });
  else if (m.method === 'config/read') reply({ config: { approvals_reviewer: explicitReviewer }, layers: [] });
  else if (m.method === 'model/list') reply({ data: [{ model: 'test', displayName: 'test' }], nextCursor: null });
  else if (m.method === 'thread/start' || m.method === 'thread/resume') {
    reply({ thread: { id: m.params.threadId || threadId }, model: m.params.model || 'test', approvalsReviewer: m.params.approvalsReviewer || explicitReviewer || 'user' });
  } else if (m.method === 'turn/start') {
    reply({ turn: { id: turnId } });
    notify('turn/started', { threadId, turn: { id: turnId } });
    const text = m.params.input?.[0]?.text || '';
    if (text.includes('case:exec-amendment')) {
      notify('item/autoApprovalReview/completed', {
        threadId, turnId, targetItemId: 'cmd-1', reviewId: 'rev-1',
        decisionSource: 'guardian', startedAtMs: 1, completedAtMs: 2,
        action: { type: 'command', command: 'npm test -- --run', cwd: process.cwd(), source: 'shell' },
        review: { status: 'denied', riskLevel: 'high', rationale: 'Requires Docker socket access.' },
      });
      send({
        id: 'perm-req',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId, turnId, itemId: 'cmd-1',
          command: 'npm test -- --run',
          cwd: process.cwd(),
          availableDecisions: [
            'accept',
            { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['npm', 'test'] } },
            { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'registry.npmjs.org', action: 'allow' } } },
            'acceptForSession',
            'decline',
          ],
        },
      });
    } else if (text.includes('case:file-change')) {
      send({
        id: 'perm-req',
        method: 'item/fileChange/requestApproval',
        params: { threadId, turnId, itemId: 'fc-1', reason: 'Write outside workspace', grantRoot: '/shared' },
      });
    } else if (text.includes('case:scoped-strict')) {
      notify('autoApprovalReview/strictReviewRequired', { threadId, turnId, startedAtMs: 1 });
      send({
        id: 'perm-req',
        method: 'item/permissions/requestApproval',
        params: { threadId, turnId, itemId: 'sp-1', cwd: process.cwd(), reason: 'Need network', permissions: { network: { enabled: true } } },
      });
    } else if (text.includes('case:secret-command')) {
      send({
        id: 'perm-req',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId, turnId, itemId: 'sec-1',
          command: 'curl -H "Authorization: Bearer abc123" "https://bucket.s3.amazonaws.com/k?X-Amz-Signature=sigsecret99&sig=azuresig77"',
          cwd: process.cwd(),
          availableDecisions: ['accept', 'decline'],
        },
      });
    } else {
      notify('item/completed', {
        threadId, turnId,
        item: { id: 'ans', type: 'agentMessage', phase: 'final_answer', text: 'Codex direct answer' },
      });
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    }
  }
}
`;

test('Codex defaults approvalsReviewer to auto_review unless explicitly configured in config/read', async (t) => {
  const f = await createFixture(t, { codex: codexPeer });
  const session = 'codex-reviewer';
  const [first] = await f.call('start', {
    session, requestId: 'default-auto', message: 'Plain check',
    route: { harness: 'Codex', model: 'test', workspace: 'project' }, waitMs: 5000,
  });
  assert.equal(first.state, 'done', first.error);
  const [follow] = await f.call('followup', {
    session, requestId: 'default-auto-follow', agentId: first.id, message: 'Follow up', waitMs: 5000,
  });
  assert.equal(follow.state, 'done', follow.error);

  const [explicit] = await f.call('start', {
    session, requestId: 'explicit-user', message: 'Respect config',
    route: { harness: 'Codex', model: 'test', workspace: 'project' }, waitMs: 5000,
  }, { FIXTURE_CODEX_REVIEWER: 'user' });
  assert.equal(explicit.state, 'done', explicit.error);

  const ev = await f.events();
  const starts = ev.filter((e) => e.method === 'thread/start');
  const resumes = ev.filter((e) => e.method === 'thread/resume');
  assert.equal(starts[0].params.approvalsReviewer, 'auto_review');
  assert.equal(resumes[0].params.approvalsReviewer, 'auto_review');
  assert.equal(Object.hasOwn(starts[1].params, 'approvalsReviewer'), false);
});

test('Codex passes availableDecisions, fileChange, scoped strictAutoReview, and auto-review rationale through without extra rh-mod grants', async (t) => {
  const f = await createFixture(t, { codex: codexPeer });
  const session = 'codex-pass';

  // 1. commandExecution: execpolicy amendment + auto-review rationale
  const [a1] = await f.call('start', {
    session, requestId: 'r-exec', message: 'case:exec-amendment',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  const p1 = await f.waitPending(session);
  assert.match(p1.description, /Codex auto-review \(denied, high risk\): Requires Docker socket access\./);
  assert.deepEqual(p1.choices, [
    { id: 'native:0', label: 'Codex: always allow commands starting with `npm test`', shortRule: true },
    { id: 'native:1', label: 'Codex: always allow host `registry.npmjs.org`', shortRule: true },
    { id: 'native:2', label: 'Allow for this Codex session', replacesAssignment: true },
  ]);
  assert.deepEqual(permissionChoices(p1).map((c) => c.label), [
    'Allow once',
    'Codex: always allow commands starting with `npm test`',
    'Codex: always allow host `registry.npmjs.org`',
    'Allow for this Codex session',
    'Always allow for this project',
    'Deny',
  ]);
  assert.equal((await f.call('permission-answer', { session, requestId: 'r-exec', id: p1.id, decision: 'native:0' })).applied, true);
  assert.equal((await f.call('status', { agentId: a1.id, waitMs: 5000 })).state, 'done');

  // 2. fileChange: acceptForSession replaces assignment
  const [a2] = await f.call('start', {
    session, requestId: 'r-file', message: 'case:file-change',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  const p2 = await f.waitPending(session);
  assert.deepEqual(p2.choices, [
    { id: 'native:0', label: 'Allow for this Codex session', replacesAssignment: true },
  ]);
  assert.deepEqual(permissionChoices(p2).map((c) => c.label), [
    'Allow once',
    'Allow for this Codex session',
    'Always allow for this project',
    'Deny',
  ]);
  assert.equal((await f.call('permission-answer', { session, requestId: 'r-file', id: p2.id, decision: 'native:0' })).applied, true);
  assert.equal((await f.call('status', { agentId: a2.id, waitMs: 5000 })).state, 'done');

  // 3. permissions: scope: session + strictAutoReview: true
  const [a3] = await f.call('start', {
    session, requestId: 'r-scoped', message: 'case:scoped-strict',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  const p3 = await f.waitPending(session);
  assert.match(p3.description, /Codex strict auto-review is active/);
  assert.deepEqual(p3.choices, [
    { id: 'native:0', label: 'Allow for this Codex session', replacesAssignment: true },
  ]);
  assert.equal((await f.call('permission-answer', { session, requestId: 'r-scoped', id: p3.id, decision: 'native:0' })).applied, true);
  assert.equal((await f.call('status', { agentId: a3.id, waitMs: 5000 })).state, 'done');

  const replies = (await f.events()).filter((e) => e.event === 'perm-reply').map((e) => e.result);
  assert.deepEqual(replies, [
    { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['npm', 'test'] } } },
    { decision: 'acceptForSession' },
    { permissions: { network: { enabled: true } }, scope: 'session', strictAutoReview: true },
  ]);

  // Native choices must not create rh-mod standing project or assignment grants.
  assert.deepEqual((await f.call('permissions', { session })).grants, []);
  const db = f.db();
  try {
    assert.deepEqual(db.prepare('SELECT assignment FROM agent_permission_targets').all().map((r) => r.assignment), [0, 0, 0]);
  } finally { db.close(); }
});

const openCodePeer = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = (row) => appendFileSync(process.env.RH_MOD_TEST_LOG, JSON.stringify(row) + '\\n');
const send = (msg) => console.log(JSON.stringify({ jsonrpc: '2.0', ...msg }));
let promptId;
const sessionId = 'oc-session-1';

for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (!m.method && m.id === 'oc-perm') {
    log({ event: 'oc-reply', result: m.result });
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OpenCode done' } } } });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
    continue;
  }
  if (!m.method) continue;
  const reply = (result) => send({ id: m.id, result });
  if (m.method === 'initialize') reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  else if (m.method === 'session/new') reply({ sessionId, configOptions: [{ id: 'model', category: 'model', currentValue: 'test', options: [{ value: 'test', name: 'test' }] }] });
  else if (m.method === 'session/prompt') {
    promptId = m.id;
    const call = { toolCallId: 'tc-1', kind: 'read', title: 'Read .env', rawInput: { path: '.env' } };
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', ...call } } });
    send({
      id: 'oc-perm',
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: call,
        options: [
          { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
          { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
        ],
      },
    });
  }
}
`;

test('OpenCode passes ACP allow_always through natively and keeps Allow for this assignment', async (t) => {
  const f = await createFixture(t, { opencode: openCodePeer });
  const session = 'oc-pass';
  const [agent] = await f.call('start', {
    session, requestId: 'r-oc', message: 'Read env',
    route: { harness: 'OpenCode', model: 'test', workspace: 'project' },
  });
  const pending = await f.waitPending(session);
  assert.deepEqual(pending.choices, [{ id: 'native:0', label: 'OpenCode: always allow this' }]);
  assert.deepEqual(permissionChoices(pending).map((c) => c.label), [
    'Allow once',
    'OpenCode: always allow this',
    'Allow for this assignment',
    'Always allow for this project',
    'Deny',
  ]);
  // Truncated OpenCode action drops allow_always because no rule pattern is shown.
  assert.deepEqual(permissionChoices({ ...pending, description: 'x'.repeat(6500) }).map((c) => c.label), [
    'Deny',
    'Allow once',
  ]);

  assert.equal((await f.call('permission-answer', { session, requestId: 'r-oc', id: pending.id, decision: 'native:0' })).applied, true);
  assert.equal((await f.call('status', { agentId: agent.id, waitMs: 5000 })).state, 'done');

  const replies = (await f.events()).filter((e) => e.event === 'oc-reply').map((e) => e.result);
  assert.deepEqual(replies, [{ outcome: { outcome: 'selected', optionId: 'always' } }]);
  assert.deepEqual((await f.call('permissions', { session })).grants, []);
  const db = f.db();
  try {
    assert.deepEqual(db.prepare('SELECT assignment FROM agent_permission_targets').all().map((r) => r.assignment), [0]);
  } finally { db.close(); }
});

const claudePeer = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const log = (row) => appendFileSync(join(process.env.CLAUDE_CONFIG_DIR, 'calls.ndjson'), JSON.stringify(row) + '\\n');
const emit = (obj) => console.log(JSON.stringify(obj));
const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

if (args[0] === 'auth' && args[1] === 'status') {
  emit({ loggedIn: true, authMethod: 'claude.ai', email: 'saved@fixture.invalid', orgId: process.env.CLAUDE_CONFIG_DIR?.endsWith('saved') ? 'saved-org' : 'main-org', storedClaudeAiLogin: true });
  process.exit(0);
}
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const first = JSON.parse((await lines.next()).value);
if (first.type === 'control_request' && first.request?.subtype === 'initialize') {
  emit({ type: 'control_response', response: { request_id: first.request_id, subtype: 'success', response: { models: [{ value: 'sonnet', supportedEffortLevels: ['high'] }] } } });
  process.exit(0);
}
if (first.type === 'control_request' && first.request?.subtype === 'get_settings') {
  emit({ type: 'control_response', response: { request_id: first.request_id, subtype: 'success', response: { effective: {}, sources: [] } } });
  process.exit(0);
}
const sid = flag('--resume') || flag('--session-id');
emit({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' });
const suggestions = [
  { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }], behavior: 'allow', destination: 'localSettings' },
  { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
  { type: 'addDirectories', directories: ['/shared/docs'], destination: 'session' },
];
emit({
  type: 'control_request',
  request_id: 'claude-perm-1',
  request: {
    subtype: 'can_use_tool',
    tool_name: 'Bash',
    input: { command: 'npm test -- --watch=false' },
    decision_reason: 'Command requires approval',
    permission_suggestions: suggestions,
  },
});
const reply = JSON.parse((await lines.next()).value);
log({ event: 'claude-reply', response: reply.response });
emit({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'Saved Claude done', usage: { input_tokens: 10, output_tokens: 5 } });
`;

test('Saved Claude accounts pass permission_suggestions through and answer with updatedPermissions', async (t) => {
  const f = await createFixture(t, { claude: claudePeer });
  const session = 'claude-pass';
  const { added: profileId } = await f.call('claude-account', { action: 'add', directory: f.claudeSaved, name: 'Work Claude', session });
  const [agent] = await f.call('start', {
    session, requestId: 'r-claude', message: 'Run tests',
    route: { harness: 'Work Claude', profileId, model: 'sonnet', workspace: 'project' },
  });
  const pending = await f.waitPending(session);
  assert.match(pending.description, /Command requires approval/);
  assert.deepEqual(pending.choices, [
    { id: 'native:0', label: 'Claude: allow `Bash(npm test:*)` in local Claude settings', shortRule: true },
    { id: 'native:1', label: 'Claude: allow edits for this Claude session' },
    { id: 'native:2', label: 'Claude: allow directory `/shared/docs` for this Claude session', shortRule: true },
  ]);
  // Truncated Claude action keeps only shortRule suggestions (addRules with ruleContent & addDirectories), dropping setMode.
  assert.deepEqual(permissionChoices({ ...pending, description: 'x'.repeat(6500) }).map((c) => c.label), [
    'Deny',
    'Allow once',
    'Claude: allow `Bash(npm test:*)` in local Claude settings',
    'Claude: allow directory `/shared/docs` for this Claude session',
  ]);

  assert.equal((await f.call('permission-answer', { session, requestId: 'r-claude', id: pending.id, decision: 'native:0' })).applied, true);
  assert.equal((await f.call('status', { agentId: agent.id, waitMs: 5000 })).state, 'done');

  const claudeEvents = (await readFile(join(f.claudeSaved, 'calls.ndjson'), 'utf8'))
    .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const replies = claudeEvents.filter((e) => e.event === 'claude-reply').map((e) => e.response.response);
  assert.deepEqual(replies, [{
    behavior: 'allow',
    updatedInput: { command: 'npm test -- --watch=false' },
    updatedPermissions: [{
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }],
      behavior: 'allow',
      destination: 'localSettings',
    }],
  }]);
  assert.deepEqual((await f.call('permissions', { session })).grants, []);
  const db = f.db();
  try {
    assert.deepEqual(db.prepare('SELECT assignment FROM agent_permission_targets').all().map((r) => r.assignment), [0]);
  } finally { db.close(); }
});

test('permission history masks credentials after decision or close and in denial text while keeping pending prompt intact', async (t) => {
  const f = await createFixture(t, { codex: codexPeer });
  const session = 'secret-perm';
  const secrets = ['abc123', 'sigsecret99', 'azuresig77'];
  const assertMasked = (text, label) => {
    for (const s of secrets) assert.equal(text.includes(s), false, label + ' leaked ' + s + ': ' + text);
    assert.match(text, /Authorization: Bearer •••/, label);
    assert.match(text, /X-Amz-Signature=•••/, label);
    assert.match(text, /sig=•••/, label);
  };

  // 1. Denied request: pending shows full command; observations, stored row, and turns.error are masked.
  const [deniedAgent] = await f.call('start', {
    session, requestId: 'r-sec-deny', message: 'case:secret-command',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  const pendingDeny = await f.waitPending(session);
  for (const s of secrets) assert.ok(pendingDeny.description.includes(s), 'pending dialog must show ' + s);
  {
    const db = f.db();
    try {
      const requested = db.prepare("SELECT body FROM observations WHERE kind='permission-requested' AND event_key=?").get(pendingDeny.id);
      assert.ok(requested, 'permission-requested observation recorded');
      assertMasked(requested.body, 'permission-requested');
    } finally { db.close(); }
  }
  assert.equal((await f.call('permission-answer', { session, requestId: 'r-sec-deny', id: pendingDeny.id, decision: 'deny' })).applied, true);
  const deniedStatus = await f.call('status', { agentId: deniedAgent.id, waitMs: 5000 });
  assert.equal(deniedStatus.state, 'failed');
  assert.match(deniedStatus.error, /Permission denied for /);
  assertMasked(deniedStatus.error, 'turns.error');

  // 2. Allowed request: pending shows full command; after allow, stored row and observations are masked.
  const [allowedAgent] = await f.call('start', {
    session, requestId: 'r-sec-allow', message: 'case:secret-command',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  const pendingAllow = await f.waitPending(session);
  for (const s of secrets) assert.ok(pendingAllow.description.includes(s));
  assert.equal((await f.call('permission-answer', { session, requestId: 'r-sec-allow', id: pendingAllow.id, decision: 'allow' })).applied, true);
  assert.equal((await f.call('status', { agentId: allowedAgent.id, waitMs: 5000 })).state, 'done');

  // 3. Closed request (stopped while pending): stored row and permission-closed observation are masked.
  const [closedAgent] = await f.call('start', {
    session, requestId: 'r-sec-close', message: 'case:secret-command',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  const pendingClose = await f.waitPending(session);
  for (const s of secrets) assert.ok(pendingClose.description.includes(s));
  await f.call('stop', { session, agentId: closedAgent.id });
  assert.equal((await f.call('status', { agentId: closedAgent.id, waitMs: 5000 })).state, 'stopped');

  // 4. Auto-allowed request: stored row and permission-auto-allowed observation are masked.
  const [grantAgent] = await f.call('start', {
    session, requestId: 'r-sec-grant', message: 'case:secret-command',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  const pendingGrant = await f.waitPending(session);
  assert.equal((await f.call('permission-answer', { session, requestId: 'r-sec-grant', id: pendingGrant.id, decision: 'approve-all' })).applied, true);
  assert.equal((await f.call('status', { agentId: grantAgent.id, waitMs: 5000 })).state, 'done');

  const [autoAgent] = await f.call('start', {
    session, requestId: 'r-sec-auto', message: 'case:secret-command',
    route: { harness: 'Codex', model: 'test', workspace: 'project' },
  });
  assert.equal((await f.call('status', { agentId: autoAgent.id, waitMs: 5000 })).state, 'done');

  const db = f.db();
  try {
    const perms = db.prepare('SELECT id, decision, description FROM agent_permissions').all();
    assert.equal(perms.length, 5);
    for (const row of perms) {
      assert.ok(row.decision, 'all permissions settled');
      assertMasked(row.description, 'agent_permissions ' + row.decision);
    }
    const obs = db.prepare("SELECT kind, body FROM observations WHERE kind LIKE 'permission-%'").all();
    const kinds = new Set(obs.map((o) => o.kind));
    for (const k of ['permission-requested', 'permission-denied', 'permission-allowed', 'permission-closed', 'permission-auto-allowed']) {
      assert.ok(kinds.has(k), 'missing observation kind ' + k);
    }
    for (const row of obs) assertMasked(row.body, 'observation ' + row.kind);
  } finally { db.close(); }
});
