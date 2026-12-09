import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';

// Match Claude Code's native read-only Git posture (`--no-optional-locks` / `GIT_OPTIONAL_LOCKS=0`)
// so read-only checks never create `index.lock` and race with Git commands in the worktree.
export const gitOptions = [
  '--no-optional-locks',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
];

export function gitEnv() {
  const env = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_PREFIX'])
    delete env[key];
  return env;
}

const pathDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function decodePaths(bytes) {
  try {
    return pathDecoder.decode(bytes);
  } catch {
    throw Error('This Git result contains a filename that cannot be represented as UTF-8.');
  }
}

// Git's output may describe any number of paths. Read stdout to completion,
// keeping only the data the caller needs, and cap diagnostic storage without
// killing a Git operation that is still succeeding.
async function gitOutput(cwd, args, env, consume) {
  const child = spawn('git', [...gitOptions, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  exit.catch(() => { /* Handled when awaited below; avoids unhandled rejection if stdout aborts first. */ });
  const diagnostic = Buffer.alloc(16384);
  let length = 0;
  child.stderr.on('data', (chunk) => { length += chunk.copy(diagnostic, length); });
  try {
    for await (const chunk of child.stdout) consume(chunk);
    const { code, signal } = await exit;
    const stderr = diagnostic.toString('utf8', 0, length).trim();
    if (code === null) throw Error(stderr || 'Git was stopped by ' + signal + '.');
    return { status: code, stderr };
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    throw error;
  }
}

export function checkGit({ status, stderr }, args) {
  if (status !== 0) throw Error(stderr || 'Git ' + args[0] + ' exited with status ' + status + '.');
}

export async function git(cwd, args, extraEnv) {
  try {
    const env = { ...gitEnv(), ...extraEnv };
    const chunks = [];
    checkGit(await gitOutput(cwd, args, env, (chunk) => chunks.push(chunk)), args);
    const output = Buffer.concat(chunks);
    return args.includes('-z') ? decodePaths(output) : output.toString('utf8').trimEnd();
  } catch (error) {
    // Node reports a missing working directory as a missing git executable.
    if (error.code === 'ENOENT' && !(await lstat(cwd).catch(() => null)))
      throw Error('This directory no longer exists: ' + cwd);
    throw Error(String(error.stderr || error.message).trim().slice(0, 1200));
  }
}

// Read NUL-separated records without keeping the encoded path listing as well as
// the parsed result. A Git filename must survive decoding exactly.
export async function gitFields(cwd, args, env, field) {
  let carry = Buffer.alloc(0);
  const result = await gitOutput(cwd, args, env, (chunk) => {
    let at = 0;
    for (let end; (end = chunk.indexOf(0, at)) >= 0; at = end + 1) {
      const bytes = chunk.subarray(at, end);
      field(decodePaths(carry.length ? Buffer.concat([carry, bytes]) : bytes));
      carry = Buffer.alloc(0);
    }
    if (at < chunk.length) carry = Buffer.concat([carry, chunk.subarray(at)]);
  });
  if (carry.length) field(decodePaths(carry));
  return result;
}

// A directory that is no longer a repository holds no Git state for the mod to remove.
export async function inRepository(repo, operation) {
  try {
    await operation();
  } catch (error) {
    if (!/no longer exists|not a git repository|is not a working tree/.test(error.message)) throw error;
  }
}

export async function isAncestor(repo, ancestor, descendant) {
  const { status } = await gitOutput(repo, ['merge-base', '--is-ancestor', ancestor, descendant], gitEnv(), () => {});
  return status === 0;
}

export async function rawDiff(repo, from, to, findRenames = false) {
  const args = ['diff', '--raw', '-z', '--no-abbrev', '--no-color',
    findRenames ? '--find-renames' : '--no-renames', '--ignore-submodules=none', from, to, '--'];
  const rows = [];
  let row;
  checkGit(await gitFields(repo, args, gitEnv(), (field) => {
    if (!row) {
      const [oldMode, newMode, oldSha, newSha, status] = field.slice(1).split(' ');
      if (!status) throw Error('Git did not return a valid change record.');
      row = { oldMode, newMode, oldSha, newSha, status, renamed: status.startsWith('R') };
      return;
    }
    if (row.source === undefined) {
      row.source = field;
      if (row.renamed) return;
    }
    row.destination = row.renamed ? field : row.source;
    rows.push(row);
    row = undefined;
  }), args);
  if (row) throw Error('Git did not finish its change record.');
  return rows;
}

export const inspect = (path) => lstat(path).catch((error) => {
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  return null;
});
