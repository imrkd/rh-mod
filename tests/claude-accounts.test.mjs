import './support/container-only.mjs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readHomeSummary } from '../plugins/rh/hooks/pane-navigation.js';
import { acceptSessionAllowance, currentDirectory } from '../plugins/rh/hooks/pane-data.js';
import { register } from '../plugins/rh/hooks/register.js';
import { endSessionAllowance, measureAllowance, measureAllowanceAtStart } from '../plugins/rh/hooks/session-allowance.js';
import { service } from '../plugins/rh/hooks/tools.js';
import { modelAgentTypes } from '../plugins/rh/hooks/agent-types.js';
import { modelAllowance } from '../plugins/rh/hooks/model-signals.js';
import { harnessesPane } from '../plugins/rh/hooks/screen-harnesses.js';
import { clock, harnessesSummary, harnessesView } from '../plugins/rh/hooks/harness-view.js';
import { plainElements, renderText } from '../plugins/rh/test-render-text.js';

const file = (path) => fileURLToPath(new URL(path, import.meta.url));
const agents = file('../plugins/rh/gateway/agents.mjs');
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
async function fixture(t, subscriptionHost = false, defaultProfile = false) {
  const home = await mkdtemp(join(tmpdir(), 'rh-mod-claude-'));
  const root = join(home, 'repo'),
    bin = join(home, 'bin');
  const store = join(home, 'rh-mod');
  const main = join(home, defaultProfile ? '.claude' : 'primary'),
    work = join(home, "work's Claude"),
    alt = join(home, 'private');
  await Promise.all([root, bin, main, work, alt].map((dir) => mkdir(dir)));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', 'commit', '-qm', 'Initial', '--allow-empty'], { cwd: root });
  await writeFile(
    join(bin, 'claude'),
    '#!/bin/sh\nexec ' +
      quote(process.execPath) +
      ' ' +
      quote(file('fixtures/claude-agent.mjs')) +
      ' "$@"\n',
    { mode: 0o700 },
  );
  const env = {
    HOME: home,
    NODE_OPTIONS: '--import=' + file('support/no-network-fetch.mjs'),
    CLAUDE_CONFIG_DIR: main,
    RH_MOD_HOME: store,
    PATH: bin + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
    ANTHROPIC_API_KEY: 'DO_NOT_INHERIT',
    ANTHROPIC_AUTH_TOKEN: 'DO_NOT_INHERIT',
    ANTHROPIC_BASE_URL: 'DO_NOT_INHERIT',
    CLAUDE_CODE_OAUTH_TOKEN: 'DO_NOT_INHERIT',
    CLAUDE_CODE_SESSION_ID: 'DO_NOT_INHERIT',
    CLAUDECODE: '1',
    RH_MOD_FIXTURE_TOKEN: 'DO_NOT_INHERIT',
    OPENAI_API_KEY: 'DO_NOT_INHERIT',
  };
  if (subscriptionHost) {
    for (const name of ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_CODE_OAUTH_TOKEN'])
      delete env[name];
  }
  if (defaultProfile) delete env.CLAUDE_CONFIG_DIR;
  const session = randomUUID();
  const call = (op, data = {}, extraEnv = {}) =>
    new Promise((ok, fail) => {
      const child = execFile(
        process.execPath,
        ['--no-warnings', agents, op],
        {env:{...env,...extraEnv}, cwd:root, timeout:12000},
        (e, stdout, stderr) => (e ? fail(Error(stderr || e.message)) : ok(JSON.parse(stdout))),
      );
      child.stdin.end(JSON.stringify({ session, ...data }));
    });
  const identity = (dir, orgId) =>
    writeFile(
      join(dir, 'login.json'),
      JSON.stringify({
        email: 'single-owner@fixture.invalid',
        orgId,
        authMethod: 'claude.ai',
        storedClaudeAiLogin: true,
        loggedIn: true,
      }),
    );
  await Promise.all([
    identity(main, 'personal'),
    identity(work, 'employer'),
    identity(alt, 'independent'),
  ]);
  const account = (action, body) => call('claude-account', { action, ...body });
  const link = async (directory, name) => {
    const { added } = await account('add', { directory, name });
    const result = await account('check', { id: added });
    assert.equal(result.profiles.find((p) => p.id === added).state, 'ready');
    return added;
  };
  const start = async (step, opts = {}) =>
    (await call('start', { message: 'review', route: { model: 'sonnet', ...step }, waitMs: 3500, ...opts }))[0];
  const log = async (dir) =>
    (await readFile(join(dir, 'calls.ndjson'), 'utf8').catch(() => ''))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(JSON.parse);
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });
  return { root, main, store, work, alt, call, account, link, start, log, identity, env };
}
const minute = 60000;

test('a saved Claude account keeps running after a large tool output and reports a missing final result', async t => {
  const f = await fixture(t);
  const profileId = await f.link(f.work, 'Agent Claude');
  const step = {harness:'Agent Claude', profileId, workspace:'project'};
  await writeFile(join(f.work,'oversized-setup-noise'), '');
  const answer = await f.start(step, {message:'fixture:oversized-tool'});
  assert.equal(answer.state, 'done', answer.error);
  assert.match(answer.turns[0].reply, /replied to fixture:oversized-tool/);
  const {events} = await f.call('activity', {run:answer.run});
  assert.equal(events.find(item => item.body === 'Reading big.log')?.step?.outputOmittedBytes, 9437184);
  const lost = await f.start(step, {message:'fixture:oversized-native-result'});
  assert.equal(lost.state, 'unknown', lost.error);
  assert.match(lost.error, /Claude result\/success.*9,437,184 bytes/);
  assert.equal(lost.partialOutput, 'Partial assessment');
});

const noPlanFigures = {subtype:'success', response:{
  rate_limits_available:true, subscription_type:'max', rate_limits:null,
}};
// The gateway runs as a separate process for each call, so the clock is controlled through what it stored:
// moving every stored time back is the same as letting that long pass.
function advance(store, ms) {
  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  try {
    for (const row of db.prepare('SELECT identity,readings FROM claude_plan_samples').all()) {
      const sample = JSON.parse(row.readings);
      for (const reading of [...sample.rows, ...sample.sessionRows]) reading.observedAt -= ms;
      db.prepare('UPDATE claude_plan_samples SET sampled=sampled-?,readings=? WHERE identity=?').run(ms, JSON.stringify(sample), row.identity);
    }
    db.prepare('UPDATE claude_plan_holds SET until=until-?').run(ms);
  } finally { db.close(); }
}
const reports = async (log, dir) => (await log(dir)).filter(entry => entry.usageReport).length;
function changeWindows(store, change, source = 'rows') {
  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  try {
    for (const {identity, readings} of db.prepare('SELECT identity,readings FROM claude_plan_samples').all()) {
      const data = JSON.parse(readings);
      data[source] = data[source].map(change);
      db.prepare('UPDATE claude_plan_samples SET readings=? WHERE identity=?').run(JSON.stringify(data), identity);
    }
  } finally { db.close(); }
}
const waitForReport = async (log, dir, count) => {
  for (let i = 0; i < 100 && await reports(log, dir) < count; i++) await delay(20);
  assert.equal(await reports(log, dir), count);
};
function summaryHost(root, call, session = 'allowance-chat') {
  return {
    plugin: {root:'/fixture'}, session: {id:async () => session, root:async () => root, surfaces:async () => ['terminal']},
    store: {keys:async () => [], get:async () => undefined},
    ui: {open:async () => ({isPlaced:false}), invalidate() {}},
    clock: {after:() => ({cancel() {}})},
    process: {run: async (argv, {stdin}) => ({
      exitCode:0, stdout:JSON.stringify(await call(argv.at(-1), JSON.parse(stdin))),
    })},
  };
}

test('the current Claude get_usage reply supplies one main week and one Fable window', async t => {
  const {root, main, work, call, link, log, store} = await fixture(t, true, true);
  const saved = await link(work, 'Personal');
  const resets_at = new Date(Date.now() + 600000).toISOString();
  const body = {
    subscription_type: 'max',
    five_hour: {utilization:12, resets_at},
    seven_day: {utilization:35, resets_at},
    limits: [
      {kind:'weekly_all', percent:35, resets_at},
      {kind:'weekly_scoped', percent:68, resets_at, scope:{model:{display_name:'Fable'}}},
    ],
    model_scoped: [{display_name:'Fable', utilization:68, resets_at}],
  };
  await Promise.all([main, work].map(dir => writeFile(join(dir, 'usage-test.json'), JSON.stringify(body))));
  // A leftover file from the old observer must not shadow the direct weekly reading.
  const quotaDir = join(store, 'quota');
  await mkdir(quotaDir, {recursive:true});
  const session = randomUUID();
  await writeFile(join(quotaDir, session + '.json'), JSON.stringify({
    at:Date.now(), windows:[{key:'seven_day', label:'7 days', used:80, until:Date.parse(resets_at)}],
  }));
  const settings = join(root, '.claude', 'settings.local.json');
  await mkdir(join(root, '.claude'));
  const oldSettings = JSON.stringify({statusLine:{type:'command', command:'node quota-status.mjs'}});
  await writeFile(settings, oldSettings);
  for (const refresh of [true, false]) {
    const {readings, samples} = await call('quota-reading', {session, refresh});
    for (const id of [undefined, saved]) {
      assert.deepEqual(readings.filter(r => r.profileId === id).map(r => [r.window, r.model?.name, r.usedPercent]).sort(),
        [['session', undefined, 12], ['weekly', 'Fable', 68], ['weekly', undefined, 35]].sort());
      assert.equal(samples.find(s => s.profileId === id && s.source === 'plan').status, 'ok');
    }
    assert(!samples.some(s => s.source === 'status-line'));
  }
  for (const dir of [main, work]) assert.equal((await log(dir)).filter(r => r.usageReport).length, 1);
  await assert.rejects(call('quota', {connect:true}), /Unknown action/);
  assert.equal(await readFile(settings, 'utf8'), oldSettings);
  const $ = summaryHost(root, (op, body) => call(op, {...body, session}));
  const plain = await readHomeSummary($, Date.now() + 7500);
  assert.match(plain, /Claude · Current account\nSession: 12% used[^\n]*\nWeek: 35% used[^\n]*\n· Fable: 68% used/);
  const markdown = await readHomeSummary($, Date.now() + 7500, true);
  assert.match(markdown, /\| \*\*Claude · Current account\*\* \| Session \| 12% used \|[^\n]*\n\|  \| Week \| 35% used \|[^\n]*\n\|  \| · Fable \| 68% used \|/);
  const {claude:[current]} = currentDirectory();
  assert.deepEqual(current.rows.map(r => [r.label, r.depth, r.used]), [
    ['Session', 0, 12], ['Week', 0, 35], ['· Fable', 1, 68],
  ]);
  assert.match(renderText(harnessesPane(plainElements(), currentDirectory(), {}), 58).join('\n'),
    /Current account[^\n]*\n[^\n]*Session[^\n]*12%[^\n]*\n[^\n]*Week[^\n]*35%[^\n]*\n[^\n]*· Fable[^\n]*68%/);
});

test('a verified current profile with unavailable rate limits reports a failed direct read', async t => {
  const {root, main, call, log, store} = await fixture(t, true, true);
  await writeFile(join(main, 'usage-test.json'), 'null');
  const {samples, readings} = await call('quota-reading', {refresh:true});
  assert.equal((await log(main)).filter(r => r.usageReport).length, 1);
  assert.equal(samples.find(s => s.source === 'plan' && !s.profileId).status, 'failed');
  assert(!readings.some(r => r.harness === 'Claude Code'));
  const $ = summaryHost(root, call, 'failed-allowance-chat');
  assert.match(await readHomeSummary($, Date.now() + 7500), /Claude · Current account\nCould not read its allowance\./);
  assert.match(await readHomeSummary($, Date.now() + 7500, true), /\*\*Claude · Current account\*\* \| Could not read its allowance\. \|/);
  assert.match(renderText(harnessesPane(plainElements(), currentDirectory(), {}), 58).join('\n'),
    /Current account[^\n]*\n +Could not read its allowance\./);
});

const engineAccount = {kind:'claude.ai', accountId:'engine-account-id'};
const sessionWindows = (sessionUsed, weekUsed) => [
  {kind:'five_hour', percentUsed:sessionUsed, resetsAt:new Date(Date.now() + 3 * 3600000).toISOString()},
  {kind:'seven_day', percentUsed:weekUsed, resetsAt:new Date(Date.now() + 4 * 86400000).toISOString()},
  {kind:'spend_limit', percentUsed:97},
];

test('a Claude account shows one limit reset only while Claude Code\'s saved answer for that account holds', async t => {
  const {main, work, call, link} = await fixture(t, true, true);
  const saved = await link(work, 'Personal');
  const resets_at = new Date(Date.now() + 600000).toISOString();
  await Promise.all([main, work].map(dir => writeFile(join(dir, 'usage-test.json'),
    JSON.stringify({subscription_type:'max', seven_day:{utilization:35, resets_at}}))));
  const now = Date.now(), hour = 3600000;
  const state = async (dir, answer) => {
    const file = join(dir, '.claude.json');
    const record = JSON.parse(await readFile(file, 'utf8').catch(() => '{}'));
    const accountUuid = record.oauthAccount?.accountUuid || 'account-' + randomUUID();
    await writeFile(file, JSON.stringify({...record, oauthAccount:{...record.oauthAccount, accountUuid},
      unusedLimitResetStatusCache:answer && {accountUuid, holdsUnusedReset:true, checkedAt:now - hour, validUntil:now + hour, ...answer}}));
  };
  const resets = async () => (await call('quota-reading', {session:randomUUID(), refresh:true})).readings
    .filter(r => r.window === 'resets').map(r => [r.profileId, r.limitResets, r.harness]);
  assert.deepEqual(await resets(), []);
  // Claude Code keeps the default profile's state beside its folder, not inside it.
  await state(dirname(main), {});
  await state(work, {});
  assert.deepEqual(await resets(), [[undefined, 1, 'Claude Code'], [saved, 1, 'Claude Code']]);
  for (const stale of [{holdsUnusedReset:false}, {accountUuid:'someone-else'}, {validUntil:now - 1},
    {checkedAt:now - 4 * 24 * hour}, {checkedAt:now + hour}]) {
    await state(work, stale);
    assert.deepEqual(await resets(), [[undefined, 1, 'Claude Code']], JSON.stringify(stale));
  }
});

test('cached Claude figures age out of current presentation without another gateway reply', () => {
  const now = Date.now();
  const reading = {harness:'Claude Code', window:'weekly', usedPercent:20, observedAt:now};
  const row = {harness:'Claude', model:'sonnet'};
  assert.equal(modelAllowance(row, [reading], now), 'Week 20% used');
  assert.equal(modelAllowance(row, [reading], now + 20 * minute), 'Week 20% used (last known)');
  const view = harnessesView({readings:[reading], sampled:true, now:now + 20 * minute});
  assert.equal(view.claude[0].rows[0].stale, true);
  assert.equal(view.claude[0].notes[0].text, 'Last read ' + clock(now) + '.');
});
async function loginRecord(main, org, accountUuid = engineAccount.accountId) {
  await writeFile(join(main, '.claude.json'), JSON.stringify({
    oauthAccount:{accountUuid, emailAddress:'single-owner@fixture.invalid', organizationUuid:org},
  }));
}

test('session.start and session.measure drive the shared allowance through the pane, text, tool and models', async t => {
  const {root, main, work, call, store, identity, link} = await fixture(t, true);
  await loginRecord(main, 'personal');
  await identity(work, 'personal');
  const id = await link(work, 'Same payer');
  const old = planFigures();
  old.limits.push({kind:'weekly_scoped', percent:68, resets_at:old.limits[1].resets_at, scope:{model:{display_name:'Fable'}}});
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(old));
  const original = await call('quota-reading');
  const older = original.readings.find(r => r.model?.name === 'Fable').observedAt - 120 * minute;
  advance(store, 120 * minute);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(emptyPlan));

  const hooks = new Map(), next = e => e, definitions = new Map(), writes = [];
  const session = 'meter-chat';
  const $ = summaryHost(root, (op, body) => {
    const reply = call(op, body);
    if (op === 'claude-session-allowance') writes.push(reply);
    return reply;
  }, session);
  Object.assign($.session, {identity:async () => engineAccount, usage:async () => ({rateLimits:sessionWindows(12,35)})});
  $.clock.every = $.clock.after;
  $.tool = $.command = {register:async () => ({dispose:async () => {}})};
  $.agent = {register:async spec => {
    definitions.set(spec.name, spec);
    return {agent:spec.name, dispose:async () => { definitions.delete(spec.name); }};
  }};
  register((event, ...handlers) => {
    hooks.set(event, handlers.at(-1));
    return {catch() {}};
  });
  await hooks.get('session.start')($, {}, next);
  for (let i = 0; !writes.length && i < 40; i++) await delay(25);
  assert.equal(writes.length, 1);
  assert((await writes[0]).accepted);
  const initial = await service($, 'read_quota', {});
  const current = initial.readings.filter(r => !r.profileId);
  assert.deepEqual(current.map(r => [r.window, r.model?.name, r.usedPercent, !!r.lastKnown]),
    [['session',undefined,12,false], ['weekly',undefined,35,false], ['weekly','Fable',68,true]]);
  assert.equal(current[2].observedAt, older);
  const {pane, view} = rendered(initial);
  const last = 'Last read ' + clock(older) + '.';
  assert.deepEqual(view.claude[0].rows.map(r => [r.label,r.stale,r.lastRead]),
    [['Session',undefined,undefined], ['Week',undefined,undefined], ['· Fable',true,last]]);
  assert.match(pane, /Session[^\n]*12%[^\n]*\n[^\n]*Week[^\n]*35%[^\n]*\n[^\n]*· Fable[^\n]*68%[^\n]*\n[^\n]*Last read/);
  assert.match(await readHomeSummary($, Date.now() + 7500), /Session: 12% used[^\n]*\nWeek: 35% used[^\n]*\n· Fable: 68% used[^\n]*Last read/);
  assert.match(await readHomeSummary($, Date.now() + 7500, true), /· Fable \| 68% used.*\n\|  \| Last read/);
  const types = modelAgentTypes([{harness:'Same payer', profileId:id, model:'sonnet'}], new Map(), [], initial.readings);
  assert.match(types[0].definition.description, /Week 35% used/);
  assert.doesNotMatch(types[0].definition.description, /last known/);
  const models = await service($, 'list_models', {harness:'Claude'});
  assert.equal(models.models.find(r => r.model === 'sonnet').allowance, 'Week 35% used');
  assert([...definitions.values()].some(row => row.description.includes('Week 35% used')));

  hooks.get('session.measure')($, {changed:['rateLimits'], rateLimits:sessionWindows(24,50)}, next);
  for (let i = 0; writes.length < 2 && i < 40; i++) await delay(25);
  assert((await writes[1]).accepted);
  for (let i = 0; i < 40 && currentDirectory().claude[0].rows[0]?.used !== 24; i++) await delay(25);
  assert.deepEqual(currentDirectory().claude[0].rows.map(r => r.used), [24,50,68]);
  acceptSessionAllowance($, session, await writes[0]); // A reply with the older gateway snapshot arrives last.
  assert.deepEqual(currentDirectory().claude[0].rows.map(r => r.used), [24,50,68]);
  assert.equal((await service($, 'read_quota', {})).readings.find(r => r.window === 'session').usedPercent, 24);
  await hooks.get('session.end')($, {sessionId:session}, next);
});

test('after session.end with reason clear and classic.SessionStart, allowance measuring and agent-type refresh work for the new session', async t => {
  const {root, main, work, call, identity, link} = await fixture(t, true);
  await loginRecord(main, 'personal');
  await identity(work, 'personal');
  await link(work, 'Same payer');

  const hooks = new Map(), next = e => e, writes = [], timers = [];
  let modelReads = 0;
  let session = 'chat-before-clear';
  const $ = summaryHost(root, (op, body) => {
    if (op === 'agent-models') modelReads++;
    const reply = call(op, body);
    if (op === 'claude-session-allowance') writes.push({ action: body.action, session: body.session, reply });
    return reply;
  }, session);
  Object.assign($.session, {
    id: async () => session,
    identity: async () => engineAccount,
    usage: async () => ({ rateLimits: sessionWindows(10, 20) }),
  });
  $.clock.every = (ms, fn) => {
    const entry = { ms, fn, cancelled: false };
    timers.push(entry);
    return { cancel() { entry.cancelled = true; } };
  };
  $.tool = $.command = { register: async () => ({ dispose: async () => {} }) };
  $.agent = {
    register: async spec => ({ agent: spec.name, dispose: async () => {} }),
    list: async () => [],
  };
  register((event, ...handlers) => {
    hooks.set(event, handlers.at(-1));
    return { catch() {} };
  });

  // 1. Initial session.start binds allowance and arms the 15m agent-types refresh timer.
  await hooks.get('session.start')($, {}, next);
  for (let i = 0; !writes.length && i < 40; i++) await delay(25);
  assert.equal(writes[0]?.action, 'bind');
  assert.equal(writes[0]?.session, 'chat-before-clear');
  assert((await writes[0].reply).accepted);
  const firstTimer = timers.find(entry => entry.ms === 15 * 60000 && !entry.cancelled);
  assert.ok(firstTimer, '15m agent-types refresh timer is armed at session.start');

  // Initial classic.SessionStart with source 'startup' does not duplicate startup.
  const classicStart = hooks.get('classic.SessionStart');
  assert.equal(typeof classicStart, 'function', 'register hooks classic.SessionStart');
  const writesBeforeStartup = writes.length;
  await classicStart($, { hook_event_name: 'SessionStart', source: 'startup', session_id: session, cwd: root, transcript_path: '' }, next);
  await delay(50);
  assert.equal(writes.length, writesBeforeStartup, 'initial startup classic.SessionStart does not re-bind');

  // 2. /clear ends the old session, revoking allowance and cancelling the refresh timer.
  await hooks.get('session.end')($, { sessionId: session, reason: 'clear' }, next);
  assert.equal(firstTimer.cancelled, true, 'session.end cancels the 15m refresh timer');
  assert.ok(writes.some(w => w.action === 'end' && w.session === 'chat-before-clear'));

  // 3. New session id becomes active and classic.SessionStart (source: 'clear') sets it up again.
  session = 'chat-after-clear';
  const writesBeforeClearStart = writes.length;
  await classicStart($, { hook_event_name: 'SessionStart', source: 'clear', session_id: session, cwd: root, transcript_path: '' }, next);
  for (let i = 0; writes.length <= writesBeforeClearStart && i < 40; i++) await delay(25);
  const rebound = writes.slice(writesBeforeClearStart).find(w => w.action === 'bind' && w.session === 'chat-after-clear');
  assert.ok(rebound, 'allowance binds for the new session id after /clear');
  assert((await rebound.reply).accepted);

  // Allowance measuring works again for the new session id.
  const writesBeforeMeasure = writes.length;
  hooks.get('session.measure')($, { changed: ['rateLimits'], rateLimits: sessionWindows(33, 55) }, next);
  for (let i = 0; writes.length <= writesBeforeMeasure && i < 40; i++) await delay(25);
  const measured = writes.slice(writesBeforeMeasure).find(w => w.action === 'measure' && w.session === 'chat-after-clear');
  assert.ok(measured, 'session.measure publishes for the new session id after /clear');
  assert((await measured.reply).accepted);

  // Agent-type refresh timer is armed again and refreshes models when it fires.
  const secondTimer = timers.find(entry => entry.ms === 15 * 60000 && !entry.cancelled);
  assert.ok(secondTimer && secondTimer !== firstTimer, 'a fresh 15m agent-types refresh timer is armed');
  const readsBeforeRefresh = modelReads;
  await secondTimer.fn();
  assert.ok(modelReads > readsBeforeRefresh, 'agent-types refresh reads models again for the new session');

  // Compaction under the same session does not tear down or re-bind.
  const writesBeforeCompact = writes.length;
  await classicStart($, { hook_event_name: 'SessionStart', source: 'compact', session_id: session, cwd: root, transcript_path: '' }, next);
  await delay(50);
  assert.equal(writes.length, writesBeforeCompact, 'compact does not restart the session');
  assert.equal(secondTimer.cancelled, false, 'compact keeps the active refresh timer');

  // 4. /logout followed by a resumed or startup session restarts cleanly too.
  await hooks.get('session.end')($, { sessionId: session, reason: 'logout' }, next);
  assert.equal(secondTimer.cancelled, true);
  session = 'chat-after-logout';
  const writesBeforeLogoutStart = writes.length;
  await classicStart($, { hook_event_name: 'SessionStart', source: 'startup', session_id: session, cwd: root, transcript_path: '' }, next);
  for (let i = 0; writes.length <= writesBeforeLogoutStart && i < 40; i++) await delay(25);
  assert.ok(writes.slice(writesBeforeLogoutStart).some(w => w.action === 'bind' && w.session === 'chat-after-logout'),
    'allowance re-binds when a new session starts after logout');

  // 5. Real exit keeps full teardown.
  await hooks.get('session.end')($, { sessionId: session, reason: 'prompt_input_exit' }, next);
  assert.equal(timers.some(entry => entry.ms === 15 * 60000 && !entry.cancelled), false, 'real exit leaves no active refresh timer');
  const writesAfterExit = writes.length;
  hooks.get('session.measure')($, { changed: ['rateLimits'], rateLimits: sessionWindows(44, 66) }, next);
  await delay(50);
  assert.equal(writes.length, writesAfterExit, 'real exit keeps allowance measuring stopped');
});

test('late measurements from another session cannot replace newer windows, and a newer CLI reading can', async t => {
  const {main, call, store} = await fixture(t, true);
  await loginRecord(main, 'personal');
  const now = Date.now();
  const send = (session, at, limits, publisher=session) =>
    call('claude-session-allowance', {action:'bind', session, publisher, observedAt:at, limits, identity:engineAccount});
  assert((await send('newer-chat', now, sessionWindows(18,44))).accepted);
  assert((await send('older-chat', now - 1000, sessionWindows(80,90))).accepted);
  let result = await call('quota-reading');
  assert.deepEqual(result.readings.map(r => [r.usedPercent,r.observedAt]), [[18,now],[44,now]]);
  advance(store, 20 * minute);
  result = await call('quota-reading');
  assert(result.readings.every(r => r.lastKnown), 'an open session’s windows age into last-known');
  await call('claude-session-allowance', {session:'newer-chat', publisher:'newer-chat', action:'end'});
  assert((await send('newer-chat', Date.now(), [], 'resumed-chat')).accepted);
  assert((await call('quota-reading')).readings.every(r => r.lastKnown), 'resuming without figures does not renew them');
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({six_hour:null, seven_day:{utilization:30}}));
  result = await call('quota-reading', {refresh:true});
  assert.deepEqual(result.readings.map(r => [r.window,r.usedPercent,!!r.lastKnown]).sort(),
    [['session',18,true],['weekly',30,false]]);
});

test('the engine UUID must match the verified payer, and a chat cannot retag its sample after an organization switch', async t => {
  const {main, work, call, identity, link, store} = await fixture(t, true);
  await loginRecord(main, 'personal');
  const send = (proof, session='one', action='bind') =>
    call('claude-session-allowance', {action, session, publisher:session, observedAt:Date.now(), limits:sessionWindows(18,44), identity:proof});
  for (const proof of [
    {kind:'api-key', accountId:engineAccount.accountId}, {deny:'not allowed'}, {kind:'claude.ai'},
    {...engineAccount, accountId:'another-account'}, {...engineAccount, organizationId:'another-organization'},
  ]) assert.equal((await send(proof)).accepted, false);
  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  t.after(() => db.close());
  assert.equal(db.prepare('SELECT count(*) AS n FROM claude_plan_samples').get().n, 0);
  assert((await send(engineAccount)).accepted);
  await identity(main, 'employer');
  await loginRecord(main, 'employer');
  assert.deepEqual(await send(engineAccount,'one','measure'), {accepted:false, accountChanged:true});
  assert.deepEqual(await send(engineAccount,'never-bound','measure'), {accepted:false},
    'an account UUID shared across organizations is not a binding');
  await identity(work, 'personal');
  const saved = await link(work, 'Old payer');
  await writeFile(join(work, 'usage-test.json'), JSON.stringify({seven_day:{utilization:10}}));
  const other = await call('quota-reading', {refresh:true});
  assert.deepEqual(other.readings.map(r => [r.profileId,r.usedPercent]), [[saved,10]]);
  assert((await send(engineAccount,'two')).accepted);
});

const flushHook = () => new Promise(resolve => setImmediate(resolve));
function allowanceHost(f, opts = {}) {
  const requests = [], info = {isHosted:false, isWorkspaceRemote:false,
    transcriptPath:join(f.main, 'projects', 'fixture', 'chat.jsonl'), ...opts.info};
  const $ = summaryHost(f.root, (op, body) => {
    assert.equal(op, 'claude-session-allowance');
    const reply = (opts.call || f.call)(op,body);
    requests.push({body, reply});
    return reply;
  }, 'private-chat');
  const limits = sessionWindows(18,44);
  Object.assign($.session, {
    identity:async () => ({deny:'private'}), usage:async () => ({rateLimits:limits}),
    surfaces:async () => opts.surfaces || ['terminal'], info:async () => info,
    authorize:async () => {
      if ('auth' in opts) return opts.auth;
      return {kind:'bearer', get handle() { assert.fail('the opaque handle must not be read'); }};
    },
  });
  $.settings = {read:async ({key}) => opts.settings?.[key]};
  return {$, requests, limits};
}

test('the privacy-on hook publishes for its own local, stored Claude subscription', async t => {
  const f = await fixture(t, true);
  const {$, requests} = allowanceHost(f);
  measureAllowanceAtStart($);
  await flushHook();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body.identity, {kind:'native-profile',
    transcriptPath:join(f.main, 'projects', 'fixture', 'chat.jsonl')});
  assert((await requests[0].reply).accepted);
  assert.deepEqual((await f.call('quota-reading')).readings.map(r => r.usedPercent), [18,44]);
  await endSessionAllowance($);
});

for (const [reason, opts] of [
  ['no terminal', {surfaces:['desktop']}], ['hosted', {info:{isHosted:true}}],
  ['unknown hosting', {info:{isHosted:undefined}}], ['remote workspace', {info:{isWorkspaceRemote:true}}],
  ['no transcript', {info:{transcriptPath:undefined}}], ['key helper', {settings:{apiKeyHelper:'helper'}}],
  ['managed organization', {settings:{forceLoginOrgUUID:'employer'}}],
  ['settings override', {settings:{env:{ANTHROPIC_BASE_URL:'https://fixture.invalid'}}}],
  ['API key', {auth:{kind:'api-key'}}], ['no authorization', {auth:null}],
]) test('the privacy-on hook refuses ' + reason, async () => {
  const {$, requests} = allowanceHost({main:'/fixture', root:'/fixture'}, {
    ...opts, call:async () => ({accepted:false}),
  });
  measureAllowanceAtStart($);
  await flushHook();
  assert.deepEqual(requests, []);
});

test('the privacy-on hook cannot publish under another configuration folder or an overridden credential', async t => {
  const native = await fixture(t, true), overridden = await fixture(t);
  for (const [f, folder] of [[native,native.work],[overridden,overridden.main]]) {
    const {$, requests} = allowanceHost(f, {info:{transcriptPath:join(folder, 'projects', 'fixture', 'chat.jsonl')}});
    measureAllowanceAtStart($);
    await flushHook();
    assert.equal(requests.length, 1);
    assert.equal((await requests[0].reply).accepted, false);
    assert.deepEqual((await f.call('quota-reading')).readings, []);
  }
});

test('the privacy-on hook refuses a missing stored login or conflicting credential organization', async t => {
  const f = await fixture(t, true);
  const loginFile = join(f.main, 'login.json'), login = JSON.parse(await readFile(loginFile, 'utf8'));
  for (const change of [{storedClaudeAiLogin:false}, {storedLoginOrganizationUuid:'another-org'}]) {
    await writeFile(loginFile, JSON.stringify({...login, ...change}));
    const {$, requests} = allowanceHost(f);
    measureAllowanceAtStart($);
    await flushHook();
    assert.equal(requests.length, 1);
    assert.equal((await requests[0].reply).accepted, false);
    assert.deepEqual((await f.call('quota-reading')).readings, []);
  }
});

test('a failed startup binding or a reload cannot attribute delayed measurements to a new login', async t => {
  const f = await fixture(t, true);
  let attempt = 0;
  const {$, requests, limits} = allowanceHost(f, {call:(op, body) => ++attempt === 1
    ? Promise.reject(Error('The startup gateway call timed out.')) : f.call(op, body)});
  measureAllowanceAtStart($);
  await flushHook();
  await assert.rejects(requests[0].reply, /timed out/);
  await f.identity(f.main, 'employer');
  measureAllowance($, {changed:['rateLimits'], rateLimits:limits}, e => e);
  const reloaded = await import('../plugins/rh/hooks/session-allowance.js?reloaded');
  reloaded.measureAllowance($, {changed:['rateLimits'], rateLimits:limits}, e => e);
  await flushHook();
  await Promise.allSettled(requests.map(r => r.reply));
  assert.equal(requests.length, 1, 'only session.start may attempt to bind');
  assert.deepEqual((await f.call('quota-reading')).readings, []);
});

test('session.end can revoke a binding before the pending startup reply arrives', async () => {
  let finishBind;
  const pending = new Promise(resolve => { finishBind = resolve; });
  const {$, requests} = allowanceHost({main:'/fixture', root:'/fixture'}, {
    call:async (_, body) => body.action === 'end' ? {accepted:true} : pending,
  });
  measureAllowanceAtStart($);
  await flushHook();
  try {
    assert.equal(requests.length, 1);
    const ended = await Promise.race([endSessionAllowance($).then(() => true), delay(1500).then(() => false)]);
    assert(ended, 'end must not wait for a pending write');
    assert.equal(requests[1]?.body.action, 'end');
    assert.equal(requests[1].body.session, 'private-chat');
    assert.equal(requests[1].body.publisher, requests[0].body.publisher);
  } finally { finishBind({accepted:false}); }
});

test('the gateway cannot bind or measure a publisher whose end arrived first', async t => {
  const f = await fixture(t, true);
  await loginRecord(f.main, 'personal');
  const publisher = 'ended-during-start';
  assert((await f.call('claude-session-allowance', {action:'end', publisher})).accepted);
  for (const action of ['bind','measure']) {
    const result = await f.call('claude-session-allowance', {action, publisher,
      identity:engineAccount, observedAt:Date.now(), limits:sessionWindows(18,44)});
    assert.equal(result.accepted, false);
  }
  assert.deepEqual((await f.call('quota-reading')).readings, []);
});

test('session.measure does not run a gateway query or renew observations if limits did not change', async t => {
  const f = await fixture(t, true);
  const {$, requests, limits} = allowanceHost(f);
  measureAllowanceAtStart($);
  await flushHook();
  const first = await requests[0].reply;
  for (const changed of [['context','cost','promptCache'], ['rateLimits']]) {
    measureAllowance($, {changed, rateLimits:structuredClone(limits)}, e => e);
    await flushHook();
  }
  await Promise.allSettled(requests.map(r => r.reply));
  assert.equal(requests.length, 1);
  assert.deepEqual((await f.call('quota-reading')).readings.map(r => r.observedAt), first.readings.map(r => r.observedAt));
  await endSessionAllowance($);
});

test('session.measure stops after the gateway reports the login changed', async () => {
  const {$, requests, limits} = allowanceHost({main:'/fixture', root:'/fixture'}, {
    call:async (_, body) => body.action === 'bind' ? {accepted:true, readings:[]}
      : body.action === 'measure' ? {accepted:false, accountChanged:true} : {accepted:true},
  });
  measureAllowanceAtStart($);
  for (let i = 0; i < 40 && !requests.length; i++) await delay(25);
  await requests[0].reply;
  for (const used of [30, 40]) {
    measureAllowance($, {changed:['rateLimits'], rateLimits:limits.map(r => ({...r, percentUsed:used}))}, e => e);
    for (let i = 0; i < 10; i++) await flushHook();
    await Promise.allSettled(requests.map(r => r.reply));
  }
  assert.deepEqual(requests.map(r => r.body.action), ['bind', 'measure']);
  await endSessionAllowance($);
});

test('a direct read after a session reset prunes that window and reuses the weekly-only reply', async t => {
  const {main, call, store, log} = await fixture(t, true);
  await loginRecord(main, 'personal');
  const send = (action, limits) => call('claude-session-allowance',
    {action, publisher:'resets', observedAt:Date.now(), identity:engineAccount, limits});
  assert((await send('bind', sessionWindows(18,44))).accepted);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({seven_day:{utilization:37}}));
  await call('quota-reading');
  changeWindows(store, r => r.window === 'session' ? {...r, resetAt:Date.now()-minute} : r, 'sessionRows');
  assert.deepEqual((await call('quota-reading')).readings.map(r => r.window), ['weekly']);
  assert.deepEqual((await call('quota-reading')).readings.map(r => r.window), ['weekly']);
  assert.equal(await reports(log,main), 2, 'the reset should prompt only one new get_usage');
  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  try { assert.deepEqual(JSON.parse(db.prepare('SELECT readings FROM claude_plan_samples').get().readings).sessionRows.map(r => r.window), ['weekly']); }
  finally { db.close(); }
});

test('pruning a reset window on a session measurement does not hide the reset from the next plan read', async t => {
  const {main, call, store, log} = await fixture(t, true);
  await loginRecord(main, 'personal');
  const send = (action, limits) => call('claude-session-allowance',
    {action, publisher:'measure-after-reset', observedAt:Date.now(), identity:engineAccount, limits});
  assert((await send('bind', sessionWindows(18,44))).accepted);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({seven_day:{utilization:37}}));
  await call('quota-reading');
  changeWindows(store, r => r.window === 'session' ? {...r, resetAt:Date.now()-minute} : r, 'sessionRows');
  assert((await send('measure', sessionWindows(0,45).filter(r => r.kind === 'seven_day'))).accepted);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({five_hour:{utilization:3},seven_day:{utilization:45}}));
  assert.equal((await call('quota-reading')).readings.find(r => r.window === 'session')?.usedPercent, 3);
  assert.equal(await reports(log,main), 2);
});

test('a timed-out direct probe does not hide a confirmed live session reading', async t => {
  const {main, call, log} = await fixture(t, true);
  await loginRecord(main, 'personal');
  await call('claude-session-allowance', {action:'bind', publisher:'slow-probe', observedAt:Date.now(), identity:engineAccount, limits:sessionWindows(18,44)});
  const gate = join(main, 'usage-hold'), authGate = join(main, 'auth-hold');
  await writeFile(gate, '');
  try {
    const pending = call('quota-reading', {refresh:true, readBudgetMs:1700});
    await waitForReport(log, main, 1);
    await writeFile(authGate, '');
    const {readings} = await pending;
    assert.deepEqual(readings.map(r => [r.window,r.usedPercent]), [['session',18],['weekly',44]]);
    assert.equal((await log(main)).filter(e => e.auth === 'status').length, 2, 'a timed-out probe does not recheck auth');
  } finally { await rm(authGate, {force:true}); await rm(gate, {force:true}); }
});

test('a timed-out post-probe verification skips saving the reply without hiding a confirmed live session reading', async t => {
  const {main, call, log, store} = await fixture(t, true);
  await loginRecord(main, 'personal');
  await call('claude-session-allowance', {action:'bind', publisher:'slow-recheck', observedAt:Date.now(), identity:engineAccount, limits:sessionWindows(18,44)});
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({seven_day:{utilization:99}}));
  const gate = join(main, 'usage-hold'), authGate = join(main, 'auth-hold');
  await writeFile(gate, '');
  try {
    const pending = call('quota-reading', {refresh:true, readBudgetMs:1700});
    await waitForReport(log, main, 1);
    await writeFile(authGate, '');
    await rm(gate);
    const {readings} = await pending;
    assert.deepEqual(readings.map(r => [r.window,r.usedPercent]), [['session',18],['weekly',44]]);
  } finally { await rm(authGate, {force:true}); await rm(gate, {force:true}); }
  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  try {
    assert.deepEqual(JSON.parse(db.prepare('SELECT readings FROM claude_plan_samples').get().readings).rows, []);
    assert.deepEqual(db.prepare('SELECT * FROM claude_plan_holds').all(), []);
  } finally { db.close(); }
});

test('a direct probe that fails outright still rechecks auth and reports a signed-out account', async t => {
  const {main, call, log} = await fixture(t, true);
  await loginRecord(main, 'personal');
  await call('claude-session-allowance', {action:'bind', publisher:'signed-out-probe', observedAt:Date.now(), identity:engineAccount, limits:sessionWindows(18,44)});
  const gate = join(main, 'usage-hold'), failFlag = join(main, 'usage-unavailable');
  await writeFile(gate, '');
  try {
    const pending = call('quota-reading', {refresh:true});
    await waitForReport(log, main, 1);
    await writeFile(join(main, 'login.json'), JSON.stringify({loggedIn:false, authMethod:'none'}));
    await writeFile(failFlag, '');
    await rm(gate);
    const {readings, samples} = await pending;
    assert.deepEqual(readings, []);
    assert.equal(samples.find(s => s.source === 'plan' && !s.profileId).status, 'signed out');
  } finally { await rm(failFlag, {force:true}); await rm(gate, {force:true}); }
});

test('Claude startup names a stalled get_settings before sending the prompt', async t => {
  const {main, work, call, link, log, env} = await fixture(t, true);
  const id = await link(work, 'Slow Claude');
  await writeFile(join(main, 'settings.json'), JSON.stringify({permissions:{defaultMode:'auto'}}));
  await writeFile(join(work, 'startup-hold'), '');
  const clock = join(main, 'test-clock.mjs');
  await writeFile(clock, 'const timer=globalThis.setTimeout; globalThis.setTimeout=(fn,ms,...args)=>timer(fn,ms===45000?550:ms,...args);');
  const [agent] = await call('start', {
    message:'Keep this prompt local.', route:{harness:'Slow Claude', profileId:id, model:'sonnet', workspace:'project'},
    waitMs:3200,
  }, {NODE_OPTIONS:env.NODE_OPTIONS + ' --import=' + clock});
  assert.equal(agent.state, 'failed');
  assert.match(agent.error, /did not answer get_settings within 45 seconds/);
  assert(!(await log(work)).some(r => r.sid), 'the prompt was not sent');
});

test('an agent on a Claude account stops when a new model request goes silent after a lost tool result', async t => {
  const {main, work, call, link, log, env} = await fixture(t, true);
  const id = await link(work, 'Quiet Claude');
  const clock = join(main, 'idle-clock.mjs');
  await writeFile(clock, 'const timer=globalThis.setTimeout; globalThis.setTimeout=(fn,ms,...args)=>timer(fn,ms===900000?1500:ms,...args);');
  const [agent] = await call('start', {
    message:'fixture:lost-tool', route:{harness:'Quiet Claude', profileId:id, model:'sonnet', workspace:'project'},
    waitMs:8000,
  }, {NODE_OPTIONS:env.NODE_OPTIONS + ' --import=' + clock});
  assert.equal(agent.state, 'failed', agent.error);
  assert.equal(agent.error, 'The agent sent nothing for 15 minutes and was stopped.');
  assert((await log(work)).some(r => r.sid));
});

test('stopping during a Claude model picker call kills its subprocess', async t => {
  const {work, call, link, log} = await fixture(t, true);
  const id = await link(work, 'Picker Claude');
  const gate = join(work, 'picker-hold');
  await writeFile(gate, '');
  const [agent] = await call('start', {message:'Do not dispatch',
    route:{harness:'Picker Claude', profileId:id, model:'sonnet', workspace:'project'}});
  try {
    let picker;
    for (let i = 0; !picker && i < 100; i++) {
      picker = (await log(work)).find(e => e.pickerPid);
      if (!picker) await delay(35);
    }
    assert(picker);
    await call('stop', {agentId:agent.id});
    const isAlive = () => {
      try { process.kill(picker.pickerPid, 0); return true; }
      catch (error) { if (error.code === 'ESRCH') return false; throw error; }
    };
    for (let i = 0; i < 75 && isAlive(); i++) await delay(35);
    assert.equal(isAlive(), false, 'the stopped turn must not leave the picker running');
    assert(!(await log(work)).some(e => e.sid));
  } finally { await rm(gate); }
});

test('the verified default subscription is read even when the host exports connection overrides', async t => {
  const {main, call, log, store} = await fixture(t, false, true);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({seven_day:{utilization:35}}));
  const {readings} = await call('quota-reading', {refresh:true});
  assert.deepEqual(readings.filter(r => r.harness === 'Claude Code').map(r => r.usedPercent), [35]);
  assert.equal((await log(main)).filter(r => r.usageReport).length, 1);
});

test('named balances belong to the verified login across refreshes and account changes', async (t) => {
  const { main, work, alt, call, link, log, identity, store} = await fixture(t);
  const id = await link(work, 'Work Claude');
  await link(alt, 'Research Claude');
  const file = join(work, 'usage-test.json');
  const until = new Date(Date.now() + 600000).toISOString();
  const plan = {
    limits: [{kind:'weekly_scoped', group:'weekly', percent:26, resets_at:until,
      scope:{ model:{display_name:'Sonnet'} }}],
    extra_usage:{is_enabled:true, used_credits:475, monthly_limit:3000, currency:'usd'},
  };
  await writeFile(file, JSON.stringify(plan));
  await writeFile(join(alt, 'usage-test.json'), JSON.stringify({limits:[]}));
  let samples;
  const read = async (refresh = false) => {
    const reply = await call('quota-reading', {refresh});
    samples = reply.samples;
    return reply.readings;
  };
  const sampled = () => samples.filter(s => s.profileId === id);
  const first = await read();
  const own = first.filter(r => r.profileId === id);
  assert.equal(own.length, 2);
  assert.equal(own[0].period, 'Weekly · Sonnet');
  assert.equal(own[0].usedPercent, 26);
  assert.deepEqual([own[0].window, own[0].windowMinutes, own[0].model], ['weekly', 10080, {name:'Sonnet'}]);
  assert.deepEqual([own[1].window, own[1].windowMinutes, own[1].model], ['monthly', undefined, undefined]);
  assert.deepEqual(sampled(), [{harness:'Claude Code', source:'plan', account:'Work Claude', profileId:id, status:'ok'}]);
  assert.equal(samples.find(s => s.account === 'Research Claude').status, 'none');
  assert.equal(own[1].balance, 25.25);
  assert.equal(own[1].currency, 'USD');
  assert(!first.some(r => r.account === 'Research Claude'));
  await read();
  assert.equal((await log(work)).filter(l => l.usageReport).length, 1);
  await writeFile(file, 'null');
  // Minutes old, an empty answer keeps the figures as an ordinary reading.
  const cached = (await read(true)).filter(r => r.profileId === id);
  assert(cached.length === 2 && cached.every(r => !r.lastKnown && r.observedAt === own[0].observedAt));
  assert.deepEqual(sampled().map(s => s.status), ['ok']);
  advance(store, 20 * minute);
  await writeFile(file, JSON.stringify({limits:[]}));
  const stillCached = (await read(true)).filter(r => r.profileId === id);
  assert(stillCached.length === 2 && stillCached.every(r => r.lastKnown));
  assert.deepEqual(sampled().map(s => s.status), ['last-known']);
  await writeFile(file, JSON.stringify(plan));
  advance(store, 3 * minute);
  await read(true);
  await identity(work, 'different-organization');
  assert(!(await read(true)).some(r => r.profileId === id));
});

test('a Claude subscription retries a reply without figures and shows the windows from the second reply', async t => {
  const {root, main, call, log, store} = await fixture(t, true);
  const resets_at = new Date(Date.now() + 4 * 86400000).toISOString();
  const empty = noPlanFigures;
  const figures = {subscription_type:'max', limits:[
    {kind:'session', percent:20, resets_at}, {kind:'weekly_all', percent:37, resets_at},
  ]};
  await writeFile(join(main, 'usage-sequence.json'), JSON.stringify([empty, figures]));
  const {samples, readings} = await call('quota-reading', {refresh:true, readBudgetMs:5000});
  assert.equal(samples.find(s => s.harness === 'Claude Code').status, 'ok');
  assert.deepEqual(readings.map(r => [r.window, r.usedPercent]), [['session', 20], ['weekly', 37]]);
  const requests = (await log(main)).filter(entry => entry.usageReport);
  assert.equal(requests.length, 2);
  assert(requests[1].at - requests[0].at >= 800, 'wait between attempts');
  const $ = summaryHost(root, call, 'retry-allowance-chat');
  assert.match(await readHomeSummary($, Date.now() + 7500),
    /Claude · Current account\nSession: 20% used[^\n]*\nWeek: 37% used/);
  assert.match(renderText(harnessesPane(plainElements(), currentDirectory(), {}), 58).join('\n'),
    /Current account[^\n]*\n[^\n]*Session[^\n]*20%[^\n]*\n[^\n]*Week[^\n]*37%/);
});

test('the retry wait stops at the caller deadline', async t => {
  const {main, call, log, store} = await fixture(t, true);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(noPlanFigures));
  const {samples, readings} = await call('quota-reading', {refresh:true, readBudgetMs:1000});
  const requests = await log(main);
  assert.equal(requests.filter(entry => entry.usageReport).length, 1);
  assert.equal(requests.filter(entry => entry.usageReply).length, 1);
  assert.equal(samples.find(s => s.harness === 'Claude Code').status, 'failed');
  assert(!readings.some(r => r.harness === 'Claude Code'));
});

const planFigures = () => {
  const resets_at = new Date(Date.now() + 4 * 86400000).toISOString();
  return {subscription_type:'max', limits:[
    {kind:'session', percent:20, resets_at}, {kind:'weekly_all', percent:37, resets_at},
  ]};
};
const emptyPlan = {subscription_type:'max', limits:[]};
const rendered = (reply, accounts = []) => {
  const view = harnessesView({readings:reply.readings, samples:reply.samples, sampled:true, accounts});
  return {view, pane:renderText(harnessesPane(plainElements(), view, {}), 58).join('\n'),
    plain:harnessesSummary(view), markdown:harnessesSummary(view, [], {markdown:true})};
};

test('a subscription without rate-limit figures holds the none status for saved and current accounts', async t => {
  const {main, work, call, link, log, store} = await fixture(t, true);
  const id = await link(work, 'Work Claude');
  await Promise.all([main, work].map(dir =>
    writeFile(join(dir, 'usage-test.json'), JSON.stringify(noPlanFigures))));
  for (const refresh of [false, true, false]) {
    const {samples, readings} = await call('quota-reading', {refresh});
    for (const profileId of [id, undefined]) {
      assert.equal(samples.find(s => s.source === 'plan' && s.profileId === profileId).status, 'none');
      assert(!readings.some(r => r.harness === 'Claude Code' && r.profileId === profileId));
    }
    for (const dir of [main, work]) assert.equal(await reports(log, dir), 2, 'one retry, then the stored hold');
  }
  for (const dir of [main, work]) {
    const attempts = (await log(dir)).filter(entry => entry.usageReport);
    assert(attempts[1].at - attempts[0].at >= 800, 'wait between attempts');
  }
  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  try {
    assert.deepEqual(db.prepare('SELECT status FROM claude_plan_holds ORDER BY identity').all().map(row => row.status), ['none', 'none']);
    assert.equal(db.prepare('SELECT count(*) AS count FROM claude_plan_samples').get().count, 0);
  } finally { db.close(); }
});

test('null rate limits preserve saved and current figures and their fifteen-minute age', async t => {
  const {main, work, call, link, log, store} = await fixture(t, true);
  const id = await link(work, 'Work Claude');
  await Promise.all([main, work].map(dir =>
    writeFile(join(dir, 'usage-test.json'), JSON.stringify(planFigures()))));
  const first = await call('quota-reading');
  await Promise.all([main, work].map(dir =>
    writeFile(join(dir, 'usage-test.json'), JSON.stringify(noPlanFigures))));
  advance(store, 8 * minute);
  for (const [expectedStatus, age] of [['ok', 8], ['last-known', 20]]) {
    if (age === 20) advance(store, 12 * minute);
    const {samples, readings} = await call('quota-reading', {refresh:true});
    for (const profileId of [undefined, id]) {
      assert.equal(samples.find(s => s.source === 'plan' && s.profileId === profileId).status, expectedStatus);
      const original = first.readings.filter(r => r.profileId === profileId);
      const current = readings.filter(r => r.profileId === profileId);
      assert.deepEqual(current.map(r => [r.window, r.usedPercent, r.observedAt, !!r.lastKnown]),
        original.map(r => [r.window, r.usedPercent, r.observedAt - age * minute, age === 20]));
    }
    if (age === 8) {
      const held = await call('quota-reading', {refresh:true});
      for (const profileId of [id, undefined])
        assert.equal(held.samples.find(s => s.source === 'plan' && s.profileId === profileId).status, 'ok');
      for (const dir of [main, work]) assert.equal(await reports(log, dir), 2, 'the none hold survives a forced refresh');
    }
  }
  for (const dir of [main, work]) assert.equal(await reports(log, dir), 3, 'stored figures suppress retries');
});

test('a rejected, unavailable, or unsubscribed null allowance remains a failed read', async t => {
  const {main, call, log} = await fixture(t, true);
  const replies = [
    {subtype:'error', error:'get_usage rejected'},
    {subtype:'success', response:{rate_limits_available:false, subscription_type:'max', rate_limits:null}},
    {subtype:'success', response:{rate_limits_available:true, rate_limits:null}},
    {subtype:'success', response:{rate_limits_available:true, subscription_type:'max', rate_limits:[]}},
  ];
  for (const [index, reply] of replies.entries()) {
    await writeFile(join(main, 'usage-test.json'), JSON.stringify(reply));
    const {samples, readings} = await call('quota-reading', {refresh:true});
    assert.equal(samples.find(s => s.source === 'plan' && !s.profileId).status, 'failed');
    assert(!readings.some(r => r.harness === 'Claude Code'));
    if (index === 0) {
      const result = rendered({samples, readings});
      assert.deepEqual(result.view.claude[0].notes, [{text:'Could not read its allowance.', caution:true}]);
      assert.match(result.plain, /Claude · Current account\nCould not read its allowance\./);
    }
    assert.equal(await reports(log, main), index + 1, 'failed replies are not retried');
  }
});

test('stored figures are fresh for five minutes, and only a person asking again goes to Claude sooner', async t => {
  const {main, call, log, store} = await fixture(t, true);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(planFigures()));
  await call('quota-reading', {refresh:false});
  assert.equal(await reports(log, main), 1);
  advance(store, 2 * minute);
  const served = await call('quota-reading', {refresh:false});
  assert.equal(await reports(log, main), 1, 'served from the stored sample');
  assert.deepEqual(served.readings.map(r => [r.window, r.usedPercent, r.lastKnown]), [['session', 20, undefined], ['weekly', 37, undefined]]);
  // An explicit refresh asks once, and with figures stored an empty answer is not asked again.
  await call('quota-reading', {refresh:true});
  assert.equal(await reports(log, main), 2);
  advance(store, 8 * minute);
  await call('quota-reading', {refresh:false});
  assert.equal(await reports(log, main), 3, 'a sample older than five minutes is read again');
});

test('an empty answer within fifteen minutes shows the stored figures as an ordinary reading, and is not retried', async t => {
  const {root, main, call, log, store} = await fixture(t, true);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(planFigures()));
  const first = await call('quota-reading', {refresh:true});
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(emptyPlan));
  advance(store, 8 * minute);
  const again = await call('quota-reading', {refresh:false});
  assert.equal(await reports(log, main), 2, 'one ask, no retry, with figures stored');
  assert.equal(again.samples.find(s => s.harness === 'Claude Code').status, 'ok');
  assert(again.readings.every(r => !r.lastKnown));
  assert.deepEqual(again.readings.map(r => [r.window, r.usedPercent]), first.readings.map(r => [r.window, r.usedPercent]));
  assert(again.readings.every((r, at) => r.observedAt === first.readings[at].observedAt - 8 * minute), 'the time read is kept');
  const {view, pane, plain, markdown} = rendered(again);
  assert.deepEqual(view.claude[0].notes, []);
  for (const text of [pane, plain, markdown]) assert.doesNotMatch(text, /Could not read|Not refreshed|not refreshed|Last read/);
  assert.match(pane, /Session[^\n]*20%[^\n]*\n[^\n]*Week[^\n]*37%/);
  assert.match(plain, /Claude · Current account\nSession: 20% used[^\n]*\nWeek: 37% used[^\n]*$/);
});

test('an empty answer after fifteen minutes shows the stored figures as last known with one dim note', async t => {
  const {main, call, log, store} = await fixture(t, true);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(planFigures()));
  await call('quota-reading', {refresh:true});
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(emptyPlan));
  advance(store, 20 * minute);
  const again = await call('quota-reading', {refresh:false});
  assert.equal(await reports(log, main), 2);
  assert.equal(again.samples.find(s => s.harness === 'Claude Code').status, 'last-known');
  assert(again.readings.length === 2 && again.readings.every(r => r.lastKnown));
  const {view, pane, plain, markdown} = rendered(again);
  const when = clock(again.readings[0].observedAt);
  assert.deepEqual(view.claude[0].notes, [{text:'Last read ' + when + '.', lastRead:true}]);
  assert.equal(pane.split('Last read ' + when + '.').length - 1, 1);
  assert.equal(plain.split('Last read ' + when + '.').length - 1, 1);
  assert.equal(markdown.split('Last read ' + when + '.').length - 1, 1);
  for (const text of [pane, plain, markdown]) assert.doesNotMatch(text, /Could not read|Not refreshed|not refreshed/);
  const elements = harnessesPane(plainElements(), view, {});
  assert(JSON.stringify(elements).includes('Last read'), 'the note is drawn');
  assert.equal(JSON.stringify(elements).includes('"warning"'), false, 'no warning colour');
});

test('after an empty answer Claude is not asked again for two minutes, whoever asks', async t => {
  const {main, work, call, link, log, store} = await fixture(t, true);
  const id = await link(work, 'Work Claude');
  await Promise.all([main, work].map(dir => writeFile(join(dir, 'usage-test.json'), JSON.stringify(planFigures()))));
  await call('quota-reading', {refresh:true});
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(emptyPlan));
  advance(store, 6 * minute);
  await call('quota-reading', {refresh:false});
  for (const dir of [main, work]) assert.equal(await reports(log, dir), 2);
  // The hold is per account: the other account, still answering, is not held back by it.
  await call('quota-reading', {refresh:true});
  assert.equal(await reports(log, work), 3, 'work still answers a forced refresh even while main is held');
  await call('quota-reading', {refresh:false});
  assert.equal(await reports(log, main), 2, 'held, forced or not');
  // These are separate gateway processes on a real clock. Stay well clear
  // of the two-minute boundary even if CI is slow to start the next read.
  advance(store, minute);
  await call('quota-reading', {refresh:true});
  assert.equal(await reports(log, main), 2, 'still inside two minutes');
  advance(store, 2 * minute);
  await call('quota-reading', {refresh:true});
  assert.equal(await reports(log, main), 3, 'asked again once the hold ends');
  assert(id);
});

test('a reset session window is read again even when the old weekly window is still fresh', async t => {
  const {main, call, log, store} = await fixture(t, true);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(planFigures()));
  await call('quota-reading');
  changeWindows(store, r => r.window === 'session' ? {...r, resetAt:Date.now() - 1} : r);
  const plan = planFigures();
  plan.limits[0].percent = 4;
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(plan));
  const {readings} = await call('quota-reading');
  assert.equal(await reports(log, main), 2);
  assert.equal(readings.find(r => r.window === 'session')?.usedPercent, 4);
});

test('expired rows cannot suppress an empty-burst retry or turn a failed read into no figures', async t => {
  const {main, call, log, store} = await fixture(t, true);
  const file = join(main, 'usage-test.json');
  await writeFile(file, JSON.stringify(planFigures()));
  await call('quota-reading');
  const expire = () => changeWindows(store, r => ({...r, resetAt:Date.now() - 1}));
  expire();
  await writeFile(join(main, 'usage-sequence.json'), JSON.stringify([emptyPlan, planFigures()]));
  const recovered = await call('quota-reading');
  assert.equal(await reports(log, main), 3, 'the empty reply was retried');
  assert.equal(recovered.readings.length, 2);
  expire();
  await writeFile(join(main, 'usage-unavailable'), '');
  const failed = await call('quota-reading');
  assert.deepEqual(failed.readings, []);
  assert.equal(failed.samples[0].status, 'failed');
  assert.match(rendered(failed).plain, /Could not read its allowance\./);
});

test('a person can retry an unavailable reading while automatic reads back off', async t => {
  const {main, call, log} = await fixture(t, true);
  await writeFile(join(main, 'usage-test.json'), 'null');
  assert.equal((await call('quota-reading')).samples[0].status, 'failed');
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(planFigures()));
  await call('quota-reading');
  assert.equal(await reports(log, main), 1);
  assert.equal((await call('quota-reading', {refresh:true})).samples[0].status, 'ok');
  assert.equal(await reports(log, main), 2);
});

test('an empty response cannot put a changed login on hold', async t => {
  const {main, call, log, store, identity} = await fixture(t, true);
  const gate = join(main, 'usage-hold');
  await writeFile(gate, '');
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({limits:[]}));
  const pending = call('quota-reading');
  try {
    await waitForReport(log, main, 1);
    await identity(main, 'different-payer');
  } finally { await rm(gate); }
  assert.equal((await pending).samples[0].status, 'failed');
  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  try { assert.deepEqual(db.prepare('SELECT * FROM claude_plan_holds').all(), []); }
  finally { db.close(); }
});

test('a valid in-flight response removes a hold placed on the same payer', async t => {
  const {main, call, log, store} = await fixture(t, true);
  const file = join(main, 'usage-test.json'), gate = join(main, 'usage-hold');
  await writeFile(file, JSON.stringify(planFigures()));
  await writeFile(gate, '');
  const pending = call('quota-reading');
  try {
    await waitForReport(log, main, 1);
    const db = new DatabaseSync(join(store, 'activity.sqlite'));
    db.exec('PRAGMA busy_timeout=5000');
    try {
      const {identity} = db.prepare('SELECT identity FROM claude_current_identities WHERE dir=?').get(main);
      db.prepare('INSERT INTO claude_plan_holds VALUES(?,?,?)').run(identity, Date.now() + 120000, 'none');
    } finally { db.close(); }
  } finally { await rm(gate); }
  assert.equal((await pending).samples[0].status, 'ok');
  await call('quota-reading', {refresh:true});
  assert.equal(await reports(log, main), 2, 'the successful read removed the competing hold');
});

test('an empty reply from a shared payer does not conceal a changed sibling login', async t => {
  const {main, work, call, link, identity} = await fixture(t, true);
  await identity(work, 'personal');
  const sibling = await link(work, 'Work Claude');
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({limits:[]}));
  await identity(work, 'changed');
  const {samples, profiles} = await call('quota-reading', {includeProfiles:true});
  assert.equal(samples.find(s => !s.profileId).status, 'none');
  assert.equal(samples.find(s => s.profileId === sibling).status, 'failed');
  assert.equal(profiles.find(p => p.id === sibling).state, 'login changed');
});

test('an empty refresh cannot overwrite figures or put a successful concurrent read on hold', async t => {
  const {main, call, log, store} = await fixture(t, true);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({limits:[]}));
  await call('quota-reading', {refresh:true});
  advance(store, 3 * minute);
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({subscription_type:'max', limits:[]}));
  const hold = join(main, 'usage-hold');
  await writeFile(hold, '');
  const pending = call('quota-reading', {refresh:true});
  let before;
  try {
    for (let i = 0; i < 200; i++) {
      if ((await log(main)).filter(entry => entry.usageReport).length === 2) break;
      await delay(20);
    }
    assert.equal((await log(main)).filter(entry => entry.usageReport).length, 2);
    const db = new DatabaseSync(join(store, 'activity.sqlite'));
    db.exec('PRAGMA busy_timeout=5000');
    const sampled = Date.now(); // The held probe already reached the CLI, so this is after it started.
    const sample = {rows:[{period:'Weekly', window:'weekly', windowMinutes:10080,
      usedPercent:37, observedAt:sampled}], sessionRows:[]};
    const {identity} = db.prepare('SELECT identity FROM claude_current_identities WHERE dir=?').get(main);
    assert.equal(db.prepare('INSERT OR REPLACE INTO claude_plan_samples VALUES(?,?,?)').run(identity, sampled, JSON.stringify(sample)).changes, 1);
    db.prepare('DELETE FROM claude_plan_holds WHERE identity=?').run(identity);
    before = db.prepare('SELECT sampled,readings FROM claude_plan_samples').get();
    db.close();
  } finally {
    await rm(hold, {force:true});
  }
  const {readings, samples} = await pending;
  assert.equal(samples.find(s => s.harness === 'Claude Code').status, 'ok');
  assert.deepEqual(readings.map(r => [r.window, r.usedPercent, r.lastKnown]), [['weekly', 37, undefined]]);
  const check = new DatabaseSync(join(store, 'activity.sqlite'));
  check.exec('PRAGMA busy_timeout=5000');
  try {
    assert.deepEqual(check.prepare('SELECT sampled,readings FROM claude_plan_samples').get(), before);
    assert.deepEqual(check.prepare('SELECT * FROM claude_plan_holds').all(), []);
  } finally { check.close(); }
});

test('two current Claude configuration folders keep independent names and preserve their shared samples', async t => {
  const {main, alt, work, call, link, identity, store} = await fixture(t, true);
  const local = await call('claude-account', {action:'name-current', name:'Private'});
  assert.equal(local.currentAccount.name, 'Private');
  await identity(work, 'personal');
  const alias = await link(work, 'Personal alias');
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(planFigures()));
  await call('quota-reading');
  const second = await call('claude-account', {action:'name-current', name:'Other terminal'}, {CLAUDE_CONFIG_DIR:alt});
  assert.equal(second.currentAccount.name, 'Other terminal');
  const first = await call('claude-account', {action:'forget', id:alias});
  assert.equal(first.currentAccount.name, 'Private');
  assert.equal((await call('accounts', {}, {CLAUDE_CONFIG_DIR:alt})).currentAccount.name, 'Other terminal');
  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM claude_plan_samples').get().n, 1); }
  finally { db.close(); }
});

test('two replies without figures and no stored rows show a no-figures note in the pane and replies', async t => {
  const {root, main, work, call, link, log, store} = await fixture(t, true);
  const id = await link(work, 'Work Claude');
  const noWindows = JSON.stringify({subscription_type:'max', five_hour:null, seven_day:null,
    seven_day_opus:null, seven_day_sonnet:null, seven_day_oauth_apps:null, extra_usage:null});
  await Promise.all([main, work].map(dir => writeFile(join(dir, 'usage-test.json'), noWindows)));
  // The second valid reply can omit the subscription type as well as the figures.
  await writeFile(join(work, 'usage-sequence.json'), JSON.stringify([JSON.parse(noWindows), {}]));
  for (const refresh of [true, false]) {
    const {samples, readings} = await call('quota-reading', {refresh});
    assert.equal(samples.find(s => s.profileId === id).status, 'none');
    assert.equal(samples.find(s => s.source === 'plan' && !s.profileId).status, 'none');
    assert.deepEqual(readings, []);
  }
  for (const dir of [main, work]) assert.equal((await log(dir)).filter(entry => entry.usageReport).length, 2);
  const $ = summaryHost(root, call, 'empty-allowance-chat');
  const plain = await readHomeSummary($, Date.now() + 7500);
  assert.match(plain, /Claude · Current account\nNo reading yet\. Claude Code reports one after this account's next request\./);
  assert.match(plain, /Claude · Work Claude\nNo reading yet\. Claude Code reports one after this account's next request\./);
  const markdown = await readHomeSummary($, Date.now() + 7500, true);
  assert.match(markdown, /\*\*Claude · Work Claude\*\* \| No reading yet\. Claude Code reports one after this account's next request\. \|/);
  const pane = renderText(harnessesPane(plainElements(), currentDirectory(), {}), 58).join('\n');
  assert.equal(pane.replace(/\s+/g, ' ').split("No reading yet. Claude Code reports one after this account's next request.").length - 1, 2);
  assert.doesNotMatch(pane, /No allowance read yet\./);
});

test('a reported zero percent used is shown as an empty allowance meter', async t => {
  const {root, main, call, log, store} = await fixture(t, true);
  const resets_at = new Date(Date.now() + 4 * 86400000).toISOString();
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({subscription_type:'max',
    limits:[{kind:'weekly_all', percent:0, resets_at}]}));
  const {samples, readings} = await call('quota-reading', {refresh:true});
  assert.equal(samples.find(s => s.harness === 'Claude Code').status, 'ok');
  assert.deepEqual(readings.map(r => [r.window, r.usedPercent]), [['weekly', 0]]);
  assert.equal((await log(main)).filter(entry => entry.usageReport).length, 1);
  const $ = summaryHost(root, call, 'zero-allowance-chat');
  assert.match(await readHomeSummary($, Date.now() + 7500), /Claude · Current account\nWeek: 0% used/);
  assert.match(renderText(harnessesPane(plainElements(), currentDirectory(), {}), 58).join('\n'),
    /Current account[^\n]*\n[^\n]*Week[^\n]*╌+\s+0%/);
});

test('an unreadable account is a failed sample, and samples stored without window fields are read again', async t => {
  const {main, work, call, link, store} = await fixture(t);
  const id = await link(work, 'Work Claude');
  const flag = join(work, 'usage-unavailable');
  const read = (refresh) => call('quota-reading', {refresh});
  await writeFile(flag, '');
  const failed = await read(true);
  assert.deepEqual(failed.samples.filter(s => s.profileId === id).map(s => s.status), ['failed']);
  assert(!failed.readings.some(r => r.profileId === id));
  await rm(flag);
  advance(store, 3 * minute);
  await writeFile(join(work, 'usage-test.json'), JSON.stringify({seven_day:{utilization:64}}));
  assert.deepEqual((await read(true)).readings.filter(r => r.profileId === id).map(r => [r.window, r.usedPercent]), [['weekly', 64]]);
  // An earlier build stored rows without `window`. They are neither shown nor a reason to fail.
  const db = new DatabaseSync(join(store,'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  const old = {harness:'Codex', allowance:'Earlier build', period:'5 hours', usedPercent:20, observedAt:Date.now()};
  assert(db.prepare('UPDATE quota_samples SET sampled=?,readings=?').run(Date.now(), JSON.stringify({account:null, rows:[old]})).changes);
  assert(db.prepare('UPDATE claude_plan_samples SET sampled=?,readings=?')
    .run(Date.now(), JSON.stringify([{period:'Weekly', usedPercent:5, observedAt:Date.now()}])).changes);
  db.close();
  const again = await read(false);
  assert(!again.readings.some(r => r.allowance === 'Earlier build'));
  assert.deepEqual(again.readings.filter(r => r.profileId === id).map(r => [r.window, r.usedPercent]), [['weekly', 64]]);
  await writeFile(flag, '');
  advance(store, 20 * minute);
  assert.deepEqual((await read(true)).samples.filter(s => s.profileId === id).map(s => s.status), ['last-known']);
});

test('a shared Claude subscription samples the current profile once and shares all windows and credits', async t => {
  const {main, work, link, call, identity, log, store} = await fixture(t, true);
  await identity(work, 'personal');
  const id = await link(work, 'Work Claude');
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({
    limits:[
      {kind:'session', percent:20}, {kind:'weekly_all', percent:30},
      {kind:'weekly_scoped', percent:40, scope:{model:{display_name:'Sonnet'}}},
    ],
    extra_usage:{is_enabled:true, monthly_limit:2000, used_credits:500, currency:'usd'},
  }));
  const read = async () => (await call('quota-reading')).readings;
  assert.equal((await read()).filter(r => r.profileId === id).length, 4);
  const rows = await read();
  assert.equal((await log(main)).filter(r => r.usageReport).length, 1);
  assert.equal((await log(work)).filter(r => r.usageReport).length, 0);
  assert.deepEqual(rows.filter(r => !r.profileId).map(r => [r.period, r.usedPercent ?? r.balance]), [
    ['Session',20], ['Weekly',30], ['Weekly · Sonnet',40], ['Monthly usage credits',15],
  ]);
  assert.deepEqual(rows.filter(r => r.profileId === id).map(r => [r.period, r.usedPercent ?? r.balance]), [
    ['Session',20], ['Weekly',30], ['Weekly · Sonnet',40], ['Monthly usage credits',15],
  ]);
});

test('current and named subscription readings keep their payer', async t => {
  const {main, work, alt, link, call, store} = await fixture(t, true);
  const team = await link(work, 'Team Claude');
  const lab = await link(alt, 'Lab Claude');
  for (const [dir, used] of [[main,7],[work,34],[alt,81]]) {
    await writeFile(join(dir,'usage-test.json'),JSON.stringify({
      five_hour:{utilization:used}, seven_day:{utilization:used+1},
    }));
  }
  const read = async () => (await call('quota-reading',{refresh:true})).readings;
  const readings = await read();
  assert.deepEqual(readings.filter(r => !r.profileId).map(r => r.usedPercent), [7,8]);
  assert.deepEqual(readings.filter(r => r.profileId === team).map(r => r.usedPercent), [34,35]);
  assert.deepEqual(readings.filter(r => r.profileId === lab).map(r => r.usedPercent), [81,82]);
});

test('unpinned Claude work stays on the current account when its allowance is low', async t => {
  const {main, work, call, link, log, start, store} = await fixture(t, true);
  await link(work, 'Work Claude');
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({
    five_hour: {utilization:92, resets_at:new Date(Date.now() + 2 * 3600000).toISOString()},
  }));
  const {readings} = await call('quota-reading');
  assert.equal(readings.find(r => !r.profileId && r.window === 'session')?.usedPercent, 92);
  const agent = await start({harness:'Claude'});
  assert.equal(agent.state, 'done', agent.error);
  assert.equal(agent.account, 'This Claude');
  assert.equal(agent.profileId, undefined);
  const primaryCalls = await log(main);
  assert.equal(primaryCalls.filter(r => r.usageReport).length, 1);
  assert.equal(primaryCalls.filter(r => r.sid).length, 1);
  assert.equal((await log(work)).filter(r => r.sid).length, 0);
});

test('a linked Claude account continues its original turn after an owner grants a read', async (t) => {
  const { work, link, call, start, store} = await fixture(t);
  const id = await link(work, 'Work Claude');
  const agent = await start(
    { harness: 'Work Claude', profileId: id, workspace: 'project' },
    { message: 'request a read', requestId: 'agent-read', waitMs: 4000 },
  );
  assert.equal(agent.awaitingPermission, true);
  const { permission } = await call('completion', { requests: ['agent-read'] });
  assert.match(permission.description, /guide\.md/);
  assert.equal(
    (
      await call('permission-answer', {
        requestId: 'agent-read',
        id: permission.id,
        decision: 'allow',
      })
    ).applied,
    true,
  );
  const result = await call('status', { agentId: agent.id, waitMs: 4000 });
  assert.equal(result.state, 'done', result.error);
  assert.equal(result.turnCount, 1);
  const lost = await start(
    { harness: 'Work Claude', profileId: id, workspace: 'project' },
    { message: 'leave during approval', requestId: 'lost-read', waitMs: 4000 },
  );
  assert.equal(lost.awaitingPermission, true);
  const abandoned = (await call('completion', { requests: ['lost-read'] })).permission;
  await delay(1100);
  assert.equal((await call('status', { agentId: lost.id })).state, 'unknown');
  assert.equal(
    (
      await call('permission-answer', {
        requestId: 'lost-read',
        id: abandoned.id,
        decision: 'allow',
      })
    ).applied,
    false,
  );
});

test('registered accounts start and resume independently, with account checks, tool evidence and scoped token counters', async (t) => {
  const { work, alt, main, link, account, call, start, log, store} = await fixture(t);
  const workId = await link(work, 'Work Claude');
  const privateId = await link(alt, 'Personal Claude');
  await assert.rejects(
    account('add', { name: 'Main again', directory: main }),
    /already available/,
  );
  const listing = await call('accounts');
  assert.equal(listing.profiles.length, 2);
  assert(!JSON.stringify(listing).includes(work));
  // Claude learns which accounts it can delegate to from list_models.
  const listed = await call('list-models', {});
  assert.deepEqual([...new Set(listed.models.map((m) => m.harness))].sort(), ['Claude', 'Personal Claude', 'Work Claude']);
  const [a, b] = await Promise.all([
    start({ harness: 'Work Claude', model: 'sonnet', effort: 'high', workspace: 'project' }),
    start({ harness: 'Personal Claude', profileId: privateId }),
  ]);
  assert.equal(a.state, 'done', a.error);
  assert.equal(b.state, 'done', b.error);
  assert.equal(a.profileId, workId);
  assert.deepEqual(a.usage, { input: 18, cached: 8, output: 4 });
  assert.equal(a.account, 'Work Claude');
  const [next] = await call('followup', { agentId: a.id, message: 'explain', waitMs: 3500 });
  assert.equal(next.state, 'done', next.error);
  assert.match(next.turns[1].reply, /explain after review/);
  const workTurns = (await log(work)).filter((r) => r.sid);
  assert.equal(workTurns.length, 2);
  assert.equal(workTurns[0].sid, workTurns[1].sid);
  assert(!workTurns[0].resume && workTurns[1].resume);
  assert.equal(workTurns[0].mode, undefined);
  assert.equal(workTurns[0].effort, 'high');
  assert.equal(workTurns[0].model, 'sonnet');
  assert.notEqual(workTurns[0].sid, (await log(alt)).find((r) => r.sid).sid);
  assert.deepEqual(await log(main), []);
  const events = (await call('activity', { run: a.run })).events;
  assert(events.some((e) => e.kind === 'skill-opened' && e.body === 'reviewer'));
  assert(!JSON.stringify(events).includes('PRIVATE_TOOL_PAYLOAD'));
  const snapshot = await call('usage', { run: a.run });
  assert(snapshot.ledger.harnesses.some((h) => h.account === 'Work Claude'));
  assert.deepEqual(snapshot.sessionCosts, []);
  assert(!(JSON.stringify(snapshot) + JSON.stringify(next)).includes('@fixture.invalid'));
});
test('a duplicate start keeps its named agent after the account is disconnected', async (t) => {
  const { work, account, link, call, start, log, store} = await fixture(t);
  const workId = await link(work, 'Work Claude');
  const step = { harness: 'Work Claude', profileId: workId };
  const options = { requestId: 'named account' };
  const [first, retry] = await Promise.all([
    start(step, options),
    start(step, options),
  ]);
  assert.equal(retry.id, first.id);
  assert.equal(first.state, 'done', first.error);
  assert.equal(first.account, 'Work Claude');
  const [continued] = await call('followup', { agentId: first.id, message: 'why', waitMs: 3500 });
  assert.equal(continued.account, 'Work Claude');
  assert.equal(continued.state, 'done', continued.error);
  await account('forget', { id: workId });
  assert.equal((await start(step, options)).id, first.id);
  await assert.rejects(start(step), /disconnected/);
  const [late] = await call('followup', {
    agentId: first.id,
    message: 'after disconnect',
    waitMs: 3500,
  });
  assert.equal(late.state, 'failed');
  assert.match(late.error, /disconnected/);
  assert.equal((await log(work)).filter((x) => x.sid && x.message === 'review').length, 1);
});
test('one sign-in connects a fresh agent, and a changed billing method blocks dispatch', async (t) => {
  const { account, main, work, link, start, log, env } = await fixture(t, false, true);
  const first = await account('begin-login', { name: 'Studio' });
  assert.match(first.message, /browser/);
  assert.deepEqual(first.profiles, []);
  const {attempt} = await account('begin-login', { name: 'Studio' });
  const profileDir = join(env.RH_MOD_HOME, 'claude-accounts', attempt);
  let checked;
  for (let i = 0; i < 20; i++) {
    try { checked = await account('add', { attempt, name:'Studio' }); break; }
    catch (error) { assert.match(error.message, /Finish sign-in/); }
    await delay(40);
  }
  assert.equal(checked.profiles.length, 1);
  assert.equal(checked.profiles[0].state, 'ready');
  assert.equal(checked.added, attempt);
  await assert.rejects(account('add', {attempt:first.attempt, name:'Studio'}), /already uses that name/);
  const fresh = await start({ harness: 'Studio' });
  assert.equal(fresh.state, 'done', fresh.error);
  assert.ok((await log(profileDir)).some(entry => entry.sid), 'the agent uses the keychain-bound profile directory');
  await link(work, 'Other folder');
  await writeFile(
    join(work, 'login.json'),
    JSON.stringify({ authMethod: 'api_key', loggedIn: true }),
  );
  const rejected = await start({ harness: 'Other folder' });
  assert.equal(rejected.state, 'failed');
  assert.equal((await log(work)).filter((x) => x.sid).length, 0);
  assert.equal((await log(main)).filter((x) => x.sid).length, 0);
});
test('only a verified login becomes an account, and names can change independently of identity or sign-in state', async t => {
  const {work, alt, link, start, account, call} = await fixture(t);
  const id = await link(work, 'Work');
  await account('rename', {id, name:'Studio'});
  const assigned = await start({harness:'Work', profileId:id});
  assert.equal(assigned.account, 'Studio');
  assert.equal(assigned.profileId, id);
  const renamedRoute = await start({harness:'Studio'});
  assert.equal(renamedRoute.profileId, id);
  await writeFile(join(alt,'login.json'), JSON.stringify({loggedIn:false,authMethod:'none'}));
  await assert.rejects(account('add', {name:'Personal',directory:alt}), /sign-in/);
  assert.deepEqual((await call('accounts')).profiles.map(a => a.name), ['Studio']);
  await writeFile(join(work,'login.json'), JSON.stringify({loggedIn:false,authMethod:'none'}));
  const expired = await account('check', {id});
  assert.equal(expired.profiles[0].state, 'needs sign-in');
  await writeFile(join(alt,'login.json'), JSON.stringify({loggedIn:true, authMethod:'claude.ai',
    email:'owner@fixture.invalid', orgId:'private'}));
  const personal = await link(alt, 'Unfinished');
  await writeFile(join(alt,'login.json'), JSON.stringify({loggedIn:false,authMethod:'none'}));
  await account('check', {id:personal});
  await assert.rejects(account('rename', {id:personal, name:'studio'}), /already uses/);
  const updated = await account('rename', {id:personal, name:'Personal'});
  assert.deepEqual(updated.profiles.map(p => [p.name,p.state]), [['Personal','needs sign-in'],['Studio','needs sign-in']]);
  await account('login', {id:personal});
  let checked;
  for (let i=0; i<20; i++) {
    checked = (await account('check', {id:personal})).profiles.find(p => p.id === personal);
    if (checked.state === 'ready') break;
    await delay(40);
  }
  assert.equal(checked.state, 'ready');
  assert.equal(checked.name, 'Personal');
  await account('forget', {id:personal});
  assert.deepEqual((await call('accounts')).profiles.map(p => p.id), [id]);
  assert.equal(JSON.parse(await readFile(join(alt,'login.json'))).loggedIn, true);
});
test('account change, limit, interrupted launch and stopped process do not replay work on another payer', async (t) => {
  const { work, main, link, start, call, identity, log, account, store} = await fixture(t);
  const id = await link(work, 'Work Claude');
  const step = { harness: 'Work Claude', profileId: id };
  const original = await start(step);
  await identity(work, 'changed org');
  const [changed] = await call('followup', {
    agentId: original.id,
    message: 'keep going',
    waitMs: 3500,
  });
  assert.equal(changed.state, 'failed');
  assert.match(changed.error, /original sign-in/);
  assert.equal((await account('check', { id })).profiles[0].state, 'login changed');
  await identity(work, 'employer');
  await account('check', { id });
  for (const message of ['quota error', 'early exit', 'disconnect', 'wrong session']) {
    const row = await start(step, { message });
    assert.equal(row.state, ['early exit','disconnect'].includes(message) ? 'unknown' : 'failed', message);
    if (message === 'early exit')
      await assert.rejects(call('followup', { agentId: row.id, message: 'retry' }), /unknown/);
  }
  const holding = await start(step, { message: 'hold', waitMs: 60 });
  for (let i = 0; i < 30 && !(await log(work)).some((r) => r.message === 'hold'); i++)
    await delay(50);
  await call('stop', { agentId: holding.id });
  assert.equal((await call('status', { agentId: holding.id, waitMs: 3500 })).state, 'stopped');
  const turns = (await log(work)).filter((e) => e.sid);
  assert.equal(turns.length, 6);
  assert.deepEqual(await log(main), []);
});
test('a name for the current account follows the signed-in identity and never becomes a route', async t => {
  const {main, work, account, call, link, start, store} = await fixture(t, true);
  const login = (email, orgId) => writeFile(join(main, 'login.json'),
    JSON.stringify({email, orgId, authMethod:'claude.ai', loggedIn:true}));
  const shown = async () => (await call('accounts')).currentAccount;
  const read = () => call('quota-reading', {refresh:true});
  assert.deepEqual(await shown(), {name:''});
  await link(work, 'Work Claude');

  // Refusals leave the account unnamed.
  await assert.rejects(account('name-current', {name:'work claude'}), /An account already uses that name\./);
  for (const reserved of ['Claude', 'This Claude', 'Codex', 'opus'])
    await assert.rejects(account('name-current', {name:reserved}), /Choose a distinct account name/);
  assert.deepEqual(await shown(), {name:''});

  // The label is not a harness. Routing and the model list answer as they do for any unknown name.
  const routed = (harness) => start({harness}).then(
    row => [row.state, row.account, row.profileId || ''],
    error => error.message.replaceAll(harness, '<name>'));
  const models = (harness) => call('list-models', {harness}).then(JSON.stringify, error => error.message)
    .then(answer => answer.replaceAll(harness, '<name>'));
  const before = [await routed('Personal'), await models('Personal')];
  assert.deepEqual(before, [await routed('Nobody'), await models('Nobody')]);

  const saved = await account('name-current', {name:'  Personal '});
  assert.deepEqual(saved.currentAccount, {name:'Personal'});
  assert.deepEqual(saved.profiles.map(p => p.name), ['Work Claude']);
  assert.deepEqual(await shown(), {name:'Personal'});
  assert.deepEqual([await routed('Personal'), await models('Personal')], before);
  await assert.rejects(account('add', {name:'personal', directory:work}), /An account already uses that name\./);

  // A different login in the same profile folder is a different account.
  await login('second-owner@fixture.invalid', 'studio');
  assert.deepEqual(await shown(), {name:'Personal'}, 'reading the view does not ask the CLI');
  await read();
  assert.deepEqual(await shown(), {name:''});
  assert.deepEqual((await account('name-current', {name:'Studio'})).currentAccount, {name:'Studio'});

  await login('single-owner@fixture.invalid', 'personal');
  await read();
  assert.deepEqual(await shown(), {name:'Personal'});
  await login('second-owner@fixture.invalid', 'studio');
  await read();
  assert.deepEqual(await shown(), {name:'Studio'});

  // An empty name clears this account's label and leaves the other one.
  assert.deepEqual((await account('name-current', {name:' '})).currentAccount, {name:''});
  await read();
  assert.deepEqual(await shown(), {name:''});
  await login('single-owner@fixture.invalid', 'personal');
  await read();
  assert.deepEqual(await shown(), {name:'Personal'});

  // Signed out, there is no account to show a name for or to name.
  await writeFile(join(main, 'login.json'), JSON.stringify({loggedIn:false, authMethod:'none'}));
  await read();
  assert.deepEqual(await shown(), {name:''});
  await assert.rejects(account('name-current', {name:'Nobody home'}), /Sign in to Claude Code with a Claude subscription/);

  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  const stored = JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'claude_%'").all()
    .map(({name}) => [name, db.prepare('SELECT * FROM ' + name).all()]));
  db.close();
  assert.match(stored, /Personal/);
  assert.doesNotMatch(stored, /fixture\.invalid|single-owner|second-owner/);
});

test('an agent on a named Claude account reports its steps in the shared words, the lines each edit changed and the account name', async (t) => {
  const { work, call, link, start, store} = await fixture(t);
  await link(work, 'Work Claude');
  const agent = await start({ harness: 'Work Claude', workspace: 'project' }, { message: 'fixture:steps review' });
  assert.equal(agent.state, 'done', agent.error);
  // The answer the pane's activity screen is drawn from.
  const answer = await call('activity', { run: agent.run, agentId: agent.id, kind: 'all', includeStatus: true });
  assert.equal(answer.agent.account, 'Work Claude');
  const steps = answer.events.filter((event) => event.kind === 'tool-call');
  assert.deepEqual(steps.map(({ body, step }) => [body, step.action, step.added, step.removed, step.failed]), [
    ['Reading src/agents.ts', 'read', undefined, undefined, undefined],
    ['Editing src/agents.ts', 'edit', 2, 1, undefined],
    ['Writing notes/new.txt', 'write', 3, 0, undefined],
    ['Running npm test -- export', 'run', undefined, undefined, true],
    ['Using create issue from linear', 'tool', undefined, undefined, undefined],
    ['Reading .agents/skills/reviewer/SKILL.md', 'read', undefined, undefined, undefined],
  ]);
  // Claude Code reports no duration. Each step is timed from its call to its result.
  for (const event of steps) assert.ok(Number.isInteger(event.step.ms) && event.step.ms >= 0 && event.step.ms < 5000, JSON.stringify(event));
  assert.deepEqual(answer.summary, { steps: 6, actions: { read: 2, edit: 1, write: 1, run: 1, tool: 1 }, filesRead: 2, filesEdited: 2, added: 5, removed: 1 });
  assert.ok(!JSON.stringify(answer).includes('PRIVATE_TOOL'));
});

test('the session\'s own default profile is asked about without naming its folder', async () => {
  const { profileEnv } = await import('../plugins/rh/gateway/claude-accounts.mjs');
  const { homedir } = await import('node:os');
  const saved = process.env.CLAUDE_CONFIG_DIR;
  try {
    delete process.env.CLAUDE_CONFIG_DIR;
    // Naming the default folder makes Claude Code report the stored login as signed out.
    assert.equal('CLAUDE_CONFIG_DIR' in profileEnv(join(homedir(), '.claude')), false);
    assert.equal(profileEnv('/tmp/other-profile').CLAUDE_CONFIG_DIR, '/tmp/other-profile');
    process.env.CLAUDE_CONFIG_DIR = '/tmp/custom-main';
    assert.equal(profileEnv('/tmp/custom-main').CLAUDE_CONFIG_DIR, '/tmp/custom-main');
    assert.equal(profileEnv(join(homedir(), '.claude')).CLAUDE_CONFIG_DIR, join(homedir(), '.claude'));
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
  }
});

test('a symlinked default ~/.claude profile launches agents without setting CLAUDE_CONFIG_DIR', async (t) => {
  const { main, call, start, log } = await fixture(t, true, true);
  const target = join(dirname(main), 'claude-real');
  await rename(main, target);
  await symlink(target, main);
  // Real Claude Code looks up the default profile's keychain entry only when CLAUDE_CONFIG_DIR is unset.
  const binClaude = join(dirname(main), 'bin', 'claude');
  const original = await readFile(binClaude, 'utf8');
  await writeFile(
    binClaude,
    '#!/bin/sh\n' +
      'if [ -n "$CLAUDE_CONFIG_DIR" ]; then\n' +
      '  if [ "$1" = "auth" ] && [ "$2" = "status" ]; then\n' +
      '    printf \'{"loggedIn":false,"authMethod":"none"}\\n\'\n' +
      '    exit 0\n' +
      '  fi\n' +
      '  exit 1\n' +
      'fi\n' +
      original.replace(/^#!\/bin\/sh\n/, ''),
    { mode: 0o700 },
  );
  await writeFile(join(target, 'usage-test.json'), JSON.stringify({ seven_day: { utilization: 25 } }));
  const quota = await call('quota-reading', { refresh: true });
  assert.equal(quota.samples.find((s) => s.source === 'plan' && !s.profileId).status, 'ok');
  const agent = await start({ harness: 'Claude', workspace: 'project' });
  assert.equal(agent.state, 'done', agent.error);
  assert.equal((await log(target)).filter((entry) => entry.sid).length, 1);
});

test('missing Claude profile folders do not break linking or misreport Claude Code as uninstalled', async (t) => {
  const { main, work, account } = await fixture(t, true);
  const binClaude = join(dirname(main), 'bin', 'claude');
  const original = await readFile(binClaude, 'utf8');
  // Real Claude Code answers auth commands even when the target config folder does not exist yet.
  await writeFile(
    binClaude,
    '#!/bin/sh\n' +
      'target="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"\n' +
      'if [ ! -d "$target" ] && [ "$1" = "auth" ]; then\n' +
      '  if [ "$2" = "status" ]; then printf \'{"loggedIn":false,"authMethod":"none"}\\n\'; fi\n' +
      '  exit 0\n' +
      'fi\n' +
      original.replace(/^#!\/bin\/sh\n/, ''),
    { mode: 0o700 },
  );
  await rm(main, { recursive: true, force: true });
  // Linking an existing profile still works when the primary profile folder does not exist.
  const { added } = await account('add', { name: 'Work Claude', directory: work });
  assert.ok(added);
  // Checking the missing primary profile reports signed out, not "Install Claude Code".
  await assert.rejects(
    account('name-current', { name: 'Personal' }),
    /Sign in to Claude Code with a Claude subscription/,
  );
  // Checking or re-launching login for a saved profile whose folder was removed does not fail with ENOENT.
  await rm(work, { recursive: true, force: true });
  const checked = await account('check', { id: added });
  assert.equal(checked.profiles.find((p) => p.id === added).state, 'needs sign-in');
  const login = await account('login', { id: added });
  assert.match(login.message, /browser/);
});

test('Claude quota reads skip non-JSON warning lines and blank lines on stdout', async (t) => {
  const { main, call } = await fixture(t, true);
  const binClaude = join(dirname(main), 'bin', 'claude');
  const original = await readFile(binClaude, 'utf8');
  await writeFile(
    binClaude,
    '#!/bin/sh\n' +
      'if [ "$1" = "--print" ]; then\n' +
      '  printf \'Notice: banner line\\n   \\nnull\\n\'\n' +
      'fi\n' +
      original.replace(/^#!\/bin\/sh\n/, ''),
    { mode: 0o700 },
  );
  await writeFile(join(main, 'usage-test.json'), JSON.stringify({ seven_day: { utilization: 42 } }));
  const { samples, readings } = await call('quota-reading', { refresh: true });
  assert.equal(samples.find((s) => s.source === 'plan' && !s.profileId).status, 'ok');
  assert.deepEqual(readings.map((r) => [r.window, r.usedPercent]), [['weekly', 42]]);
});

test('unrecognized Claude rate-limit schemas report failed instead of holding a none status', async (t) => {
  const { main, call, log, store } = await fixture(t, true);
  for (const [index, bad] of [
    { subscription_type: 'max', error: 'rate limit unavailable' },
    { subscription_type: 'max', five_hour: { percent_used: 40 } },
  ].entries()) {
    await writeFile(join(main, 'usage-test.json'), JSON.stringify(bad));
    const { samples, readings } = await call('quota-reading', { refresh: true });
    assert.equal(samples.find((s) => s.source === 'plan' && !s.profileId).status, 'failed');
    assert.deepEqual(readings, []);
    assert.equal(await reports(log, main), index + 1, 'unrecognized replies are not retried');
  }
  const db = new DatabaseSync(join(store, 'activity.sqlite'));
  db.exec('PRAGMA busy_timeout=5000');
  try {
    assert.deepEqual(db.prepare('SELECT status FROM claude_plan_holds').all().map((row) => row.status), ['failed']);
  } finally {
    db.close();
  }
  // A manual refresh can bypass the failed hold once Claude returns valid figures.
  await writeFile(join(main, 'usage-test.json'), JSON.stringify(planFigures()));
  const recovered = await call('quota-reading', { refresh: true });
  assert.equal(recovered.samples.find((s) => s.source === 'plan' && !s.profileId).status, 'ok');
  assert.equal(recovered.readings.length, 2);
});
