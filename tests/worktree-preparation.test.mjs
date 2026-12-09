// A new worktree is runnable with no project configuration. These drive the gateway
// command with real Git and the package managers installed on this machine. No test
// needs the network: each dependency is a tarball or wheel inside the fixture project.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installFixtureHarnesses } from './fixture-harnesses.mjs';
import { prepareWorkspace } from '../plugins/rh/gateway/worktree-preparation.mjs';

const gateway = fileURLToPath(new URL('../plugins/rh/gateway/agents.mjs', import.meta.url));
const nodeBin = dirname(process.execPath);
const header = 'This worktree was prepared before your assignment:';
// What an agent is told on its first turn in a worktree, between the preparation note and its assignment.
const told = 'You are working in a linked Git worktree on your own branch of the developer’s repository. The files in it are yours to change. ' +
  'Stashes, branches, tags and Git configuration are shared with the developer’s repository, so a stash you make or drop, or another branch you move or delete, is the developer’s too.';
const assigned = (note, message) => [note, told, message].filter(Boolean).join('\n\n');
const quote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";
const committer = ['-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid'];

// Where a real package manager lives, looked up in the developer's own environment.
function locate(command) {
  try {
    if (command === 'uv') {
      const viaPyenv = execFileSync('pyenv', ['which', 'uv'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (viaPyenv) return viaPyenv;
    }
  } catch {}
  try {
    return execFileSync('/bin/sh', ['-c', 'command -v ' + command], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

// A disposable project, store and PATH. `wrap` names package managers whose calls are
// logged before the real one runs. `shims` puts a script in a manager's place.
async function withProject(t, { tools = [], wrap = [], shims = {} } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rh-mod-prepare-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project'), bin = join(dir, 'bin'), calls = join(dir, 'installs.log'), log = join(dir, 'events');
  await mkdir(root);
  await installFixtureHarnesses(bin);
  await writeFile(calls, '');
  await writeFile(log, '');
  const real = {};
  // Every entry is a new script of this fixture. A link to the real program would let a
  // later write through it replace the developer's own package manager.
  const script = (tool, body) => writeFile(join(bin, tool), '#!/bin/sh\n' + body + '\n', { mode: 0o700, flag: 'wx' });
  for (const tool of tools) {
    real[tool] = locate(tool);
    if (real[tool] && !shims[tool])
      await script(tool, (wrap.includes(tool) ? 'echo "' + tool + ' $* in $PWD" >> ' + quote(calls) + '\n' : '') +
        'exec ' + quote(real[tool]) + ' "$@"');
  }
  for (const [tool, body] of Object.entries(shims))
    await script(tool, 'echo "' + tool + ' $* in $PWD" >> ' + quote(calls) + '\n' + body);
  const env = {
    HOME: dir, TMPDIR: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), RH_MOD_HOME: join(dir, 'rh-mod'), RH_MOD_TEST_LOG: log,
    // npm and corepack sit beside node. Only the managers a test names are on the PATH.
    PATH: bin + (tools.some((tool) => ['npm', 'pnpm', 'yarn'].includes(tool)) ? ':' + nodeBin : '') + ':/usr/bin:/bin',
    // Corepack serves pnpm and yarn from the developer's cache and never downloads.
    COREPACK_HOME: process.env.COREPACK_HOME || join(homedir(), '.cache/node/corepack'),
    // npm answers from what the fixture holds and never asks the registry.
    npm_config_offline: 'true',
    COREPACK_ENABLE_NETWORK: '0', COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    UV_OFFLINE: '1', UV_PYTHON_DOWNLOADS: 'never',
  };
  const git = (...args) => execFileSync('git', [...committer, ...args], { cwd: root, env, encoding: 'utf8' });
  git('init', '-q');
  const call = (action, body = {}, cwd = root) => new Promise((ok, fail) => {
    const child = execFile(process.execPath, ['--no-warnings', gateway, action], { env, cwd, timeout: 60000 },
      (error, stdout, stderr) => (error ? fail(Error(stderr || error.message)) : ok(JSON.parse(stdout))));
    child.stdin.end(JSON.stringify(body));
  });
  const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: 'pipe' });
  return {
    dir, root, bin, env, git, call, run,
    write: async (path, text, options) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text, options);
    },
    commit: () => { git('add', '-A'); git('commit', '-qm', 'Fixture', '--allow-empty'); },
    start: async (message, step = {}, body = {}) => (await call('start', { message, waitMs: 45000, ...body,
      route: { harness: 'Codex', model: 'test', workspace: 'worktree', ...step } }))[0],
    installs: async () => (await readFile(calls, 'utf8')).split('\n').filter((line) => line && !/ (test|pack|--version)\b/.test(line)),
    // The text each turn's agent received.
    prompts: async () => (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
      .filter((event) => event.method === 'turn/start').map((event) => event.params.input[0].text),
    checkout: () => git('status', '--porcelain', '--untracked-files=all', '--ignored'),
    works: (command) => {
      try {
        run(command, ['--version']);
        return true;
      } catch {
        return false;
      }
    },
  };
}

// A project whose test script needs one dependency, packed as a tarball inside the project.
async function dependentProject(project, { ignore = 'node_modules/\n' } = {}) {
  await project.write('vendor/dep/package.json', JSON.stringify({ name: 'dep', version: '1.0.0', main: 'index.js' }));
  await project.write('vendor/dep/index.js', "module.exports = 'dep-value';\n");
  execFileSync(join(nodeBin, 'npm'), ['pack', '--silent', '--pack-destination', '..'],
    { cwd: join(project.root, 'vendor/dep'), env: { ...project.env, PATH: nodeBin + ':/usr/bin:/bin' } });
  await rm(join(project.root, 'vendor/dep'), { recursive: true });
  await project.write('package.json', JSON.stringify({ name: 'app', version: '1.0.0', private: true,
    scripts: { test: 'node test.js' }, dependencies: { dep: 'file:vendor/dep-1.0.0.tgz' } }, null, 2));
  await project.write('test.js', "const value = require('dep');\nif (value !== 'dep-value') process.exit(1);\nconsole.log('project test passed with ' + value);\n");
  await project.write('.gitignore', ignore);
}
const lockWithNpm = (project) => execFileSync(join(nodeBin, 'npm'), ['install', '--package-lock-only', '--silent'],
  { cwd: project.root, env: { ...project.env, PATH: nodeBin + ':/usr/bin:/bin' } });
const requiresDep = (project, folder) =>
  execFileSync(process.execPath, ['-e', "process.stdout.write(require('dep'))"], { cwd: folder, env: project.env, encoding: 'utf8' });
async function tree(folder) {
  const names = [];
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    names.push(path + ' ' + (await lstat(path)).mtimeMs);
  }
  return names.sort();
}

test('an agent in a fresh worktree runs the project’s test script against its installed dependency, with no configuration', async (t) => {
  const project = await withProject(t, { tools: ['npm'] });
  await dependentProject(project);
  lockWithNpm(project);
  project.commit();
  // The developer has installed in their own checkout.
  project.run('npm', ['ci', '--silent']);
  const before = [project.checkout(), await tree(join(project.root, 'node_modules')), (await stat(join(project.root, 'node_modules'))).mtimeMs];

  const agent = await project.start('fixture:project-test');
  assert.equal(agent.state, 'done', agent.error);
  const worktree = agent.work.worktreePath;
  assert.equal(await readFile(join(worktree, 'test-output.txt'), 'utf8'), 'project test passed with dep-value\n');
  assert.equal(requiresDep(project, worktree), 'dep-value');
  // The dependency is the worktree's own copy, not a link into the checkout.
  assert.ok((await lstat(join(worktree, 'node_modules'))).isDirectory());
  assert.equal(await realpath(join(worktree, 'node_modules/dep/index.js')), join(worktree, 'node_modules/dep/index.js'));
  assert.deepEqual(agent.work.files, ['test-output.txt']);

  const note = agent.work.preparation;
  assert.match(note, /^This worktree was prepared before your assignment:\n- Ran “npm ci” in the worktree root \(\d+ s\)\. Dependencies are installed\.\n- The project’s build script was not run\. Run it yourself if the task needs built output\.$/);
  assert.deepEqual(await project.prompts(), [assigned(note, 'fixture:project-test')]);
  assert.deepEqual([project.checkout(), await tree(join(project.root, 'node_modules')), (await stat(join(project.root, 'node_modules'))).mtimeMs], before);
});

for (const source of ['.gitignore', 'info/exclude', 'the global ignore file'])
  test('.worktreeinclude copies env files ignored through ' + source + ' without counting them as edits', async (t) => {
    const project = await withProject(t);
    const rules = '.env*\n!.env.example\nnode_modules/\n';
    if (source === '.gitignore') await project.write('.gitignore', rules);
    else if (source === 'info/exclude') await project.write('.git/info/exclude', rules);
    else {
      await mkdir(join(project.dir, '.config/git'), { recursive: true });
      await writeFile(join(project.dir, '.config/git/ignore'), rules);
    }
    await project.write('.worktreeinclude', '.env*\n');
    await project.write('.env.example', 'TOKEN=\n');
    await project.write('src/app.js', 'run();\n');
    project.commit();
    await project.write('.env', 'TOKEN=root-secret-value\n', { mode: 0o600 });
    await chmod(join(project.root, '.env'), 0o600);
    await utimes(join(project.root, '.env'), new Date('2026-01-02T03:04:05Z'), new Date('2026-01-02T03:04:05Z'));
    await project.write('apps/web/.env.local', 'TOKEN=nested-secret-value\n');
    await project.write('node_modules/pkg/.env', 'TOKEN=dependency-secret-value\n');
    await symlink('.env', join(project.root, '.env.production'));
    const before = project.checkout();

    const agent = await project.start('fixture:partial');
    assert.equal(agent.state, 'done', agent.error);
    const worktree = agent.work.worktreePath;
    assert.equal(await readFile(join(worktree, '.env'), 'utf8'), 'TOKEN=root-secret-value\n');
    const copied = await lstat(join(worktree, '.env'));
    assert.equal(copied.mode & 0o777, 0o600);
    assert.equal(copied.mtimeMs, Date.parse('2026-01-02T03:04:05Z'));
    assert.equal(await readFile(join(worktree, 'apps/web/.env.local'), 'utf8'), 'TOKEN=nested-secret-value\n');
    assert.equal(await readFile(join(worktree, '.env.example'), 'utf8'), 'TOKEN=\n');
    await assert.rejects(lstat(join(worktree, 'node_modules')), { code: 'ENOENT' });
    await assert.rejects(lstat(join(worktree, '.env.production')), { code: 'ENOENT' });

    const note = header + '\n- Copied 2 git-ignored files matched by .worktreeinclude.' +
      '\n- Left out 1 file under node_modules or a Python virtual environment. Dependencies are installed, never copied.' +
      '\n- Left out 1 symbolic link: .env.production.';
    assert.equal(agent.work.preparation, note);
    assert.deepEqual(await project.prompts(), [assigned(note, 'fixture:partial')]);

    // The agent's result holds its edit and nothing that Git ignores.
    assert.deepEqual(agent.work.files, ['partial.txt']);
    assert.equal(project.run('git', ['status', '--porcelain'], worktree).trim(), '?? partial.txt');
    assert.doesNotMatch(JSON.stringify(agent), /secret-value/);
    assert.equal(project.checkout(), before);
  });

test('a .worktreeinclude file whose ignore rule lives in an ignored file is kept out of the worktree and the revision', async (t) => {
  const project = await withProject(t);
  await project.write('.worktreeinclude', 'conf/.env\n');
  await project.write('conf/app.json', '{}\n');
  project.commit();
  // The folder ignores its own .gitignore, so the worktree never receives the rule.
  await project.write('conf/.gitignore', '.env\n.gitignore\n');
  await project.write('conf/.env', 'TOKEN=secret-value\n');
  const agent = await project.start('fixture:partial');
  assert.equal(agent.state, 'done', agent.error);
  await assert.rejects(lstat(join(agent.work.worktreePath, 'conf/.env')), { code: 'ENOENT' });
  assert.deepEqual(agent.work.files, ['partial.txt']);
  assert.equal(agent.work.preparation, header +
    '\n- Left out 1 file that Git does not ignore in this worktree. A copy there would be recorded as your edits.');
});

test('.worktreeinclude copies matching ignored files only, and stops at its limit', async (t) => {
  const project = await withProject(t);
  await project.write('.gitignore', 'config/local.json\n*.pem\nbig/\nnode_modules/\n');
  await project.write('.worktreeinclude', '# local settings\nconfig/local.json\n*.pem\ndocs/tracked.md\nnotes.txt\nbig/\n');
  await project.write('docs/tracked.md', 'Tracked\n');
  project.commit();
  await project.write('config/local.json', '{"port":4100}\n');
  await project.write('certs/dev.pem', 'PEM\n', { mode: 0o600 });
  await project.write('notes.txt', 'Untracked and not ignored\n');
  await project.write('node_modules/pkg/key.pem', 'PEM\n');
  await project.write('big/small.txt', 'Small\n');
  // One byte over the limit, without writing two gibibytes.
  await project.write('big/huge.bin', '');
  await truncate(join(project.root, 'big/huge.bin'), 2 * 1024 ** 3 + 1);
  const before = project.checkout();

  const agent = await project.start('fixture:partial');
  assert.equal(agent.state, 'done', agent.error);
  const worktree = agent.work.worktreePath;
  assert.equal(await readFile(join(worktree, 'config/local.json'), 'utf8'), '{"port":4100}\n');
  assert.equal(await readFile(join(worktree, 'certs/dev.pem'), 'utf8'), 'PEM\n');
  assert.equal((await lstat(join(worktree, 'certs/dev.pem'))).mode & 0o777, 0o600);
  assert.equal(await readFile(join(worktree, 'big/small.txt'), 'utf8'), 'Small\n');
  await assert.rejects(lstat(join(worktree, 'big/huge.bin')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(worktree, 'node_modules')), { code: 'ENOENT' });
  // Committed tracked files come from HEAD; untracked non-ignored files are not copied.
  assert.equal(await readFile(join(worktree, 'docs/tracked.md'), 'utf8'), 'Tracked\n');
  await assert.rejects(lstat(join(worktree, 'notes.txt')), { code: 'ENOENT' });
  assert.equal(agent.work.preparation, header +
    '\n- Copied 3 git-ignored files matched by .worktreeinclude.' +
    '\n- Left out 1 file matched by .worktreeinclude: the copy stops at 50,000 files or 2 GiB.' +
    '\n- Left out 1 file under node_modules or a Python virtual environment. Dependencies are installed, never copied.');
  assert.deepEqual(agent.work.files, ['partial.txt']);
  assert.equal(project.run('git', ['status', '--porcelain'], worktree).trim(), '?? partial.txt');
  assert.equal(project.checkout(), before);
});

test('a lockfile out of sync does not stop the agent, and the agent and Claude get the failure and the command', async (t) => {
  const project = await withProject(t, { tools: ['npm'] });
  await dependentProject(project);
  lockWithNpm(project);
  const manifest = JSON.parse(await readFile(join(project.root, 'package.json'), 'utf8'));
  manifest.dependencies.absent = '1.0.0';
  await project.write('package.json', JSON.stringify(manifest, null, 2));
  project.commit();

  const agent = await project.start('fixture:partial');
  assert.equal(agent.state, 'done', agent.error);
  assert.equal(await readFile(join(agent.work.worktreePath, 'partial.txt'), 'utf8'), 'Work so far\n');
  const note = agent.work.preparation;
  assert.match(note, /^This worktree was prepared before your assignment:\n- “npm ci” failed in the worktree root \(exit 1: [^\n]+\)\. Dependencies are not installed\. To install them, run: cd \S+ && npm ci$/);
  assert.ok(note.endsWith('run: cd ' + agent.work.worktreePath + ' && npm ci'), note);
  assert.deepEqual(await project.prompts(), [assigned(note, 'fixture:partial')]);
  assert.deepEqual(agent.work.files, ['partial.txt']);
});

test('a missing package manager, conflicting lockfiles and a contradicting packageManager are reported, and nothing is run', async (t) => {
  const project = await withProject(t, { tools: ['npm'], wrap: ['npm'], shims: { yarn: 'exit 0' } });
  const cases = [
    ['bun.lock', { 'bun.lock': '{}\n' }, (worktree) =>
      'Dependencies are not installed in the worktree root: bun.lock needs bun, which is not installed on this machine. Once it is, run: cd ' + worktree + ' && bun install --frozen-lockfile'],
    ['two lockfiles', { 'package-lock.json': '{}\n', 'yarn.lock': '\n' }, () =>
      'Dependencies are not installed in the worktree root: package-lock.json and yarn.lock are both present, so the package manager is unclear.'],
    ['packageManager', { 'package-lock.json': '{}\n', 'package.json': '{"packageManager":"yarn@4.1.0"}\n' }, () =>
      'Dependencies are not installed in the worktree root: package.json names yarn as its package manager, but the lockfile is package-lock.json.'],
  ];
  project.commit();
  for (const [name, files, expected] of cases) {
    project.git('rm', '-rqf', '--ignore-unmatch', '.');
    await project.write('.gitignore', 'node_modules/\n');
    for (const [path, text] of Object.entries(files)) await project.write(path, text);
    project.commit();
    const agent = await project.start('fixture:partial ' + name);
    assert.equal(agent.state, 'done', agent.error);
    assert.equal(agent.work.preparation, header + '\n- ' + expected(agent.work.worktreePath), name);
    assert.equal((await project.prompts()).at(-1), assigned(agent.work.preparation, 'fixture:partial ' + name));
  }
  assert.deepEqual(await project.installs(), []);
});

test('with two lockfiles, the package manager that package.json names is the one that installs', async (t) => {
  const project = await withProject(t, { tools: ['npm'], wrap: ['npm'], shims: { yarn: 'exit 0' } });
  await project.write('.gitignore', 'node_modules/\n');
  await project.write('package.json', '{"name":"tie","version":"1.0.0","packageManager":"npm@10.9.2"}\n');
  await project.write('package-lock.json', '{"name":"tie","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"tie","version":"1.0.0"}}}\n');
  await project.write('yarn.lock', '\n');
  project.commit();
  const agent = await project.start('fixture:partial tie');
  assert.equal(agent.state, 'done', agent.error);
  assert.deepEqual(await project.installs(), ['npm ci in ' + agent.work.worktreePath]);
  assert.match(agent.work.preparation, /Ran “npm ci” in the worktree root/);
  assert.doesNotMatch(agent.work.preparation, /both present/);
});

test('a project with no lockfile and no env file is given a worktree with nothing run and nothing said', async (t) => {
  const project = await withProject(t, { tools: ['npm'], wrap: ['npm'] });
  await project.write('src/app.js', 'run();\n');
  await project.write('.gitignore', 'node_modules/\n');
  project.commit();
  const agent = await project.start('fixture:partial');
  assert.equal(agent.state, 'done', agent.error);
  assert.equal(agent.work.preparation, undefined);
  assert.deepEqual(await project.prompts(), [assigned('', 'fixture:partial')]);
  assert.deepEqual(await project.installs(), []);
});

test('a second turn in a worktree does not install again, and a follow-up after merging prepares the new worktree', async (t) => {
  const project = await withProject(t, { tools: ['npm'], wrap: ['npm'] });
  await dependentProject(project, { ignore: 'node_modules/\n.env\n' });
  await project.write('.worktreeinclude', '.env\n');
  lockWithNpm(project);
  project.commit();
  await project.write('.env', 'TOKEN=1\n');

  const first = await project.start('fixture:partial');
  assert.equal(first.state, 'done', first.error);
  const worktree = first.work.worktreePath;
  assert.deepEqual(await project.installs(), ['npm ci in ' + worktree]);

  const [second] = await project.call('followup', { agentId: first.id, message: 'fixture:revise fixture:commit', waitMs: 45000 });
  assert.equal(second.state, 'done', second.error);
  assert.equal(second.work.worktreePath, worktree);
  assert.equal(second.work.preparation, undefined);
  assert.deepEqual(await project.installs(), ['npm ci in ' + worktree]);
  assert.equal((await project.prompts())[1], 'fixture:revise fixture:commit');

  // Merging and reconciling removes the worktree with its installed dependencies.
  project.git('merge', '-q', '--no-edit', second.work.worktreeBranch);
  await project.call('list', { session: 'reconcile-after-merge' });
  await assert.rejects(lstat(worktree), { code: 'ENOENT' });
  await assert.rejects(lstat(join(project.root, 'node_modules')), { code: 'ENOENT' });

  const [third] = await project.call('followup', { agentId: first.id, message: 'fixture:write-tests', waitMs: 45000 });
  assert.equal(third.state, 'done', third.error);
  assert.equal(third.work.worktreePath, worktree);
  assert.deepEqual(await project.installs(), ['npm ci in ' + worktree, 'npm ci in ' + worktree]);
  assert.equal(requiresDep(project, worktree), 'dep-value');
  assert.equal(await readFile(join(worktree, '.env'), 'utf8'), 'TOKEN=1\n');
  assert.match(third.work.preparation, /^This worktree was prepared before your assignment:\n- Copied 1 git-ignored file matched by \.worktreeinclude\.\n- Ran “npm ci” in the worktree root/);
  assert.equal((await project.prompts())[2], assigned(third.work.preparation, 'fixture:write-tests'));
});

test('an agent started in a subfolder with its own lockfile gets that folder installed', async (t) => {
  const project = await withProject(t, { tools: ['npm'], wrap: ['npm'] });
  await dependentProject(project);
  lockWithNpm(project);
  // Move the whole package under apps/web, leaving the repository root without a lockfile.
  await mkdir(join(project.root, 'apps/web'), { recursive: true });
  for (const name of ['package.json', 'package-lock.json', 'test.js', 'vendor'])
    execFileSync('/bin/mv', [join(project.root, name), join(project.root, 'apps/web', name)]);
  project.commit();
  const agent = await project.start('fixture:project-test', {}, { directory: 'apps/web' });
  assert.equal(agent.state, 'done', agent.error);
  const worktree = agent.work.worktreePath;
  assert.deepEqual(await project.installs(), ['npm ci in ' + join(worktree, 'apps/web')]);
  assert.equal(await readFile(join(worktree, 'apps/web/test-output.txt'), 'utf8'), 'project test passed with dep-value\n');
  assert.match(agent.work.preparation, /\n- Ran “npm ci” in apps\/web \(\d+ s\)\. Dependencies are installed\.\n/);
});

test('delegating returns at once while an install is slow, the agent shows the step, and stopping ends the install', async (t) => {
  const project = await withProject(t, { shims: { npm: 'echo $$ > "$HOME/install.pid"\nexec sleep 120' } });
  const pidFile = join(project.dir, 'install.pid');
  await project.write('package-lock.json', '{}\n');
  await project.write('.gitignore', 'node_modules/\n');
  project.commit();

  const began = Date.now();
  const [agent] = await project.call('start', { message: 'fixture:partial', waitMs: 0,
    route: { harness: 'Codex', model: 'test', workspace: 'worktree' } });
  assert.ok(Date.now() - began < 5000, 'start took ' + (Date.now() - began) + ' ms');
  assert.ok(['queued', 'running'].includes(agent.state), agent.state);

  let seen;
  for (const end = Date.now() + 10000; Date.now() < end;) {
    seen = await project.call('status', { agentId: agent.id });
    if (seen.activity === 'Installing dependencies') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual([seen.state, seen.activity], ['running', 'Installing dependencies']);
  assert.deepEqual(await project.prompts(), []);
  let pid;
  for (const end = Date.now() + 5000; !pid && Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50)))
    pid = Number(await readFile(pidFile, 'utf8').catch(() => ''));
  process.kill(pid, 0);

  await project.call('stop', { agentId: agent.id });
  const stopped = await project.call('status', { agentId: agent.id, waitMs: 10000 });
  assert.equal(stopped.state, 'stopped');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.deepEqual(await project.prompts(), []);
});

test('an install that outlasts its time limit is ended and reported, and preparation still returns', async (t) => {
  const pidFile = join(await realpath(tmpdir()), 'rh-mod-prepare-' + process.pid + '.pid');
  t.after(() => rm(pidFile, { force: true }));
  const project = await withProject(t, { shims: { npm: 'echo $$ > ' + quote(pidFile) + '\nexec sleep 120' } });
  await project.write('package-lock.json', '{}\n');
  await project.write('.gitignore', 'node_modules/\n');
  project.commit();
  const worktree = join(project.dir, 'worktree');
  project.git('worktree', 'add', '-q', '--detach', worktree, 'HEAD');
  const path = process.env.PATH;
  process.env.PATH = project.bin + ':' + path;
  t.after(() => { process.env.PATH = path; });

  const steps = [];
  const prepared = await prepareWorkspace({ repo: project.root, worktree, cwd: worktree },
    { timeoutMs: 400, activity: (step) => steps.push(step) });
  assert.deepEqual(steps, ['Installing dependencies']);
  assert.deepEqual(prepared.installs.map(({ command, state }) => [command, state]), [['npm ci', 'timeout']]);
  assert.equal(prepared.note, header + '\n- “npm ci” in the worktree root was ended after 0 minutes. Dependencies may be incomplete. To install them, run: cd ' + worktree + ' && npm ci');
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('yarn installs with --immutable from version 2 and with --frozen-lockfile before it', async (t) => {
  const project = await withProject(t, { shims: { yarn: 'exit 0' } });
  const cases = [
    [{ 'yarn.lock': '\n' }, 'yarn install --frozen-lockfile'],
    [{ 'yarn.lock': '\n', 'package.json': '{"packageManager":"yarn@1.22.22"}\n' }, 'yarn install --frozen-lockfile'],
    [{ 'yarn.lock': '\n', '.yarnrc.yml': 'nodeLinker: node-modules\n' }, 'yarn install --immutable'],
    [{ 'yarn.lock': '\n', 'package.json': '{"packageManager":"yarn@4.1.0+sha512.abc"}\n' }, 'yarn install --immutable'],
  ];
  await project.write('.gitignore', 'node_modules/\n');
  project.commit();
  const expected = [];
  for (const [files, command] of cases) {
    project.git('rm', '-rqf', '--ignore-unmatch', '.');
    await project.write('.gitignore', 'node_modules/\n');
    for (const [path, text] of Object.entries(files)) await project.write(path, text);
    project.commit();
    const agent = await project.start('fixture:partial');
    assert.equal(agent.state, 'done', agent.error);
    expected.push(command + ' in ' + agent.work.worktreePath);
    assert.match(agent.work.preparation, new RegExp('Ran “' + command + '” in the worktree root'));
  }
  assert.deepEqual(await project.installs(), expected);
});

// Each remaining package manager installs for real when this machine has it.
const managers = {
  pnpm: { lock: ['install', '--lockfile-only'], command: 'pnpm install --frozen-lockfile' },
  yarn: { lock: ['install', '--mode=update-lockfile'], classicLock: ['install', '--ignore-scripts'], command: 'yarn install --frozen-lockfile' },
  bun: { lock: ['install', '--lockfile-only'], command: 'bun install --frozen-lockfile' },
};
for (const [manager, { lock, classicLock, command }] of Object.entries(managers))
  test(manager + ' installs the dependency into a fresh worktree from its lockfile', async (t) => {
    const project = await withProject(t, { tools: ['npm', manager] });
    if (!project.works(manager)) return t.skip(manager + ' is not installed here, or cannot start without the network');
    await dependentProject(project);
    project.run(manager, classicLock && project.run(manager, ['--version']).startsWith('1.') ? classicLock : lock);
    await rm(join(project.root, 'node_modules'), { recursive: true, force: true });
    project.commit();
    const before = project.checkout();
    const agent = await project.start('fixture:project-test');
    assert.equal(agent.state, 'done', agent.error);
    assert.match(agent.work.preparation, new RegExp('- Ran “' + command + '” in the worktree root \\(\\d+ s\\)\\. Dependencies are installed\\.'));
    assert.equal(requiresDep(project, agent.work.worktreePath), 'dep-value');
    assert.equal(await readFile(join(agent.work.worktreePath, 'test-output.txt'), 'utf8'), 'project test passed with dep-value\n');
    assert.deepEqual(agent.work.files, ['test-output.txt']);
    assert.equal(project.checkout(), before);
  });

test('uv creates the worktree’s own virtual environment from uv.lock', async (t) => {
  const project = await withProject(t, { tools: ['uv'] });
  if (!project.works('uv')) return t.skip('uv is not installed here');
  // A wheel is a zip archive. Python's zipfile writes one without a build backend or the network.
  const wheel = 'vendor/dep-1.0.0-py3-none-any.whl';
  await mkdir(join(project.root, 'vendor'));
  try {
    execFileSync('python3', ['-c', [
      'import sys, zipfile',
      'z = zipfile.ZipFile(sys.argv[1], "w")',
      'z.writestr("dep/__init__.py", "VALUE = \\"dep-value\\"\\n")',
      'z.writestr("dep-1.0.0.dist-info/METADATA", "Metadata-Version: 2.1\\nName: dep\\nVersion: 1.0.0\\n")',
      'z.writestr("dep-1.0.0.dist-info/WHEEL", "Wheel-Version: 1.0\\nGenerator: fixture\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n")',
      'z.writestr("dep-1.0.0.dist-info/RECORD", "")',
      'z.close()',
    ].join('\n'), join(project.root, wheel)], { env: project.env });
    await project.write('pyproject.toml', '[project]\nname = "app"\nversion = "1.0.0"\nrequires-python = ">=3.8"\ndependencies = ["dep"]\n\n' +
      '[tool.uv.sources]\ndep = { path = "' + wheel + '" }\n');
    project.run('uv', ['lock']);
  } catch (error) {
    return t.skip('uv could not lock the fixture offline: ' + String(error.stderr || error.message).trim().split('\n').at(-1));
  }
  await rm(join(project.root, '.venv'), { recursive: true, force: true });
  project.commit();
  const before = project.checkout();
  const agent = await project.start('fixture:partial');
  assert.equal(agent.state, 'done', agent.error);
  const worktree = agent.work.worktreePath;
  assert.match(agent.work.preparation, /- Ran “uv sync --frozen” in the worktree root \(\d+ s\)\. Dependencies are installed\./);
  assert.equal(project.run(join(worktree, '.venv/bin/python'), ['-c', 'import dep, sys; sys.stdout.write(dep.VALUE)'], worktree), 'dep-value');
  await assert.rejects(lstat(join(project.root, '.venv')), { code: 'ENOENT' });
  assert.deepEqual(agent.work.files, ['partial.txt']);
  assert.equal(project.checkout(), before);
});

// worktree.symlinkDirectories is Claude Code's setting. The developer lists directories to link
// from the checkout instead of having them installed or copied.
const linkSettings = (directories) => JSON.stringify({ worktree: { symlinkDirectories: directories } });

test('directories listed in worktree.symlinkDirectories are linked from the checkout, only inside the repository, and never reach a recorded revision', async (t) => {
  const project = await withProject(t);
  await project.write('.gitignore', 'cache/\nlocal-only/\nnested/store/\nescape\nbuilt\n');
  await project.write('src/app.js', 'run();\n');
  // The three files Claude Code reads for a project: shared, local, and the user's own.
  await project.write('.claude/settings.json', linkSettings(['cache', 'src', 'missing', '../outside', '/etc', 'escape', '.git', 'nested/store/']));
  project.commit();
  await project.write('.claude/settings.local.json', linkSettings(['built', 'cache']));
  await mkdir(project.env.CLAUDE_CONFIG_DIR, { recursive: true });
  await writeFile(join(project.env.CLAUDE_CONFIG_DIR, 'settings.json'), linkSettings(['local-only']));
  await project.write('cache/data.txt', 'Cached by the developer\n');
  await project.write('local-only/note.txt', 'Local\n');
  await project.write('nested/store/item.txt', 'Stored\n');
  await project.write('built', 'A file, not a directory\n');
  // A link in the checkout that leads out of the repository.
  await mkdir(join(project.dir, 'outside'));
  await writeFile(join(project.dir, 'outside/secret.txt'), 'Outside the repository\n');
  await symlink(join(project.dir, 'outside'), join(project.root, 'escape'));
  const before = project.checkout();

  const agent = await project.start('fixture:partial fixture:through-link');
  assert.equal(agent.state, 'done', agent.error);
  const worktree = agent.work.worktreePath;
  const repository = await realpath(project.root);
  for (const path of ['cache', 'local-only', 'nested/store']) {
    assert.ok((await lstat(join(worktree, path))).isSymbolicLink(), path + ' is a link');
    assert.equal(await realpath(join(worktree, path)), join(repository, path));
  }
  assert.equal(await readFile(join(worktree, 'cache/data.txt'), 'utf8'), 'Cached by the developer\n');
  // Nothing was linked that leads out of the repository or that the worktree already had.
  for (const path of ['missing', 'escape', 'built', 'outside']) await assert.rejects(lstat(join(worktree, path)), { code: 'ENOENT' });
  assert.ok((await lstat(join(worktree, 'src'))).isDirectory());
  assert.ok((await lstat(join(worktree, '.git'))).isFile());
  for (const entry of await readdir(worktree, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const target = await realpath(join(entry.parentPath, entry.name));
    assert.ok(target.startsWith(repository + '/'), entry.name + ' resolves inside the repository');
  }

  const note = header +
    '\n- Linked 3 directories from the developer’s checkout, which Claude Code’s worktree.symlinkDirectories setting lists: cache, local-only, nested/store. ' +
      'They are the developer’s own files, not a copy: a change you make there changes the developer’s checkout, and nothing there is recorded as your edits.' +
    '\n- Did not link "src", which worktree.symlinkDirectories lists: the worktree already has it.' +
    '\n- Did not link "missing", which worktree.symlinkDirectories lists: the checkout has no directory there.' +
    '\n- Did not link "../outside", which worktree.symlinkDirectories lists: it is not a path from the repository root to a directory inside it.' +
    '\n- Did not link "/etc", which worktree.symlinkDirectories lists: it is not a path from the repository root to a directory inside it.' +
    '\n- Did not link "escape", which worktree.symlinkDirectories lists: it leads outside the repository.' +
    '\n- Did not link ".git", which worktree.symlinkDirectories lists: it is the repository’s Git directory.' +
    '\n- Did not link 1 more listed directory.';
  assert.equal(agent.work.preparation, note);
  assert.deepEqual(await project.prompts(), [assigned(note, 'fixture:partial fixture:through-link')]);

  // The agent wrote through a link, which changed the developer's own directory and nothing else of theirs.
  assert.equal(await readFile(join(project.root, 'cache/from-agent.txt'), 'utf8'), 'Written through the link\n');
  assert.equal(project.checkout(), before.replace('!! cache/data.txt\n', '!! cache/data.txt\n!! cache/from-agent.txt\n'));
  // Active linked directories are excluded from reported edits, even if staged.
  assert.deepEqual(agent.work.files, ['partial.txt']);
  project.run('git', ['add', '--force', 'cache', 'local-only'], worktree);
  const [second] = await project.call('followup', { agentId: agent.id, message: 'fixture:revise', waitMs: 45000 });
  assert.equal(second.state, 'done', second.error);
  assert.deepEqual(second.work.files, ['partial.txt', 'revision.txt']);

  // Committing only the agent's own files, merging, and reconciling removes the worktree and unlinks the directories,
  // leaving the developer's files where they are.
  project.run('git', ['reset', '-q', 'HEAD', '--', 'cache', 'local-only'], worktree);
  project.run('git', ['add', 'partial.txt', 'revision.txt'], worktree);
  project.run('git', [...committer, 'commit', '-qm', 'Agent edits'], worktree);
  project.git('merge', '-q', '--no-edit', second.work.worktreeBranch);
  await project.call('list', { session: 'reconcile-linked' });
  await assert.rejects(lstat(worktree), { code: 'ENOENT' });
  assert.equal(await readFile(join(project.root, 'cache/data.txt'), 'utf8'), 'Cached by the developer\n');
  assert.equal(await readFile(join(project.root, 'local-only/note.txt'), 'utf8'), 'Local\n');
  assert.equal(await readFile(join(project.root, 'nested/store/item.txt'), 'utf8'), 'Stored\n');
  assert.equal(await readFile(join(project.dir, 'outside/secret.txt'), 'utf8'), 'Outside the repository\n');

  // An agent that changes nothing loses its worktree at once, links and all, and the directories stay.
  const idle = await project.start('Inspect the files.');
  assert.equal(idle.state, 'done', idle.error);
  assert.match(idle.work.preparation, /Linked 3 directories/);
  const store = project.env.RH_MOD_HOME;
  await assert.rejects(lstat(join(store, 'worktrees', idle.id)), { code: 'ENOENT' });
  assert.deepEqual((await readdir(join(project.root, 'cache'))).sort(), ['data.txt', 'from-agent.txt']);
  assert.equal(await readFile(join(project.root, 'nested/store/item.txt'), 'utf8'), 'Stored\n');
});

test('a linked node_modules is used as it is: nothing is installed through the link, and discarding the agent leaves it whole', async (t) => {
  const project = await withProject(t, { tools: ['npm'], wrap: ['npm'] });
  await dependentProject(project);
  lockWithNpm(project);
  project.commit();
  project.run('npm', ['ci', '--silent']);
  await project.write('.claude/settings.local.json', linkSettings(['node_modules']));
  const installed = await project.installs();
  const before = [await tree(join(project.root, 'node_modules')), (await stat(join(project.root, 'node_modules'))).mtimeMs];

  const agent = await project.start('fixture:project-test');
  assert.equal(agent.state, 'done', agent.error);
  const worktree = agent.work.worktreePath;
  assert.ok((await lstat(join(worktree, 'node_modules'))).isSymbolicLink());
  assert.equal(await readFile(join(worktree, 'test-output.txt'), 'utf8'), 'project test passed with dep-value\n');
  assert.deepEqual(await project.installs(), installed, 'no install ran in the worktree');
  assert.equal(agent.work.preparation, header +
    '\n- Linked 1 directory from the developer’s checkout, which Claude Code’s worktree.symlinkDirectories setting lists: node_modules. ' +
      'It is the developer’s own files, not a copy: a change you make there changes the developer’s checkout, and nothing there is recorded as your edits.' +
    '\n- “npm ci” was not run in the worktree root: node_modules is linked from the developer’s checkout, and an install would change the developer’s own copy.');
  // The link is not ignored by a rule for the directory, and still is not in the result.
  assert.deepEqual(agent.work.files, ['test-output.txt']);
  assert.doesNotMatch(agent.work.files.join('\n'), /node_modules/);

  assert.equal((await project.call('discard', { agentId: agent.id })).removed, true);
  await assert.rejects(lstat(worktree), { code: 'ENOENT' });
  assert.deepEqual([await tree(join(project.root, 'node_modules')), (await stat(join(project.root, 'node_modules'))).mtimeMs], before);
});

test('a settings file that cannot be read links nothing and says so', async (t) => {
  const project = await withProject(t);
  await project.write('.gitignore', 'cache/\n');
  await project.write('.claude/settings.json', '{ "worktree": { "symlinkDirectories": "cache" } }');
  await project.write('.claude/settings.local.json', '{ not json');
  project.commit();
  await project.write('cache/data.txt', 'Cached\n');
  const agent = await project.start('fixture:partial');
  assert.equal(agent.state, 'done', agent.error);
  await assert.rejects(lstat(join(agent.work.worktreePath, 'cache')), { code: 'ENOENT' });
  assert.equal(agent.work.preparation, header +
    '\n- Could not read worktree.symlinkDirectories from .claude/settings.json and .claude/settings.local.json, so nothing it may list was linked.');
});
