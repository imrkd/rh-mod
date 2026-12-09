// Keep a harness's home and sign-in folders unchanged, except for its own configuration override.
import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';

type StopResult = { pid?: number } & (
  { kind: 'already-exited' | 'stopped' | 'still-running' } | { kind: 'killed'; afterMs: number }
);

/** Keys that locate a home, the account, or a folder where credentials and keyrings live, for every harness. */
function isHomeKey(key: string): boolean {
  return /^(HOME|USER|LOGNAME|USERPROFILE|HOMEDRIVE|HOMEPATH)$/.test(key) || key.startsWith('XDG_');
}

/**
 * Per harness, the variables that locate its sign-in data. Codex keeps its sign-in under CODEX_HOME.
 * Claude Code keeps its credentials in CLAUDE_CONFIG_DIR on Linux, and OpenCode its configuration in
 * OPENCODE_CONFIG_DIR (its data is under XDG_DATA_HOME, refused with every XDG_*). Every start is
 * refused a change to ANY of these, whatever the harness, except the harness's own isolation
 * variable (OWN_ISOLATION_KEY): a harness handed another's sign-in folder, or an unknown id, gets
 * past nothing.
 */
const SIGN_IN_KEYS: Readonly<Record<string, readonly string[]>> = {
  'claude-code': ['CLAUDE_CONFIG_DIR'],
  codex: ['CODEX_HOME'],
  opencode: ['OPENCODE_CONFIG_DIR'],
};

/**
 * The one variable a harness's own configuration is redirected with, allowed for that harness only.
 * Codex has none: CODEX_HOME holds its configuration and its sign-in together.
 */
const OWN_ISOLATION_KEY: Readonly<Record<string, string>> = {
  'claude-code': 'CLAUDE_CONFIG_DIR',
  opencode: 'OPENCODE_CONFIG_DIR',
};

const ALL_SIGN_IN_KEYS: ReadonlySet<string> = new Set(Object.values(SIGN_IN_KEYS).flat());

/** A harness id as the tables hold it: trimmed and lower-case. */
function harnessKey(harness: string): string {
  return harness.trim().toLowerCase();
}

/** Whether a start of `harness` must keep `key` as the gateway has it. */
function isGuardedKey(harness: string, key: string): boolean {
  if (isHomeKey(key)) return true;
  return ALL_SIGN_IN_KEYS.has(key) && OWN_ISOLATION_KEY[harnessKey(harness)] !== key;
}

const CONFIG_HINT: Record<string, string> = {
  'claude-code': 'Redirect its configuration with CLAUDE_CONFIG_DIR only.',
  codex: 'Codex keeps its configuration and sign-in together. It uses the CODEX_HOME inherited by the mod.',
  opencode: 'Redirect its configuration with OPENCODE_CONFIG_DIR only.',
};

/** A copy of `base` without the gateway's own credentials: the environment of every child the gateway starts. */
function childEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of Object.keys(env)) if (/^RH_MOD_.*(TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL)/i.test(k)) delete env[k];
  return env;
}

class HomeRedirectRefused extends Error {
  constructor(readonly harness: string, readonly keys: string[]) {
    super(
      `Could not start ${harness}: changing ${keys.join(', ')} would redirect the agent's home or sign-in folders. ` +
        (CONFIG_HINT[harnessKey(harness)] ?? "Redirect its configuration with the coding agent's own configuration variable only."),
    );
    this.name = 'HomeRedirectRefused';
  }
}

/**
 * The child's environment: `base` (default this process's) with `extra` on top, without the
 * gateway's own credentials. Throws HomeRedirectRefused when that would set,
 * change or remove (an `undefined` value) a home key or one of the harness's sign-in keys.
 */
function harnessEnv(
  harness: string,
  extra: Record<string, string | undefined> = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const changed = Object.keys(extra).filter((k) => isGuardedKey(harness, k) && extra[k] !== base[k]).sort();
  if (changed.length) throw new HomeRedirectRefused(harness, changed);
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return childEnv(env);
}

export function spawnHarness(
  harness: string,
  bin: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string | undefined>; stdio: StdioOptions },
): ChildProcess {
  return spawn(bin, args, { cwd: opts.cwd, env: harnessEnv(harness, opts.env), stdio: opts.stdio });
}

/** How long a harness gets to exit after SIGTERM before it is killed. */
const STOP_GRACE_MS = 5000;
/** How long the exit is awaited after SIGKILL before the process is reported still running. */
const KILL_CONFIRM_MS = 2000;

/**
 * The one way a started harness is stopped: SIGTERM, up to `graceMs` for it to exit, then SIGKILL and
 * up to `confirmMs` for the exit to be seen. Signals go only through the child handle, which sends
 * nothing once its own process has exited, so a reused process id is never signalled. The result is
 * what was observed; nothing is claimed that was not seen.
 */
export async function stopChild(child: ChildProcess, graceMs = STOP_GRACE_MS, confirmMs = KILL_CONFIRM_MS): Promise<StopResult> {
  const pid = child.pid !== undefined ? { pid: child.pid } : {};
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (exited()) return { kind: 'already-exited', ...pid };
  const gone = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const within = (ms: number) => new Promise<boolean>((resolve) => {
    const t = setTimeout(() => resolve(exited()), ms);
    void gone.then(() => { clearTimeout(t); resolve(true); });
  });
  child.kill('SIGTERM');
  if (await within(graceMs)) return { kind: 'stopped', ...pid };
  child.kill('SIGKILL');
  if (await within(confirmMs)) return { kind: 'killed', afterMs: graceMs, ...pid };
  return { kind: 'still-running', ...pid };
}
