import './support/container-only.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('plugin, marketplace, root package, lockfile, and LICENSE agree on one version and MIT license', async () => {
  const plugin = JSON.parse(await readFile(join(ROOT, 'plugins/rh/.claude-plugin/plugin.json'), 'utf8'));
  const marketplace = JSON.parse(await readFile(join(ROOT, '.claude-plugin/marketplace.json'), 'utf8'));
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(ROOT, 'package-lock.json'), 'utf8'));
  const [rootLicense, pluginLicense] = await Promise.all([
    readFile(join(ROOT, 'LICENSE'), 'utf8'),
    readFile(join(ROOT, 'plugins/rh/LICENSE'), 'utf8'),
  ]);
  const version = plugin.version;
  assert.ok(version);
  assert.equal(plugin.name, 'rh');
  assert.equal(plugin.license, 'MIT');
  assert.equal(marketplace.name, 'rh-mod');
  assert.equal(marketplace.version, version);
  assert.equal(marketplace.plugins.length, 1);
  assert.equal(marketplace.plugins[0].name, 'rh');
  assert.equal(marketplace.plugins[0].source, './plugins/rh');
  assert.equal(marketplace.plugins[0].version, version);
  assert.equal(marketplace.plugins[0].license, 'MIT');
  assert.equal(pkg.version, version);
  assert.equal(pkg.license, 'MIT');
  assert.equal(lock.version, version);
  assert.equal(lock.packages?.['']?.version, version);
  assert.equal(lock.packages?.['']?.license, 'MIT');
  assert.equal(pluginLicense, rootLicense);
});
