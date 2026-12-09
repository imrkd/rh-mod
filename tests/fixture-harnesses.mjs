// Expose protocol fixtures as executables in one disposable project's PATH.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function installFixtureHarnesses(bin) {
  await mkdir(bin, { recursive: true });
  const fixture = fileURLToPath(new URL('./stdio-fixture.mjs', import.meta.url));
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  // Every entry is a new script of this fixture, never a link to an installed program: a
  // later write through a link would replace the developer's own tool.
  await writeFile(join(bin, 'node'), '#!/bin/sh\nexec ' + quote(process.execPath) + ' "$@"\n', { mode: 0o700, flag: 'wx' });
  for (const [command, harness] of [['agy', 'agy'], ['opencode', 'OpenCode'], ['codex', 'Codex']]) {
    const script = '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + ' ' + harness + ' "$@"\n';
    await writeFile(join(bin, command), script, { mode: 0o700, flag: 'wx' });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await installFixtureHarnesses(process.argv[2]);
