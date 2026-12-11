import './support/container-only.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agyReadings, codexReadings, openCodeReadings, openCodeSample, quotaReadings, sampleCodex } from '../plugins/rh/gateway/quota-readings.mjs';
import { claudePlanReadings } from '../plugins/rh/gateway/claude-quota.mjs';

test('OpenCode readings and openCodeSample scope windows, budgets, and sign-in to the workspace', () => {
  const root = '/demo', now = 10000, resetsAt = 40000;
  const envelope = {location:{directory:root}, data:{
    workspace:{id:'org-fixture', name:'Design'}, go:{rolling:{percent:0, resetsAt:20000},
      weekly:{percent:42, resetsAt:30000}, monthly:{percent:100, resetsAt}},
    budgets:[
      {limit:140, spent:18.75, resetsAt, per:'set', coverage:'all', shared:true},
      {limit:0, spent:3, resetsAt, per:'model', models:[{name:'Tiny', spent:3}, {name:'Unreported'}]},
      {limit:10, resetsAt, per:'model', models:[{modelID:'zai/glm-5.3', name:'GLM 5.3', spent:4}]},
      {limit:50, spent:30, resetsAt, per:'set', coverage:'models', models:[{name:'Tiny'}, {modelID:'relay/small'}]},
    ],
  }};
  const rows = openCodeReadings(envelope, root, now);
  assert.deepEqual(rows.map(r => [r.allowance, r.period, r.model, r.scope, r.usedPercent ?? r.balance, r.currency]), [
    ['Design · Go', '5 hours', undefined, undefined, 0, undefined],
    ['Design · Go', '7 days', undefined, undefined, 42, undefined],
    ['Design · Go', 'Monthly', undefined, undefined, 100, undefined],
    ['Design · Shared budget', 'Monthly', undefined, undefined, 121.25, 'USD'],
    ['Design · Budget · Tiny', 'Monthly', {name:'Tiny'}, undefined, 0, 'USD'],
    ['Design · Budget · GLM 5.3', 'Monthly', {id:'zai/glm-5.3', name:'GLM 5.3'}, undefined, 6, 'USD'],
    ['Design · Budget · Tiny, relay/small', 'Monthly', undefined, 'Tiny, relay/small', 20, 'USD'],
  ]);
  assert.deepEqual(openCodeReadings(envelope, '/another-project', now), []);
  assert.deepEqual(openCodeReadings(envelope, root, 41000), []);
  assert.deepEqual(openCodeSample({location:{directory:root}, data:null}, root, now), {rows:[], signedOut:true});
  assert.deepEqual(openCodeSample({location:{directory:root}, data:{workspace:{id:'w1'}}}, root, now), {rows:[], signedOut:false});
  assert.equal(openCodeSample({location:{directory:'/elsewhere'}, data:null}, root, now).signedOut, false);
});

test('Codex readings deduplicate mirrored buckets, name window scopes, and report limit resets', () => {
  const now = 1700000000000;
  const primary = {windowDurationMins:300, usedPercent:0, resetsAt:1800000000};
  const limit = {limitId:'codex', primary, secondary:{...primary, usedPercent:70, resetsAt:1}};
  assert.deepEqual(codexReadings({rateLimits:limit, rateLimitsByLimitId:{codex:limit}}, now), [{
    harness:'Codex', allowance:'Codex account', period:'5 hours', window:'session',
    windowMinutes:300, usedPercent:0, observedAt:now, resetAt:1800000000000,
  }]);
  const scoped = codexReadings({rateLimitsByLimitId:{
    codex:{primary:{windowDurationMins:300, usedPercent:12, resetsAt:1800000000}, secondary:{windowDurationMins:10080, usedPercent:34}},
    codex_other:{limitName:'Spark', primary:{windowDurationMins:1440, usedPercent:56}, secondary:{windowDurationMins:43200, usedPercent:78}},
  }}, now);
  assert.deepEqual(scoped.map(r => [r.window, r.windowMinutes, r.scope, r.usedPercent, r.allowance, r.period]), [
    ['session', 300, undefined, 12, 'Codex account', '5 hours'],
    ['weekly', 10080, undefined, 34, 'Codex account', '7 days'],
    ['other', 1440, 'Spark', 56, 'Spark', '1 day'],
    ['monthly', 43200, 'Spark', 78, 'Spark', '30 days'],
  ]);
  const credits = {credits:{balance:'25.875', hasCredits:true, unlimited:false}};
  assert.deepEqual(codexReadings({rateLimits:credits, rateLimitResetCredits:{availableCount:2, credits:[{}, {}]}}, 123),
    [{harness:'Codex', allowance:'Codex account', window:'resets', limitResets:2, observedAt:123}]);
  for (const availableCount of [0, -1, 1.5, '1', null, undefined])
    assert.deepEqual(codexReadings({rateLimits:credits, rateLimitResetCredits:{availableCount}}, 123), []);
});

test('agy readings deduplicate windows, carry model and used/remaining percentages, and omit epoch resets', () => {
  const data = {command:{data:{groups:[{name:'Claude and GPT models', buckets:[
    {window:'weekly', remaining_fraction:.72, reset_time:'2027-01-01T00:00:00Z'},
    {window:'5h', remaining_fraction:1, reset_time:'1970-01-01T00:00:00Z'},
    {window:'weekly', remaining_fraction:-1},
    {window:'daily', remaining_fraction:.3333},
  ]}]}}};
  const readings = agyReadings(data, 1700000000000);
  assert.deepEqual(readings.map(r => [r.window, r.windowMinutes, r.usedPercent, r.remainingPercent, r.period, 'resetAt' in r]), [
    ['weekly', 10080, 28, 72, '7 days', true],
    ['session', 300, 0, 100, '5 hours', false],
    ['other', undefined, 66.67, 33.33, 'daily', false],
  ]);
  for (const reading of readings) assert.deepEqual(reading.model, {name:'Claude and GPT models'});
});

test('sampleCodex reports ok/none/failed/last-known and reuses a recent window only for the same verified account', async () => {
  const account = (user, workspace) => ({account:{type:'chatgpt'}, userId:user, workspaceRouting:{chatgptAccountId:workspace}});
  const a=account('one','work'), b=account('one','other');
  function connection(before, after, limits) {
    let calls = 0;
    return { async request(method) {
      if (method === 'account/read') return calls++ ? after : before;
      if (!limits) throw Error('No quota response');
      return limits;
    }};
  }
  const okLimits = {rateLimits:{primary:{windowDurationMins:300,usedPercent:31}}};
  const sample = await sampleCodex(connection(a,a,okLimits),null,'chat');
  assert.equal(sample.status, 'ok');
  assert.equal((await sampleCodex(connection(a,a,{rateLimits:{}}), null, 'chat')).status, 'none');
  assert.equal((await sampleCodex(connection(a,a,null), null, 'chat')).status, 'failed');
  const fallback = await sampleCodex(connection(a,a,null),sample,'chat');
  assert.equal(fallback.status, 'last-known');
  assert.deepEqual(fallback.rows,[{...sample.rows[0],lastKnown:true}]);
  const expired = {...sample,rows:[{...sample.rows[0],resetAt:Date.now()-1}]};
  for (const [before,after,previous,session] of [
    [a,b,sample,'chat'],[b,b,sample,'chat'],[null,null,sample,'chat'],[a,a,sample,''],[a,a,expired,'chat'],
  ]) assert.deepEqual((await sampleCodex(connection(before,after,null),previous,session)).rows,[]);
  assert.deepEqual((await sampleCodex(connection(a,b,okLimits),sample,'chat')).rows,[]);
});

test('Harnesses matches primary and named accounts separately, marks a reading that was not refreshed and shows an available limit reset', async () => {
  const {allowanceRows} = await import('../plugins/rh/hooks/harness-view.js');
  const now=Date.now(), time=now-1800000;
  const readings=[
    {harness:'Claude Code',allowance:'Current Claude subscription',period:'5 hours',window:'session',windowMinutes:300,usedPercent:73,observedAt:now-5*60000},
    {harness:'Claude Code',profileId:'team',allowance:'Team',window:'monthly',balance:12.35,currency:'USD',observedAt:time,lastKnown:true},
    {harness:'Claude Code',profileId:'team',allowance:'Team',window:'weekly',windowMinutes:10080,model:{name:'Fable'},usedPercent:85,resetAt:now+7200000,observedAt:time,lastKnown:true},
    {harness:'Codex',allowance:'Codex account',window:'resets',limitResets:1,observedAt:time},
    {harness:'Codex',allowance:'Old',period:'5 hours',window:'session',windowMinutes:300,usedPercent:20,resetAt:now-1},
  ];
  const primary=allowanceRows({name:'Claude'},readings,now);
  assert.deepEqual(primary,[{used:73,reset:'',depth:0,label:'Session'}]);
  const named=allowanceRows({name:'Team',profileId:'team'},readings,now);
  // The model window has no all-models week above it, so the week is a plain line and the model sits under it.
  assert.deepEqual(named.map(r=>[r.depth,r.label,r.amount ?? r.used,r.stale,r.reset]),[
    [0,'Week',undefined,undefined,undefined],
    [1,'· Fable',85,true,'2h 00m'],
    [0,'Budget','USD 12.35 left',true,''],
  ]);
  assert.equal(named[0].header,true);
  assert.deepEqual(allowanceRows({name:'Alternate',profileId:'other'},readings,now),[]);
  assert.deepEqual(allowanceRows({name:'Codex'},readings,now).map(r=>[r.label,r.amount]),[['Resets','1 available']]);
});

test('Claude plan readings name the window, the model and a surface scope in both payload forms', () => {
  const now = 1700000000000, resets_at = '2027-01-01T00:00:00Z', resetAt = 1798761600000;
  const limits = claudePlanReadings({limits:[
    {kind:'session', percent:20, resets_at}, {kind:'weekly_all', percent:30},
    {kind:'weekly_scoped', percent:40, scope:{model:{display_name:'Sonnet'}}},
    {kind:'weekly_scoped', percent:50, scope:{surface:{display_name:'OAuth apps'}}},
    {kind:'daily_all', group:'Daily', percent:60},
  ]}, now);
  assert.deepEqual(limits, [
    {period:'Session', window:'session', windowMinutes:300, usedPercent:20, observedAt:now, resetAt},
    {period:'Weekly', window:'weekly', windowMinutes:10080, usedPercent:30, observedAt:now},
    {period:'Weekly · Sonnet', window:'weekly', windowMinutes:10080, model:{name:'Sonnet'}, usedPercent:40, observedAt:now},
    {period:'Weekly · OAuth apps', window:'weekly', windowMinutes:10080, scope:'OAuth apps', usedPercent:50, observedAt:now},
    {period:'Daily', window:'other', usedPercent:60, observedAt:now},
  ]);
  const windows = claudePlanReadings({
    five_hour:{utilization:11}, seven_day:{utilization:22, resets_at},
    model_scoped:[{display_name:'Fable', utilization:33}], seven_day_opus:{utilization:44},
    seven_day_sonnet:{utilization:55}, seven_day_oauth_apps:{utilization:66},
    extra_usage:{is_enabled:true, monthly_limit:2000, used_credits:500, currency:'usd'},
  }, now);
  assert.deepEqual(windows, [
    {period:'5 hours', window:'session', windowMinutes:300, usedPercent:11, observedAt:now},
    {period:'Weekly', window:'weekly', windowMinutes:10080, usedPercent:22, observedAt:now, resetAt},
    {period:'Weekly · Fable', window:'weekly', windowMinutes:10080, model:{name:'Fable'}, usedPercent:33, observedAt:now},
    {period:'Weekly · Opus', window:'weekly', windowMinutes:10080, model:{id:'opus', name:'Opus'}, usedPercent:44, observedAt:now},
    {period:'Weekly · Sonnet', window:'weekly', windowMinutes:10080, model:{id:'sonnet', name:'Sonnet'}, usedPercent:55, observedAt:now},
    {period:'Weekly · OAuth apps', window:'weekly', windowMinutes:10080, scope:'OAuth apps', usedPercent:66, observedAt:now},
    {period:'Monthly usage credits', window:'monthly', currency:'USD', balance:15, observedAt:now},
  ]);
});

test('agy error or unrecognized JSON replies return null rather than an empty window list', () => {
  for (const payload of [
    null,
    {},
    { error: 'Not signed in' },
    { status: 'ERROR', error: 'Not signed in' },
    { status: 'ERROR', command: { data: { groups: [] } } },
    { status: 'SUCCESS', command: { data: {} } },
  ]) {
    assert.equal(agyReadings(payload, 1700000000000), null, JSON.stringify(payload));
  }
  assert.deepEqual(agyReadings({ status: 'SUCCESS', command: { data: { groups: [] } } }, 1700000000000), []);
});

test('quotaReadings reports an agy JSON error reply as signed out for auth errors and failed for other errors', async (t) => {
  const bin = await mkdtemp(join(tmpdir(), 'rh-mod-agy-quota-'));
  const savedPath = process.env.PATH;
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE quota_samples(root TEXT NOT NULL,session TEXT NOT NULL,sampled INTEGER NOT NULL,readings TEXT NOT NULL,PRIMARY KEY(root,session))');
  t.after(async () => {
    process.env.PATH = savedPath;
    db.close();
    await rm(bin, { recursive: true, force: true });
  });
  await writeFile(
    join(bin, 'agy'),
    '#!/bin/sh\nprintf \'{"status":"ERROR","error":"Not signed in"}\\n\'\n',
    { mode: 0o700 },
  );
  process.env.PATH = bin;
  const signedOut = await quotaReadings(db, '/demo', 'chat', true);
  assert.deepEqual(signedOut.readings, []);
  assert.deepEqual(signedOut.samples, [{
    harness: 'agy', source: 'usage-command', status: 'signed out',
    error: 'Antigravity is signed out; sign in with agy acp --login and try again.',
  }]);
  await writeFile(
    join(bin, 'agy'),
    '#!/bin/sh\nprintf \'{"status":"ERROR","error":"503 Service Unavailable"}\\n\'\n',
    { mode: 0o700 },
  );
  const failed = await quotaReadings(db, '/demo', 'chat', true);
  assert.deepEqual(failed.readings, []);
  assert.deepEqual(failed.samples, [{ harness: 'agy', source: 'usage-command', status: 'failed' }]);
});

test('usageSummary includes the window name for nested model allowances without a double dot', async () => {
  const { usageSummary } = await import('../plugins/rh/hooks/usage-text.js');
  const stats = {
    turns: 1, reported: 1, input: 100, cached: 0, output: 50,
    ledger: {
      harnesses: [
        { harness: 'agy', models: [{ model: 'gemini-4-neon', turns: 1, reported: 1, input: 100, cached: 0, output: 50 }] },
      ],
    },
  };
  const readings = [
    { harness: 'agy', window: 'session', windowMinutes: 300, model: { name: 'Gemini 4 Neon' }, usedPercent: 10 },
    { harness: 'agy', window: 'weekly', windowMinutes: 10080, model: { name: 'Gemini 4 Neon' }, usedPercent: 37 },
  ];
  const text = usageSummary(stats, {}, 'chat', { readings });
  assert.equal(text.includes('· ·'), false, text);
  assert.match(text, /Antigravity · Session \(Gemini 4 Neon\) 10% used · Week \(Gemini 4 Neon\) 37% used/);
});
