// A disposable Git project, store and PATH for tests that drive the gateway command the way
// the mod does. Every harness is the protocol fixture. Nothing outside the temporary
// directory is written, and no installed program is linked or wrapped.
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const gateway = fileURLToPath(new URL('../../plugins/rh/gateway/agents.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('../stdio-fixture.mjs', import.meta.url));
const quote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";
const committer = ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid'];

export async function gatewayProject(t, { entrypoint = gateway } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rh-mod-gateway-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'), bin = join(dir, 'bin'), log = join(dir, 'events');
  await Promise.all([mkdir(root), mkdir(bin), writeFile(log, '')]);
  for (const [command, harness] of [['codex', 'Codex'], ['opencode', 'OpenCode'], ['agy', 'agy']])
    await writeFile(join(bin, command),
      '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + ' ' + harness + ' "$@"\n', { mode: 0o700, flag: 'wx' });
  const env = {
    HOME: dir, TMPDIR: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), RH_MOD_HOME: join(dir, 'rh-mod'), RH_MOD_TEST_LOG: log,
    NODE_OPTIONS: '--import=' + fileURLToPath(new URL('./no-network-fetch.mjs', import.meta.url)),
    PATH: bin + ':' + dirname(process.execPath) + ':/usr/bin:/bin',
  };
  const store = env.RH_MOD_HOME;
  const git = (...args) => execFileSync('git', [...committer, ...args], { cwd: root, env, encoding: 'utf8', stdio: 'pipe' }).trimEnd();
  git('init', '-q');
  git('commit', '-qm', 'Initial', '--allow-empty');
  // `extraEnv` reaches only this one gateway process.
  const call = (action, body = {}, extraEnv = {}) => new Promise((ok, fail) => {
    const child = execFile(process.execPath, ['--no-warnings', entrypoint, action], { env: { ...env, ...extraEnv }, cwd: root, timeout: 20000 },
      (error, stdout, stderr) => (error ? fail(Object.assign(Error(stderr || error.message), { signal: error.signal })) : ok(JSON.parse(stdout))));
    child.stdin.end(JSON.stringify(body));
  });
  const write = async (path, text, folder = root) => {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), text);
  };
  const read = (path, folder = root) => readFile(join(folder, path), 'utf8');
  const commit = (message) => { git('add', '-A'); git('commit', '-qm', message); };
  const writer = { harness: 'Codex', model: 'test', workspace: 'worktree' };
  // Start one agent in a private worktree and wait for its turn to end.
  const start = async (message, body = {}) => (await call('start', { message, route: writer, waitMs: 8000, ...body }))[0];
  const followUp = async (agent, message, body = {}) => (await call('followup', { agentId: agent.id, message, waitMs: 8000, ...body }))[0];
  // Start a agent whose turn stays open after any fixture edits, and wait until the harness has it.
  const startHeld = async (message, body = {}) => {
    const [held] = await call('start', { message: message + ' keep waiting', route: writer, ...body });
    let active = held;
    for (let i = 0; i < 80 && !active.usage; i++) active = await call('status', { agentId: held.id, waitMs: 100 });
    if (!active.usage) throw Error('The fixture harness never accepted the turn: ' + JSON.stringify(active));
    return active;
  };
  // Start an agent in a private worktree, or follow one up, with a turn that stays open until
  // `finish`. In between a test edits `tree` the way the harness's own tools would. An agent
  // that ends a turn without edits has no worktree left to edit.
  const open = async (action, message, body) => {
    const gate = join(dir, 'gate-' + randomUUID());
    const [held] = await call(action, { message: message + ' fixture:until=' + gate, summary: message, ...body });
    let active = held;
    for (let i = 0; i < 80 && !(active.usage && active.state === 'running'); i++) active = await call('status', { agentId: held.id, waitMs: 100 });
    if (!active.usage) throw Error('The fixture harness never accepted the turn: ' + JSON.stringify(active));
    return { ...active, tree: join(store, 'worktrees', held.id), gate };
  };
  const startOpen = (message, body = {}) => open('start', message, { route: writer, ...body });
  const followUpOpen = (agent, message, body = {}) => open('followup', message, { agentId: agent.id, ...body });
  const finish = async (agent) => {
    await writeFile(agent.gate, '');
    return call('status', { agentId: agent.id, waitMs: 8000 });
  };
  const database = () => {
    const db = new DatabaseSync(join(store, 'activity.sqlite'));
    // Match openDatabase so test helper writes wait on concurrent runner heartbeats instead of failing immediately with SQLITE_BUSY.
    db.exec('PRAGMA busy_timeout=5000');
    t.after(() => { try { db.close(); } catch {} });
    return db;
  };
  // What the mod has left in the repository and in its store.
  const leftovers = async () => {
    const list = (folder) => readdir(join(store, folder)).then((names) => names.sort(), () => []);
    return {
      registered: git('worktree', 'list', '--porcelain').split('\n')
        .filter((line) => line.startsWith('worktree ')).slice(1).map((line) => basename(line)).sort(),
      refs: git('for-each-ref', '--format=%(refname)', 'refs/rh').split('\n').filter(Boolean),
      branches: git('for-each-ref', '--format=%(refname:short)', 'refs/heads/rh').split('\n').filter(Boolean),
      worktrees: await list('worktrees'),
    };
  };
  const events = async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  return { dir, root, env, store, git, call, write, read, commit, start, followUp, startHeld, startOpen, followUpOpen, finish, database, leftovers, events };
}
