import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';

const directory = new URL('./', import.meta.url);

// An installed plugin need not have Git metadata. Fingerprint the shipped gateway modules.
export function gatewayCodeRevision() {
  try {
    const names = readdirSync(directory).filter(name => name.endsWith('.mjs')).sort();
    const hash = createHash('sha256');
    for (const name of names) {
      const code = readFileSync(new URL(encodeURIComponent(name), directory));
      hash.update(name + '\0').update(createHash('sha256').update(code).digest());
    }
    return 'sha256:' + hash.digest('hex');
  } catch { return null; }
}
