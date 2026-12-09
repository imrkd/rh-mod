// Make a new worktree runnable with no project configuration: link the directories the
// developer listed in Claude Code's worktree.symlinkDirectories setting, copy what
// .worktreeinclude lists (matching Claude Code's native lSc rule), then install from the lockfile.
// Nothing here stops the agent from starting. Each failure becomes a line of the note
// the agent and Claude receive.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, chmod, copyFile, lstat, mkdir, readFile, realpath, rm, stat, symlink, utimes } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { git, gitEnv, gitOptions } from './git-snapshots.mjs';
import { linkedDirectories, noteLinkedDirectory, resetLinkedDirectories } from './worktrees.mjs';

// One published budget exists for this copy: Orca stops at 50,000 entries or 2 GiB.
// On the development machine 50,000 one-kibibyte files took about 3.5 seconds to clone,
// which delays one agent's start and nothing else.
const copyLimits = { files: 50_000, bytes: 2 * 1024 ** 3 };
// Paths examined before the copy starts. A pattern that matches more is cut off here.
const candidateLimit = 4 * copyLimits.files;
// A cold-cache install of a large workspace takes minutes. Ten bounds a registry
// connection that hangs without cutting off an install that is making progress.
const installTimeoutMs = 10 * 60 * 1000;

const lockfiles = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];
const frozenInstall = {
  pnpm: ['pnpm', 'install', '--frozen-lockfile'],
  npm: ['npm', 'ci'],
  yarn: ['yarn', 'install', '--frozen-lockfile'],
  'yarn-berry': ['yarn', 'install', '--immutable'],
  bun: ['bun', 'install', '--frozen-lockfile'],
  uv: ['uv', 'sync', '--frozen'],
};

const exists = (path) => lstat(path).then((info) => info.isFile(), () => false);
const count = (n, noun, plural = noun + 's') => n.toLocaleString('en-US') + ' ' + (n === 1 ? noun : plural);
const shellQuote = (text) => /^[\w@%+=:,./-]+$/.test(text) ? text : "'" + text.replaceAll("'", "'\\''") + "'";

// Git's NUL-separated output, read as it arrives and cut off after `limit` paths.
function gitPaths(cwd, args, { input, limit = Infinity } = {}) {
  return new Promise((done, fail) => {
    const child = spawn('git', [...gitOptions, ...args], { cwd, env: gitEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const paths = [];
    let rest = '', error = '', cut = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text) => {
      const parts = (rest + text).split('\0');
      rest = parts.pop();
      for (const path of parts) paths.push(path);
      if (paths.length > limit && !cut) {
        cut = true;
        child.kill();
      }
    });
    child.stderr.on('data', (text) => { error = (error + text).slice(-600); });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
    child.once('error', fail);
    // check-ignore exits 1 when it names nothing.
    child.once('close', (code) => cut || code === 0 || (code === 1 && !error)
      ? done({ paths: paths.slice(0, limit), cut })
      : fail(Error(error.trim() || 'Git could not list files.')));
  });
}

async function copyFiles(space, paths, tally, copied) {
  const worktree = await realpath(space.worktree);
  const insideWorktree = new Map();
  const queue = [...paths];
  const one = async (path) => {
    const from = join(space.repo, path), to = join(space.worktree, path);
    const info = await lstat(from);
    if (info.isSymbolicLink()) return tally.links.push(path);
    if (!info.isFile()) return;
    if (tally.files >= copyLimits.files || tally.bytes + info.size > copyLimits.bytes) return tally.overLimit++;
    tally.files++;
    tally.bytes += info.size;
    const folder = dirname(to);
    if (!insideWorktree.has(folder)) {
      await mkdir(folder, { recursive: true });
      // A tracked symbolic link could lead a copy out of the worktree.
      const real = await realpath(folder);
      insideWorktree.set(folder, real === worktree || real.startsWith(worktree + sep));
    }
    if (!insideWorktree.get(folder)) return tally.failed.push(path + ': its folder leads outside the worktree');
    try {
      // Never replace what the snapshot put there. Clone the blocks where the filesystem can.
      await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    } catch (error) {
      if (error.code === 'EEXIST') return;
      throw error;
    }
    await chmod(to, info.mode & 0o777);
    await utimes(to, info.atime, info.mtime);
    copied.push(path);
  };
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let path; (path = queue.shift()) !== undefined;)
      await one(path).catch((error) => tally.failed.push(path + ': ' + (error.code || error.message)));
  }));
}

// Dependencies are installed, never copied: a virtualenv holds absolute paths, and
// node_modules is what the install produces.
async function dependencyPath(repo, path, virtualenvs) {
  const parts = path.split('/');
  if (parts.includes('node_modules')) return true;
  for (let i = 1; i < parts.length; i++) {
    const folder = parts.slice(0, i).join('/');
    if (!virtualenvs.has(folder))
      virtualenvs.set(folder, await access(join(repo, folder, 'pyvenv.cfg')).then(() => true, () => false));
    if (virtualenvs.get(folder)) return true;
  }
  return false;
}

// worktree.symlinkDirectories is Claude Code's own setting. Its settings schema (read from
// Claude Code 2.1.337) defines it as an optional list of strings: "Directories to symlink from
// main repository to worktrees to avoid disk bloat. Must be explicitly configured - no
// directories are symlinked by default. Common examples: "node_modules", ".cache", ".bin"".
// Each entry is a path from the repository root. Claude Code skips an absolute path or one
// that climbs out, a directory the main repository does not have, and a place in the worktree
// that is already taken. This reads the setting from the files Claude Code reads for the
// project: the user's settings, then the project's shared and local settings.
async function configuredLinks(settingsRoot) {
  const files = [
    [join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'your user settings'],
    [join(settingsRoot, '.claude', 'settings.json'), '.claude/settings.json'],
    [join(settingsRoot, '.claude', 'settings.local.json'), '.claude/settings.local.json'],
  ];
  const listed = [], unreadable = [];
  for (const [file, name] of files) {
    let setting;
    try {
      setting = JSON.parse(await readFile(file, 'utf8'))?.worktree?.symlinkDirectories;
    } catch (error) {
      // A file that is not there lists nothing. One that cannot be read or parsed may list anything, and the note says so.
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) unreadable.push(name);
      continue;
    }
    if (setting === undefined) continue;
    if (!Array.isArray(setting) || setting.some((entry) => typeof entry !== 'string')) unreadable.push(name);
    else listed.push(...setting);
  }
  return { listed: [...new Set(listed)], unreadable };
}

// Link each listed directory from the developer's checkout. A link is the developer's own
// choice and the opposite of what the mod does by default, so three things are held to:
// the link resolves inside the developer's repository; it is made only where the worktree has
// nothing; and its path is noted in the worktree's Git directory first, so that no recording
// of the worktree ever includes it.
async function linkDirectories(space, settingsRoot, result) {
  const { listed, unreadable } = await configuredLinks(settingsRoot);
  result.unreadableSettings = unreadable;
  if (!listed.length) return;
  const repo = await realpath(space.repo), worktree = await realpath(space.worktree);
  const inside = (path, folder) => path.startsWith(folder + sep);
  // A preparation that was stopped is run again, and finds the links it had made.
  const noted = await linkedDirectories(space.worktree);
  const candidates = [];
  for (const entry of listed) {
    const refuse = (why) => result.notLinked.push({ path: entry, why });
    const parts = entry.split('/').filter(Boolean);
    if (isAbsolute(entry) || !parts.length || parts.some((part) => part === '..' || part === '.')) {
      refuse('it is not a path from the repository root to a directory inside it');
      continue;
    }
    const path = parts.join('/'), from = join(space.repo, path), to = join(space.worktree, path);
    const real = await realpath(from).catch(() => null);
    if (!real || !(await stat(real)).isDirectory()) refuse('the checkout has no directory there');
    else if (!inside(real, repo)) refuse('it leads outside the repository');
    else if (parts[0] === '.git' || real === join(repo, '.git') || inside(real, join(repo, '.git'))) refuse('it is the repository’s Git directory');
    else if (noted.includes(path) && (await lstat(to).then((info) => info.isSymbolicLink(), () => false))) result.linked.push(path);
    else if (await lstat(to).then(() => true, () => false)) refuse('the worktree already has it');
    else candidates.push({ entry, path, from, to });
  }
  // Noted before any link exists. Whatever happens next, these paths are left out of every recording.
  for (const { path } of candidates) await noteLinkedDirectory(space.worktree, path);
  for (const { entry, path, from, to } of candidates) {
    try {
      await mkdir(dirname(to), { recursive: true });
      const folder = await realpath(dirname(to));
      if (folder !== worktree && !inside(folder, worktree)) throw Error('its folder leads outside the worktree');
      await symlink(from, to, 'dir');
      result.linked.push(path);
    } catch (error) {
      result.notLinked.push({ path: entry, why: error.code === 'EEXIST' ? 'the worktree already has it' : error.message });
    }
  }
  // A path that was noted and then not linked is the agent's to use again.
  const failed = candidates.filter(({ path }) => !result.linked.includes(path)).map(({ path }) => path);
  if (failed.length) await resetLinkedDirectories(space.worktree, [...new Set([...noted, ...result.linked])].filter((path) => !failed.includes(path)));
  result.linked.sort();
}

// Copy git-ignored files explicitly listed in .worktreeinclude, matching Claude Code's
// native `lSc` (which returns immediately when .worktreeinclude is absent or has no patterns).
// Never copies files implicitly, and verifies every candidate is ignored in the worktree
// before copying so copied files never count as agent edits.
async function copyIgnoredFiles(space, result) {
  const includeFile = join(space.repo, '.worktreeinclude');
  let rawInclude;
  try {
    rawInclude = await readFile(includeFile, 'utf8');
  } catch {
    return;
  }
  const activePatterns = rawInclude
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  if (!activePatterns.length) return;

  const tally = { files: 0, bytes: 0, overLimit: 0, links: [], failed: [] };
  // What a linked directory holds is already there through the link.
  const linked = await linkedDirectories(space.worktree);
  const reachable = (path) => !linked.some((folder) => path === folder || path.startsWith(folder + '/'));

  // The patterns are gitignore syntax, so Git matches them. A path is copied when it
  // matches a pattern and Git ignores it. Tracked files are never listed.
  const matched = await gitPaths(space.repo, ['ls-files', '--others', '--ignored',
    '--exclude-from=.worktreeinclude', '-z'], { limit: candidateLimit });
  const ignored = matched.paths.length
    ? (await gitPaths(space.repo, ['check-ignore', '-z', '--stdin'], { input: matched.paths.join('\0') + '\0' })).paths
    : [];
  const includeCandidates = [];
  const virtualenvs = new Map();
  for (const path of ignored) {
    if (!reachable(path)) continue;
    if (await dependencyPath(space.repo, path, virtualenvs)) result.dependencyFiles++;
    else includeCandidates.push(path);
  }
  result.cut = matched.cut;

  // Check ignore rules in the worktree BEFORE copying so a file whose ignore rule lived in an
  // ignored local .gitignore is never written to the worktree at all (and never counts as an edit).
  const ignoredInWorktree = includeCandidates.length
    ? new Set((await gitPaths(space.worktree, ['check-ignore', '-z', '--stdin'], { input: includeCandidates.join('\0') + '\0' })).paths)
    : new Set();
  const safeInclude = includeCandidates.filter((path) => ignoredInWorktree.has(path));
  result.exposed = includeCandidates.length - safeInclude.length;

  await copyFiles(space, safeInclude, tally, result.includedFiles);

  // Copies finish in any order. The note lists them the same way every time.
  result.includedFiles.sort();
  tally.links.sort();
  result.overLimit = tally.overLimit;
  result.links = tally.links;
  result.failed = tally.failed;
}

// Which install a folder calls for. A folder with conflicting evidence gets none.
async function installPlan(folder) {
  const found = [];
  for (const [file, manager] of lockfiles) if (await exists(join(folder, file))) found.push({ file, manager });
  const plans = [];
  const declared = String(await readFile(join(folder, 'package.json'), 'utf8')
    .then((text) => JSON.parse(text).packageManager, () => '') || '').match(/^([a-z]+)@(\d+)/);
  let managers = [...new Set(found.map((lock) => lock.manager))];
  // With lockfiles for several package managers, the one package.json names decides.
  if (managers.length > 1 && declared && managers.includes(declared[1])) {
    found.splice(0, found.length, ...found.filter((lock) => lock.manager === declared[1]));
    managers = [declared[1]];
  }
  if (managers.length > 1)
    plans.push({ skipped: found.map((lock) => lock.file).join(' and ') + ' are both present, so the package manager is unclear' });
  else if (managers.length) {
    if (declared && declared[1] !== managers[0])
      plans.push({ skipped: 'package.json names ' + declared[1] + ' as its package manager, but the lockfile is ' + found[0].file });
    else {
      const berry = managers[0] === 'yarn' &&
        (Number(declared?.[2]) >= 2 || (await exists(join(folder, '.yarnrc.yml'))));
      plans.push({ argv: frozenInstall[berry ? 'yarn-berry' : managers[0]], lockfile: found[0].file, into: 'node_modules', target: 'node_modules' });
    }
  }
  if (await exists(join(folder, 'uv.lock'))) plans.push({ argv: frozenInstall.uv, lockfile: 'uv.lock', target: '.venv' });
  return plans;
}

// The install runs as the developer would run it: their environment, package cache and
// registry credentials, and no sandbox. Its scripts run with the developer's permissions,
// as they would when the agent ran the same command.
function runInstall(argv, cwd, signal, timeoutMs) {
  return new Promise((done) => {
    const started = Date.now();
    let child, output = '', ending = '', finished = false;
    const finish = (outcome) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      done({ ...outcome, seconds: Math.round((Date.now() - started) / 1000) });
    };
    const end = (why) => {
      ending ||= why;
      // The package manager's own children end with it.
      for (const [sig, wait] of [['SIGTERM', 0], ['SIGKILL', 2000]])
        setTimeout(() => { try { process.kill(-child.pid, sig); } catch { /* Process group already exited (ESRCH). */ } }, wait).unref();
    };
    const stop = () => end('stopped');
    const timer = setTimeout(() => end('timeout'), timeoutMs);
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (error) {
      return finish({ state: 'failed', detail: error.message });
    }
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (text) => { output = (output + text).slice(-4000); });
    child.once('error', (error) => finish(error.code === 'ENOENT'
      ? { state: 'missing' } : { state: 'failed', detail: error.message }));
    child.once('close', (code, sig) => {
      if (ending) return finish({ state: ending });
      if (code === 0) return finish({ state: 'done' });
      const last = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\n').map((line) => line.trim()).filter(Boolean).at(-1) || '';
      finish({ state: 'failed', detail: (code === null ? sig : 'exit ' + code) + (last ? ': ' + last.slice(0, 240) : '') });
    });
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

async function installDependencies(space, result, { activity, signal, timeoutMs }) {
  const folders = [space.worktree, ...(space.cwd !== space.worktree ? [space.cwd] : [])];
  for (const folder of folders) {
    const where = relative(space.worktree, folder) || 'the worktree root';
    for (const plan of await installPlan(folder)) {
      const command = plan.argv?.join(' ');
      const rerun = command && 'cd ' + shellQuote(folder) + ' && ' + command;
      if (plan.skipped) {
        result.installs.push({ where, state: 'unclear', detail: plan.skipped });
        continue;
      }
      // An install through a link would rewrite the developer's own dependencies.
      if (await lstat(join(folder, plan.target)).then((info) => info.isSymbolicLink(), () => false)) {
        result.installs.push({ where, command, rerun, state: 'linked', detail: plan.target });
        continue;
      }
      // An install Git would record would arrive in the agent's edits.
      if (plan.into && !(await git(folder, ['check-ignore', '-q', plan.into + '/']).then(() => true, () => false))) {
        result.installs.push({ where, command, rerun, state: 'unignored', detail: plan.into });
        continue;
      }
      if (signal?.aborted) return;
      activity?.('Installing dependencies');
      result.installs.push({ where, command, rerun, lockfile: plan.lockfile,
        ...(await runInstall(plan.argv, folder, signal, timeoutMs)) });
    }
  }
}

function list(paths) {
  return paths.slice(0, 6).join(', ') + (paths.length > 6 ? ' and ' + (paths.length - 6) + ' more' : '');
}

// The few lines an agent reads above its first assignment in the worktree, and Claude
// reads in the result. Empty when nothing was needed. File names and counts only.
function preparationNote(result) {
  const lines = [];
  if (result.linked?.length)
    lines.push('Linked ' + count(result.linked.length, 'directory', 'directories') + ' from the developer’s checkout, which Claude Code’s worktree.symlinkDirectories setting lists: ' +
      list(result.linked) + '. ' + (result.linked.length === 1 ? 'It is' : 'They are') + ' the developer’s own files, not a copy: a change you make there changes the developer’s checkout, and nothing there is recorded as your edits.');
  for (const { path, why } of (result.notLinked || []).slice(0, 6))
    lines.push('Did not link ' + JSON.stringify(path) + ', which worktree.symlinkDirectories lists: ' + why + '.');
  if (result.notLinked?.length > 6) lines.push('Did not link ' + count(result.notLinked.length - 6, 'more listed directory', 'more listed directories') + '.');
  if (result.unreadableSettings?.length)
    lines.push('Could not read worktree.symlinkDirectories from ' + result.unreadableSettings.join(' and ') + ', so nothing it may list was linked.');
  if (result.linkError) lines.push('Directories listed in worktree.symlinkDirectories were not linked: ' + result.linkError);
  if (result.includedFiles.length)
    lines.push('Copied ' + count(result.includedFiles.length, 'git-ignored file') + ' matched by .worktreeinclude.');
  if (result.overLimit || result.cut)
    lines.push('Left out ' + (result.cut ? 'part of what .worktreeinclude matches' : count(result.overLimit, 'file') + ' matched by .worktreeinclude') +
      ': the copy stops at ' + copyLimits.files.toLocaleString('en-US') + ' files or ' + copyLimits.bytes / 1024 ** 3 + ' GiB.');
  if (result.dependencyFiles)
    lines.push('Left out ' + count(result.dependencyFiles, 'file') + ' under node_modules or a Python virtual environment. Dependencies are installed, never copied.');
  if (result.links?.length)
    lines.push('Left out ' + count(result.links.length, 'symbolic link') + ': ' + list(result.links) + '.');
  if (result.exposed)
    lines.push('Left out ' + count(result.exposed, 'file') + ' that Git does not ignore in this worktree. A copy there would be recorded as your edits.');
  if (result.failed?.length)
    lines.push(count(result.failed.length, 'file') + ' could not be copied. First: ' + result.failed[0] + '.');
  if (result.copyError) lines.push('Ignored files were not copied: ' + result.copyError);
  for (const install of result.installs) {
    const run = '“' + install.command + '”', at = ' in ' + install.where;
    const yourself = ' To install them, run: ' + install.rerun;
    if (install.state === 'done')
      lines.push('Ran ' + run + at + ' (' + install.seconds + ' s). Dependencies are installed.');
    else if (install.state === 'failed')
      lines.push(run + ' failed' + at + ' (' + install.detail + '). Dependencies are not installed.' + yourself);
    else if (install.state === 'timeout')
      lines.push(run + at + ' was ended after ' + Math.round(install.seconds / 60) + ' minutes. Dependencies may be incomplete.' + yourself);
    else if (install.state === 'stopped')
      lines.push(run + at + ' was interrupted. Dependencies may be incomplete.' + yourself);
    else if (install.state === 'missing')
      lines.push('Dependencies are not installed' + at + ': ' + install.lockfile + ' needs ' + install.command.split(' ')[0] +
        ', which is not installed on this machine. Once it is, run: ' + install.rerun);
    else if (install.state === 'linked')
      lines.push(run + ' was not run' + at + ': ' + install.detail + ' is linked from the developer’s checkout, and an install would change the developer’s own copy.');
    else if (install.state === 'unignored')
      lines.push('Dependencies are not installed' + at + ': Git does not ignore ' + install.detail +
        ' here, so an install would be recorded as your edits.');
    else
      lines.push('Dependencies are not installed' + at + ': ' + install.detail + '.');
  }
  if (result.installs.some((install) => install.state === 'done'))
    lines.push('The project’s build script was not run. Run it yourself if the task needs built output.');
  return lines.length ? ['This worktree was prepared before your assignment:', ...lines.map((line) => '- ' + line)].join('\n') : '';
}

// Returns what was done. Never throws: an agent starts whatever happened here.
// settingsRoot is the folder Claude Code was started in, where it reads the project's settings.
export async function prepareWorkspace(space, { activity, signal, timeoutMs = installTimeoutMs, settingsRoot = space.repo } = {}) {
  const result = { linked: [], notLinked: [], includedFiles: [], dependencyFiles: 0, installs: [] };
  try {
    await linkDirectories(space, settingsRoot, result);
  } catch (error) {
    result.linkError = error.message;
  }
  try {
    await copyIgnoredFiles(space, result);
  } catch (error) {
    result.copyError = error.message;
  }
  try {
    await installDependencies(space, result, { activity, signal, timeoutMs });
  } catch (error) {
    result.installs.push({ where: 'the worktree', state: 'unclear', detail: 'the lockfile could not be read (' + error.message + ')' });
  }
  return {
    note: preparationNote(result),
    linked: result.linked.length,
    ...(result.linked.length ? { linkedPaths: result.linked } : {}),
    includedFiles: result.includedFiles.length,
    installs: result.installs.map(({ where, command, state, seconds }) => ({ where, command, state, seconds })),
  };
}
