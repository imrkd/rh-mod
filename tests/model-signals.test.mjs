import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { modelAllowance, modelDescription } from '../plugins/rh/hooks/model-signals.js';
import { modelAgentTypes } from '../plugins/rh/hooks/agent-types.js';
import { catalogueName, cataloguePrice, modelPrice, priceCatalog, schedulePriceRefresh } from '../plugins/rh/gateway/model-prices.mjs';
import { refreshPrices } from '../plugins/rh/gateway/refresh-model-prices.mjs';
import { openCodeModelMetadata } from '../plugins/rh/gateway/model-list.mjs';
import { modelIdentity, agentModelDisplayName } from '../plugins/rh/models.js';
import { modelScores, scoreCatalog, scheduleScoreRefresh } from '../plugins/rh/gateway/model-scores.mjs';
import { refreshScores } from '../plugins/rh/gateway/refresh-model-scores.mjs';
import { gatewayProject } from './support/gateway-project.mjs';

const sol = {harness:'Codex', model:'gpt-6.2-sol'};
const weekly = (usedPercent, extra = {}) => ({harness:'Codex', window:'weekly', usedPercent, ...extra});

test('modelAllowance picks the highest percent used and omits expired or non-percentage windows', () => {
  assert.equal(modelAllowance(sol, [weekly(37), {harness:'Codex', window:'session', usedPercent:20}], 1000), 'Week 37% used');
  assert.equal(modelAllowance(sol, [weekly(81)], 1000), 'Week 81% used');
  assert.equal(modelAllowance(sol, [
    weekly(38, {windowMinutes:10080, resetAt:1000 + 10080 * 60000}),
    {harness:'Codex', window:'session', usedPercent:50, windowMinutes:300, resetAt:1000 + 60 * 60000},
  ], 1000), 'Session 50% used');
  assert.equal(modelAllowance(sol, [weekly(100, {resetAt:999})], 1000), undefined);
  assert.equal(modelAllowance(sol, [{harness:'Codex', window:'resets', limitResets:1}], 1000), undefined);
});

test('only the right account, model, provider and scope can restrict a model', () => {
  const rows = [
    {harness:'Claude Code', profileId:'a', window:'weekly', usedPercent:30},
    {harness:'Claude Code', profileId:'a', window:'weekly', model:{name:'Sonnet'}, usedPercent:80},
    {harness:'Claude Code', profileId:'b', window:'weekly', usedPercent:99},
    {harness:'Claude Code', profileId:'a', window:'weekly', scope:'OAuth apps', usedPercent:99},
  ];
  assert.equal(modelAllowance({harness:'Work', profileId:'a', model:'claude-sonnet-5-5'}, rows), 'Week 80% used');
  assert.equal(modelAllowance({harness:'Work', profileId:'a', model:'claude-opus-5-5'}, rows), 'Week 30% used');
  assert.equal(modelAllowance({harness:'Work', profileId:'b', model:'opus'}, rows), 'Week 99% used');
  const go = [{harness:'OpenCode', allowance:'Acme · Go', window:'weekly', usedPercent:60}];
  assert.equal(modelAllowance({harness:'OpenCode', model:'opencode-go/glm-5.3'}, go), 'Week 60% used');
  assert.equal(modelAllowance({harness:'OpenCode', model:'zai/glm-5.3'}, go), undefined);
  assert.equal(modelAllowance({harness:'agy', model:'gemini-4-neon'}, [
    {harness:'agy', model:{name:'Gemini 4 Neon'}, window:'session', remainingPercent:32}], 1000), 'Session 68% used');
});

test('model identity separates known variants and leaves unknown identifiers alone', () => {
  const examples = [
    ['gpt-6.2-sol', 'gpt-6.2-sol', 'GPT-6.2-Sol'],
    ['gpt-6.2-astra', 'gpt-6.2-astra', 'Astra 6.2'],
    ['gpt-6.1-terra', 'gpt-6.1-terra', 'Terra 6.1'],
    ['gpt-6-luna', 'gpt-6-luna', 'Luna 6'],
    ['gpt-5.6-luna', 'gpt-5.6-luna', 'Luna 5.6'],
    ['gemini-4-neon', 'gemini-4-neon', 'Gemini 4 Neon'],
    ['gemini-4-carbon', 'gemini-4-carbon', 'Gemini 4 Carbon'],
    ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
    ['glm-5.3', 'glm-5.3', 'GLM 5.3'],
    ['glm-5.4', 'glm-5.4', 'GLM 5.4'],
    ['claude-fable-5-2', 'claude-fable-5-2', 'Claude Fable 5.2'],
    ['claude-opus-5-5', 'claude-opus-5-5', 'Claude Opus 5.5'],
    ['claude-sonnet-5-5', 'claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ['claude-haiku-5-5', 'claude-haiku-5-5', 'Claude Haiku 5.5'],
    ['kimi-k3', 'kimi-k3', 'Kimi K3'],
    ['deepseek-v4-pro', 'deepseek-v4-pro', 'DeepSeek V4 Pro'],
    ['qwen4-max', 'qwen4-max', 'Qwen4 Max'],
    ['minimax-m4', 'minimax-m4', 'MiniMax M4'],
    ['grok-4.7', 'grok-4.7', 'Grok 4.7'],
    ['gemini-3.1-pro', 'gemini-3.1-pro', 'Gemini 3.1 Pro'],
    ['test', 'test', 'test'], ['sonnet', 'sonnet', 'sonnet'], ['opus', 'opus', 'opus'],
    ['fable', 'fable', 'fable'],
    ['vendor/shared.v2', 'vendor/shared.v2', 'vendor/shared.v2'],
    ['vendor-shared.v2', 'vendor-shared.v2', 'vendor-shared.v2'],
    ['opencode/big-pickle', 'opencode/big-pickle', 'opencode/big-pickle'],
    ['rhfixture/review', 'rhfixture/review', 'rhfixture/review'],
    ['relay/Custom-v2', 'relay/Custom-v2', 'relay/Custom-v2'],
    ['relay/gpt-7-ember', 'gpt-7-ember', 'Ember 7'],
    ['zai/glm-5', 'glm-5', 'GLM 5'],
    ['opencode-go/kimi-k3', 'kimi-k3', 'Kimi K3'],
  ];
  for (const [id, model, display] of examples) {
    assert.equal(modelIdentity(id).model, model, id);
    assert.equal(agentModelDisplayName(id), display, id);
  }
  for (const provider of ['opencode-go', 'zai', 'relay']) {
    assert.deepEqual(modelIdentity(provider + '/glm-5.3'), {model:'glm-5.3', author:'zai', provider});
    assert.equal(agentModelDisplayName(provider + '/glm-5.3'), 'GLM 5.3');
  }
  assert.deepEqual(modelIdentity('claude-fable-5-2[1m]'),
    {model:'claude-fable-5-2',author:'anthropic',contextWindow:1000000});
  for (const family of ['opus', 'sonnet']) for (const effort of ['high', 'medium', 'low'])
    assert.deepEqual(modelIdentity(`claude-${family}-5-5-${effort}`),
      {model:`claude-${family}-5-5`,author:'anthropic',effort});
  assert.deepEqual(modelIdentity('anthropic/claude-opus-5.5'),
    {model:'claude-opus-5-5',author:'anthropic',provider:'anthropic'});
  for (const effort of ['low', 'medium', 'high', 'xhigh'])
    assert.deepEqual(modelIdentity('gemini-4-neon-' + effort), {model:'gemini-4-neon',author:'google',effort});
  assert.deepEqual(modelIdentity('gemini-4-high'), {model:'gemini-4-high',author:'google'});
  assert.deepEqual(modelIdentity('Gemini 4 Neon (High)'), {model:'gemini-4-neon',author:'google',effort:'high'});
  assert.deepEqual(modelIdentity('Neon'), {model:'gemini-4-neon',author:'google'});
  assert.deepEqual(modelIdentity('mystery/strange-high'), {model:'mystery/strange-high'});
  assert.deepEqual(modelIdentity('gpt-6.2-sol[1m]'), {model:'gpt-6.2-sol[1m]'});
  assert.equal(agentModelDisplayName('gpt-6.2-sol[1m]'), 'gpt-6.2-sol[1m]');
});

test('catalogue lookup uses canonical identity, native price wins and unknown is omitted', () => {
  const db = new DatabaseSync(':memory:'), catalog = priceCatalog(db);
  assert.deepEqual(cataloguePrice(sol, catalog), {input:2, output:10});
  assert.deepEqual(cataloguePrice({harness:'agy',model:'gemini-4-neon'}, catalog), {input:3, output:15});
  assert.deepEqual(cataloguePrice({harness:'OpenCode',model:'minimax/minimax-m4'}, catalog), {input:0.8, output:3.1});
  assert.deepEqual(modelPrice({harness:'OpenCode',model:'zai/glm-5.3',price:{input:7,output:8}}, catalog), {input:7,output:8});
  assert.deepEqual(cataloguePrice({harness:'OpenCode',model:'unlisted-relay/glm-5.3'}, catalog), {input:1.4,output:4.4});
  assert.deepEqual(cataloguePrice({harness:'Claude',model:'claude-fable-5-2[1m]'}, catalog), {input:8,output:40});
  for (const effort of ['high', 'medium', 'low']) {
    assert.deepEqual(cataloguePrice({harness:'agy',model:'claude-opus-5-5-' + effort}, catalog), {input:4,output:20});
    assert.deepEqual(cataloguePrice({harness:'agy',model:'claude-sonnet-5-5-' + effort}, catalog), {input:2,output:10});
  }
  assert.equal(cataloguePrice({harness:'agy',model:'claude-opus-99-99-high'}, catalog), undefined);
  const variantOnly = {snapshot:{anthropic:{models:{'claude-opus-99-99-high':{cost:{input:1,output:2}}}}}};
  assert.equal(cataloguePrice({harness:'agy',model:'claude-opus-99-99-high'}, variantOnly), undefined);
  assert.equal(modelPrice({harness:'Codex',model:'unknown',price:{input:-1,output:2}}, catalog), undefined);
  assert.deepEqual(modelPrice({harness:'OpenCode',model:'zai/glm-5.3',price:{input:0,output:0}}, catalog), {input:0,output:0});
  db.close();
});

test('providers of a model share the catalogue price, name and benchmark figures', () => {
  const db = new DatabaseSync(':memory:'), prices = priceCatalog(db), scores = scoreCatalog(db);
  const rows = ['opencode-go/glm-5.3', 'zai/glm-5.3', 'glm-5.3'].map(model => ({harness:'OpenCode',model}));
  assert.deepEqual(rows.map(row => agentModelDisplayName(row.model)), ['GLM 5.3', 'GLM 5.3', 'GLM 5.3']);
  assert.deepEqual(rows.map(row => cataloguePrice(row, prices)), Array(3).fill({input:1.4,output:4.4}));
  assert.deepEqual(rows.map(row => modelScores(row, scores)), Array(3).fill({
    score:{value:38,source:'Artificial Analysis Engineering Index',date:'2026-12-06'},
    intelligence:{value:32,source:'Artificial Analysis Intelligence Index',date:'2026-12-06'},
    arena_web:{value:54.2,source:'Design Arena',date:'2026-12-06'},
  }));
  assert.deepEqual(modelPrice({...rows[0],price:{input:7,output:8}}, prices), {input:7,output:8});
  assert.deepEqual(modelScores({model:'unknown/glm-unknown'}, scores), {});
  db.close();
});

test('score refresh stores only the three requested figures and keeps good data on failure', async () => {
  const db = new DatabaseSync(':memory:');
  let starts = 0;
  const start = () => { starts++; return {on(){}, unref(){}}; };
  scheduleScoreRefresh(db, '/unused', 100000000, start);
  scheduleScoreRefresh(db, '/unused', 100000001, start);
  assert.equal(starts, 1);
  const calls = [];
  const data = {data:[{id:'z-ai/glm-5.3',benchmarks:{
    artificial_analysis:{engineering_index:45.6,intelligence_index:51.25,legal_index:99}, design_arena:[
      {arena:'agents',category:'webapps',win_rate:70.3}, {arena:'agents',category:'fullstack',win_rate:50},
      {arena:'models',category:'webapps',win_rate:99}, null,
    ]}}, {id:'zai/glm-5.3',benchmarks:{artificial_analysis:{intelligence_index:53}}},
    {id:'google/gemini-4-carbon',benchmarks:{design_arena:[{arena:'agents',category:'webapps',win_rate:40}]}},
    {id:'example/unknown:free',benchmarks:{artificial_analysis:{engineering_index:112.6,intelligence_index:-1.3},
      design_arena:[{arena:'agents',category:'webapps',win_rate:80}]}},
    {id:'example/intelligence-only',benchmarks:{artificial_analysis:{engineering_index:null,intelligence_index:20}}},
  ]};
  const fetcher = async (url, options) => {
    calls.push([url, Object.keys(options).sort(), options.redirect]);
    return new Response(JSON.stringify(data));
  };
  assert.equal(await refreshScores(db, fetcher, () => new Date('2026-12-07T10:00:00Z')), true);
  assert.deepEqual(calls, [['https://openrouter.ai/api/v1/models', ['redirect','signal'], 'error']]);
  const stored = JSON.parse(db.prepare('SELECT data FROM model_score_catalog WHERE id=1').get().data);
  assert.deepEqual(stored, {date:'2026-12-07',models:{
    'z-ai/glm-5.3':{engineering:45.6,intelligence:51.25,webapps:70.3},
    'zai/glm-5.3':{intelligence:53}, 'google/gemini-4-carbon':{webapps:40},
    'example/unknown:free':{engineering:112.6,intelligence:-1.3,webapps:80},
    'example/intelligence-only':{intelligence:20},
  }});
  assert.deepEqual(modelScores({model:'opencode-go/glm-5.3'}, scoreCatalog(db)), {
    score:{value:45.6,source:'Artificial Analysis Engineering Index',date:'2026-12-07'},
    intelligence:{value:51.25,source:'Artificial Analysis Intelligence Index',date:'2026-12-07'},
    arena_web:{value:70.3,source:'Design Arena',date:'2026-12-07'},
  });
  assert.deepEqual(modelScores({model:'gemini-4-carbon'}, scoreCatalog(db)), {
    score:{value:65,source:'Artificial Analysis Engineering Index',date:'2026-12-06'},
    intelligence:{value:60,source:'Artificial Analysis Intelligence Index',date:'2026-12-06'},
    arena_web:{value:40,source:'Design Arena',date:'2026-12-07'},
  });
  assert.deepEqual(modelScores({model:'example/unknown:free'}, scoreCatalog(db)), {
    score:{value:112.6,source:'Artificial Analysis Engineering Index',date:'2026-12-07'},
    intelligence:{value:-1.3,source:'Artificial Analysis Intelligence Index',date:'2026-12-07'},
    arena_web:{value:80,source:'Design Arena',date:'2026-12-07'},
  });
  assert.deepEqual(modelScores({model:'example/intelligence-only'}, scoreCatalog(db)), {
    intelligence:{value:20,source:'Artificial Analysis Intelligence Index',date:'2026-12-07'},
  });
  assert.deepEqual(modelScores({model:'example/unknown'}, scoreCatalog(db)), {});
  assert.equal(await refreshScores(db, async () => {throw Error('offline');}), false);
  assert.equal(modelScores({model:'zai/glm-5.3'}, scoreCatalog(db)).score.value, 45.6);
  scheduleScoreRefresh(db, '/unused', 100000000 + 86400000, start);
  assert.equal(starts, 2);
  db.close();
});

test('OpenCode metadata only supplies an explicit nonzero default cost for its exact provider', () => {
  const priced = openCodeModelMetadata({data:[
    {providerID:'zai',id:'glm-5.3',modelID:'different-upstream-id',cost:[{input:1,output:4}, {tier:{type:'context'},input:3,output:9}]},
    {providerID:'other',id:'glm-5.3',modelID:'glm-5.3',cost:[{input:0,output:0}]},
    {providerID:'bad',id:'broken',modelID:'broken',cost:[{input:4}]},
  ]});
  assert.deepEqual([...priced], [['zai/glm-5.3', {price:{input:1,output:4}}]]);
  const meta = openCodeModelMetadata({data:[
    {providerID:'opencode-go',id:'glm-5.4',variants:[{id:'low'},{id:'high'},{id:'max'},{id:'ignored-level'}]},
    {providerID:'opencode-go',id:'step-5',variants:[]},
  ]});
  assert.deepEqual(meta.get('opencode-go/glm-5.4')?.efforts, ['low', 'high', 'max']);
  assert.deepEqual(meta.get('opencode-go/step-5')?.efforts, []);
});

test('OpenCode model listing carries reported variants on both list-models and agent-models via the fixture binary', async t => {
  const project = await gatewayProject(t);
  const env = {
    RH_MOD_TEST_OPENCODE_MODELS: 'opencode-go/glm-5.4\nopencode-go/step-5',
    RH_MOD_TEST_OPENCODE_API_MODELS: JSON.stringify({data:[
      {providerID:'opencode-go', id:'glm-5.4', variants:[{id:'low'}, {id:'high'}, {id:'max'}]},
      {providerID:'opencode-go', id:'step-5', variants:[]},
    ]}),
  };
  const listed = await project.call('list-models', {harness:'OpenCode'}, env);
  const byId = new Map(listed.models.map(row => [row.model, row]));
  assert.deepEqual(byId.get('opencode-go/glm-5.4')?.efforts, ['low', 'high', 'max']);
  assert.deepEqual(byId.get('opencode-go/step-5')?.efforts, []);
  const registered = await project.call('agent-models', {}, env);
  const regById = new Map(registered.models.filter(row => row.harness === 'OpenCode').map(row => [row.model, row]));
  assert.deepEqual(regById.get('opencode-go/glm-5.4')?.efforts, ['low', 'high', 'max']);
  assert.deepEqual(regById.get('opencode-go/step-5')?.efforts, []);
});

test('the model list uses catalogue display names only where the catalogue actually supplies them', async t => {
  const project = await gatewayProject(t);
  await project.call('agent-models', {knownOnly:true});
  const data = {opencode:{models:{'big-pickle':{name:'Fixture Pickle',cost:{input:0,output:0}}}},
    'opencode-go':{models:{hy3:{name:'Fixture HY3',cost:{input:0.14,output:0.58}},
      'mimo-v2.6-pro':{name:'Fixture MiMo',cost:{input:0.435,output:0.87}}}}};
  project.database().prepare('UPDATE model_price_catalog SET data=? WHERE id=1').run(JSON.stringify(data));
  await project.write('opencode.json', JSON.stringify({provider:{opencode:{models:{'big-pickle':{name:'big-pickle'}}}}}));
  const ids = ['opencode/big-pickle', 'opencode-go/hy3', 'opencode-go/hy4', 'opencode-go/longcat-2.5',
    'opencode-go/mimo-v2.6-pro', 'opencode-go/step-5', 'opencode-go/beam-contributor', 'opencode-go/qwen3.7-plus'];
  const listing = await project.call('list-models', {harness:'OpenCode'}, {RH_MOD_TEST_OPENCODE_MODELS:ids.join('\n')});
  const rows = new Map(listing.models.map(row => [row.model, row]));
  assert.equal(rows.get('opencode/big-pickle').name, 'Fixture Pickle');
  assert.equal(rows.get('opencode-go/hy3').name, 'Fixture HY3');
  assert.equal(rows.get('opencode-go/mimo-v2.6-pro').name, 'Fixture MiMo');
  for (const id of ['opencode-go/hy4', 'opencode-go/longcat-2.5', 'opencode-go/step-5', 'opencode-go/beam-contributor'])
    assert.equal(rows.get(id).name, undefined, id);
  assert.equal(rows.get('opencode-go/qwen3.7-plus').name, 'qwen3.7-plus');
  const registration = modelAgentTypes(listing.models);
  assert.deepEqual(registration, []);
  assert.match(modelDescription(rows.get('opencode/big-pickle'), rows.get('opencode/big-pickle').model, '', listing.models), /^Fixture Pickle through OpenCode/);
  assert.match(modelDescription(rows.get('opencode-go/mimo-v2.6-pro'), rows.get('opencode-go/mimo-v2.6-pro').model, '', listing.models), /^Fixture MiMo through OpenCode/);
});

test('catalogue refresh preserves good data on failure and reserves one attempt a day', async () => {
  const db = new DatabaseSync(':memory:');
  let starts = 0;
  const start = () => { starts++; return {on(){}, unref(){}}; };
  schedulePriceRefresh(db, '/unused', 100000000, start);
  schedulePriceRefresh(db, '/unused', 100000001, start);
  assert.equal(starts, 1);
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push([url, Object.keys(options).sort(), options.redirect]);
    return new Response(JSON.stringify({openai:{models:{'gpt-6.2-sol':{cost:{input:3,output:11}}}}}));
  };
  assert.equal(await refreshPrices(db, fetcher), true);
  assert.deepEqual(modelPrice(sol, priceCatalog(db)), {input:3,output:11});
  assert.deepEqual(calls, [['https://models.dev/api.json', ['redirect','signal'], 'error']]);
  assert.equal(await refreshPrices(db, async () => {throw Error('offline');}), false);
  assert.deepEqual(modelPrice(sol, priceCatalog(db)), {input:3,output:11});
  schedulePriceRefresh(db, '/unused', 100000000 + 86400000, start);
  assert.equal(starts, 2);
  db.close();
});

test('catalogue refresh keeps supplied names without inventing missing ones', async () => {
  const db = new DatabaseSync(':memory:');
  schedulePriceRefresh(db, '/unused', 100000000, () => ({on(){}, unref(){}}));
  const raw = {opencode:{models:{
    'big-pickle':{name:'Example Pickle',cost:{input:0,output:0}},
    'unnamed':{cost:{input:1,output:2}},
    'name-only':{name:'Name Without Price'},
  }}};
  assert.equal(await refreshPrices(db, async () => new Response(JSON.stringify(raw))), true);
  const catalog = priceCatalog(db);
  assert.equal(catalogueName({model:'opencode/big-pickle'}, catalog), 'Example Pickle');
  assert.equal(catalogueName({model:'opencode/name-only'}, catalog), 'Name Without Price');
  assert.equal(catalogueName({model:'opencode/unnamed'}, catalog), undefined);
  assert.deepEqual(cataloguePrice({model:'opencode/big-pickle'}, catalog), {input:0,output:0});
  assert.equal(cataloguePrice({model:'opencode/name-only'}, catalog), undefined);
  db.close();
});

for (const [kind, refresh, schedule, table] of [
  ['price', refreshPrices, schedulePriceRefresh, 'model_price_catalog'],
  ['score', refreshScores, scheduleScoreRefresh, 'model_score_catalog'],
]) test(`${kind} refresh cancels an endless chunked catalogue at the byte limit`, async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  schedule(db, '/unused', 100000000, () => ({on(){}, unref(){}}));
  db.prepare(`UPDATE ${table} SET data=? WHERE id=1`).run('{"sentinel":true}');
  let sent = 0, closed;
  const server = createServer((_req, res) => {
    closed = new Promise(resolve => res.on('close', resolve));
    res.writeHead(200, {'content-type':'application/json'});
    const chunk = Buffer.alloc(65536, 0x61);
    const send = () => {
      if (res.destroyed) return;
      // A broken reader gets a finite safety ceiling instead of exhausting the container.
      if (sent >= 24 * 1024 * 1024) { res.end(); return; }
      sent += chunk.length;
      if (res.write(chunk)) setImmediate(send);
      else res.once('drain', () => setImmediate(send));
    };
    send();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/catalogue`;
  assert.equal(await refresh(db, (_catalogueUrl, options) => fetch(url, options)), false);
  await closed;
  assert.ok(sent <= 14 * 1024 * 1024, `reader consumed ${sent} bytes before cancelling`);
  assert.equal(db.prepare(`SELECT data FROM ${table} WHERE id=1`).get().data, '{"sentinel":true}');
});

for (const [kind, refresh, schedule, table] of [
  ['price', refreshPrices, schedulePriceRefresh, 'model_price_catalog'],
  ['score', refreshScores, scheduleScoreRefresh, 'model_score_catalog'],
]) test(`${kind} refresh limits decompressed UTF-8 bytes`, async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  schedule(db, '/unused', 100000000, () => ({on(){}, unref(){}}));
  db.prepare(`UPDATE ${table} SET data=? WHERE id=1`).run('{"sentinel":true}');
  const data = {padding:'界'.repeat(4 * 1024 * 1024),
    openai:{models:{'gpt-6.2-sol':{cost:{input:1,output:2}}}},
    data:[{id:'openai/gpt-6.2-sol',benchmarks:{artificial_analysis:{engineering_index:1}}}]};
  const body = gzipSync(JSON.stringify(data));
  assert.ok(body.length < 12 * 1024 * 1024);
  const server = createServer((_req, res) => {
    res.writeHead(200, {'content-encoding':'gzip', 'content-length':body.length});
    res.end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/catalogue`;
  assert.equal(await refresh(db, (_catalogueUrl, options) => fetch(url, options)), false);
  assert.equal(db.prepare(`SELECT data FROM ${table} WHERE id=1`).get().data, '{"sentinel":true}');
});

test('price refresh strips control characters, limits catalogue names and drops unused fields', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  schedulePriceRefresh(db, '/unused', 100000000, () => ({on(){}, unref(){}}));
  const raw = {opencode:{models:{model:{name:'\u0000\u001b  Useful\nName\u202e ' + 'X'.repeat(200) + '\u007f\u0085',
    canonical_model_id:'a'.repeat(10000), cost:{input:1,output:2}}}}};
  const server = createServer((_req, res) => res.end(JSON.stringify(raw)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/catalogue`;
  assert.equal(await refreshPrices(db, (_catalogueUrl, options) => fetch(url, options)), true);
  const stored = JSON.parse(db.prepare('SELECT data FROM model_price_catalog WHERE id=1').get().data);
  assert.deepEqual(stored.opencode.models.model, {name:('UsefulName ' + 'X'.repeat(200)).slice(0,120), cost:{input:1,output:2}});
  assert.equal(catalogueName({model:'opencode/model'}, priceCatalog(db)), ('UsefulName ' + 'X'.repeat(200)).slice(0,120));
});

test('dated Claude identifiers retain their route and use family display names', () => {
  for (const [id, display] of [
    ['claude-haiku-4-5-20251001', 'Claude Haiku 4.5'],
    ['claude-opus-4-5-20251101', 'Claude Opus 4.5'],
  ]) {
    assert.deepEqual(modelIdentity(id), {model:id, author:'anthropic'});
    assert.equal(agentModelDisplayName(id), display);
    assert.deepEqual(modelIdentity(id + '-high[1m]'), {model:id, author:'anthropic', effort:'high', contextWindow:1000000});
  }
});

test('dated Claude prices prefer the exact model and fall back to the undated family', () => {
  const dated = {model:'claude-haiku-4-5-20251001'};
  const models = {'claude-haiku-4-5':{cost:{input:2,output:3}},
    'claude-haiku-4-5-20251001':{cost:{input:4,output:5}}};
  assert.deepEqual(cataloguePrice(dated, {cached:{anthropic:{models}}}), {input:4,output:5});
  delete models['claude-haiku-4-5-20251001'];
  assert.deepEqual(cataloguePrice(dated, {cached:{anthropic:{models}}}), {input:2,output:3});
});

test('dated Claude scores prefer an exact entry and otherwise use the undated family', () => {
  const db = new DatabaseSync(':memory:');
  scheduleScoreRefresh(db, '/unused', 100000000, () => ({on(){}, unref(){}}));
  const data = {date:'2026-12-07', models:{'anthropic/claude-haiku-4-5':{engineering:31},
    'anthropic/claude-haiku-4-5-20251001':{engineering:42}}};
  const set = () => db.prepare('UPDATE model_score_catalog SET data=? WHERE id=1').run(JSON.stringify(data));
  set();
  assert.equal(modelScores({model:'claude-haiku-4-5-20251001'}, scoreCatalog(db)).score.value, 42);
  delete data.models['anthropic/claude-haiku-4-5-20251001'];
  set();
  assert.equal(modelScores({model:'claude-haiku-4-5-20251001'}, scoreCatalog(db)).score.value, 31);
  db.close();
});

test('the shipped catalogues enrich dated Claude routes through their families', () => {
  const db = new DatabaseSync(':memory:');
  const haiku = {model:'claude-haiku-4-5-20251001'};
  const opus = {model:'claude-opus-4-5-20251101'};
  assert.equal(agentModelDisplayName(haiku.model), 'Claude Haiku 4.5');
  assert.deepEqual(cataloguePrice(haiku, priceCatalog(db)), {input:1,output:5});
  assert.equal(modelScores(haiku, scoreCatalog(db)).score.value, 17);
  assert.equal(modelScores(opus, scoreCatalog(db)).arena_web.value, 55.1);
  db.close();
});

test('score catalogues ignore effort and context entries even when they come first', () => {
  const db = new DatabaseSync(':memory:');
  scheduleScoreRefresh(db, '/unused', 100000000, () => ({on(){}, unref(){}}));
  const data = {date:'2026-12-07', models:{'anthropic/claude-opus-99-99-high':{engineering:99},
    'anthropic/claude-opus-99-99[1m]':{intelligence:98},
    'anthropic/claude-opus-99-99':{engineering:12,intelligence:13}}};
  const set = () => db.prepare('UPDATE model_score_catalog SET data=? WHERE id=1').run(JSON.stringify(data));
  set();
  for (const model of ['claude-opus-99-99', 'claude-opus-99-99-high', 'claude-opus-99-99[1m]']) {
    const scores = modelScores({model}, scoreCatalog(db));
    assert.equal(scores.score.value, 12);
    assert.equal(scores.intelligence.value, 13);
  }
  delete data.models['anthropic/claude-opus-99-99'];
  set();
  assert.deepEqual(modelScores({model:'claude-opus-99-99'}, scoreCatalog(db)), {});
  db.close();
});

test('the shipped catalogue leaves unsupported orchestrators unpriced and has no names for the reported OpenCode models', () => {
  const db = new DatabaseSync(':memory:'), prices = priceCatalog(db), scores = scoreCatalog(db);
  for (const model of ['gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gemini-pro-orchestrator-neon']) {
    assert.deepEqual(modelIdentity(model), {model});
    assert.equal(cataloguePrice({model}, prices), undefined);
    assert.deepEqual(modelScores({model}, scores), {});
  }
  for (const model of ['opencode/big-pickle', 'opencode-go/hy3', 'opencode-go/hy4', 'opencode-go/longcat-2.5',
    'opencode-go/mimo-v2.6-pro', 'opencode-go/step-5', 'opencode-go/beam-contributor', 'qwen3.7-plus']) {
    assert.equal(catalogueName({model}, prices), undefined, model);
    assert.ok(cataloguePrice({model}, prices), model);
  }
  db.close();
});

test('a slow catalogue request cannot delay listing or an agent launch', async t => {
  const {call, dir} = await gatewayProject(t);
  const marker = join(dir, 'catalogue-fetch');
  const env = {RH_MOD_TEST_CATALOGUE_SLOW:'1', RH_MOD_TEST_CATALOGUE_MARKER:marker};
  const listing = await call('list-models', {harness:'Codex'}, env);
  assert.deepEqual(listing.models.find(m => m.model === 'gpt-6.2-sol').price, {input:2,output:10});
  // Wait for the replacement fetch to start, then launch while it is still pending.
  for (let i = 0; i < 50; i++) {
    if (await readFile(marker, 'utf8').catch(() => '') === 'started') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(await readFile(marker, 'utf8'), 'started');
  const [agent] = await call('start', {message:'Read the API', route:{harness:'Codex',model:'test'}, waitMs:5000}, env);
  assert.equal(agent.state, 'done');
  assert.equal(await readFile(marker, 'utf8'), 'started', 'launch completed before the slow request timed out');
});

test('a slow score refresh cannot delay discovery or change the identifier sent to the harness', async t => {
  const {call, dir, events} = await gatewayProject(t);
  const marker = join(dir, 'score-fetch');
  const env = {RH_MOD_TEST_SCORE_SLOW:'1', RH_MOD_TEST_SCORE_MARKER:marker,
    RH_MOD_TEST_AGY_PICKER:'1', RH_MOD_TEST_AGY_CLAUDE_VARIANTS:'1'};
  await call('agent-models', {knownOnly:true}, env);
  for (let i = 0; i < 50; i++) {
    if (await readFile(marker, 'utf8').catch(() => '') === 'started') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(await readFile(marker, 'utf8'), 'started');
  const listing = await call('list-models', {harness:'agy'}, env);
  const high = listing.models.find(m => m.model === 'claude-opus-5-5-high');
  assert.equal(high.name, 'Claude Opus 5.5 (High)');
  assert.deepEqual(high.price, {input:4,output:20});
  assert.deepEqual(high.score, {value:65,source:'Artificial Analysis Engineering Index',date:'2026-12-06'});
  assert.deepEqual(high.intelligence, {value:59,source:'Artificial Analysis Intelligence Index',date:'2026-12-06'});
  assert.deepEqual(high.arena_web, {value:62.3,source:'Design Arena',date:'2026-12-06'});
  const filtered = await call('list-models', {harness:'agy', query:'claude opus 5.5 high'}, env);
  assert.equal(filtered.models[0].name, 'Claude Opus 5.5 (High)');
  const [agent] = await call('start', {message:'Read the API', route:{harness:'agy',model:high.model}, waitMs:5000}, env);
  assert.equal(agent.state, 'done');
  assert.ok((await events()).some(event => event.method === 'antigravity-prompt' && event.params.model === 'claude-opus-5-5-high'));
  assert.equal(await readFile(marker, 'utf8'), 'started', 'launch completed before the slow request timed out');
});

test('long model names do not crowd the decision signals out of the line', () => {
  const row = {...sol, model:'gpt-' + 'unusually-long-'.repeat(12), price:{input:2,output:10}};
  const line = modelDescription(row, row.model, 'Week 80% used');
  assert.ok(line.length <= 160);
  assert.match(line, /through Codex · \$2 \/ \$10 per M · Week 80% used/);
});

test('descriptions round the engineering score without substituting other figures', () => {
  const row = {...sol,score:{value:112.6,source:'Artificial Analysis Engineering Index'},
    intelligence:{value:72,source:'Artificial Analysis Intelligence Index'},arena_web:{value:85.5,source:'Design Arena'}};
  assert.match(modelDescription(row, 'Sol', ''), / · Eng 113$/);
  const withoutEngineering = {...row, score:undefined};
  assert.doesNotMatch(modelDescription(withoutEngineering, 'Sol', ''), /Eng |Arena |85\.5|72/);
  assert.doesNotMatch(modelDescription({...row,score:{value:80,source:'Design Arena'}}, 'Sol', ''), /Eng |Arena /);
});

test('descriptions distinguish selectable variants without changing their type names or routes', () => {
  const signals = {price:{input:2,output:10},score:{value:50,source:'Artificial Analysis Engineering Index'}};
  const rows = [
    {harness:'agy',model:'claude-opus-5-5-high',...signals},
    {harness:'agy',model:'claude-opus-5-5-medium',...signals},
    {harness:'agy',model:'claude-opus-5-5-low',...signals},
    {harness:'Work',profileId:'p1',model:'claude-fable-5-2',...signals},
    {harness:'Work',profileId:'p1',model:'claude-fable-5-2[1m]',...signals},
    {harness:'OpenCode',model:'zai/glm-5.3',...signals},
    {harness:'OpenCode',model:'opencode-go/glm-5.3',...signals},
  ];
  const types = modelAgentTypes(rows);
  const high = types.find(t => t.route.model === 'claude-opus-5-5-high');
  assert.equal(high.definition.name, 'agy-claude-opus-5-5-high');
  assert.match(high.definition.description, /^Claude Opus 5\.5 \(High\) through Antigravity/);
  assert.equal(high.route.model, 'claude-opus-5-5-high');
  assert.match(types.find(t => t.route.model.endsWith('[1m]')).definition.description, /Claude Fable 5\.2 \(1M context\)/);
  assert.match(types.find(t => t.route.model === 'zai/glm-5.3').definition.description, /GLM 5\.3 \(zai\)/);
  assert.match(types.find(t => t.route.model === 'opencode-go/glm-5.3').definition.description, /GLM 5\.3 \(opencode-go\)/);
  assert.doesNotMatch(modelAgentTypes([rows[0]])[0].definition.description, /\(High\)/);
});

test('fixture catalogue examples remain one line and keep available signals', () => {
  const rows = [
    {...sol,price:{input:2,output:10}},
    {harness:'Codex',model:'gpt-6.2-astra',price:{input:8,output:40}},
    {harness:'Codex',model:'gpt-6.1-terra',price:{input:1,output:5}},
    {harness:'Codex',model:'gpt-6-luna',price:{input:0.1,output:0.5}},
    {harness:'OpenCode',model:'zai/glm-5.3',price:{input:1.7,output:4.8}},
    {harness:'OpenCode',model:'opencode-go/glm-5.3',price:{input:1.4,output:4.4}},
    {harness:'OpenCode',model:'relay/glm-5.3'},
    {harness:'agy',model:'gemini-4-neon',price:{input:3,output:15}},
    {harness:'Work',profileId:'p1',model:'claude-sonnet-5-5',price:{input:2,output:10}},
    {harness:'Work',profileId:'p1',model:'opus'},
    {harness:'agy',model:'claude-opus-5-5-high'},
    {harness:'agy',model:'claude-opus-5-5-medium'},
    {harness:'agy',model:'claude-opus-5-5-low'},
    {harness:'Work',profileId:'p1',model:'claude-fable-5-2'},
    {harness:'Work',profileId:'p1',model:'claude-fable-5-2[1m]'},
  ];
  const readings = [weekly(37), {harness:'agy',model:{name:'Gemini 4 Neon'},window:'session',usedPercent:80},
    {harness:'OpenCode',allowance:'Acme · Go',window:'weekly',usedPercent:50},
    {harness:'Claude Code',profileId:'p1',window:'weekly',usedPercent:25}];
  const db = new DatabaseSync(':memory:'), prices = priceCatalog(db), scores = scoreCatalog(db);
  const enriched = rows.map(row => ({...row, price:modelPrice(row, prices), ...modelScores(row, scores)}));
  const lines = modelAgentTypes(enriched, new Map(), [], readings).map(item => item.definition.description);
  assert.equal(lines.length, 15);
  for (const line of lines) assert.ok(line.length <= 160 && !line.includes('\n'));
  assert.ok(lines.some(line => line.includes('GPT-6.2-Sol through Codex · $2 / $10 per M · Eng 61 · Week 37% used')));
  assert.ok(lines.some(line => line.includes('GLM 5.3 (zai) through OpenCode · $1.7 / $4.8 per M · Eng 38')));
  assert.ok(lines.some(line => line === 'opus through Work · Week 25% used'));
  console.log('FIXTURE DESCRIPTIONS\n' + lines.join('\n'));
  db.close();
});

test('price and score refreshes merge without removing earlier models or fields and keep original dates', async () => {
  const db = new DatabaseSync(':memory:');
  schedulePriceRefresh(db, '/unused', 100000000, () => ({on(){}, unref(){}}));
  scheduleScoreRefresh(db, '/unused', 100000000, () => ({on(){}, unref(){}}));

  // Day 1: both models arrive with prices and scores.
  const day1Prices = {
    'opencode-go': {
      models: {
        'yesterday-model': { name: 'Yesterday Model', cost: { input: 1.2, output: 3.4 } },
        'partial-update': { name: 'Partial Old', cost: { input: 2, output: 6 } },
      },
    },
  };
  const day1Scores = {
    data: [
      {
        id: 'opencode-go/yesterday-model',
        benchmarks: {
          artificial_analysis: { engineering_index: 44, intelligence_index: 39 },
          design_arena: [{ arena: 'agents', category: 'webapps', win_rate: 52.5 }],
        },
      },
      {
        id: 'opencode-go/partial-update',
        benchmarks: {
          artificial_analysis: { engineering_index: 50, intelligence_index: 45 },
          design_arena: [{ arena: 'agents', category: 'webapps', win_rate: 61 }],
        },
      },
    ],
  };
  assert.equal(await refreshPrices(db, async () => new Response(JSON.stringify(day1Prices))), true);
  assert.equal(await refreshScores(db, async () => new Response(JSON.stringify(day1Scores)), () => new Date('2026-12-07T10:00:00Z')), true);

  // Day 2: yesterday-model is completely absent; partial-update updates only name and engineering score; a new model arrives.
  const day2Prices = {
    'opencode-go': {
      models: {
        'partial-update': { name: 'Partial New' },
        'today-model': { name: 'Today Model', cost: { input: 0.5, output: 1.5 } },
      },
    },
  };
  const day2Scores = {
    data: [
      {
        id: 'opencode-go/partial-update',
        benchmarks: { artificial_analysis: { engineering_index: 54 } },
      },
      {
        id: 'opencode-go/today-model',
        benchmarks: { artificial_analysis: { engineering_index: 36 } },
      },
    ],
  };
  assert.equal(await refreshPrices(db, async () => new Response(JSON.stringify(day2Prices))), true);
  assert.equal(await refreshScores(db, async () => new Response(JSON.stringify(day2Scores)), () => new Date('2026-12-08T10:00:00Z')), true);

  const prices = priceCatalog(db), scores = scoreCatalog(db);
  // Model absent from day 2 keeps day 1's price, name, and scores with day 1's date.
  const yesterdayRow = { harness: 'OpenCode', model: 'opencode-go/yesterday-model' };
  assert.deepEqual(modelPrice(yesterdayRow, prices), { input: 1.2, output: 3.4 });
  assert.equal(catalogueName(yesterdayRow, prices), 'Yesterday Model');
  assert.deepEqual(modelScores(yesterdayRow, scores), {
    score: { value: 44, source: 'Artificial Analysis Engineering Index', date: '2026-12-07' },
    intelligence: { value: 39, source: 'Artificial Analysis Intelligence Index', date: '2026-12-07' },
    arena_web: { value: 52.5, source: 'Design Arena', date: '2026-12-07' },
  });

  // Model with partial day 2 update keeps day 1's cost and non-updated score fields with day 1's date.
  const partialRow = { harness: 'OpenCode', model: 'opencode-go/partial-update' };
  assert.deepEqual(modelPrice(partialRow, prices), { input: 2, output: 6 });
  assert.equal(catalogueName(partialRow, prices), 'Partial New');
  assert.deepEqual(modelScores(partialRow, scores), {
    score: { value: 54, source: 'Artificial Analysis Engineering Index', date: '2026-12-08' },
    intelligence: { value: 45, source: 'Artificial Analysis Intelligence Index', date: '2026-12-07' },
    arena_web: { value: 61, source: 'Design Arena', date: '2026-12-07' },
  });

  // Yesterday's absent model still qualifies and stays registered as an OpenCode agent type.
  const enrichedYesterday = { ...yesterdayRow, price: modelPrice(yesterdayRow, prices), ...modelScores(yesterdayRow, scores) };
  const registered = modelAgentTypes([enrichedYesterday]);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].definition.name, 'opencode-go-yesterday-model');
  assert.match(registered[0].definition.description, /\$1\.2 \/ \$3\.4 per M · Eng 44$/);
  db.close();
});
