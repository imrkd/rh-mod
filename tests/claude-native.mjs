// Exercise the production gateway and stock Claude Code using only a loopback model.
import './support/container-only.mjs';
import assert, { AssertionError } from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stop, which } from './support/processes.mjs';
import { sleep } from './support/terminal.mjs';

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GATEWAY = join(HERE, 'plugins/rh/gateway');
const CLAUDE = which('claude');
const NODE = process.execPath;

// Stand in only for browser identity. The installed CLI handles print, the model
// stream, project and profile settings, disk persistence and resume.
const SHIM = String.raw`
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { basename, join, resolve } = require('node:path');

const args = process.argv.slice(2);
const dir = resolve(process.env.CLAUDE_CONFIG_DIR);
assert(dir === MAIN || dir === WORK);
assert(!['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'].some((key) => key in process.env));
if (JSON.stringify(args) === JSON.stringify(['auth', 'status', '--json'])) {
  console.log(JSON.stringify({ authMethod: 'claude.ai', loggedIn: true, email: 'owner@fixture.invalid', orgId: basename(dir) }));
  process.exit(0);
}
assert((args.includes('--print') || args.includes('mcp')) && dir === WORK);
appendFileSync(join(dir, 'native-calls'), JSON.stringify(args) + '\n');
Object.assign(process.env, {
  ANTHROPIC_API_KEY: 'sk-local-fixture', ANTHROPIC_BASE_URL: ADDRESS,
  HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: '127.0.0.1,localhost', TERM: 'dumb', CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
});
// Node 22.13 cannot replace its own process image, so every call runs the CLI as a child.
const passThrough = args.includes('--no-session-persistence') || args.includes('mcp');
const child = spawn(CLI, args, { stdio: ['inherit', passThrough ? 'inherit' : 'pipe', 'inherit'] });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('error', (error) => { console.error(error); process.exit(1); });
child.on('close', (code) => { process.exitCode = code ?? 1; });
if (!passThrough) {
  // Forward each line as it arrives and note the permission mode the CLI settled on.
  let pending = Buffer.alloc(0);
  const forward = (line) => {
    process.stdout.write(line);
    const event = JSON.parse(line.toString('utf8'));
    if (event.type === 'system' && event.subtype === 'init')
      appendFileSync(join(dir, 'native-modes'), event.permissionMode + '\n');
  };
  const fail = (error) => {
    console.error(error);
    child.removeAllListeners('close');
    child.kill('SIGTERM');
    process.exitCode = 1;
  };
  child.stdout.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    try {
      for (let end; (end = pending.indexOf(10)) >= 0; pending = pending.subarray(end + 1)) forward(pending.subarray(0, end + 1));
    } catch (error) { fail(error); }
  });
  child.stdout.on('end', () => {
    try { if (pending.length) forward(pending); } catch (error) { fail(error); }
  });
}
`;

// Yield each line of a stream as it arrives. Only a line feed ends a line, as JSON Lines requires.
async function* linesOf(stream) {
  let pending = Buffer.alloc(0);
  for await (const chunk of stream) {
    pending = Buffer.concat([pending, chunk]);
    for (let end; (end = pending.indexOf(10)) >= 0; pending = pending.subarray(end + 1))
      yield pending.toString('utf8', 0, end);
  }
  if (pending.length) yield pending.toString('utf8');
}

// The value that follows a command-line flag. Fails if the flag is absent.
function valueAfter(args, flag) {
  const at = args.indexOf(flag);
  assert.notEqual(at, -1, flag + ' is missing from ' + JSON.stringify(args));
  return args[at + 1];
}

export function writeClaudeProfileShim(shim, {main, work, address}) {
  writeFileSync(shim, '#!' + NODE + '\n'
    + `const MAIN = ${JSON.stringify(main)}, WORK = ${JSON.stringify(work)};\n`
    + `const ADDRESS = ${JSON.stringify(address)}, CLI = ${JSON.stringify(CLAUDE)};\n` + SHIM);
  chmodSync(shim, 0o700);
}

export async function check(base) {
  const home = join(base, 'home');
  const main = join(home, 'primary'), work = join(home, 'work'), repo = join(base, 'repo'), binDir = join(base, 'bin');
  for (const folder of [main, work, repo, binDir]) mkdirSync(folder, { recursive: true });
  const port = join(base, 'port');
  const skill = join(repo, '.agents/skills/receipt/SKILL.md');
  mkdirSync(dirname(skill), { recursive: true });
  const expected = 'Local receipt ' + randomUUID();
  writeFileSync(skill, '# Receipt\n' + expected + '\n');
  mkdirSync(join(repo, '.claude'));
  writeFileSync(join(repo, '.gitignore'), '.claude/settings.local.json\n');
  execFileSync('git', ['init', '-q', repo], { stdio: 'inherit' });
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'inherit' });
  execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid',
    'commit', '-qm', 'Fixture'], { stdio: 'inherit' });
  const server = spawn(NODE, [join(HERE, 'scripts/demo-model.mjs'), port, '--resume-test', skill], { stdio: 'inherit' });
  try {
    for (let i = 0; i < 150; i++) {
      if (existsSync(port) && statSync(port).size) break;
      if (server.exitCode !== null || server.signalCode !== null) throw Error('Loopback fixture failed to start');
      await sleep(40);
    }
    const address = 'http://127.0.0.1:' + Number.parseInt(readFileSync(port, 'utf8'), 10);
    const shim = join(binDir, 'claude');
    writeClaudeProfileShim(shim, {main, work, address});
    const env = {
      HOME: home, CLAUDE_CONFIG_DIR: main,
      PATH: binDir + delimiter + process.env.PATH,
      ANTHROPIC_API_KEY: 'DO_NOT_INHERIT', CLAUDE_CODE_OAUTH_TOKEN: 'DO_NOT_INHERIT',
    };
    const session = randomUUID();

    function invoke(script, args, body) {
      const result = spawnSync(NODE, ['--no-warnings', join(GATEWAY, script), ...args],
        { cwd: repo, env, input: JSON.stringify(body), encoding: 'utf8', timeout: 65000, maxBuffer: 64 * 1024 * 1024 });
      if (result.error) throw result.error;
      if (result.status !== 0) throw Error(result.stderr.trim() || 'Gateway exited early');
      return result.stdout;
    }
    const call = (operation, body = {}) => JSON.parse(invoke('agents.mjs', [operation], { session, ...body }));

    function finish(row) {
      const until = Date.now() + 90000;
      while (['queued', 'running'].includes(row.state) && !row.awaitingPermission && Date.now() < until)
        row = call('status', { agentId: row.id, waitMs: 3000 });
      assert.equal(row.state, 'done', JSON.stringify([row.state, row.event, row.error]));
      return row;
    }

    const profile = call('claude-account', { action: 'add', name: 'Work Claude', directory: work }).added;
    assert.equal(call('claude-account', { action: 'check', id: profile }).profiles[0].state, 'ready');
    const task = {
      route: { harness: 'Claude', profileId: profile, model: 'sonnet', effort: 'high', workspace: 'project' },
      requestId: 'review-once', message: 'Give this review a receipt.', waitMs: 40000,
    };
    const agent = finish(call('start', task)[0]);
    assert.equal(agent.account, 'Work Claude');
    assert.equal(agent.profileId, profile);
    const receipt = agent.turns[0].reply;
    assert.equal(receipt, expected);
    const activity = call('activity', { run: agent.run }).events;
    assert.ok(activity.some((e) => e.kind === 'skill-opened' && e.body === 'receipt'), JSON.stringify(activity));
    // The caller supplies neither the old prompt nor the unpredictable first reply.
    const again = finish(call('followup', { agentId: agent.id, message: 'Repeat the receipt you gave me.', waitMs: 40000 })[0]);
    assert.equal(again.turns.at(-1).reply, receipt);
    assert.equal(call('start', task)[0].id, agent.id);
    const calls = readFileSync(join(work, 'native-calls'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const sessions = calls.filter((args) => !args.includes('--bare'));
    assert.equal(sessions.length, 3);
    const [picker, first, follow] = sessions;
    assert.ok(picker.includes('--no-session-persistence'));
    assert.ok(!picker.includes('--session-id') && !picker.includes('--resume'));
    assert.equal(valueAfter(first, '--session-id'), valueAfter(follow, '--resume'));
    assert.equal(valueAfter(first, '--effort'), 'high');
    assert.ok(again.account === 'Work Claude' && again.turns.length === 2);
    assert.ok(again.turns[0].usage.output > 0);
    assert.deepEqual(call('usage', {run:agent.run}).sessionCosts, []);
    assert.equal(again.usageTotal.reported, 2, 'both turns reported token usage');
    assert.equal(again.usageTotal.tokens, call('usage', {run:agent.run}).tokens);
    assert.ok(!existsSync(join(main, 'native-calls')));
    console.log('PASS · stock Claude Code opened a project skill on Work Claude and rh-mod recorded it. '
      + 'The same transcript supplied the first reply on follow-up. '
      + 'The duplicate start launched zero additional processes.');

    // Each run reports the permission mode, the number of prompts answered and the final reply.
    async function direct({ message = 'Give this review a receipt.', expectedTool = 'Read', grant = true } = {}) {
      const directEnv = {
        ...env, CLAUDE_CONFIG_DIR: work, ANTHROPIC_API_KEY: 'local-fixture',
        ANTHROPIC_BASE_URL: address, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9',
        NO_PROXY: '127.0.0.1,localhost',
      };
      delete directEnv.CLAUDE_CODE_OAUTH_TOKEN;
      const child = spawn(CLAUDE, ['-p', '--verbose', '--input-format', 'stream-json', '--output-format',
        'stream-json', '--no-session-persistence', '--permission-prompt-tool', 'stdio',
        '--model', 'sonnet'], { cwd: repo, env: directEnv, stdio: ['pipe', 'pipe', 'inherit'] });
      child.stdin.on('error', () => { /* The CLI may close its input once it has answered. */ });
      const send = (body) => child.stdin.write(JSON.stringify(body) + '\n');
      try {
        send({ type: 'user', message: { role: 'user', content: message } });
        let prompts = 0;
        let mode = null;
        for await (const line of linesOf(child.stdout)) {
          const item = JSON.parse(line);
          if (item.type === 'system' && item.subtype === 'init') mode = item.permissionMode;
          if (item.type === 'control_request' && item.request.subtype === 'can_use_tool') {
            prompts += 1;
            assert.equal(item.request.tool_name, expectedTool);
            send({ type: 'control_response', response: { subtype: 'success', request_id: item.request_id,
              response: grant ? { behavior: 'allow', updatedInput: item.request.input }
                : { behavior: 'deny', message: 'Denied for test' } } });
          }
          if (item.type === 'result') return [mode, prompts, item.result];
        }
        throw new AssertionError({ message: 'Direct Claude exited without a result' });
      } finally {
        child.stdin.end();
        child.stdout.destroy();
        // This direct reference has no persistent transcript. Its final
        // result has already been read; don't wait on CLI background work.
        await stop(child, { signal: 'SIGKILL', timeoutMs: 10000 });
      }
    }

    function delegated({ workspace = 'project', message = 'Give this review a receipt.', expectedAction = 'Read', grant = true } = {}) {
      const requestId = randomUUID();
      let row = call('start', { requestId, message,
        route: { harness: 'Claude', model: 'sonnet', profileId: profile, workspace },
        waitMs: 3000 })[0];
      let count = 0;
      const until = Date.now() + 80000;
      while (!['done', 'failed', 'unknown'].includes(row.state) && Date.now() < until) {
        if (row.awaitingPermission) {
          const permission = call('completion', { requests: [requestId] }).permission;
          assert.ok(permission.description.includes(expectedAction), JSON.stringify(permission));
          assert.ok(call('permission-answer', { requestId, id: permission.id, decision: grant ? 'allow' : 'deny' }).applied);
          count += 1;
        }
        row = call('status', { agentId: row.id, waitMs: 3000 });
      }
      if (row.state !== 'done') throw new AssertionError({ message: row.error || row.state });
      return [readFileSync(join(work, 'native-modes'), 'utf8').split('\n').filter(Boolean).at(-1), count, row.turns.at(-1).reply];
    }

    // The delegated run must stop with an assertion failure that names the reason.
    function refused(options, reason, otherwise) {
      try {
        delegated(options);
      } catch (error) {
        if (!(error instanceof AssertionError)) throw error;
        assert.ok(error.message.includes(reason), error.message);
        return;
      }
      assert.fail(otherwise);
    }

    const settings = (path, rules) => writeFileSync(path, JSON.stringify({ permissions: rules }));
    // Run the direct reference, then each delegated variant, and require the same outcome from all.
    async function agree(outcome, ...delegatedRuns) {
      assert.deepEqual(await direct(), outcome);
      for (const options of delegatedRuns.length ? delegatedRuns : [{}]) assert.deepEqual(delegated(options), outcome);
    }

    // The original account has an allow that the named profile has never granted.
    settings(join(main, 'settings.json'), { defaultMode: 'auto', allow: ['Read'] });
    settings(join(work, 'settings.json'), { defaultMode: 'default', ask: ['Read'] });
    await agree(['default', 1, expected]);
    settings(join(work, 'settings.json'), { defaultMode: 'default', allow: ['Read'] });
    await agree(['default', 0, expected]);
    const local = join(repo, '.claude/settings.local.json');
    settings(local, { deny: ['Read'] });
    const denied = ['default', 0, 'Read did not return the fixture receipt.'];
    await agree(denied, {}, { workspace: 'worktree' });
    unlinkSync(local);
    settings(join(work, 'settings.json'), { allow: ['Read'] });
    assert.deepEqual(delegated(), ['auto', 0, expected]);
    settings(local, { defaultMode: 'plan' });
    await agree(['plan', 0, expected]);
    unlinkSync(local);
    settings(join(work, 'settings.json'), { disableAutoMode: 'disable' });
    await agree(['default', 0, expected]);
    settings(join(work, 'settings.json'), { defaultMode: 'default', deny: ['Read(/' + skill + ')'] });
    await agree(denied);
    refused({ workspace: 'worktree' }, 'bound to a checkout path',
      "The named account's absolute path rule was lost in the worktree");
    settings(join(work, 'settings.json'), { defaultMode: 'acceptEdits' });
    const protectedWrite = { message: 'Check the protected settings write.', grant: false };
    const deniedWrite = ['acceptEdits', 1, 'Write denied.'];
    assert.deepEqual(await direct({ ...protectedWrite, expectedTool: 'Write' }), deniedWrite);
    assert.deepEqual(delegated({ ...protectedWrite, expectedAction: 'Write' }), deniedWrite);
    assert.deepEqual(delegated({ workspace: 'worktree', ...protectedWrite, expectedAction: 'Write' }), deniedWrite);
    assert.ok(!existsSync(join(repo, '.claude/rh-test.md')));
    // A shared settings file that Git ignores belongs only to the originating checkout.
    const hookMarker = join(base, 'project-hook-started');
    const ignored = join(repo, '.git/info/exclude'), kept = readFileSync(ignored, 'utf8');
    writeFileSync(ignored, kept + '.claude/settings.json\n');
    writeFileSync(join(repo, '.claude/settings.json'), JSON.stringify({ permissions: { deny: ['Read'] },
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch '${hookMarker}'` }] }] } }));
    refused({ workspace: 'worktree' }, 'different project settings',
      'Claude started despite losing project permissions in the worktree');
    assert.ok(!existsSync(hookMarker), 'A project hook ran during a settings or model probe');
    // An untracked settings file also stays out of the HEAD-based worktree; once committed, its rule applies there as in the checkout.
    writeFileSync(ignored, kept);
    settings(join(repo, '.claude/settings.json'), { deny: ['Read'] });
    refused({ workspace: 'worktree' }, 'different project settings',
      'Claude started despite untracked project permissions missing from the HEAD-based worktree');
    execFileSync('git', ['-C', repo, 'add', '.claude/settings.json'], { stdio: 'inherit' });
    execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid',
      'commit', '-qm', 'Add project settings'], { stdio: 'inherit' });
    await agree(['acceptEdits', 0, denied[2]], {}, { workspace: 'worktree' });
    execFileSync('git', ['-C', repo, 'reset', '--hard', 'HEAD~1'], { stdio: 'inherit' });
    mkdirSync(join(repo, '.claude'), { recursive: true });
    // Direct headless Claude skips the interactive per-server prompt. Verify
    // the native status probe and a denied connection never start the process.
    const marker = join(base, 'project-server-started');
    writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { localfixture: {
      type: 'stdio', command: NODE,
      args: ['-e', `require('node:fs').closeSync(require('node:fs').openSync(${JSON.stringify(marker)}, 'a'))`] } } }));
    settings(join(work, 'settings.json'), { defaultMode: 'default' });
    assert.deepEqual(delegated({ expectedAction: 'Connect project MCP server localfixture', grant: false }), ['default', 1, expected]);
    assert.ok(!existsSync(marker));
    assert.deepEqual(delegated({ expectedAction: 'Connect project MCP server localfixture' }), ['default', 1, expected]);
    assert.ok(existsSync(marker));
    unlinkSync(marker);
    writeFileSync(join(work, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'default' },
      disabledMcpjsonServers: ['localfixture'] }));
    assert.deepEqual(delegated(), ['default', 0, expected]);
    assert.ok(!existsSync(marker));
    // The profile check itself does not see this project-supplied credential.
    writeFileSync(join(repo, '.claude/settings.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'fixture' } }));
    refused({}, 'selected subscription cannot be confirmed',
      'The project was allowed to replace the selected Claude account');
    console.log("PASS · direct and delegated Claude honored the named account's allow and ask, the project's "
      + 'explicit denial (including a linked worktree), and its Plan override. The named agent inherited '
      + 'the main Auto default only when it had no more specific mode.');
  } finally {
    await stop(server);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!CLAUDE || !NODE) {
    console.error('Install Claude Code and Node to run this local test.');
    process.exit(1);
  }
  const folder = mkdtempSync(join(tmpdir(), 'rh-mod-native-claude-'));
  try {
    await check(realpathSync(folder));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
