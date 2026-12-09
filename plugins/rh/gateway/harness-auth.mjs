import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonicalHarnessName } from '../models.js';
import { signedOutMessage } from '../signed-out.js';

export const harnessAuthSchema =
  'CREATE TABLE IF NOT EXISTS harness_auth (harness TEXT PRIMARY KEY, status TEXT NOT NULL, checked INTEGER NOT NULL)';

export class SignedOutError extends Error {
  constructor(harness, options = {}) {
    super(signedOutMessage(harness, options));
    this.name = 'SignedOutError';
    this.harness = harness;
    this.savedClaude = Boolean(options.savedClaude);
  }
}

// Check only whether OpenCode's auth file exists on disk; never open or read its contents.
export async function hasOpenCodeAuthFile() {
  const base = process.env.XDG_DATA_HOME || join(homedir(), '.local/share');
  try {
    await access(join(base, 'opencode', 'auth.json'), constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizeHarness(name) {
  if (name === 'Claude Code') return 'Claude';
  return canonicalHarnessName(String(name || '').trim());
}

export function harnessAuth(db) {
  const q = (sql) => db.prepare(sql);
  const set = (name, status) => {
    const harness = normalizeHarness(name);
    if (!harness) return;
    if (status === 'signed out') {
      q(`INSERT INTO harness_auth VALUES(?,?,?) ON CONFLICT(harness)
        DO UPDATE SET status=excluded.status, checked=excluded.checked`)
        .run(harness, 'signed out', Date.now());
    } else if (status === 'ready') {
      q('DELETE FROM harness_auth WHERE harness=?').run(harness);
    }
  };
  const isSignedOut = (name) => {
    const harness = normalizeHarness(name);
    return Boolean(harness && q("SELECT 1 FROM harness_auth WHERE harness=? AND status='signed out'").get(harness));
  };
  const listSignedOut = () =>
    q("SELECT harness FROM harness_auth WHERE status='signed out' ORDER BY harness").all().map((row) => row.harness);
  const clear = (name) => set(name, 'ready');
  return { set, isSignedOut, listSignedOut, clear };
}
