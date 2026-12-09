// Exercise installing rh-mod from a git marketplace checkout in a fresh Claude profile, without calling a model.
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { which } from './support/processes.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ID = 'rh@rh-mod';

const shellQuote = (value) => (/^[\w@%+=:,./-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'");

// Run a program to completion with optional standard input, and return how it ended.
function execute(argv, { cwd, env, input, timeoutMs }) {
  return new Promise((done, fail) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      fail(Error(argv[0] + ' ' + argv.slice(1, 3) + ' did not finish within ' + timeoutMs + ' ms'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text; });
    child.stdin.on('error', () => { /* The program may exit without reading its input. */ });
    child.stdin.end(input ?? '');
    child.on('error', (error) => { clearTimeout(timer); fail(error); });
    child.on('close', (code, signal) => { clearTimeout(timer); done({ status: code ?? signal, stdout, stderr }); });
  });
}

export async function check(base) {
  const project = join(base, 'app one');
  const other = join(base, 'app two');
  const profile = join(base, 'claude home');
  const binDir = join(base, 'bin');
  for (const directory of [project, other, profile, binDir]) mkdirSync(directory);
  const node = realpathSync(process.execPath);
  const claude = realpathSync(which('claude'));
  for (const [name, target] of [['node', node], ['claude', claude]]) symlinkSync(target, join(binDir, name));
  const fixture = join(ROOT, 'tests/stdio-fixture.mjs');
  const opencode = join(binDir, 'opencode');
  writeFileSync(opencode, `#!/bin/sh\nexec ${shellQuote(node)} ${shellQuote(fixture)} OpenCode "$@"\n`);
  chmodSync(opencode, 0o700);
  mkdirSync(join(binDir, 'codex')); // An executable directory is not an agent.
  writeFileSync(join(binDir, 'agy'), '', { mode: 0o600 });
  const calls = join(base, 'fixture-calls.jsonl');
  const env = {
    HOME: profile, CLAUDE_CONFIG_DIR: join(profile, '.claude'),
    PATH: [binDir, '/usr/bin', '/bin'].join(delimiter),
    RH_MOD_TEST_LOG: calls,
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '/src',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_API_KEY: 'sk-local-test',
  };

  async function run(argv, { cwd = project, input, overrides } = {}) {
    const result = await execute(argv, { cwd, input, env: { ...env, ...overrides }, timeoutMs: 30000 });
    if (result.status) throw Error(`${argv[0]} ${argv.slice(1, 3)} failed: ${result.stderr || result.stdout}`);
    return result.stdout;
  }
  const installed = async (options) => JSON.parse(await run([claude, 'plugin', 'list', '--json'], options)).filter((r) => r.id === PLUGIN_ID);
  const marketplaces = async (options) => JSON.parse(await run([claude, 'plugin', 'marketplace', 'list', '--json'], options));

  // Prepare a clean git clone of the repository in a path with spaces.
  let source = '/src';
  const dirty = (await run(['git', '--no-optional-locks', '-C', source, 'status', '--porcelain'])).trim();
  if (dirty) {
    const candidate = join(base, 'candidate');
    await run(['git', 'clone', '--no-hardlinks', source, candidate]);
    await run(['git', '-C', candidate, '--work-tree=' + source, 'add', '-A']);
    await run(['git', '-C', candidate, '-c', 'user.name=Install fixture', '-c', 'user.email=fixture@localhost',
      'commit', '-m', 'Disposable release candidate']);
    source = candidate;
  }
  const market = join(base, 'installed tools/rh-mod');
  mkdirSync(dirname(market), { recursive: true });
  await run(['git', 'clone', '--no-hardlinks', source, market]);

  await run([claude, 'plugin', 'validate', '--strict', market]);
  await run([claude, 'plugin', 'validate', '--strict', join(market, 'plugins/rh')]);
  const manifest = join(market, 'plugins/rh/.claude-plugin/plugin.json');
  const release = JSON.parse(readFileSync(manifest, 'utf8'));
  for (let i = 0; i < 2; i++) {
    await run([claude, 'plugin', 'marketplace', 'add', '--scope', 'local', market]);
    await run([claude, 'plugin', 'install', '--scope', 'local', PLUGIN_ID]);
  }
  const registered = await installed();
  assert.ok(registered.length === 1 && registered[0].scope === 'local');
  assert.equal(registered[0].version, release.version);
  assert.equal(realpathSync(registered[0].projectPath), project);
  assert.ok(!existsSync(join(project, '.claude/settings.json')));
  let plugin = registered[0].installPath;
  const db = join(profile, '.rh-mod/activity.sqlite');
  assert.ok(!existsSync(db) && !existsSync(calls));

  const gateway = async (operation, body = {}, options = {}) => JSON.parse(await run(
    [node, '--no-warnings', join(plugin, 'gateway/agents.mjs'), operation], { input: JSON.stringify(body), ...options }));

  const catalogs = await Promise.all(Array.from({ length: 4 }, () => gateway('catalog')));
  for (const catalog of catalogs) {
    assert.ok(!('mode' in catalog) && !('previewOnly' in catalog));
    assert.deepEqual(catalog.harnesses.filter((h) => h.found).map((h) => h.name), ['OpenCode', 'Claude']);
  }
  assert.ok(!existsSync(calls));
  const noteFind = join(ROOT, 'tests/fixtures/note-find');
  for (const name of readdirSync(noteFind)) if (name.endsWith('.mjs')) copyFileSync(join(noteFind, name), join(project, name));
  await run(['git', 'init', '-q']);
  await run(['git', 'add', 'find.mjs', 'find.test.mjs']);
  await run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', 'commit', '-qm', 'Note Find']);
  const assignments = ['fixture:implement-body', 'fixture:write-tests'].map((message, i) => ({
    route:{harness:'OpenCode', model:'test', workspace:'worktree'},
    message, waitMs:12000, requestId:'packed-agent-' + i,
  }));
  const [agent, secondAgent] = (await Promise.all(assignments.map(request => gateway('start', request)))).flat();
  const receipts = await Promise.all(assignments.map(({requestId}) => gateway('completion', {requests:[requestId]})));
  const agents = receipts.flatMap(receipt => receipt.agents);
  assert.deepEqual(agents.map(w => w.state), ['done', 'done'], JSON.stringify(receipts));
  assert.notEqual(agent.run, secondAgent.run);
  const [edit, testEdit] = agents.map(w => w.work);
  assert.notEqual(edit.worktreePath, testEdit.worktreePath);
  assert.equal(edit.base, testEdit.base);
  assert.deepEqual(edit.files, ['find.mjs']);
  assert.deepEqual(testEdit.files, ['body-search.test.mjs']);
  assert.equal(edit.uncommitted, true);
  assert.equal(testEdit.uncommitted, true);
  assert.ok(!existsSync(join(project, 'body-search.test.mjs')));
  assert.ok(!readFileSync(join(project, 'find.mjs'), 'utf8').includes('titleMatch'));
  const diff = await run(['git', '-C', edit.worktreePath, 'diff']);
  assert.ok(diff.includes('+++ b/find.mjs'));
  for (const completed of agents) {
    await run(['git', '-C', completed.work.worktreePath, 'add', '-A']);
    await run(['git', '-C', completed.work.worktreePath, '-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', 'commit', '-qm', 'Integrate edits']);
    await run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', 'merge', '-q', '--no-edit', completed.work.worktreeBranch]);
  }
  assert.ok((await run([node, '--test'])).includes('3'));
  assert.equal(await run(['git', 'diff', '--cached', '--name-only']), '');
  await gateway('list', { session: 'reconcile-merged' });
  assert.ok(!existsSync(edit.worktreePath));
  assert.ok(!existsSync(testEdit.worktreePath));
  const replies = await gateway('followup', { agentId: agent.id, message: 'Explain it', waitMs: 4000,
    requestId: 'packed-followup' });
  assert.equal(replies.length, 1);
  const [reply] = replies;
  assert.ok(reply.id === agent.id && reply.turnCount === 2);
  // The follow-up changed nothing, so the worktree it was given at the same path is gone again.
  assert.ok(reply.work.application === 'no changes' && reply.work.workspaceRemoved && !existsSync(edit.worktreePath), JSON.stringify(reply.work));

  // Only the version changes. Reopening the same schema preserves both turns.
  const beforeUpgrade = await gateway('status', {agentId:agent.id});
  assert.equal(beforeUpgrade.turns.length, 2);
  const upgraded = { ...release, version: release.version + '.1' };
  writeFileSync(manifest, JSON.stringify(upgraded));
  await run([claude, 'plugin', 'update', '--scope', 'local', PLUGIN_ID]);
  const [updated] = await installed();
  assert.equal(updated.version, upgraded.version);
  plugin = updated.installPath;
  const afterUpgrade = await gateway('status', {agentId:agent.id});
  assert.equal(afterUpgrade.turnCount, 2);
  assert.deepEqual(afterUpgrade.turns, beforeUpgrade.turns);

  // Simulate only Claude's auth responses. The installed gateway creates and saves the profile.
  const authBin = join(base, 'fixture auth');
  mkdirSync(authBin);
  const authStatus = JSON.stringify({authMethod:'claude.ai', loggedIn:true, email:'studio@fixture.invalid', orgId:'fixture'});
  writeFileSync(join(authBin, 'claude'), `#!/bin/sh
case "$1 $2" in
  'auth login') exit 0 ;;
  'auth status') printf '%s\\n' ${shellQuote(authStatus)} ;;
  *) exit 1 ;;
esac
`, {mode:0o700});
  const auth = {overrides:{PATH:[authBin, env.PATH].join(delimiter)}};
  const {attempt} = await gateway('claude-account', {action:'begin-login', name:'Studio'}, auth);
  const saved = await gateway('claude-account', {action:'add', name:'Studio', attempt}, auth);
  assert.equal(saved.added, attempt);
  const stored = new DatabaseSync(db, {readOnly:true});
  try {
    const {dir} = stored.prepare('SELECT dir FROM claude_profiles WHERE id=?').get(attempt);
    assert.equal(dir, join(dirname(db), 'claude-accounts', attempt));
    assert.ok(statSync(dir).isDirectory());
  } finally { stored.close(); }
  const freshRows = await gateway('start', { route: { harness: 'OpenCode', model: 'test', workspace: 'project' },
    message: 'Use the installed agent after upgrade.', waitMs: 5000 });
  assert.equal(freshRows.length, 1);
  const [fresh] = freshRows;
  assert.ok(fresh.state === 'done' && fresh.turns[0].reply === 'OpenCode fixture answer', JSON.stringify(fresh));
  assert.ok(readFileSync(calls, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .some((e) => e.method === 'session/prompt' && JSON.stringify(e).includes('after upgrade')));
  const missing = await execute([node, '--no-warnings', join(plugin, 'gateway/agents.mjs'), 'start'], {
    cwd: project, env, timeoutMs: 10000,
    input: JSON.stringify({ route: { harness: 'agy', model: 'test', workspace: 'project' }, message: 'Check this.' }),
  });
  assert.ok(missing.status && missing.stderr.includes('Install agy'), JSON.stringify(missing));
  await run([claude, 'plugin', 'uninstall', '--scope', 'local', PLUGIN_ID]);
  assert.equal((await installed()).length, 0);
  writeFileSync(manifest, JSON.stringify(release));
  await run([claude, 'plugin', 'install', '--scope', 'local', PLUGIN_ID]);
  assert.equal((await gateway('status', { agentId: agent.id })).turnCount, 2);

  // A second project can install by name from Claude's index without declaring a source.
  await run([claude, 'plugin', 'install', '--scope', 'local', PLUGIN_ID], { cwd: other });
  const active = await installed({ cwd: other });
  assert.deepEqual([...new Set(active.map((r) => r.projectPath))].sort(), [project, other].sort());
  assert.ok(active.every((r) => realpathSync(r.readFromFolder) === realpathSync(join(market, 'plugins/rh'))));
  await run([claude, 'plugin', 'uninstall', '--scope', 'local', PLUGIN_ID], { cwd: other });
  await run([claude, 'plugin', 'uninstall', '--scope', 'local', PLUGIN_ID], { cwd: project });
  await run([claude, 'plugin', 'marketplace', 'remove', 'rh-mod']);
  assert.equal((await installed()).length, 0);
  assert.ok(!(await marketplaces()).some((m) => m.name === 'rh-mod'));

  console.log('PASS · Clean git-marketplace install. Two OpenCode fixture writers, two private '
    + 'worktrees. Both results landed once, all three combined Note Find tests passed. A follow-up '
    + 'without edits left no worktree. Upgrade, uninstall, reinstall and marketplace removal preserved project history.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const directory = mkdtempSync(join(tmpdir(), 'rh package '));
  try {
    await check(realpathSync(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
