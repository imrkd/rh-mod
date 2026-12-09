import { constants, readFileSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

export const pluginVersion = JSON.parse(
  readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'),
).version;

export const builtins = {
  Codex: ['codex', 'app-server', '--listen', 'stdio://'],
  OpenCode: ['opencode', 'acp'],
  agy: ['agy', 'acp'],
  Claude: ['claude'],
};

// Discovery checks files only. Opening a pane must never start a CLI or probe its login.
export async function installedHarnesses() {
  const dirs = [...new Set((process.env.PATH || '').split(delimiter).filter(Boolean))];
  return Promise.all(
    Object.entries(builtins).map(async ([name, [binary]]) => {
      for (const dir of dirs) {
        const file = join(dir, binary);
        try {
          await access(file, constants.X_OK);
          if ((await stat(file)).isFile()) return { name, found: true };
        } catch (error) {
          if (!['ENOENT', 'EACCES', 'ENOTDIR', 'ELOOP', 'EPERM'].includes(error.code)) throw error;
        }
      }
      return { name, found: false };
    }),
  );
}
