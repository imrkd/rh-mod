import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

// RH_MOD_HOME moves the activity database, worktrees, saved Claude account profiles and other mod-owned data.
export function dataFolder(env = process.env) {
  return resolve(env.RH_MOD_HOME || join(homedir(), '.rh-mod'));
}
