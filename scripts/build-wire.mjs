// Rebuild the gateway wire from the source in this checkout.
import { build } from 'esbuild';
import { realpath, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = fileURLToPath(new URL('../', import.meta.url));
const gateway = fileURLToPath(new URL('./wire/', import.meta.url));
const { values } = parseArgs({ options: { metafile: { type: 'boolean' } } });
const { metafile, outputFiles } = await build({
  absWorkingDir: gateway,
  stdin: {
    contents: `
export {JsonRpcConnection, OversizedReply, LineFramer, lineFrames, jsonPrefix, displayedBytes,
  DEFAULT_MAX_LINE_BYTES, OVERSIZED_PREFIX_BYTES} from './src/adapters/acp/jsonrpc.ts';
export {spawnHarness,stopChild} from './src/process/spawn.ts';
export {initializeParams,turnStartParams,turnInterruptParams} from './src/adapters/codex/app-server-wire.ts';
export {CodexTurnUsage} from './src/adapters/codex/turn-usage.ts';
export {StreamMapper} from './src/adapters/claude-code/stream.ts';
export {claudeCodeLogin} from './src/contract/harness-offer.ts';
export {CLIENT_CAPABILITIES} from './src/adapters/acp/protocol.ts';
`,
    resolveDir: gateway,
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  tsconfigRaw: {},
  legalComments: 'eof',
  banner: { js: '// Generated for rh-mod by scripts/build-wire.mjs.' },
  outfile: fileURLToPath(new URL('../plugins/rh/gateway/wire.mjs', import.meta.url)),
  metafile: true,
  write: false,
});

const checkout = await realpath(root);
for (const [input, { imports }] of Object.entries(metafile.inputs)) {
  if (input !== '<stdin>') {
    const path = await realpath(resolve(gateway, input));
    const rel = relative(checkout, path);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
      throw Error('Wire build input outside the repository: ' + input);
  }
  for (const item of imports) {
    if (item.external && !isBuiltin(item.path))
      throw Error('Wire build has an external import: ' + item.path);
  }
}

for (const { path, contents } of outputFiles) await writeFile(path, contents);
if (values.metafile) console.log(JSON.stringify(metafile));
