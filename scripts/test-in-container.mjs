#!/usr/bin/env node
// Runs a test command in a fresh container that is removed when it ends.
//   node scripts/test-in-container.mjs node --test tests/agents.test.mjs
//   node scripts/test-in-container.mjs --installed [--concurrency 4] [--verbose] [suite ...]
// The checkout is mounted read-only and copied inside, so a test cannot change it. Files a
// run writes to /out appear in the directory named by --out. The run has no network.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Ordered longest-first so parallel runs finish without a long tail.
const installedSuites = [
  'installed-permission',
  'claude-handoff',
  'installed-antigravity-write',
  'installed-native-settings',
  'claude-native',
  'installed-steering',
  'public-install',
  'package-install',
  'review-journey',
  'installed-pane',
  'installed-clis',
  'model-routes',
];

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let out = '';
if (args[0] === '--out') { out = resolve(args[1] || ''); args.splice(0, 2); }
if (!args.length) {
  console.error('Usage: node scripts/test-in-container.mjs [--out <directory>] <command> [arguments]');
  console.error('       node scripts/test-in-container.mjs --installed [--concurrency <n>] [--verbose] [suite ...]');
  process.exit(2);
}
const docker = (argv, options = {}) => spawnSync('docker', argv, { cwd: root, stdio: 'inherit', ...options });

// The image is rebuilt when anything that goes into it changes.
const inputs = ['tests/container/Dockerfile', 'tests/container/enter.sh', 'package.json', 'package-lock.json'];
const hash = createHash('sha256');
for (const file of inputs) hash.update(readFileSync(join(root, file)));
const image = 'rh-mod-tests:' + hash.digest('hex').slice(0, 12);
if (!out && args.length === 1 && args[0] === '--print-image') {
  console.log(image);
  process.exit(0);
}
if (docker(['image', 'inspect', image], { stdio: 'ignore' }).status !== 0) {
  const built = docker(['build', '--tag', image, '--file', 'tests/container/Dockerfile', '.']);
  if (built.status !== 0) process.exit(built.status ?? 1);
}

const mounts = ['--volume', root + ':/src:ro'];
// A linked checkout's .git is a pointer into the main checkout's Git directory.
// Mount that common directory at the same path, so the pointer also works in Docker.
const dotGit = join(root, '.git');
if (existsSync(dotGit) && statSync(dotGit).isFile()) {
  const pointer = /^gitdir: (.+)\r?\n?$/.exec(readFileSync(dotGit, 'utf8'));
  if (!pointer) throw Error('Invalid linked-worktree Git pointer in ' + dotGit);
  const gitDir = resolve(root, pointer[1]);
  const commonDir = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
  mounts.push('--volume', commonDir + ':' + commonDir + ':ro');
}
if (out) { mkdirSync(out, { recursive: true }); mounts.push('--volume', out + ':/out'); }

// Codex confines its commands with bubblewrap, which needs a user namespace. Docker's default
// system-call filter refuses one, so the filter is lifted. The run still has no network, no
// added privilege, a non-root user and a read-only checkout.
const baseRunArgs = ['run', '--rm', '--network', 'none', '--security-opt', 'seccomp=unconfined', ...mounts];

if (args[0] === '--installed') {
  const rest = args.slice(1);
  let concurrency = Number(process.env.RH_MOD_CONTAINER_CONCURRENCY || 4);
  let verbose = false;
  const selected = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === '--verbose' || token === '-v') { verbose = true; continue; }
    if (token === '--concurrency' || token === '-j') {
      concurrency = Number(rest[++i]);
      continue;
    }
    if (token.startsWith('--concurrency=')) {
      concurrency = Number(token.slice('--concurrency='.length));
      continue;
    }
    const name = token.replace(/^tests\//, '').replace(/\.mjs$/, '');
    if (!installedSuites.includes(name)) {
      console.error(`Unknown installed suite: ${token}`);
      console.error(`Available: ${installedSuites.join(', ')}`);
      process.exit(2);
    }
    selected.push(name);
  }
  const suites = selected.length ? selected : installedSuites;
  const width = Math.max(...suites.map((s) => s.length));
  const limit = Math.max(1, Math.min(suites.length, Number.isFinite(concurrency) && concurrency > 0 ? Math.floor(concurrency) : 4));
  const startedAt = Date.now();
  const active = new Set();
  const results = [];
  let cursor = 0;

  const stopChildren = () => {
    for (const child of active) {
      try { child.kill('SIGTERM'); } catch {}
    }
  };
  process.on('SIGINT', () => { stopChildren(); process.exit(130); });
  process.on('SIGTERM', () => { stopChildren(); process.exit(143); });

  const runSuite = (suite) => new Promise((resolveSuite) => {
    const t0 = Date.now();
    let output = '';
    const child = spawn('docker', [...baseRunArgs, image, 'node', `tests/${suite}.mjs`], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    active.add(child);
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', (err) => {
      active.delete(child);
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      const entry = { suite, code: 1, sec, output: output + '\n' + err.stack };
      results.push(entry);
      console.log(`FAIL  ${suite.padEnd(width)}  exit=1  ${sec}s`);
      resolveSuite();
    });
    child.on('close', (code) => {
      active.delete(child);
      const status = code ?? 1;
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      const entry = { suite, code: status, sec, output };
      results.push(entry);
      console.log(`${status === 0 ? 'PASS' : 'FAIL'}  ${suite.padEnd(width)}  exit=${status}  ${sec}s`);
      if (verbose && status === 0 && output.trim()) process.stdout.write(output);
      resolveSuite();
    });
  });

  console.log(`Running ${suites.length} installed suites across up to ${limit} parallel containers...`);
  await Promise.all(Array.from({ length: limit }, async () => {
    while (cursor < suites.length) {
      const suite = suites[cursor++];
      await runSuite(suite);
    }
  }));

  const failures = results.filter((r) => r.code !== 0);
  for (const failure of failures) {
    console.error(`\n--- ${failure.suite} (exit ${failure.code}, ${failure.sec}s) ---`);
    process.stderr.write(failure.output.endsWith('\n') ? failure.output : failure.output + '\n');
  }
  const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`${suites.length - failures.length}/${suites.length} installed suites passed in ${totalSec}s`);
  process.exit(failures.length ? 1 : 0);
}

const run = docker([...baseRunArgs, ...(process.stdout.isTTY ? ['--tty'] : []), image, ...args]);
process.exit(run.status ?? 1);
