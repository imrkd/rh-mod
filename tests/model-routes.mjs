// Exercise named routes with stock Codex and OpenCode against local model fixtures; no paid calls.
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect, parseArgs } from 'node:util';
import { command, completed, localModels } from './installed-clis.mjs';


// Add the named routes to the local model fixture, call `use(repo, env)`, and stop the endpoint afterwards.
export async function configured(base, options, use) {
  const { latency = 0, journey = false } = options ?? {};
  return localModels(base, { latency, audit: true, readSkill: true, journey }, async (repo, env) => {
    const origin = env.ANTHROPIC_BASE_URL;
    const file = join(repo, 'opencode.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    const basic = config.providers.rhfixture;
    for (const [name, suffix] of [['zai', 'owner'], ['relay-test', 'relay']])
      config.providers[name] = {
        ...basic,
        settings: { baseURL: origin + '/' + suffix + '/v1' },
        models: { 'glm-5.3': { name: 'GLM 5.3', limit: { context: 128000, output: 4096 },
          variants: [{ id: 'high', name: 'High', body: { reasoning_effort: 'high' } }] } },
      };
    writeFileSync(file, JSON.stringify(config));
    return use(repo, env);
  });
}

const auditLines = (base) => readFileSync(join(base, 'requests.jsonl'), 'utf8').split('\n').filter(Boolean);

async function run(base, repo, env) {
  const call = (op, body) => command(repo, env, op, body);
  const complete = (agent) => completed(repo, env, agent);
  const steps = [
    { model: 'Astra', effort: 'high', workspace: 'project' },
    { model: 'glm53', effort: 'high', workspace: 'project' },
    { model: 'Sol', effort: 'low', workspace: 'project' },
  ];
  const finished = await Promise.all(steps.map(async (step) => {
    const [agent] = await call('start', { route:step, message:'Review export permissions.', waitMs:40000 });
    return complete(agent);
  }));
  assert.equal(finished.length, 3);
  const [a, b, c] = finished;
  assert.ok(a.adapter === 'Codex' && a.model === 'gpt-6.2-astra' && a.effort === 'high', inspect(a));
  assert.ok(b.adapter === 'OpenCode' && b.model === 'zai/glm-5.3' && b.provider === 'zai', inspect(b));
  assert.ok(c.adapter === 'Codex' && c.model === 'gpt-6.2-sol', inspect(c));
  const follow = await call('followup', { agentId: a.id, message: 'Show me the caller code.', waitMs: 25000 });
  assert.equal(follow.length, 1);
  assert.equal((await complete(follow[0])).turnCount, 2);
  const audit = auditLines(base).map((line) => JSON.parse(line));
  assert.ok(audit.some((r) => r.model === 'gpt-6.2-astra' && r.effort === 'high'), inspect(audit));
  assert.ok(audit.some((r) => r.path === '/owner/v1/chat/completions' && r.model === 'glm-5.3' && r.effort === 'high'), inspect(audit));
  assert.ok(!audit.some((r) => r.path.startsWith('/relay/')));
  assert.ok(audit.some((r) => r.model === 'gpt-6.2-sol' && r.effort === 'low'), inspect(audit));
  const snapshot = await call('usage', {});
  assert.equal(snapshot.runs, 3);
  assert.equal((await call('usage', {run:a.run})).turns, 2);
  assert.ok(!JSON.stringify(snapshot).includes('Authorization'));
  const history = (await Promise.all([a, b, c].map(agent => call('activity', {run:agent.run})))).flatMap(run => run.events);
  const skillEvents = history.filter(e => e.kind.startsWith('skill-')).map(e => [e.agentId, e.kind, e.body]);
  assert.deepEqual(skillEvents, [[b.id, 'skill-opened', 'api-review']], inspect(skillEvents));
  assert.ok(history.some(e => e.kind === 'follow-up' && e.agentId === a.id && e.turn === 2));
  const published = JSON.stringify(snapshot);
  assert.ok(!history.some((e) => e.kind === 'reply' && published.includes(e.body)));
  const other = join(base, 'different-project');
  mkdirSync(other);
  assert.equal(await command(other, env, 'activity', {run:a.run}), null);
  console.log('PASS · Astra/high, GLM 5.3/high and Sol/low ran independently with the requested harnesses. A Codex follow-up and the OpenCode skill read are in the project-scoped transcript.');
}

async function main() {
  const { values } = parseArgs({ options: { help: { type:'boolean', short:'h' } } });
  if (values.help) {
    console.log('usage: model-routes.mjs [-h]\nExercise named routes with stock Codex and OpenCode using local model fixtures.');
    return;
  }
  const base = mkdtempSync(join(tmpdir(), 'rh-mod-model-routes-'));
  try {
    await configured(base, {}, (repo, env) => run(base, repo, env));
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
