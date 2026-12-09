// Exercise delegated work from stock Claude Code using installed harnesses and loopback models.
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspect, parseArgs } from 'node:util';
import { which } from './installed-clis.mjs';
import { configured } from './model-routes.mjs';
import { openTerminal, sleep } from './support/terminal.mjs';

export { configured };
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REVIEW = 'Have GLM review the last commit with my ui-review skill.';
const WORK = 'Show me the agents while you help me cut the demo intro to one line.';
const FINDING = 'I’d fix the command menu before the demo.';
const write = (writer) => `Have ${writer} add body matching to search.mjs, run node --test, and bring me the edits.`;
export const ROWS = 43, COLS = 148;
const WRITERS = ['OpenCode', 'agy', 'agy-project'];

// The complete JSON objects in a JSON Lines file. A line still being written is left out.
export function lines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/).filter((line) => line.endsWith('}')).map((line) => JSON.parse(line));
}

// Run a program to completion without showing its output, and throw unless it succeeds.
function checked(file, args, options) {
  const result = spawnSync(file, args, { stdio: ['inherit', 'pipe', 'pipe'], ...options });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw Error([basename(file), ...args].join(' ') + ' exited ' + (result.status ?? result.signal) + '\n' + result.stderr);
}

// Rows of a query as arrays of column values, read through a short-lived connection.
function query(file, sql) {
  const db = new DatabaseSync(file);
  try {
    // The gateway writes to this database while the test reads it.
    db.exec('PRAGMA busy_timeout = 5000');
    return db.prepare(sql).all().map((row) => Object.values(row));
  } finally {
    db.close();
  }
}

// Commit the fixture project, trust it in a fresh Claude profile, and install the packaged mod. Returns the profile directory.
export async function install(base, repo, env, writer = false) {
  const git = (...args) => checked('git', ['-c', 'user.name=Review Fixture', '-c', 'user.email=fixture@local.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env });
  git('init', '-q');
  const skill = join(repo, '.agents/skills/ui-review/SKILL.md');
  mkdirSync(dirname(skill), { recursive: true });
  writeFileSync(skill, '---\nname: ui-review\ndescription: Review a change for visible interface inconsistencies.\n---\n'
    + 'Check whether the sidebar and command menu use the same name for each destination.\n');
  const claudeSkill = join(repo, '.claude/skills/ui-review');
  mkdirSync(dirname(claudeSkill), { recursive: true });
  symlinkSync('../../.agents/skills/ui-review', claudeSkill, 'dir');
  const nav = join(repo, 'navigation.json');
  writeFileSync(nav, JSON.stringify({ sidebarLabel: 'Tracker', commandLabel: 'Tracker' }, null, 2) + '\n');
  git('add', 'navigation.json', '.agents/skills/ui-review/SKILL.md', '.claude/skills/ui-review');
  git('commit', '-qm', 'Add project navigation and UI review skill');
  writeFileSync(nav, readFileSync(nav, 'utf8').replace('Tracker', 'Projects'));
  git('commit', '-qam', 'Rename the sidebar destination to Projects');
  if (writer) {
    writeFileSync(join(repo, 'search.mjs'), 'export function matches(title, body, query) {\n  return title.includes(query);\n}\n');
    writeFileSync(join(repo, 'search.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
      + "import { matches } from './search.mjs';\ntest('matches a note body', () => assert.ok(matches('meeting', 'coffee', 'coffee')));\n");
    git('add', 'search.mjs', 'search.test.mjs', 'opencode.json');
    git('commit', '-qm', 'Add a local search regression and loopback model configuration');
  }
  const profile = env.CLAUDE_CONFIG_DIR;
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'settings.json'), JSON.stringify({
    permissions: { allow: ['Agent', 'Bash', ...['open_view', 'message_agent']
      .map(tool => 'mcp__rh__' + tool)] },
  }));
  writeFileSync(join(profile, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true, hasSeenAutoDefaultNotice: true,
    hasResetAutoModeOptInForDefaultOffer: true, theme: 'dark',
    customApiKeyResponses: { approved: [env.ANTHROPIC_API_KEY], rejected: [] },
    projects: { [repo]: { hasTrustDialogAccepted: true } } }));
  checked(which('claude'), ['plugin', 'marketplace', 'add', '--scope', 'local', ROOT], { cwd: repo, env, timeout: 40000 });
  checked(which('claude'), ['plugin', 'install', '--scope', 'local', 'rh@rh-mod'], { cwd: repo, env, timeout: 40000 });
  return profile;
}

// Drive stock Claude Code through one scripted conversation in a pseudo-terminal and check what it did.
export async function record(base, repo, env, profile, { writer = false, restartHost = false } = {}) {
  const audit = join(base, 'claude-events.jsonl');
  const database = join(env.RH_MOD_HOME, 'activity.sqlite');
  const first = (sql) => query(database, sql)[0];
  const openHost = (...args) => openTerminal(which('claude'), ['--permission-mode','acceptEdits',...args],
    { cwd: repo, env, cols: COLS, rows: ROWS });
  const directEdit = writer === 'agy-project';
  if (directEdit) writer = 'agy';
  let prompt = writer ? write(writer) : REVIEW;
  if (directEdit) prompt = 'Have agy add body matching to search.mjs in this project.';
  // Everything every host wrote. A restarted host continues the same capture.
  const earlier = [];
  const debug = join(base, 'native.log');
  let host = openHost('--debug-file',debug);
  const captured = () => Buffer.concat([...earlier, ...(host ? [host.raw()] : [])]);

  const closeHost = async () => {
    await host.kill('SIGKILL');
    earlier.push(host.raw());
    host = null;
  };

  const expect = async (prefix) => {
    const until = Date.now() + 62000;
    let replies = [];
    while (Date.now() < until) {
      await host.pump(150);
      replies = lines(audit).map((event) => event.output);
      if (replies.some((reply) => (reply.text ?? '').startsWith(prefix))) {
        await host.pump(800);
        return;
      }
    }
    assert.fail(`Waiting for ${inspect(prefix)}, Claude produced ` + JSON.stringify(replies).slice(-2500));
  };

  const snapshot = (name) => writeFileSync(join(base, name + '.ansi'), captured());

  const say = async (message) => {
    host.write(message);
    await host.pump(250);
    host.write('\r');
  };

  // Antigravity must have read the file through its own tool before writing it.
  const checkNativeEdit = () => {
    const calls = query(database, "SELECT body FROM observations WHERE kind='tool-call' ORDER BY rowid").map(([body]) => body);
    // The record is what the step did and to which file, such as "Reading search.mjs".
    const read = calls.findIndex((call) => /^Reading .*search\.mjs/.test(call));
    const edit = calls.findIndex((call) => /^(Editing|Writing) .*search\.mjs/.test(call));
    assert.ok(read >= 0 && edit > read, inspect(calls));
  };

  try {
    // The model chooses from this catalogue. Don't have the scripted model guess
    // a type during the first turn while the installed harnesses are still listing.
    const type = writer === 'agy' ? 'neon' : writer ? 'opencode-rhfixture-review' : 'glm-5-3';
    await host.waitFor(() => existsSync(debug) && readFileSync(debug,'utf8').includes('rh:' + type + ' listed'),
      {label:'registered ' + type + ' before the first assignment'});
    await say(prompt);
    if (writer) {
      await expect(writer + ' is implementing body matching.');
      const search = join(repo, 'search.mjs');
      if (directEdit) {
        await expect('Updated search.mjs.');
        assert.ok(readFileSync(search, 'utf8').includes('body.includes'));
        checked('node', ['--test', 'search.test.mjs'], { cwd: repo, env });
        assert.deepEqual(query(database, "SELECT json_extract(route,'$.workspace'),json_extract(route,'$.adapter') FROM agents"), [['project', 'agy']]);
        checkNativeEdit();
        const requests = lines(join(base, 'requests.jsonl'));
        assert.ok(requests.some((event) => (event.path ?? '').includes('gemini-4-neon') && event.tools));
        console.log('PASS · Stock Claude delegated to Antigravity in the selected project. It read and edited search.mjs, the answer returned to Claude, and the project test passed.');
        return;
      }
      await say('While that runs, show me the agents and help me name the search command.');
      await expect('Keep the command name find.');
      snapshot('writer-running');
      await expect('Agent returned search.mjs.');
      snapshot('writer-return');
      assert.ok(!readFileSync(search, 'utf8').includes('body.includes'));
      await say('Apply the agent edits.');
      await expect('Agent patch applied.');
      assert.ok(readFileSync(search, 'utf8').includes('body.includes'));
      checked('node', ['--test', 'search.test.mjs'], { cwd: repo, env });
      const outputs = lines(audit).map((event) => event.output);
      assert.deepEqual(outputs.filter((output) => output.type === 'tool_use').map((output) => output.name.split('__').at(-1)),
        ['Agent', 'open_view', 'Bash']);
      const work = JSON.parse(first('SELECT data FROM turn_evidence')[0]);
      assert.deepEqual(first('SELECT count(*) FROM turns'), [1]);
      assert.deepEqual(work.files, ['search.mjs']);
      assert.deepEqual(first("SELECT json_extract(route,'$.adapter') FROM agents"), [writer]);
      if (writer === 'agy') checkNativeEdit();
      // The agent's branch merged cleanly into HEAD.
      checked('git', ['merge-base', '--is-ancestor', work.branch, 'HEAD'], { cwd: repo, env });
      console.log(`PASS · Stock Claude Code and ${writer} using loopback models. Real native file edit, Git merge and passing combined test.`);
      return;
    }
    await expect('GLM is reviewing');
    snapshot('01-delegate');
    if (restartHost) {
      const [session, state] = first('SELECT o.session,c.state FROM receipt_owners o JOIN receipts r USING(root,op) JOIN chat_returns c USING(batch)');
      assert.equal(state, 'pending');
      await closeHost();
      // The first host is gone. Its agent must finish independently and retain its answer.
      for (let attempt = 0; attempt < 300; attempt++) {
        if (first('SELECT state FROM turns')?.[0] === 'done') break;
        await sleep(100);
      }
      assert.deepEqual(first('SELECT state FROM turns'), ['done']);
      assert.deepEqual(first('SELECT state FROM chat_returns'), ['pending']);
      host = openHost('--resume', session);
      await expect(FINDING);
      const screen = await host.text();
      writeFileSync(join(base,'restored-finish.txt'),screen);
      assert.match(screen, /Monitor event:/);
      assert.deepEqual(first('SELECT state FROM chat_returns'), ['submitted']);
      assert.deepEqual(first('SELECT count(*) FROM turns'), [1]);
      assert.deepEqual(first("SELECT count(*) FROM observations WHERE kind='dispatching'"), [1]);
      const answers = lines(audit).map((event) => event.output.text ?? '');
      assert.equal(answers.filter((answer) => answer.startsWith(FINDING)).length, 1);
      console.log('PASS · Killed stock Claude Code during a delegated turn. Stock OpenCode finished with its host offline. Resuming the same chat returned one finding without another user prompt or agent dispatch.');
      return;
    }
    await say(WORK);
    await expect('Open on the project hub');
    snapshot('02-work');
    await expect(FINDING);
    snapshot('03-return');
    const outputs = lines(audit).map((event) => event.output);
    const tools = outputs.filter((output) => output.type === 'tool_use').map((output) => output.name.split('__').at(-1));
    assert.deepEqual(tools, ['Agent', 'open_view'], inspect(tools));
    const findings = outputs.filter((output) => (output.text ?? '').startsWith(FINDING)).map((output) => output.text);
    assert.equal(findings.length, 1);
    const [answer] = findings;
    assert.ok(answer.includes('Projects') && answer.includes('Tracker') && answer.includes('navigation.json'), answer);
    const modelReplies = outputs.filter((output) => output.type === 'text').map((output) => output.text);
    assert.equal(modelReplies.indexOf(answer), 2, inspect(modelReplies));
    const projects = join(profile, 'projects');
    const transcripts = readdirSync(projects, { recursive: true })
      .filter((name) => name.endsWith('.jsonl')).flatMap((name) => lines(join(projects, name)));
    assert.ok(transcripts.some((message) => message.type === 'assistant'
      && message.message.content.some((block) => block.text === answer)), "Finding missing from Claude's transcript");
    const [reply, observedModel] = first('SELECT reply,model FROM turns JOIN agents ON agents.id=turns.agent');
    assert.ok(reply === answer && observedModel === 'zai/glm-5.3', inspect([reply, observedModel]));
    assert.deepEqual(first('SELECT count(*) FROM turns'), [1], 'The conversation did not start another agent');
    assert.deepEqual(first("SELECT COUNT(*) FROM observations WHERE kind='skill-opened' AND body='ui-review'"), [1]);
    console.log('PASS · Packaged mod, stock Claude Code and OpenCode. The pane opens while the agent works, and the finding returns once to the original conversation. Local fixture models.');
  } finally {
    writeFileSync(join(base, 'terminal.raw'), captured());
    if (host) await host.kill('SIGHUP');
  }
}

// Set up the fixture project and model endpoints under `base`, then run the walkthrough, scripted or by hand.
export async function rehearse(base, interactive, { writer = false, restartHost = false } = {}) {
  const agentBinary = writer === 'agy-project' ? 'agy' : writer ? writer.toLowerCase() : 'opencode';
  for (const binary of ['node', 'claude', agentBinary])
    if (!which(binary)) throw Error('Install ' + binary + ' to use the no-cost walkthrough.');
  const options = { latency: 4100, journey: true };
  await configured(base, options, async (repo, env) => {
    if (!interactive || process.env.COLORTERM)
      env.COLORTERM = interactive ? process.env.COLORTERM : 'truecolor';
    const profile = await install(base, repo, env, writer);
    if (interactive) {
      console.log('Local walkthrough · both model endpoints are scripted on this computer.\n\n'
        + [REVIEW, WORK, 'The finding comes back here automatically.'].join('\n')
        + '\n\nExit Claude with /exit.\n');
      const result = spawnSync(which('claude'), [REVIEW], { cwd: repo, env, stdio: 'inherit' });
      if (result.error) throw result.error;
      if (result.status !== 0) throw Error('claude exited ' + (result.status ?? result.signal));
    } else {
      await record(base, repo, env, profile, { writer, restartHost });
    }
  });
}

const USAGE = 'usage: review-journey.mjs [-h] [--record RECORD] [--interactive | --writer [{OpenCode,agy,agy-project}] | '
  + '--restart-host]';

function usageError(message) {
  console.error(`${USAGE}\nreview-journey.mjs: error: ${message}`);
  process.exit(2);
}

async function main() {
  // --writer takes an optional value. Give a bare --writer its default before parsing.
  const argv = process.argv.slice(2);
  const args = argv.map((arg, index) =>
    (arg === '--writer' && (index + 1 === argv.length || argv[index + 1].startsWith('-')) ? '--writer=OpenCode' : arg));
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      record: { type: 'string' }, interactive: { type: 'boolean' }, writer: { type: 'string' },
      'restart-host': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' } } }));
  } catch (error) {
    usageError(error.message);
  }
  if (values.help) {
    console.log(USAGE + '\n\nExercise delegated work from stock Claude Code using installed harnesses and loopback models.\n\noptions:\n'
      + '  --record RECORD       Keep the native terminal captures in a new directory\n'
      + '  --interactive         Open the local walkthrough in your terminal\n'
      + '  --writer [{OpenCode,agy,agy-project}]\n'
      + '                        Exercise a native edit in a private worktree, or directly in the fixture checkout with agy-project.\n'
      + '  --restart-host        Kill Claude during a review, let its agent finish offline, then resume the original chat.\n' );
    return;
  }
  const modes = ['interactive', 'writer', 'restart-host'].filter((name) => values[name] !== undefined);
  if (modes.length > 1) usageError(`argument --${modes[1]}: not allowed with argument --${modes[0]}`);
  if (values.writer !== undefined && !WRITERS.includes(values.writer))
    usageError(`argument --writer: invalid choice: ${inspect(values.writer)} (choose from ${WRITERS.join(', ')})`);
  const interactive = Boolean(values.interactive);
  const options = { writer: values.writer ?? false, restartHost: Boolean(values['restart-host']) };
  if (values.record) {
    const target = resolve(values.record);
    if (existsSync(target)) throw Error('The recording directory already exists: ' + target);
    mkdirSync(target, { recursive: true });
    await rehearse(realpathSync(target), interactive, options);
  } else {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mod-review-')));
    try {
      await rehearse(directory, interactive, options);
    } finally {
      rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
