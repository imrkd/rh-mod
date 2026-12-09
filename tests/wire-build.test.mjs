import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const artifact = 'plugins/rh/gateway/wire.mjs';

async function filesIn(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));
}

function inside(directory, path) {
  const rel = relative(directory, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

async function checkoutFor(t) {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'wire build ')));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const checkout = join(sandbox, 'checkout');
  for (const name of ['scripts', 'plugins', 'package.json', 'package-lock.json', 'node_modules']) {
    await cp(join(root, name), join(checkout, name), { recursive: true, verbatimSymlinks: true });
  }
  return { sandbox, checkout };
}

function runBuild(checkout, ...args) {
  return execFileSync(process.execPath, [join(checkout, 'scripts/build-wire.mjs'), ...args], {
    cwd: tmpdir(), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('a clean wire build type-checks, uses only repository inputs and reproduces the shipped output', async (t) => {
  const { checkout, sandbox } = await checkoutFor(t);
  await writeFile(join(sandbox, 'tsconfig.json'), JSON.stringify({ compilerOptions: { useDefineForClassFields: false } }));
  execFileSync(process.execPath, [join(checkout, 'node_modules/typescript/bin/tsc'),
    '--project', join(checkout, 'scripts/wire/tsconfig.json')], { cwd: tmpdir(), stdio: 'inherit' });
  await rm(join(checkout, artifact));
  const meta = JSON.parse(runBuild(checkout, '--metafile'));
  const inputs = new Set();
  for (const [input, { imports }] of Object.entries(meta.inputs)) {
    if (input !== '<stdin>') {
      const path = await realpath(resolve(checkout, 'scripts/wire', input));
      assert.ok(inside(checkout, path), input);
      inputs.add(path);
    }
    for (const item of imports) assert.ok(!item.external || isBuiltin(item.path), input + ' imports ' + item.path);
  }
  for (const file of await filesIn(join(checkout, 'scripts/wire/src')))
    assert.ok(inputs.has(await realpath(file)), 'Unused wire source: ' + relative(checkout, file));
  assert.deepEqual(await readFile(join(checkout, artifact)), await readFile(join(root, artifact)));
});

test('the wire build refuses inputs that resolve outside the checkout', async (t) => {
  const { checkout, sandbox } = await checkoutFor(t);
  const source = join(checkout, 'scripts/wire/src/adapters/acp/jsonrpc.ts');
  const outside = join(sandbox, 'jsonrpc.ts');
  await cp(source, outside);
  await rm(source);
  await symlink(outside, source);
  const before = await readFile(join(checkout, artifact));
  assert.throws(() => runBuild(checkout), (error) => {
    assert.match(error.stderr, /Wire build input outside the repository/);
    return true;
  });
  assert.deepEqual(await readFile(join(checkout, artifact)), before);
});

test('the wire build rejects a gateway-directory argument', async (t) => {
  const { checkout } = await checkoutFor(t);
  assert.throws(() => runBuild(checkout, '/tmp/gateway'), (error) => {
    assert.match(error.stderr, /Unexpected argument/);
    return true;
  });
});
