// Install the committed repository as a stranger would, in a disposable profile.
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { which } from './support/processes.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const base = mkdtempSync(join(tmpdir(), 'rh-mod-public-install-'));
const clone = join(base, 'clone');
const bin = join(base, 'bin');
const fixtures = join(base, 'fixtures');
const project = join(base, 'project');
const readmeProject = join(base, 'readme-project');
const home = join(base, 'home');
const readmeHome = join(base, 'readme-home');
const claude = which('claude');

// Run the checked-in protocol fixture, with edits disabled. No fixture invokes or
// links to an installed harness, package manager, Git, or another system tool.
function prepare() {
  for (const directory of [bin, fixtures, project, readmeProject, home, readmeHome]) mkdirSync(directory);
  for (const file of ['stdio-fixture.mjs', 'fixture-steps.mjs', 'fixture-oversize.mjs'])
    cpSync(join(root, 'tests', file), join(fixtures, file));
  writeFileSync(join(fixtures, 'fixture-edits.mjs'), 'export function fixtureEdits() {}\n');
  const fixtureUrl = pathToFileURL(join(fixtures, 'stdio-fixture.mjs')).href;
  for (const [name, harness] of [['codex', 'Codex'], ['opencode', 'OpenCode'], ['agy', 'agy']]) {
    writeFileSync(join(bin, name), '#!' + process.execPath + '\nprocess.argv.splice(2, 0, ' + JSON.stringify(harness) + ');\n' +
      'await import(' + JSON.stringify(fixtureUrl) + ');\n', { mode: 0o700 });
  }
}

function environment(profile) {
  return {
    HOME: profile, CLAUDE_CONFIG_DIR: join(profile, '.claude'), TMPDIR: base,
    XDG_CONFIG_HOME: join(profile, '.config'), XDG_CACHE_HOME: join(profile, '.cache'),
    XDG_DATA_HOME: join(profile, '.local/share'), RH_MOD_HOME: join(profile, 'rh-mod-data'),
    PATH: [bin, '/usr/local/bin', '/usr/bin', '/bin', '/opt/tools/bin'].join(':'),
    LANG: 'C.UTF-8', TERM: 'xterm-256color', USER: 'fixture', CI: '1',
    GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '/src',
    RH_MOD_TEST_LOG: join(base, 'fixture-calls.jsonl'), RH_MOD_TEST_AGY_PICKER: '1',
    NODE_OPTIONS: '--import=' + join(root, 'tests/support/no-network-fetch.mjs'),
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    ANTHROPIC_API_KEY: 'sk-local-fixture', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9',
    ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost',
  };
}
const env = environment(home);

function execute(label, executable, args, options = {}) {
  const result = spawnSync(executable, args, {
    cwd: project, env, encoding: 'utf8', timeout: 60000, ...options,
  });
  if (options.showOutput) {
    console.log('--- ' + label + ' ---');
    if (result.stdout?.trim()) console.log(result.stdout.trim());
    if (result.stderr?.trim()) console.log(result.stderr.trim());
  }
  return result;
}
function checked(label, executable, args, options = {}) {
  const result = execute(label, executable, args, options);
  if (result.error || result.status !== 0)
    throw Error(label + ' failed' + (result.error ? ': ' + result.error.message : '') + '\n' +
      (result.stderr || '') + (result.stdout || ''));
  return result.stdout.trim();
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const lines = path => existsSync(path) ? readFileSync(path, 'utf8').split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line)) : [];

// Use a PTY like the installed suites, without chmodding any files outside base.
function openSession(args, options) {
  const require = createRequire(import.meta.url);
  const pty = require('node-pty');
  const { Terminal } = require('@xterm/headless');
  const child = pty.spawn(claude, args, { name:'xterm-256color', cols:150, rows:44, ...options });
  const screen = new Terminal({ cols:150, rows:44, scrollback:2000, allowProposedApi:true });
  let exit, pending = Promise.resolve();
  const ended = new Promise(resolve => child.onExit(status => { exit = status; resolve(status); }));
  child.onData(data => {
    pending = new Promise(resolve => screen.write(data, resolve));
    if (data.includes('\x1b[6n')) child.write('\x1b[1;1R');
  });
  async function display() {
    await pending;
    const buffer = screen.buffer.active, result = [];
    for (let i = 0; i < buffer.length; i++) result.push(buffer.getLine(i)?.translateToString(true) ?? '');
    return result.join('\n');
  }
  return {
    write: text => child.write(text),
    display,
    async until(test, label, timeout = 30000) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const text = await display();
        if (await test(text)) return text;
        if (exit) throw Error('Claude exited while waiting for ' + label + ':\n' + text.slice(-4000));
        await wait(80);
      }
      throw Error('Timed out waiting for ' + label + ':\n' + (await display()).slice(-4000));
    },
    async close() {
      if (!exit) try { child.kill('SIGHUP'); } catch { /* It already exited. */ }
      if (!await Promise.race([ended.then(() => true), wait(4000).then(() => false)])) {
        try { child.kill('SIGKILL'); } catch { /* It already exited. */ }
        await ended;
      }
    },
  };
}

async function checkSession() {
  const profile = env.CLAUDE_CONFIG_DIR;
  mkdirSync(profile, {recursive:true});
  const settingsPath = join(profile, 'settings.json');
  const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
  const toolNames = ['launch_unlisted_agent', 'message_agent', 'review_agent_permission', 'answer_agent', 'stop_agent', 'discard_agent',
    'activity', 'open_view', 'create_named_agent', 'read_quota', 'list_models'];
  settings.permissions = { ...(settings.permissions || {}), allow: ['Agent', ...toolNames.map(name => 'mcp__rh__' + name)] };
  writeFileSync(settingsPath, JSON.stringify(settings));
  writeFileSync(join(profile, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding:true, hasSeenAutoDefaultNotice:true, hasResetAutoModeOptInForDefaultOffer:true, theme:'dark',
    customApiKeyResponses:{approved:[env.ANTHROPIC_API_KEY], rejected:[]},
    projects:{[project]:{hasTrustDialogAccepted:true}},
  }));

  // Extend only the disposable model fixture. Its other prompts retain the installed
  // handoff suite's scripted Agent launch and automatic return.
  const modelSource = readFileSync(join(root, 'scripts/demo-model.mjs'), 'utf8');
  const anchor = '  const startAgent = (type, prompt, description, { effort, worktree } = {}) => ({';
  assert.ok(modelSource.includes(anchor), 'The scripted model Agent insertion point is missing');
  const injection = `
  const testAt = history.findLastIndex(m => m.role === 'user' && blocks(m).some(b => b.type === 'text' &&
    (b.text.includes('PUBLIC_INSTALL_CHECK_TOOLS') || b.text.includes('PUBLIC_INSTALL_NAME_AGENT') ||
      b.text.includes('PUBLIC_INSTALL_RUN_NAMED_AGENT') ||
      b.text.includes('Have glm review the export API in the background.'))));
  if (testAt >= 0 && text(history[testAt]).includes('PUBLIC_INSTALL_CHECK_TOOLS')) {
    const turnCalls = history.slice(testAt + 1).flatMap(m => blocks(m).filter(b => b.type === 'tool_use'));
    const names = ${JSON.stringify(toolNames)};
    const nextName = names.find(name => !turnCalls.some(c => c.name === 'ToolSearch' && c.input?.query === 'select:mcp__rh__' + name));
    if (nextName) return toolUse('ToolSearch', {query:'select:mcp__rh__' + nextName});
    if (!turnCalls.some(c => c.name === 'mcp__rh__list_models')) {
      if (!body.tools?.some(t => t.name === 'mcp__rh__list_models')) return reply('PUBLIC_INSTALL_LIST_MODELS_MISSING');
      return request('list_models', {harness:'OpenCode'});
    }
    return reply('PUBLIC_INSTALL_TOOLS_DONE');
  }
  if (testAt >= 0 && text(history[testAt]).includes('PUBLIC_INSTALL_NAME_AGENT')) {
    const turnCalls = history.slice(testAt + 1).flatMap(m => blocks(m).filter(b => b.type === 'tool_use'));
    if (!turnCalls.some(c => c.name === 'mcp__rh__create_named_agent'))
      return request('create_named_agent', {name:'Release check', harness:'OpenCode', model:'zai/glm-5.3', effort:'default'});
    return reply('PUBLIC_INSTALL_NAMED_AGENT_DONE');
  }
  if (testAt >= 0 && text(history[testAt]).includes('PUBLIC_INSTALL_RUN_NAMED_AGENT')) {
    const turnCalls = history.slice(testAt + 1).flatMap(m => blocks(m).filter(b => b.type === 'tool_use'));
    if (!turnCalls.some(c => c.name === 'Agent' && c.input?.subagent_type === 'rh:release-check'))
      return { type: 'tool_use', id: 'toolu_' + randomUUID().replaceAll('-', ''), name: 'Agent',
        input: { subagent_type: 'rh:release-check', prompt: 'Verify the release fixture', description: 'Verify release fixture' } };
    return reply('PUBLIC_INSTALL_NAMED_RUN_DONE');
  }
`;
  const model = join(base, 'demo-model' + '.mjs'), port = join(base, 'model-port');
  const audit = join(base, 'model-events' + '.jsonl'), debug = join(base, 'claude-debug' + '.log');
  writeFileSync(model, modelSource.replace(anchor, injection + anchor));
  const server = spawn(process.execPath, [model, port, '--record-handoff', audit, '--handoff-case', 'single'],
    {cwd:project, env, stdio:['ignore', 'ignore', 'pipe']});
  const serverEnded = new Promise(resolve => server.once('close', resolve));
  let serverError = '';
  server.stderr.on('data', chunk => { serverError += chunk; });
  let terminal;
  try {
    for (let i = 0; i < 150 && !existsSync(port); i++) {
      if (server.exitCode !== null) throw Error('Loopback model exited: ' + serverError);
      await wait(50);
    }
    if (!existsSync(port)) throw Error('Loopback model did not start: ' + serverError);
    const sessionEnv = {...env, ANTHROPIC_BASE_URL:'http://127.0.0.1:' + readFileSync(port, 'utf8').trim(),
      RH_MOD_TEST_ANSWER_DELAY_MS:'3600'};
    terminal = openSession(['--permission-mode', 'acceptEdits', '--allowedTools',
      ['Agent', ...toolNames.map(name => 'mcp__rh__' + name)].join(','), '--debug-file', debug],
    {cwd:project, env:sessionEnv});
    const diagnostic = async (fn) => {
      try { return await fn(); } catch (error) {
        const log = existsSync(debug) ? readFileSync(debug, 'utf8') : '';
        const relevant = log.split('\n').filter(line => /ERR_MODULE_NOT_FOUND|cannot find module|ENOENT|plugin.*(?:error|fail)/i.test(line)).slice(-40);
        throw Error(error.message + '\nClaude load errors:\n' + relevant.join('\n') + '\nClaude debug output:\n' + log.slice(-12000));
      }
    };
    await diagnostic(() => terminal.until(() => existsSync(debug) &&
      readFileSync(debug, 'utf8').includes('rh:glm-5-3 listed'), 'the installed mod and GLM agent type'));
    const startupLog = readFileSync(debug, 'utf8');
    const loadResults = [...startupLog.matchAll(/Loaded plugins -[^\n]*Errors: (\d+)/g)];
    assert.ok(loadResults.length && loadResults.every(match => match[1] === '0'),
      'Claude did not report a clean plugin load:\n' + startupLog.split('\n')
        .filter(line => /error|fail/i.test(line) && /plugin|rh|mod|hook|module/i.test(line)).join('\n'));
    console.log('PASS · installed mod loaded and registered a fixture model agent type.');
    terminal.write('/rh');
    await diagnostic(() => terminal.until(text => text.includes('Open the Harnesses pane'), '/rh command registration'));
    terminal.write('\r');
    await diagnostic(() => terminal.until(text => text.includes('Other harnesses'), '/rh harness pane'));
    terminal.write('\x1b');
    await wait(250);
    console.log('PASS · /rh is registered and opens the harness pane.');

    terminal.write('PUBLIC_INSTALL_CHECK_TOOLS');
    await wait(200);
    terminal.write('\r');
    await diagnostic(() => terminal.until(() => lines(audit).some(row => row.output?.text === 'PUBLIC_INSTALL_TOOLS_DONE'),
      'registered tools and list_models', 60000));
    const toolEvents = lines(audit);
    const outputs = toolEvents.flatMap(row => Array.isArray(row.output) ? row.output : [row.output]).filter(Boolean);
    const inputs = toolEvents.flatMap(row => row.input || []).flatMap(message => Array.isArray(message.content) ? message.content : []);
    for (const name of toolNames) {
      const call = outputs.find(block => block.name === 'ToolSearch' && block.input?.query === 'select:mcp__rh__' + name);
      const result = inputs.find(block => block.type === 'tool_result' && block.tool_use_id === call?.id);
      assert.ok(call && result && !result.is_error && JSON.stringify(result).includes('mcp__rh__' + name),
        'Installed tool mcp__rh__' + name + ' was not found: ' + JSON.stringify(result));
    }
    const listCall = outputs.find(block => block.name === 'mcp__rh__list_models');
    const listResult = inputs.find(block => block.type === 'tool_result' && block.tool_use_id === listCall?.id);
    assert.ok(listCall && listResult && !listResult.is_error,
      'list_models did not return the OpenCode fixture model: ' + JSON.stringify(listResult));
    let modelResult;
    try { modelResult = JSON.parse(listResult.content); }
    catch { throw Error('list_models returned invalid JSON: ' + JSON.stringify(listResult.content)); }
    for (const model of ['relay/glm-5.3', 'zai/glm-5.3'])
      assert.ok(modelResult.models?.some(item => item.harness === 'OpenCode' && item.model === model),
        'list_models did not return fixture model ' + model + ': ' + listResult.content);
    console.log('PASS · All rh-mod tools are discoverable and list_models returned the fixture model.');

    terminal.write('Have glm review the export API in the background.');
    await wait(200);
    terminal.write('\r');
    await diagnostic(() => terminal.until(() => lines(audit).some(row =>
      row.output?.text === 'GLM 5.3 reported: OpenCode fixture answer'), 'the fixture agent answer', 60000));
    const events = lines(audit);
    const returned = events.find(row => row.output?.text === 'GLM 5.3 reported: OpenCode fixture answer');
    assert.ok(JSON.stringify(returned.input).includes('OpenCode fixture answer'),
      'The agent answer was not delivered to the Claude conversation');
    const calls = events.flatMap(row => Array.isArray(row.output) ? row.output : [row.output]).filter(Boolean);
    assert.ok(calls.some(call => call.name === 'Agent' && call.input?.subagent_type === 'rh:glm-5-3'),
      'Claude did not launch the fixture through the Agent tool');
    assert.ok(lines(env.RH_MOD_TEST_LOG).some(call => call.harness === 'OpenCode' && call.method === 'session/prompt' &&
      JSON.stringify(call.params).includes('Have glm review the export API')),
      'The OpenCode fixture did not receive the Agent assignment');
    console.log('PASS · an Agent launch reached the OpenCode fixture and returned its answer to Claude.');

    terminal.write('PUBLIC_INSTALL_NAME_AGENT');
    await wait(200);
    terminal.write('\r');
    await diagnostic(() => terminal.until(() => lines(audit).some(row => row.output?.text === 'PUBLIC_INSTALL_NAMED_AGENT_DONE'),
      'create_named_agent', 60000));
    const namedEvents = lines(audit);
    const create = namedEvents.flatMap(row => Array.isArray(row.output) ? row.output : [row.output])
      .find(call => call?.name === 'mcp__rh__create_named_agent');
    const created = namedEvents.flatMap(row => row.input || [])
      .flatMap(message => Array.isArray(message.content) ? message.content : [])
      .find(block => block.type === 'tool_result' && block.tool_use_id === create?.id);
    assert.ok(created && !created.is_error && JSON.parse(created.content).agent_type === 'rh:release-check',
      'The named agent was not registered: ' + JSON.stringify(created));
    await diagnostic(() => terminal.until(() => readFileSync(debug, 'utf8').includes('rh:release-check listed'),
      'the named agent type in the installed registry'));
    terminal.write('PUBLIC_INSTALL_RUN_NAMED_AGENT');
    await wait(200);
    terminal.write('\r');
    await diagnostic(() => terminal.until(() => lines(env.RH_MOD_TEST_LOG).some(call => call.harness === 'OpenCode' &&
      call.method === 'session/prompt' && JSON.stringify(call.params).includes('Verify the release fixture')),
      'the named agent assignment', 60000));
    console.log('PASS · Claude created rh:release-check and Agent started it on OpenCode.');
  } finally {
    if (terminal) await terminal.close();
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
    await serverEnded;
  }
}

function cloneCandidate(source) {
  let head = checked('read mounted checkout HEAD', 'git', ['-C', source, 'rev-parse', '--verify', 'HEAD^{commit}']);
  const dirty = checked('check mounted checkout', 'git', ['--no-optional-locks', '-C', source, 'status', '--porcelain']);
  if (dirty) {
    // Stage a release candidate in a container-only index. The final install still
    // starts from a clean clone and cannot read untracked files from the host.
    const candidate = join(base, 'candidate');
    checked('clone for local candidate', 'git', ['clone', '--no-hardlinks', source, candidate]);
    checked('stage local candidate', 'git', ['-C', candidate, '--work-tree=' + source, 'add', '-A']);
    checked('commit local candidate', 'git', ['-C', candidate, '-c', 'user.name=Install fixture',
      '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Disposable release candidate']);
    source = candidate;
    head = checked('read candidate commit', 'git', ['-C', source, 'rev-parse', 'HEAD']);
  }
  checked('clone committed checkout', 'git', ['clone', '--no-hardlinks', source, clone]);
  assert.equal(checked('read clone HEAD', 'git', ['-C', clone, 'rev-parse', 'HEAD']), head, 'The clone must use the candidate commit');
  assert.equal(checked('check final clone', 'git', ['-C', clone, 'status', '--porcelain']), '');
  console.log('PASS · cloned committed ' + (dirty ? 'worktree snapshot' : 'HEAD') + ' without hardlinks: ' + head);
}

try {
  prepare();
  assert.ok(claude, 'The container image has no claude binary');
  for (const name of ['codex', 'opencode', 'agy'])
    assert.equal(which(name, env.PATH), join(bin, name), name + ' must resolve to its fixture');
  cloneCandidate('/src');

  const failures = [];
  const marketplace = clone;
  for (const [label, directory] of [['marketplace', marketplace], ['plugin', join(marketplace, 'plugins/rh')]]) {
    const validation = execute('validate clean-clone ' + label, claude, ['plugin', 'validate', directory], {showOutput:true});
    if (validation.error || validation.status !== 0) failures.push('Clean-clone ' + label + ' validation failed: ' +
      (validation.error?.message || validation.stderr || validation.stdout));
  }

  const readmeEnv = environment(readmeHome);
  checked('README marketplace add', claude, ['plugin', 'marketplace', 'add', marketplace], {cwd:readmeProject, env:readmeEnv, showOutput:true});
  checked('README plugin install', claude, ['plugin', 'install', 'rh@rh-mod'], {cwd:readmeProject, env:readmeEnv, showOutput:true});
  const readmeInstalled = JSON.parse(checked('list README installation', claude, ['plugin', 'list', '--json'],
    {cwd:readmeProject, env:readmeEnv}));
  if (!readmeInstalled.some(item => item.id === 'rh@rh-mod' && item.scope === 'user' && item.enabled !== false))
    failures.push('README install commands did not enable rh@rh-mod at user scope');
  else console.log('PASS · README marketplace add + install enabled the plugin in a separate fresh profile.');
  checked('README plugin uninstall', claude, ['plugin', 'uninstall', 'rh@rh-mod'], {cwd:readmeProject, env:readmeEnv, showOutput:true});
  checked('README marketplace remove', claude, ['plugin', 'marketplace', 'remove', 'rh-mod'], {cwd:readmeProject, env:readmeEnv, showOutput:true});
  const afterRemovePlugins = JSON.parse(checked('list plugins after remove', claude, ['plugin', 'list', '--json'],
    {cwd:readmeProject, env:readmeEnv}));
  const afterRemoveMarkets = JSON.parse(checked('list marketplaces after remove', claude, ['plugin', 'marketplace', 'list', '--json'],
    {cwd:readmeProject, env:readmeEnv}));
  if (afterRemovePlugins.some(item => item.id === 'rh@rh-mod'))
    failures.push('README uninstall left rh@rh-mod installed');
  if (afterRemoveMarkets.some(item => item.name === 'rh-mod'))
    failures.push('README marketplace remove left rh-mod configured');
  else console.log('PASS · README uninstall and marketplace remove cleaned up the profile.');
  assert.deepEqual(failures, []);

  checked('add clean-clone marketplace', claude, ['plugin', 'marketplace', 'add', marketplace], {showOutput:true});
  checked('install clean-clone plugin', claude, ['plugin', 'install', 'rh@rh-mod'], {showOutput:true});
  const installed = JSON.parse(checked('list installed plugins', claude, ['plugin', 'list', '--json']));
  const active = installed.find(item => item.id === 'rh@rh-mod' && item.enabled !== false);
  assert.ok(active, 'Installed plugin rh@rh-mod is missing or disabled');
  assert.equal(typeof active.readFromFolder, 'string', 'Installed plugin did not report its source folder');
  assert.equal(realpathSync(active.readFromFolder), realpathSync(join(marketplace, 'plugins/rh')),
    'Installed plugin was not read from the clean clone');
  console.log('PASS · the clean clone is registered and installed in a fresh profile.');
  await checkSession();
  console.log('PASS · public installation from the committed repository.');
} finally {
  rmSync(base, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
