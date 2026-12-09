#!/usr/bin/env node
// Runs a test command in a fresh container that is removed when it ends.
//   node scripts/test-in-container.mjs node --test tests/agents.test.mjs
// The checkout is mounted read-only and copied inside, so a test cannot change it. Files a
// run writes to /out appear in the directory named by --out. The run has no network.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
let out = '';
if (args[0] === '--out') { out = resolve(args[1] || ''); args.splice(0, 2); }
if (!args.length) {
  console.error('Usage: node scripts/test-in-container.mjs [--out <directory>] <command> [arguments]');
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
const run = docker(['run', '--rm', '--network', 'none', '--security-opt', 'seccomp=unconfined', ...(process.stdout.isTTY ? ['--tty'] : []), ...mounts, image, ...args]);
process.exit(run.status ?? 1);
