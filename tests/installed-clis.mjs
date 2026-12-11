// Run installed harnesses against loopback model fixtures. Uses fresh homes and dummy credentials.
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect, parseArgs } from 'node:util';
import { which } from './support/processes.mjs';

export { which };

export const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HARNESSES = { Codex: 'codex', agy: 'agy', OpenCode: 'opencode' };
let agent = process.env.RH_MOD_TEST_INSTALLED_GATEWAY || join(PROJECT, 'plugins/rh/gateway/agents.mjs');

// The gateway that `command` runs. A test that installs the packaged mod points this at the installed copy.
export const gateway = () => agent;
export function useGateway(path) {
  agent = String(path);
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// The absolute path of a program on the search path, or null.
// Run a program to completion with optional standard input. Resolves once its streams have closed.
export function run(file, args, { cwd, env, input, timeoutMs } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(file, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [], stderr = [];
    let timedOut = false;
    const timer = timeoutMs && setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.stdin.on('error', () => { /* The program may exit without reading its input. */ });
    child.stdin.end(input ?? '');
    child.on('error', (error) => { clearTimeout(timer); fail(error); });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      if (timedOut) return fail(Error([basename(file), ...args].join(' ') + ' timed out after ' + timeoutMs + ' ms'));
      done({ status, signal, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
  });
}

// Start the scripted model endpoint and a fresh home and project under `base`, call
// `use(repo, env)`, and stop the endpoint afterwards. Returns what `use` returns.
export async function localModels(base, options, use) {
  const { latency = 0, backgroundLatency = null, audit = false, readSkill = false, journey = false, permissionTarget = null } = options ?? {};
  const home = join(base, 'home'), repo = join(base, journey ? 'project-hub' : 'reporting-api');
  mkdirSync(home, { recursive: true });
  cpSync(join(PROJECT, 'tests', 'fixtures', 'example-repo'), repo, { recursive: true, dereference: true });
  const env = {
    HOME: home, PATH: process.env.PATH, TMPDIR: base,
    NODE_OPTIONS: '--import=' + join(PROJECT, 'tests/support/no-network-fetch.mjs'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), RH_MOD_HOME: join(home, '.rh-mod'), ANTHROPIC_API_KEY: 'sk-local-ui-fixture',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: 'localhost,127.0.0.1',
    FIXTURE_KEY: 'local-only', GEMINI_API_KEY: 'local-only', GCE_METADATA_HOST: '127.0.0.1:9',
    OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    RH_MOD_FIXTURE_LATENCY_MS: String(latency), RH_MOD_FIXTURE_BACKGROUND_MS: String(backgroundLatency ?? latency),
    LANG: 'en_US.UTF-8', TERM: 'xterm-256color', USER: 'demo',
  };
  if (audit) env.RH_MOD_FIXTURE_AUDIT = join(base, 'requests.jsonl');
  if (permissionTarget) env.RH_MOD_FIXTURE_PERMISSION_TARGET = String(permissionTarget);
  if (readSkill) env.RH_MOD_FIXTURE_READ_SKILL = '1';
  if (journey) Object.assign(env, { RH_MOD_REVIEW_JOURNEY: '1', ALL_PROXY: 'http://127.0.0.1:9', GIT_ALLOW_PROTOCOL: 'file' });
  const port = join(base, 'provider-port');
  const extra = journey ? ['--record-handoff', join(base, 'claude-events.jsonl')] : [];
  const server = spawn(which('node'), [join(PROJECT, 'scripts/demo-model.mjs'), port, ...extra], { env, stdio: 'inherit' });
  const stopped = new Promise((done) => {
    server.once('exit', done);
    server.once('error', done);
  });
  try {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (existsSync(port) && statSync(port).size) break;
      if (server.exitCode !== null || server.signalCode !== null) throw Error('The local model endpoint could not start.');
      await sleep(50);
    }
    const url = 'http://127.0.0.1:' + readFileSync(port, 'utf8').trim();
    Object.assign(env, { ANTHROPIC_BASE_URL: url, GOOGLE_GEMINI_BASE_URL: url });
    const codex = join(home, '.codex');
    mkdirSync(codex, { recursive: true });
    writeFileSync(join(codex, 'config.toml'),
      'model="gpt-6.2-sol"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="Fixture"\n'
      + `base_url="${url}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`
      + '[analytics]\nenabled=false\n');
    const google = join(home, '.gemini/antigravity-cli');
    mkdirSync(google, { recursive: true });
    writeFileSync(join(google, 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));
    writeFileSync(join(repo, 'opencode.json'), JSON.stringify({ model: 'rhfixture/review', providers: {
      rhfixture: { name: 'Local fixture', env: ['FIXTURE_KEY'], package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: url + '/v1' }, models: { review: { name: 'Fixture review', cost: {input:1.11, output:2.22}, limit: { context: 32768, output: 2000 } } } } } }));
    return await use(repo, env);
  } finally {
    server.kill('SIGTERM');
    if (!await Promise.race([stopped.then(() => true), sleep(5000).then(() => false)]))
      throw Error('The local model endpoint did not stop within 5 seconds.');
  }
}

// Send one operation to the gateway, as the mod does, and return its parsed answer.
export async function command(repo, env, op, payload) {
  const result = await run(which('node'), ['--no-warnings', agent, op],
    { cwd: repo, env, input: JSON.stringify(payload), timeoutMs: 48000 });
  if (result.status !== 0) throw Error(result.stderr);
  return JSON.parse(result.stdout);
}

// Wait for a agent to finish and return it. Throws, after stopping it if needed, unless it ended done.
export async function completed(repo, env, agent) {
  if (['queued', 'running'].includes(agent.state)) agent = await command(repo, env, 'status', { agentId: agent.id, waitMs: 40000 });
  if (agent.state !== 'done') {
    if (['queued', 'running'].includes(agent.state)) await command(repo, env, 'stop', { agentId: agent.id });
    throw Error(`${agent.harness} ended ${agent.state}: ${agent.error ?? null}`);
  }
  return agent;
}

function checked(file, args, options) {
  const result = spawnSync(file, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error([basename(file), ...args].join(' ') + ' exited ' + (result.status ?? result.signal));
}

async function codexWriter(repo, env, step) {
  const config = join(env.HOME, '.codex/config.toml');
  writeFileSync(config, 'sandbox_mode="workspace-write"\n' + readFileSync(config, 'utf8'));
  checked('git', ['init', '-q'], { cwd: repo, env });
  checked('git', ['add', '.'], { cwd: repo, env });
  checked('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Initial project'], { cwd: repo, env });
  const started = await command(repo, env, 'start', { route: { ...step, workspace: 'worktree' },
    session: 'writer-trial', requestId: 'write-note',
    message: 'fixture:write-project-note Write the project note.', waitMs: 25000 });
  assert.equal(started.length, 1);
  const agent = await completed(repo, env, started[0]);
  const work = agent.work;
  assert.deepEqual(work.files, ['agent-note.txt'], inspect(work));
  assert.equal(readFileSync(join(work.worktreePath, 'agent-note.txt'), 'utf8'), 'Agent note\n');
  assert.ok(!existsSync(join(repo, 'agent-note.txt')));
  if (work.uncommitted) {
    checked('git', ['-C', work.worktreePath, 'add', '-A'], { cwd: repo, env });
    checked('git', ['-C', work.worktreePath, '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '-qm', 'Agent note'], { cwd: repo, env });
  }
  checked('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'merge', '-q', '--no-edit', work.worktreeBranch], { cwd: repo, env });
  assert.equal(readFileSync(join(repo, 'agent-note.txt'), 'utf8'), 'Agent note\n');
  console.log('Codex wrote in its assigned worktree with its native workspace-write profile; integrating brought in the file.');
}

const USAGE = 'usage: installed-clis.mjs [-h] [harness ...]';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log(USAGE + '\n\nRun installed harnesses against loopback model fixtures. Uses fresh homes and dummy credentials.\n\n'
      + 'positional arguments:\n  harness     Codex, agy, or OpenCode (default: all three)');
    return;
  }
  const names = positionals.length ? positionals : Object.keys(HARNESSES);
  for (const name of names)
    if (!Object.hasOwn(HARNESSES, name) || !which(HARNESSES[name])) {
      console.error(`${USAGE}\ninstalled-clis.mjs: error: ${name} is unavailable. Install the CLI or name the harnesses to exercise.`);
      process.exit(2);
    }
  await Promise.all(names.map(async (name) => {
    const temp = mkdtempSync(join(tmpdir(), `rh-mod-native-${name}-`));
    try {
      await localModels(temp, { audit: true }, async (repo, env) => {
        env.ALL_PROXY = 'http://127.0.0.1:9';
        const step = { harness: name, model: { Codex: 'gpt-6.2-sol', agy: 'gemini-4-neon', OpenCode: 'rhfixture/review' }[name] };
        if (name === 'agy') {
          step.model = 'Gemini 4 Neon (High)';
          const available = (await command(repo, env, 'list-models', { harness: 'agy' })).models;
          assert.ok(available.some((m) => m.model === 'gemini-4-neon' && m.efforts.includes('high')));
        }
        const firstStarted = await command(repo, env, 'start', { route: step, message: 'Review the export API.', waitMs: 25000 });
        assert.equal(firstStarted.length, 1);
        const first = await completed(repo, env, firstStarted[0]);
        const secondStarted = await command(repo, env, 'followup', { agentId: first.id, message: 'Show me the caller code.', waitMs: 25000 });
        assert.equal(secondStarted.length, 1);
        const second = await completed(repo, env, secondStarted[0]);
        assert.ok(first.id === second.id && second.turnCount === 2);
        assert.ok(first.turns[0].reply.includes('export handle') && second.turns[1].reply.includes('handle.result()'), inspect(second.turns));
        assert.deepEqual(first.usage, { input: 140, cached: 40, output: 25 }, inspect(first.usage));
        assert.equal(second.usageTotal.tokens, 330, 'two turns contribute their fresh input and output counters');
        if (name === 'OpenCode') {
          const native = await run(which('opencode'), ['api', '--standalone', 'GET', '/api/model'], {cwd:repo, env, timeoutMs:12000});
          assert.equal(native.status, 0, native.stderr);
          const entry = JSON.parse(native.stdout).data.find(m => m.providerID === 'rhfixture' && m.id === 'review');
          const base = entry?.cost?.find(t => !t.tier);
          assert.deepEqual(base && [base.input,base.output], [1.11,2.22], inspect(entry));
          const list = await command(repo, env, 'list-models', {harness:'OpenCode',query:'rhfixture/review'});
          assert.deepEqual(list.models.find(m => m.model === 'rhfixture/review')?.price, {input:1.11,output:2.22}, inspect(list));
          const quota = await command(repo, env, 'quota-reading', { session: 'fixture', refresh: true });
          assert.ok(!quota.readings.some((r) => r.harness === 'OpenCode'), inspect(quota));
        }
        if (name === 'agy') {
          for (const turn of [first, second])
            assert.deepEqual([turn.model, turn.effort], ['gemini-4-neon', 'high'], inspect(turn));
          assert.deepEqual(second.turns[1].usage, first.usage, inspect(second.turns[1]));
          const audit = readFileSync(join(temp, 'requests.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
          const requests = audit.filter((entry) => entry.tools && entry.assignment);
          assert.deepEqual([...new Set(requests.map((entry) => entry.assignment))].sort(),
            ['Review the export API.', 'Show me the caller code.'], inspect(audit));
          assert.ok(requests.every((entry) => entry.path.split('/').at(-1).split(':')[0] === 'gemini-4-neon'
            && entry.thinking.thinkingLevel === 'HIGH'), inspect(requests));
          console.log('Local provider received Gemini 4 Neon with high thinking on both turns.');
        }
        console.log(`${name}: two turns on one agent; fixture counters ${inspect(first.usage)}`);
        if (name === 'Codex') await codexWriter(repo, env, step);
      });
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    }
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
