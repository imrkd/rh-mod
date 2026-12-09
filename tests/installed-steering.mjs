// Verify steering through rh-mod against installed harnesses and an isolated loopback model.
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { HARNESSES, command, localModels, which } from './installed-clis.mjs';

const MODELS = { Codex: 'gpt-6.2-sol', OpenCode: 'rhfixture/review', agy: 'gemini-4-neon' };
const HELD_COMPLETION = join(dirname(fileURLToPath(import.meta.url)), 'held-completion.mjs');

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const shellQuote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";
const requestsIn = (audit) => readFileSync(audit, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

// The single element of a list the gateway answered with.
function only(list) {
  assert.equal(list.length, 1, inspect(list));
  return list[0];
}

export async function check(harness, cliRules = false) {
  const base = mkdtempSync(join(tmpdir(), 'rh-mod-steering-'));
  try {
    await localModels(base, { latency: 1900, audit: true }, async (repo, env) => {
      env.ALL_PROXY = 'http://127.0.0.1:9';
      if (cliRules) {
        const config = join(env.HOME, '.gemini/antigravity-cli/settings.json');
        writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, 'utf8')), permissions: { allow: ['read_file(*)'] } }));
      }
      const step = { harness, model: MODELS[harness], workspace: 'project' };
      const agent = only(await command(repo, env, 'start',
        { route: step, message: 'STEER-INITIAL-448', session: 'owner', requestId: 'fixture-agent' }));
      let race, raceEnv;
      try {
        const audit = join(base, 'requests.jsonl');
        let assigned = false;
        for (let attempt = 0; attempt < 300 && !assigned; attempt++) {
          assigned = existsSync(audit) && requestsIn(audit).some((row) => row.steering && (row.tools || harness === 'Codex'));
          if (!assigned) await sleep(150);
        }
        if (!assigned)
          throw Error('Provider never received the initial assignment: ' + inspect(await command(repo, env, 'status', { agentId: agent.id })));
        const target = { session: 'owner', agentId: agent.id, turn: agent.turnId, message: 'STEER-CORRECTION-702', requestId: 'fixture-steer' };
        console.log(harness, inspect(await command(repo, env, 'steer', target)));
        const final = await command(repo, env, 'status', { agentId: agent.id, waitMs: 25000 });
        const receipt = await command(repo, env, 'steer', target);
        assert.ok(final.state === 'done' && final.turns.at(-1).reply.includes('Received correction 702.'),
          inspect([final.state, final.error ?? null, final.turns.at(-1), receipt]));
        assert.equal(receipt.state, 'accepted', inspect(receipt));
        assert.equal((await command(repo, env, 'steer', { ...target, requestId: 'late' })).state, 'inactive');
        // Without a turn, an instruction is addressed to the agent's latest turn.
        assert.equal((await command(repo, env, 'steer', { session: 'owner', agentId: agent.id, message: 'STEER-LATEST', requestId: 'late-latest' })).state, 'inactive');
        assert.ok(requestsIn(audit).some((row) => row.steering && row.corrected));
        console.log(harness, cliRules ? 'CLI profile' : '', 'delivered in the original turn; late instruction inactive');
        // Delay only the terminal wire receipt. The real harness has
        // completed, while rh-mod still sees a running turn.
        const marker = join(base, 'native-finished');
        const binDir = join(base, 'bin');
        mkdirSync(binDir);
        const binary = which(HARNESSES[harness]);
        const wrapper = join(binDir, basename(binary));
        writeFileSync(wrapper, '#!/bin/sh\nexec ' + shellQuote(process.execPath) + ' ' + shellQuote(HELD_COMPLETION) + ' "$@"\n');
        chmodSync(wrapper, 0o700);
        raceEnv = { ...env, STEERING_BINARY: binary, STEERING_HARNESS: harness, STEERING_FINISHED: marker,
          PATH: binDir + delimiter + env.PATH };
        race = only(await command(repo, raceEnv, 'start',
          { route: step, message: 'Return the export summary.', session: 'owner', requestId: 'race-agent' }));
        let finished = false;
        for (let attempt = 0; attempt < 400 && !finished; attempt++) {
          finished = existsSync(marker);
          if (!finished) await sleep(150);
        }
        if (!finished) {
          await command(repo, raceEnv, 'stop', { agentId: race.id, session: 'owner' });
          throw Error('Installed harness did not reach its completion boundary.');
        }
        const late = { ...target, agentId: race.id, turn: race.turnId, message: 'LOST-RACE-925', requestId: 'race-steer' };
        await command(repo, raceEnv, 'steer', late);
        const ended = await command(repo, raceEnv, 'status', { agentId: race.id, waitMs: 9000 });
        const result = await command(repo, raceEnv, 'steer', late);
        assert.ok(ended.state === 'done' && result.state === 'inactive', inspect([result, ended.error ?? null]));
        if (harness === 'agy') {
          const transport = readFileSync(marker, 'utf8');
          assert.equal(transport, cliRules ? 'cli' : 'acp', transport);
        }
        assert.ok(!requestsIn(audit).some((row) => row.lateCorrection));
        console.log(harness, 'reported the raced instruction inactive; no provider saw it');
      } finally {
        if (['queued', 'running'].includes((await command(repo, env, 'status', { agentId: agent.id })).state))
          await command(repo, env, 'stop', { agentId: agent.id, session: 'owner' });
        // A failure after the race began must not leave its harness running.
        if (race && ['queued', 'running'].includes((await command(repo, raceEnv, 'status', { agentId: race.id })).state))
          await command(repo, raceEnv, 'stop', { agentId: race.id, session: 'owner' });
      }
    });
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(MODELS);
  for (const name of names) {
    await check(name);
    if (name === 'agy') await check(name, true);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
