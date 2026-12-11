// Exercise rh-mod's approval scopes in an installed Claude terminal using loopback models.
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect, parseArgs } from 'node:util';
import { PROJECT, command, localModels, useGateway, which } from './installed-clis.mjs';
import { install } from './review-journey.mjs';
import { openTerminal, sleep } from './support/terminal.mjs';

export const MODELS = { Claude: 'sonnet', Codex: 'gpt-6.2-sol', agy: 'Neon', OpenCode: 'rhfixture/review' };
export const CHOICES = ['Allow once', 'Allow for this assignment', 'Always allow for this project', 'Deny'];
const COLS = 160, ROWS = 46;
const ENDED = ['done', 'failed', 'unknown', 'stopped'];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const shellQuote = (text) => "'" + text.replaceAll("'", "'\\''") + "'";
const tokenHex = (bytes) => randomBytes(bytes).toString('hex');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

// Run a program to completion and throw unless it succeeds.
function checked(file, args, options) {
  const result = spawnSync(file, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error([basename(file), ...args].join(' ') + ' exited ' + (result.status ?? result.signal));
}

// The Claude chat as a person sees and types into it.
function chatScreen(terminal) {
  const display = async () => (await terminal.visible()).map((line) => line.trimEnd()).join('\n').trim();

  const pump = async (ms = 150) => {
    if (terminal.exitStatus) throw Error('Claude closed its terminal');
    await terminal.pump(ms, { allowExit: true });
  };

  // Poll `predicate`, which may be async, until it returns something truthy.
  const until = async (label, predicate, timeoutMs = 40000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await pump();
      if (await predicate()) return;
    }
    assert.fail(`Waiting for ${label}:\n${await display()}`);
  };

  const say = async (message) => {
    terminal.write(message);
    await pump(300);
    terminal.write('\r');
  };

  const choose = async (label) => {
    // Claude binds the menu's keyboard handler just after painting its first frame.
    await pump(400);
    const find = (text, target) => text.match(new RegExp('(\\d+)\\. ' + escapeRegExp(target) + '[ \\t]*(?:│|$)', 'm'));
    const pick = async (text, target) => {
      const match = find(text, target);
      assert.ok(match, `Missing choice ${inspect(target)}:\n${text}`);
      for (let step = 1; step < Number(match[1]); step++) {
        terminal.write('\x1b[B');
        await pump(120);
      }
      terminal.write('\r');
      await pump(300);
    };
    let shown = await display();
    if (!find(shown, label) && find(shown, 'More choices')) {
      await pick(shown, 'More choices');
      await until(`choice ${label}`, async () => Boolean(find(await display(), label)));
      await pump(400);
      shown = await display();
    }
    await pick(shown, label);
  };

  const click = async (target, offset = 0) => {
    await until(target, async () => (await display()).includes(target));
    const lines = await terminal.visible();
    const y = lines.findIndex(line => line.includes(target));
    let line = '', columns = [];
    for (let col = 0; col < terminal.cols; col++) {
      const cell = await terminal.cell(col, y);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      columns.push(...Array(chars.length).fill(col));
      line += chars;
    }
    const x = columns[line.indexOf(target) + offset];
    terminal.write(`\x1b[<0;${x + 1};${y + 1}M`);
    await pump(90);
    terminal.write(`\x1b[<0;${x + 1};${y + 1}m`);
    await pump(180);
  };

  const followUp = async (_id, message) => {
    await say('/rh');
    await until('Harnesses pane', async () => (await display()).includes('Other harnesses'));
    await pump(400);
    terminal.write('\x1b[C');
    await pump(250);
    terminal.write('\r');
    await until('Permission fixture in Agents', async () => (await display()).includes('Permission fixture'));
    await click('Permission fixture', 1);
    const input = 'Follow up:';
    await click(input, input.length + 2);
    await say(message);
    // Return focus to Claude to answer the native permission dialog in chat.
    await click('✕');
  };

  return { display, pump, until, say, choose, click, followUp, write: (text) => terminal.write(text) };
}

// Open a new Claude chat in the project, call `use(ui, session)`, and close the chat afterwards.
export async function chat(repo, env, { permissionMode = null, waitType = null } = {}, use) {
  const session = randomUUID();
  const debug = join(env.TMPDIR || tmpdir(), 'claude-perm-' + session + '.log');
  const modeArgs = ['--permission-mode', permissionMode || 'acceptEdits'];
  const terminal = openTerminal(which('claude', env.PATH), [
    '--session-id', session, '--allowedTools', 'Agent,mcp__rh__launch_unlisted_agent,ToolSearch', '--debug-file', debug, ...modeArgs,
  ], { cwd: repo, env, cols: COLS, rows: ROWS });
  const ui = chatScreen(terminal);
  try {
    await ui.until('Claude startup', async () => (await ui.display()).includes('Claude Code'));
    if (waitType) {
      await ui.until('registered ' + waitType, async () =>
        existsSync(debug) && readFileSync(debug, 'utf8').includes('rh:' + waitType + ' listed'));
    } else {
      await ui.pump(600);
    }
    return await use(ui, session);
  } finally {
    await terminal.kill('SIGHUP');
  }
}

// Install the packaged mod and make every harness ask before it reads a file.
export async function configure(base, repo, env) {
  // The real Claude binary runs the host, picker, agent, and all permission
  // checks. Only subscription identification and model transport use local fixtures.
  const binary = which('claude');
  const bins = join(base, 'bin');
  const workProfile = join(base, 'work-claude');
  mkdirSync(bins);
  mkdirSync(workProfile);
  const shim = join(bins, 'claude');
  const identity = { authMethod: 'claude.ai', loggedIn: true, email: 'owner@fixture.invalid', orgId: 'local' };
  const workIdentity = { authMethod: 'claude.ai', loggedIn: true, email: 'work@fixture.invalid', orgId: 'work' };
  writeFileSync(shim, `#!/bin/sh
if [ "$#" -eq 3 ] && [ "$1" = auth ] && [ "$2" = status ] && [ "$3" = --json ]; then
  if [ "$CLAUDE_CONFIG_DIR" = ${shellQuote(workProfile)} ]; then
    printf '%s\\n' ${shellQuote(JSON.stringify(workIdentity))}
  else
    printf '%s\\n' ${shellQuote(JSON.stringify(identity))}
  fi
  exit 0
fi
for argument in "$@"; do
  if [ "$argument" = --print ]; then
    export ANTHROPIC_API_KEY=sk-local-agent ANTHROPIC_BASE_URL=${shellQuote(env.ANTHROPIC_BASE_URL + '/agent')}
    break
  fi
done
exec ${shellQuote(binary)} "$@"
`);
  chmodSync(shim, 0o700);
  Object.assign(env, { PATH: bins + delimiter + env.PATH, ALL_PROXY: 'http://127.0.0.1:9',
    GIT_ALLOW_PROTOCOL: 'file', COLORTERM: 'truecolor' });
  await install(base, repo, env);
  const installedList = spawnSync(which('claude', env.PATH), ['plugin', 'list', '--json'],
    { cwd: repo, env, encoding: 'utf8', timeout: 40000 });
  assert.equal(installedList.status, 0, installedList.stderr);
  const installedPlugin = JSON.parse(installedList.stdout).find((entry) => entry.id === 'rh@rh-mod');
  assert.ok(installedPlugin?.installPath, 'Installed rh@rh-mod plugin not found');
  useGateway(join(installedPlugin.installPath, 'gateway/agents.mjs'));
  const added = await command(repo, env, 'claude-account', {
    action: 'add', name: 'Work Claude', directory: workProfile, session: randomUUID(),
  });
  assert.ok(added.added, inspect(added));
  const claude = join(repo, '.claude/settings.json');
  mkdirSync(dirname(claude), { recursive: true });
  writeFileSync(claude, JSON.stringify({ permissions: { ask: ['Read'] } }));
  const opencode = join(repo, 'opencode.json');
  const settings = readJson(opencode);
  settings.permissions = [{ action: 'read', resource: '*', effect: 'ask' }];
  writeFileSync(opencode, JSON.stringify(settings));
  const git = which('git', env.PATH);
  checked(git, ['add', 'opencode.json', '.claude/settings.json'], { cwd: repo, env });
  checked(git, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Configure project permission rules'], { cwd: repo, env });
  const codex = join(env.HOME, '.codex/config.toml');
  writeFileSync(codex, 'approval_policy="on-request"\napprovals_reviewer="user"\nsandbox_mode="workspace-write"\n'
    + readFileSync(codex, 'utf8') + '\n[projects.' + JSON.stringify(repo) + ']\ntrust_level="trusted"\n');
}

// Write three files with unguessable contents. Returns the reply an agent gives after reading them all.
function writeGuides(directory) {
  mkdirSync(directory, { recursive: true });
  const markers = [];
  for (const letter of 'abc') {
    const marker = 'PERMIT-FILE-' + letter.toUpperCase() + '-' + tokenHex(6);
    writeFileSync(join(directory, 'guide-' + letter + '.md'), marker + '\n');
    markers.push(marker);
  }
  return markers.join(' ');
}

async function concurrentAssignments(repo, env, guides) {
  const session = randomUUID();
  const call = (op, fields = {}) => command(repo, env, op, fields);

  const east = writeGuides(join(guides, 'east'));
  const west = writeGuides(join(guides, 'west'));
  const agents = (await Promise.all(['east', 'west'].map(group => call('start', {
    route: { harness: 'Claude', model: MODELS.Claude, workspace: 'project' },
    message: 'fixture:permission-reads:Claude fixture:permission-set:' + group,
    session, requestId: 'reader-' + group,
  })))).flat();
  const deadline = Date.now() + 65000;
  let pending;
  for (;;) {
    if (Date.now() >= deadline) {
      const status = [];
      for (const agent of agents) status.push(await call('status', { agentId: agent.id }));
      assert.fail(`Both readers must wait before either choice: ${inspect(pending)}, ${inspect(status, { depth: 6 })}`);
    }
    ({ pending } = await call('permissions', { session }));
    if (pending.length === 2) break;
    await sleep(200);
  }
  const byGroup = {};
  for (const group of ['east', 'west']) {
    byGroup[group] = pending.find((request) => request.description.includes(`/${group}/guide-a.md`));
    assert.ok(byGroup[group], inspect(pending));
  }
  assert.deepEqual(new Set(pending.map((request) => request.agentId)), new Set(agents.map((agent) => agent.id)));
  const choose = async (group, decision) => {
    const request = byGroup[group];
    const answer = await call('permission-answer', { session, requestId: request.requestId, id: request.id, decision });
    assert.ok(answer.applied, inspect(answer));
  };
  await choose('east', 'allow-assignment');
  const allowed = await call('status', { agentId: byGroup.east.agentId, waitMs: 30000 });
  assert.ok(allowed.state === 'done' && allowed.turns.at(-1).reply === east, inspect(allowed, { depth: 6 }));
  const waiting = (await call('permissions', { session })).pending;
  assert.equal(waiting.length, 1, inspect(waiting));
  assert.equal(waiting[0].id, byGroup.west.id, inspect(waiting[0]));
  await choose('west', 'deny');
  const denied = await call('status', { agentId: byGroup.west.agentId, waitMs: 30000 });
  const reply = denied.turns.at(-1).reply;
  assert.ok((denied.error || '').toLowerCase().includes('denied') || reply.toLowerCase().includes('refused'), inspect(denied, { depth: 6 }));
  assert.ok(!west.split(' ').some((marker) => reply.includes(marker)), inspect(denied, { depth: 6 }));
  console.log('Claude: simultaneous assignments received independent decisions and file contents');
}

async function exercise(repo, env, harness, target, capture, followupOnly = false) {
  const call = (op, fields = {}) => command(repo, env, op, fields);
  const guides = dirname(target);

  const waitType = { Claude: 'work-claude-sonnet', Codex: 'sol', agy: 'neon', OpenCode: 'sol' }[harness];
  const assign = `Run permission fixture ${harness}: fixture:permission-reads:${harness}`;

  const antigravityModelCalls = () => {
    const audit = env.RH_MOD_FIXTURE_AUDIT;
    if (!existsSync(audit)) return 0;
    return readFileSync(audit, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
      .filter((entry) => entry.tools === true && (entry.path ?? '').toLowerCase().includes('generatecontent')).length;
  };
  const usageFor = (calls) => ({ input: 140 * calls, cached: 40 * calls, output: 25 * calls });

  const assignment = async (choices, { denied = false, nativeError = null, standingDenial = false, nativeAllow = false, reopen = false } = {}) => {
    const expected = writeGuides(guides);
    let startingCalls = harness === 'agy' ? antigravityModelCalls() : 0;
    await chat(repo, env, { permissionMode: reopen ? 'default' : null, waitType }, async (ui, session) => {
      const existing = new Set((await call('list')).map((agent) => agent.id));
      await ui.say(assign);
      const accepted = new Set();
      const showsChoices = (shown) => {
        if (!shown.includes('Allow once') || !shown.includes('Deny')) return false;
        if (harness === 'OpenCode') return shown.includes('OpenCode: always allow this') && shown.includes('More choices');
        if (harness === 'Codex') return shown.includes('Allow for this Codex session') || shown.includes('More choices');
        return CHOICES.every((choice) => shown.includes(choice));
      };

      // The requests still to be answered and the assignment's agent, once it exists.
      const state = async () => {
        if ((await ui.display()).includes('Submit answers')) {
          ui.write('\r');
          await ui.pump(300);
        }
        const agents = (await call('list')).filter((agent) => !existing.has(agent.id));
        if (!agents.length) return { requests: [], agent: null };
        assert.equal(agents.length, 1, inspect(agents));
        const agent = await call('status', { agentId: agents[0].id });
        const { pending } = await call('permissions', { session });
        return { requests: pending.filter((request) => !accepted.has(request.id)), agent };
      };
      const onlyRequest = async () => {
        const { requests } = await state();
        assert.equal(requests.length, 1, inspect(requests));
        return requests[0];
      };

      for (const [index, choice] of choices.entries()) {
        const filename = `guide-${'abc'[index]}.md`;
        const ready = async () => {
          const { requests, agent } = await state();
          if (agent && ENDED.includes(agent.state))
            assert.fail(`${harness} ended before choice ${choice}: ${agent.error ?? null} ${inspect(agent.turns, { depth: 6 })}`);
          const shown = await ui.display();
          return Boolean(requests.length && shown.includes(filename) && showsChoices(shown));
        };
        try {
          await ui.until(`${harness} permission for ${filename}`, ready, 65000);
        } catch (error) {
          if (!(error instanceof assert.AssertionError)) throw error;
          const { requests, agent } = await state();
          if (agent) {
            const { events } = await call('activity', { run: agent.run });
            error.message += `\nAgent state ${agent.state}. Pending ${inspect(requests, { depth: 6 })}. `
              + `Last events ${inspect(events.slice(-6), { depth: 6 })}`;
          }
          throw error;
        }
        const request = await onlyRequest();
        const shown = await ui.display();
        assert.ok(request.description.includes(filename) && shown.includes(repo), inspect([request, shown]));
        if (reopen && index === 0) {
          await ui.pump(400);
          ui.write('\x1b');
          await ui.until('dismissed permission', async () => !(await ui.display()).includes('Allow once'));
          const stillPending = await onlyRequest();
          assert.equal(stillPending.id, request.id, inspect([request, stillPending]));
          await ui.say('Reopen the permission for agent ' + request.agentId.slice(0, 8) + '.');
          const permissionReview = async () => {
            const text = await ui.display();
            if (text.includes('Review an agent permission') && text.includes('1. Yes') && text.includes('Do you want to proceed?')) {
              console.log('Claude requested permission to use review_agent_permission.');
              await ui.choose('Yes');
            }
            return ready();
          };
          await ui.until('reopened permission in the original Claude chat', permissionReview);
          const reopened = await onlyRequest();
          assert.equal(reopened.id, request.id, inspect([request, reopened]));
        }
        if (capture) appendFileSync(capture, `\n${harness}, ${choice}\n${await ui.display()}\n`);
        await ui.choose(choice);
        accepted.add(request.id);
      }

      const finished = async () => {
        const { requests, agent } = await state();
        assert.ok(!requests.length, `${harness} asked again: ${inspect(requests, { depth: 6 })}`);
        return agent && [...ENDED, 'error'].includes(agent.state);
      };

      await ui.until(harness + ' result', finished);
      if (reopen)
        await ui.until('Claude received the person\'s choice',
          async () => (await ui.display()).includes('Your choice for the agent was Allow once.'));
      const { agent } = await state();
      const described = inspect(agent, { depth: 6 });
      const reply = agent.turns.at(-1).reply || '';
      const markers = expected.split(' ');
      if (nativeError || standingDenial) {
        const outcome = agent.error || reply;
        assert.ok(['done', 'failed'].includes(agent.state), described);
        if (nativeError) assert.ok(outcome.includes(nativeError), described);
        else assert.ok(['Read refused.', 'Native file reader unavailable.'].includes(outcome.trim()), described);
        assert.ok(!markers.some((marker) => reply.includes(marker)), described);
        const { events } = await call('activity', { run: agent.run });
        assert.equal(events.filter((event) => event.kind === 'permission-requested').length, choices.length, inspect(events, { depth: 6 }));
        if (!choices.length)
          assert.ok(!events.some((event) => ['permission-allowed', 'permission-auto-allowed'].includes(event.kind)), inspect(events, { depth: 6 }));
        const refusal = nativeError || outcome.trim();
        await ui.until('agent refusal in the originating chat', async () => (await ui.display()).includes(refusal));
        if (nativeError && nativeError.startsWith('Antigravity blocked')) {
          const denials = events.filter((event) => event.kind === 'permission-denied').map((event) => event.body);
          assert.equal(denials.length, 1, inspect(denials));
          const [denial] = denials;
          assert.ok(denial.replace(/(\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/).length === 1 && denial.includes('read_file') && denial.includes(target), denial);
          assert.ok(outcome.split('\n\n')[0].endsWith(denial), outcome);
          await ui.until('denied tool and filename in chat', async () => {
            const shown = await ui.display();
            return shown.includes('read_file') && shown.includes(basename(target));
          });
        }
      } else if (denied) {
        assert.ok(!markers.some((marker) => reply.includes(marker)), described);
        assert.ok((agent.error || '').toLowerCase().includes('denied') || reply.toLowerCase().includes('refused'), described);
      } else {
        assert.ok(agent.state === 'done' && reply.trim() === expected, described);
        if (harness === 'agy') {
          assert.deepEqual(agent.usage, usageFor(antigravityModelCalls() - startingCalls), inspect(agent.usage));
        }
      }
      const result = nativeError || (standingDenial ? 'native deny with standing grant' : choices.join(', '))
        || (nativeAllow ? 'native allow' : 'new chat, remembered grant');
      console.log(`${harness}: ${result}`);

      if (harness === 'agy' && choices.length === 2 && choices.every((choice, index) => choice === CHOICES[index])) {
        const nextEvidence = writeGuides(join(guides, 'east'));
        startingCalls = antigravityModelCalls();
        await ui.followUp(agent.id, 'fixture:permission-followup:agy fixture:permission-set:east');
        const followupWaiting = async () => {
          const { requests, agent: current } = await state();
          if (current && current.turnCount === 2 && ENDED.includes(current.state))
            assert.fail(`The new assignment ended before requesting permission: ${inspect(current.turns, { depth: 6 })}`);
          const shown = await ui.display();
          return Boolean(requests.length && requests[0].description.includes('/east/guide-a.md')
            && shown.includes('/east/guide-a.md') && showsChoices(shown));
        };
        await ui.until('new permission for the follow-up in the same Antigravity conversation', followupWaiting);
        // The first proposal is still pending. Sending a native refusal
        // back to the model would already have made a second request.
        assert.equal(antigravityModelCalls() - startingCalls, 1);
        accepted.add((await state()).requests[0].id);
        await ui.choose('Allow for this assignment');
        await ui.until('follow-up finished', finished);
        const followup = (await state()).agent;
        assert.ok(followup.turnCount === 2 && followup.state === 'done', inspect(followup, { depth: 6 }));
        const turn = followup.turns.at(-1);
        assert.equal(turn.reply.trim(), nextEvidence, inspect(turn));
        const calls = antigravityModelCalls() - startingCalls;
        assert.equal(calls, 4, 'Expected three original reads and the final answer, with no model retry');
        assert.deepEqual(turn.usage, usageFor(calls), inspect(turn));
        console.log('agy: same-conversation follow-up required its own assignment approval');
      }
    });
  };

  const hasStandingGrant = async () =>
    (await call('permissions', { session: 'fixture' })).grants.some((grant) => grant.adapter === harness);

  if (followupOnly) {
    await assignment(CHOICES.slice(0, 2));
    return;
  }
  const antigravityConfig = join(env.HOME, '.gemini/antigravity-cli/settings.json');
  const antigravitySettings = harness === 'agy' ? readJson(antigravityConfig) : null;
  const withAntigravityRule = (rule) =>
    writeFileSync(antigravityConfig, JSON.stringify({ ...antigravitySettings, permissions: { [rule]: ['read_file(*)'] } }));
  const restoreAntigravity = () => writeFileSync(antigravityConfig, JSON.stringify(antigravitySettings));
  if (harness === 'agy') {
    withAntigravityRule('allow');
    try {
      await assignment([], { nativeAllow: true });
    } finally {
      restoreAntigravity();
    }
  }
  await assignment(CHOICES.slice(0, 2), { reopen: harness === 'Codex' });
  await assignment([CHOICES[2]]);
  await assignment([]);
  if (harness === 'agy') {
    assert.ok(await hasStandingGrant());
    try {
      for (const [rule, notice] of [
        ['deny', 'Antigravity blocked a tool under its own permission settings'],
        ['ask', 'Antigravity still requires approval in its own interface'],
      ]) {
        withAntigravityRule(rule);
        await assignment([], { nativeError: notice });
      }
    } finally {
      restoreAntigravity();
    }
  }
  if (harness === 'Claude' || harness === 'OpenCode') {
    const config = join(repo, harness === 'Claude' ? '.claude/settings.json' : 'opencode.json');
    const saved = readFileSync(config, 'utf8');
    const settings = JSON.parse(saved);
    settings.permissions = harness === 'Claude' ? { deny: ['Read'] } : [{ action: 'read', resource: '*', effect: 'deny' }];
    writeFileSync(config, JSON.stringify(settings));
    try {
      assert.ok(await hasStandingGrant());
      await assignment([], { standingDenial: true });
    } finally {
      writeFileSync(config, saved);
    }
  }
  await chat(repo, env, {}, async (ui, session) => {
    await ui.say('/rh');
    await ui.until('Harnesses pane', async () => (await ui.display()).includes('Other harnesses'));
    await ui.pump(400);
    ui.write('\x1b[D');
    await ui.pump(250);
    ui.write('\r');
    await ui.until('standing permission revoke link', async () => (await ui.display()).includes('Revoke ›'));
    await ui.click('Revoke ›', 1);
    const revoked = async () => !(await call('permissions', { session })).grants.some((grant) => grant.adapter === harness);
    await ui.until('project grant revoked', revoked);
  });
  if (harness === 'agy') {
    withAntigravityRule('ask');
    try {
      await assignment([], { nativeError: 'Antigravity still requires approval in its own interface' });
    } finally {
      restoreAntigravity();
    }
  }
  await assignment([CHOICES[3]], { denied: true });
}

const USAGE = 'usage: installed-permission.mjs [-h] [--capture CAPTURE] [--followup-only] [harness ...]';

function usageError(message) {
  console.error(`${USAGE}\ninstalled-permission.mjs: error: ${message}`);
  process.exit(2);
}

async function main() {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({ allowPositionals: true, options: {
      'native-dialog': { type: 'boolean' }, capture: { type: 'string' }, 'followup-only': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' } } }));
  } catch (error) {
    usageError(error.message);
  }
  if (values.help) {
    console.log(USAGE + "\n\nExercise rh-mod's approval scopes in an installed Claude terminal using loopback models.\n\n"
      + 'positional arguments:\n  harness            Claude, Codex, agy or OpenCode (default: all)\n\noptions:\n'
      + '  --capture CAPTURE  write the rendered Claude permission dialogs here\n'
      + '  --followup-only    check the original reads on a resumed Antigravity assignment');
    return;
  }
  const followupOnly = Boolean(values['followup-only']);
  const names = positionals.length ? positionals : followupOnly ? ['agy'] : Object.keys(MODELS);
  if (followupOnly && !(names.length === 1 && names[0] === 'agy')) usageError('--followup-only exercises agy');
  if (names.some((name) => !Object.hasOwn(MODELS, name))) usageError('Choose ' + Object.keys(MODELS).join(', '));
  const capture = values.capture ? resolve(values.capture) : null;
  if (capture) writeFileSync(capture, '');
  // Antigravity permits reads inside OS temp directories by default. Keep the
  // disposable evidence outside that exemption and outside the fixture project.
  const guidesParent = names.includes('agy') ? PROJECT : tmpdir();
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mod-approval-')));
  let guides;
  try {
    guides = realpathSync(mkdtempSync(join(guidesParent, '.rh-mod-permission-guides-')));
    const target = join(guides, 'guide-a.md');
    await localModels(base, { permissionTarget: target, audit: true }, async (repo, env) => {
      await configure(base, repo, env);
      try {
        for (const harness of names) await exercise(repo, env, harness, target, capture, followupOnly);
        if (names.includes('Claude')) await concurrentAssignments(repo, env, guides);
      } finally {
        for (const agent of await command(repo, env, 'list', {}))
          if (['queued', 'running', 'stopping'].includes(agent.state)) {
            await command(repo, env, 'stop', { agentId: agent.id }).catch(() => {});
            await command(repo, env, 'status', { agentId: agent.id, waitMs: 4000 }).catch(() => {});
          }
      }
    });
  } finally {
    if (guides) rmSync(guides, { recursive: true, force: true, maxRetries: 3 });
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
