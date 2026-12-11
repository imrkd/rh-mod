import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { runClaude } from '../plugins/rh/gateway/claude-agent.mjs';
import { runAntigravity } from '../plugins/rh/gateway/antigravity-agent.mjs';
import { runHarness } from '../plugins/rh/gateway/harnesses.mjs';
import { withCodexAppServer } from '../plugins/rh/gateway/codex-app-server.mjs';
import { steerOpenCode } from '../plugins/rh/gateway/opencode-steering.mjs';
import { listModels } from '../plugins/rh/gateway/model-list.mjs';
import { UnknownOutcome } from '../plugins/rh/gateway/turn-lifecycle.mjs';
import { agyModelRequest, modelIdentity } from '../plugins/rh/models.js';
import { CodexTurnUsage } from '../plugins/rh/gateway/wire.mjs';

async function isolatedEnv(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rh-mod-runners-')));
  const root = join(dir, 'project');
  const bin = join(dir, 'bin');
  const claudeDir = join(dir, 'claude');
  await Promise.all([mkdir(root), mkdir(bin), mkdir(claudeDir)]);
  const saved = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    RH_MOD_HOME: process.env.RH_MOD_HOME,
  };
  process.env.PATH = bin + ':' + dirname(process.execPath) + ':/usr/bin:/bin';
  process.env.HOME = dir;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.RH_MOD_HOME = join(dir, 'rh-mod');
  const pids = [];
  t.after(async () => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    for (const file of pids) {
      const pid = Number((await readFile(file, 'utf8').catch(() => '')).trim());
      if (pid > 1) try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    await rm(dir, { recursive: true, force: true });
  });
  const writeBin = async (name, body) => {
    const file = join(bin, name);
    await writeFile(file, '#!' + process.execPath + '\n' + body);
    await chmod(file, 0o700);
    return file;
  };
  const trackPid = (file) => { pids.push(file); return file; };
  return { dir, root, bin, claudeDir, writeBin, trackPid };
}

function stubEvents() {
  const log = [];
  return {
    log,
    activity: (text) => log.push(['activity', text]),
    thread: (id, model, provider) => log.push(['thread', id, model, provider]),
    accepted: () => log.push(['accepted']),
    dispatching: () => log.push(['dispatching']),
    harnessEvent: () => log.push(['harnessEvent']),
    harnessEnded: () => log.push(['harnessEnded']),
    usage: (u) => log.push(['usage', u]),
    record: (kind, key, body) => log.push(['record', kind, key, body]),
  };
}

test('T1-1: runClaude returns promptly when a grandchild keeps stdout/stderr open after result', async (t) => {
  const { dir, root, claudeDir, writeBin, trackPid } = await isolatedEnv(t);
  const pidFile = trackPid(join(dir, 'grandchild.pid'));
  await writeBin('claude', `
    import { createInterface } from 'node:readline';
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const sidIndex = process.argv.indexOf('--session-id');
    const sid = sidIndex >= 0 ? process.argv[sidIndex + 1] : 'test-sid';
    if (process.argv.includes('--no-session-persistence')) {
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.request?.subtype === 'initialize') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: [] }] } },
          }));
          process.exit(0);
        }
        if (msg.request?.subtype === 'get_settings') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { sources: [], effective: { permissions: {} } } },
          }));
          process.exit(0);
        }
      }
    }
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.type === 'user') {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' }));
        console.log(JSON.stringify({ type: 'assistant', session_id: sid, message: { id: 'm1', content: [{ type: 'text', text: 'Claude answer' }] } }));
        const keeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 1, 2], detached: true });
        writeFileSync(${JSON.stringify(pidFile)}, String(keeper.pid));
        keeper.unref();
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'Claude answer', usage: { input_tokens: 10, output_tokens: 5 } }));
        process.exit(0);
      }
    }
  `);
  const events = stubEvents();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(Error('timed out waiting for Claude')), 2500);
  t.after(() => clearTimeout(timer));
  const out = await runClaude({ model: 'sonnet', effort: '' }, { root, message: 'hi' }, events, ctl.signal, claudeDir);
  assert.equal(out.reply, 'Claude answer');
  assert.ok(events.log.some(([kind]) => kind === 'harnessEnded'));
});

test('T1-1: runClaude stops a lingering CLI after result and keeps the reply', async (t) => {
  const { root, claudeDir, writeBin } = await isolatedEnv(t);
  await writeBin('claude', `
    import { createInterface } from 'node:readline';
    const sidIndex = process.argv.indexOf('--session-id');
    const sid = sidIndex >= 0 ? process.argv[sidIndex + 1] : 'test-sid';
    if (process.argv.includes('--no-session-persistence')) {
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.request?.subtype === 'initialize') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: [] }] } },
          }));
          process.exit(0);
        }
        if (msg.request?.subtype === 'get_settings') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { sources: [], effective: { permissions: {} } } },
          }));
          process.exit(0);
        }
      }
    }
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.type === 'user') {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' }));
        console.log(JSON.stringify({ type: 'assistant', session_id: sid, message: { id: 'm1', content: [{ type: 'text', text: 'Lingering answer' }] } }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'Lingering answer', usage: { input_tokens: 10, output_tokens: 5 } }));
        setInterval(() => {}, 1000);
        break;
      }
    }
  `);
  const events = stubEvents();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(Error('timed out waiting for lingering Claude')), 3500);
  t.after(() => clearTimeout(timer));
  const out = await runClaude({ model: 'sonnet', effort: '' }, { root, message: 'hi' }, events, ctl.signal, claudeDir);
  assert.equal(out.reply, 'Lingering answer');
  assert.ok(events.log.some(([kind]) => kind === 'harnessEnded'));
});

test('T1-1: runAntigravity returns promptly when a grandchild keeps stdout/stderr open after result', async (t) => {
  const { dir, root, writeBin, trackPid } = await isolatedEnv(t);
  const pidFile = trackPid(join(dir, 'agy-grandchild.pid'));
  await writeBin('agy', `
    import { createInterface } from 'node:readline';
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    for await (const line of createInterface({ input: process.stdin })) {
      JSON.parse(line);
      console.log(JSON.stringify({ event: 'init', init: { cwd: process.cwd(), model: 'test', permission_mode: 'default' } }));
      console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-1', step_type: 'agent_response', step_index: 0, state: 'DONE', text_delta: 'Agy answer', usage: { input_tokens: 4, output_tokens: 2 } } }));
      const keeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 1, 2], detached: true });
      writeFileSync(${JSON.stringify(pidFile)}, String(keeper.pid));
      keeper.unref();
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'Agy answer', usage: { input_tokens: 4, output_tokens: 2 } } }));
      process.exit(0);
    }
  `);
  const events = stubEvents();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(Error('timed out waiting for Agy')), 2500);
  t.after(() => clearTimeout(timer));
  const out = await runAntigravity({ model: 'test', effort: '' }, { root, projectRoot: root, message: 'hi' }, events, ctl.signal);
  assert.equal(out.reply, 'Agy answer');
  assert.ok(events.log.some(([kind]) => kind === 'harnessEnded'));
});

test('T1-1: runAntigravity stops a lingering CLI after result and keeps the reply', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('agy', `
    import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      JSON.parse(line);
      console.log(JSON.stringify({ event: 'init', init: { cwd: process.cwd(), model: 'test', permission_mode: 'default' } }));
      console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-2', step_type: 'agent_response', step_index: 0, state: 'DONE', text_delta: 'Agy lingering', usage: { input_tokens: 4, output_tokens: 2 } } }));
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-2', status: 'SUCCESS', response: 'Agy lingering', usage: { input_tokens: 4, output_tokens: 2 } } }));
      setInterval(() => {}, 1000);
      break;
    }
  `);
  const events = stubEvents();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(Error('timed out waiting for lingering Agy')), 3500);
  t.after(() => clearTimeout(timer));
  const out = await runAntigravity({ model: 'test', effort: '' }, { root, projectRoot: root, message: 'hi' }, events, ctl.signal);
  assert.equal(out.reply, 'Agy lingering');
  assert.ok(events.log.some(([kind]) => kind === 'harnessEnded'));
});

test('T1-10: Codex non-zero exit keeps exit code and stderr instead of generic stdout close', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('codex', `
    process.stderr.write('Not signed in. Run codex login.\\n');
    process.exit(1);
  `);
  const events = stubEvents();
  await assert.rejects(
    runHarness({ adapter: 'Codex', model: 'test' }, { root, projectRoot: root, message: 'hi' }, events, new AbortController().signal),
    (err) => {
      assert.match(err.message, /codex exited \(1\)/);
      assert.match(err.message, /Not signed in\. Run codex login\./);
      return true;
    },
  );
});

test('T1-10: ACP non-zero exit mid-turn includes exit code and stderr in UnknownOutcome', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('opencode', `
    import { createInterface } from 'node:readline';
    const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's1' } });
      else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial' } } } });
        process.stderr.write('Fatal backend crash\\n');
        process.exit(2);
      }
    }
  `);
  const events = stubEvents();
  await assert.rejects(
    runHarness({ adapter: 'OpenCode', model: '' }, { root, projectRoot: root, message: 'hi' }, events, new AbortController().signal),
    (err) => {
      assert.ok(err instanceof UnknownOutcome, err.message);
      assert.match(err.message, /exited \(2\)/);
      assert.match(err.message, /Fatal backend crash/);
      return true;
    },
  );
});

test('T1-11: Claude exit after promptSent but before init stays UnknownOutcome and includes exit code and stderr', async (t) => {
  const { root, claudeDir, writeBin } = await isolatedEnv(t);
  await writeBin('claude', `
    import { createInterface } from 'node:readline';
    if (process.argv.includes('--no-session-persistence')) {
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.request?.subtype === 'initialize') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: [] }] } },
          }));
          process.exit(0);
        }
        if (msg.request?.subtype === 'get_settings') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { sources: [], effective: { permissions: {} } } },
          }));
          process.exit(0);
        }
      }
    }
    process.stderr.write('Session expired. Run claude auth login.\\n');
    process.exit(1);
  `);
  const events = stubEvents();
  await assert.rejects(
    runClaude({ model: 'sonnet', effort: '' }, { root, message: 'hi' }, events, new AbortController().signal, claudeDir),
    (err) => {
      assert.ok(err instanceof UnknownOutcome, 'should be UnknownOutcome once promptSent: ' + err.message);
      assert.match(err.message, /exit 1/);
      assert.match(err.message, /Session expired\. Run claude auth login\./);
      return true;
    },
  );
});

test('T1-11: early Claude exit during get_settings before promptSent throws Error with stderr', async (t) => {
  const { dir, root, claudeDir, writeBin } = await isolatedEnv(t);
  const otherProfile = join(dir, 'claude-work');
  await mkdir(otherProfile);
  await writeFile(join(claudeDir, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'auto' } }));
  await writeBin('claude', `
    import { createInterface } from 'node:readline';
    if (process.argv.includes('--no-session-persistence')) {
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.request?.subtype === 'initialize') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: [] }] } },
          }));
          process.exit(0);
        }
        if (msg.request?.subtype === 'get_settings') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { sources: [], effective: { permissions: {} } } },
          }));
          process.exit(0);
        }
      }
    }
    process.stderr.write('Profile login invalid\\n');
    process.exit(2);
  `);
  const events = stubEvents();
  await assert.rejects(
    runClaude({ model: 'sonnet', effort: '' }, { root, message: 'hi' }, events, new AbortController().signal, otherProfile),
    (err) => {
      assert.equal(err instanceof UnknownOutcome, false, 'should not be UnknownOutcome: ' + err.message);
      assert.match(err.message, /exit 2/);
      assert.match(err.message, /Profile login invalid/);
      return true;
    },
  );
});

test('T1-11: Claude exit after init without result stays UnknownOutcome and includes stderr', async (t) => {
  const { root, claudeDir, writeBin } = await isolatedEnv(t);
  await writeBin('claude', `
    import { createInterface } from 'node:readline';
    const sidIndex = process.argv.indexOf('--session-id');
    const sid = sidIndex >= 0 ? process.argv[sidIndex + 1] : 'test-sid';
    if (process.argv.includes('--no-session-persistence')) {
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.request?.subtype === 'initialize') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: [] }] } },
          }));
          process.exit(0);
        }
        if (msg.request?.subtype === 'get_settings') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { sources: [], effective: { permissions: {} } } },
          }));
          process.exit(0);
        }
      }
    }
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.type === 'user') {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' }));
        process.stderr.write('Unexpected mid-turn crash\\n');
        process.exit(1);
      }
    }
  `);
  const events = stubEvents();
  await assert.rejects(
    runClaude({ model: 'sonnet', effort: '' }, { root, message: 'hi' }, events, new AbortController().signal, claudeDir),
    (err) => {
      assert.ok(err instanceof UnknownOutcome, 'should be UnknownOutcome');
      assert.match(err.message, /exit 1/);
      assert.match(err.message, /Unexpected mid-turn crash/);
      return true;
    },
  );
});

test('T1-13: steerOpenCode retries briefly when history is empty or still at prior turn idle while open', async (t) => {
  for (const [label, initial] of [
    ['initial dispatch with empty history', []],
    ['follow-up still showing prior turn idle', [{ id: 'idle-1', type: 'idle' }, { id: 'u1', type: 'user', text: 'first' }]],
  ]) {
    const { dir, root, writeBin } = await isolatedEnv(t);
    const stateFile = join(dir, 'opencode-state.json');
    await writeFile(stateFile, JSON.stringify({ polls: 0, injected: false }));
    await writeBin('opencode', `
      import { readFileSync, writeFileSync } from 'node:fs';
      const path = process.argv[5] || '';
      const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
      if (path.includes('/inbox')) {
        console.log(JSON.stringify({ data: [] }));
        process.exit(0);
      }
      if (path.includes('/message?')) {
        state.polls++;
        writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state));
        if (state.polls < 2) {
          console.log(JSON.stringify({ data: ${JSON.stringify(initial)} }));
        } else if (!state.injected) {
          console.log(JSON.stringify({ data: [{ id: 'u2', type: 'user', text: 'prompt' }, ...${JSON.stringify(initial)}] }));
        } else {
          console.log(JSON.stringify({ data: [{ id: 's1', type: 'user', text: 'focus on tests' }, { id: 'u2', type: 'user', text: 'prompt' }, ...${JSON.stringify(initial)}] }));
        }
        process.exit(0);
      }
      process.exit(1);
    `);
    let steerCalls = 0;
    const conn = {
      async request(method, params) {
        assert.equal(method, '_session/steering');
        steerCalls++;
        const state = JSON.parse(await readFile(stateFile, 'utf8'));
        state.injected = true;
        await writeFile(stateFile, JSON.stringify(state));
        return { outcome: 'injected', params };
      },
    };
    const outcome = await steerOpenCode(conn, root, 'sess-1', 'focus on tests', () => true);
    assert.equal(outcome, 'accepted', label);
    assert.equal(steerCalls, 1, label);
  }
});

test('T1-13: steerOpenCode returns inactive promptly if turn closes while waiting for prompt history', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('opencode', `
    console.log(JSON.stringify({ data: [{ id: 'idle-1', type: 'idle' }] }));
  `);
  let open = true;
  setTimeout(() => { open = false; }, 120);
  const conn = {
    async request() { assert.fail('should not call _session/steering after turn closes'); },
  };
  const outcome = await steerOpenCode(conn, root, 'sess-1', 'too late', () => open);
  assert.equal(outcome, 'inactive');
});

test('T2-12: Codex permission receives an abort signal that fires on mid-turn abandonment and turn end', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('codex', `
    import { createInterface } from 'node:readline';
    const send = (m) => console.log(JSON.stringify(m));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'config/read') send({ id: msg.id, result: { config: {} } });
      else if (msg.method === 'model/list') send({ id: msg.id, result: { data: [{ id: 'test', displayName: 'Test', supportedReasoningEfforts: [] }] } });
      else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'th-1' }, model: 'test', modelProvider: 'openai' } });
      else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 't-1' } } });
        send({ method: 'turn/started', params: { threadId: 'th-1', turnId: 't-1' } });
        send({ method: 'item/started', params: { threadId: 'th-1', turnId: 't-1', item: { id: 'cmd-1', type: 'commandExecution', command: 'ls' } } });
        send({ id: 'perm-1', method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1', turnId: 't-1', itemId: 'cmd-1', command: 'ls' } });
        setTimeout(() => {
          // Codex abandons the approval and completes the item + turn without our reply.
          send({ method: 'item/completed', params: { threadId: 'th-1', turnId: 't-1', item: { id: 'cmd-1', type: 'commandExecution', status: 'declined' } } });
          send({ method: 'item/completed', params: { threadId: 'th-1', turnId: 't-1', item: { id: 'msg-1', type: 'agentMessage', phase: 'final_answer', text: 'Continued after timeout' } } });
          send({ method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 't-1', status: 'completed' } } });
        }, 60);
      }
    }
  `);
  let receivedSignal, abortedBeforeEnd = false;
  const events = {
    ...stubEvents(),
    permission: (_spec, sig) => new Promise((_resolve, reject) => {
      receivedSignal = sig;
      if (!sig) return;
      sig.addEventListener('abort', () => {
        abortedBeforeEnd = !events.log.some(([kind]) => kind === 'harnessEnded');
        events.log.push(['permissionAborted']);
        reject(Error('Permission withdrawn'));
      }, { once: true });
    }),
  };
  const out = await runHarness({ adapter: 'Codex', model: 'test' }, { root, projectRoot: root, message: 'hi' }, events, new AbortController().signal);
  assert.equal(out.reply, 'Continued after timeout');
  assert.ok(receivedSignal instanceof AbortSignal, 'expected AbortSignal passed to events.permission');
  assert.equal(abortedBeforeEnd, true, 'expected permission signal to abort mid-turn before harnessEnded');
});

test('T2-12: ACP permission receives an abort signal that fires when the tool is cancelled mid-turn', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('opencode', `
    import { createInterface } from 'node:readline';
    const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's1' } });
      else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Run', kind: 'execute', status: 'pending' } } });
        send({ id: 'p-1', method: 'session/request_permission', params: {
          sessionId: 's1',
          toolCall: { toolCallId: 'tc-1', title: 'Run', kind: 'execute' },
          options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }],
        } });
        setTimeout(() => {
          send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'cancelled' } } });
          send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done after cancel' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }, 60);
      }
    }
  `);
  let receivedSignal, abortedBeforeEnd = false;
  const events = {
    ...stubEvents(),
    permission: (_spec, sig) => new Promise((_resolve, reject) => {
      receivedSignal = sig;
      if (!sig) return;
      sig.addEventListener('abort', () => {
        abortedBeforeEnd = !events.log.some(([kind]) => kind === 'harnessEnded');
        events.log.push(['permissionAborted']);
        reject(Error('Permission withdrawn'));
      }, { once: true });
    }),
  };
  const out = await runHarness({ adapter: 'OpenCode', model: '' }, { root, projectRoot: root, message: 'hi' }, events, new AbortController().signal);
  assert.equal(out.reply, 'Done after cancel');
  assert.ok(receivedSignal instanceof AbortSignal, 'expected AbortSignal passed to events.permission');
  assert.equal(abortedBeforeEnd, true, 'expected permission signal to abort mid-turn before harnessEnded');
});

test('T2-14: runAntigravity skips non-JSON stdout banner lines instead of crashing', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('agy', `
    import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      JSON.parse(line);
      console.log('Antigravity CLI v1.2 notice: checking updates...');
      console.log(JSON.stringify({ event: 'init', init: { cwd: process.cwd(), model: 'test', permission_mode: 'default' } }));
      console.log('non-json progress line');
      console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-banner', step_type: 'agent_response', step_index: 0, state: 'DONE', text_delta: 'Banner survived', usage: { input_tokens: 3, output_tokens: 2 } } }));
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-banner', status: 'SUCCESS', response: 'Banner survived', usage: { input_tokens: 3, output_tokens: 2 } } }));
      process.exit(0);
    }
  `);
  const events = stubEvents();
  const out = await runAntigravity({ model: 'test', effort: '' }, { root, projectRoot: root, message: 'hi' }, events, new AbortController().signal);
  assert.equal(out.reply, 'Banner survived');
});

test('T2-16: runAntigravity does not wipe recorded usage with null when a later step omits usage', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('agy', `
    import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      JSON.parse(line);
      console.log(JSON.stringify({ event: 'init', init: { cwd: process.cwd(), model: 'test', permission_mode: 'default' } }));
      console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-resumed', step_type: 'agent_response', step_index: 0, state: 'DONE', text_delta: 'part 1 ', usage: { input_tokens: 40, cache_read_tokens: 5, output_tokens: 10 } } }));
      console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-resumed', step_type: 'agent_response', step_index: 1, state: 'DONE', text_delta: 'part 2' } }));
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-resumed', status: 'SUCCESS', response: 'part 1 part 2' } }));
      process.exit(0);
    }
  `);
  const events = stubEvents();
  const out = await runAntigravity({ model: 'test', effort: '' }, { root, projectRoot: root, thread: 'conv-resumed', message: 'continue' }, events, new AbortController().signal);
  assert.equal(out.reply, 'part 1 part 2');
  const usageCalls = events.log.filter(([kind]) => kind === 'usage').map(([, u]) => u);
  assert.deepEqual(usageCalls, [{ input: 40, cached: 5, output: 10 }]);
});

test('T2-16: resumed Codex turn without a token baseline returns usage null instead of all-null fields', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('codex', `
    import { createInterface } from 'node:readline';
    const send = (m) => console.log(JSON.stringify(m));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'config/read') send({ id: msg.id, result: { config: {} } });
      else if (msg.method === 'thread/resume') send({ id: msg.id, result: { thread: { id: 'th-old' }, model: 'test', modelProvider: 'openai' } });
      else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 't-2' } } });
        send({ method: 'turn/started', params: { threadId: 'th-old', turnId: 't-2' } });
        send({ method: 'item/completed', params: { threadId: 'th-old', turnId: 't-2', item: { id: 'm2', type: 'agentMessage', phase: 'final_answer', text: 'Resumed ok' } } });
        send({ method: 'turn/completed', params: { threadId: 'th-old', turn: { id: 't-2', status: 'completed' } } });
      }
    }
  `);
  const events = stubEvents();
  const out = await runHarness({ adapter: 'Codex', model: 'test' }, { root, projectRoot: root, thread: 'th-old', message: 'next' }, events, new AbortController().signal);
  assert.equal(out.reply, 'Resumed ok');
  assert.equal(out.usage, null);
});

test('T2-17: ACP tool_call_update finishes steps for cancelled and rejected statuses', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('opencode', `
    import { createInterface } from 'node:readline';
    const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's-cancel' } });
      else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 's-cancel', update: { sessionUpdate: 'tool_call', toolCallId: 't-cancelled', title: 'Run A', kind: 'execute', status: 'in_progress' } } });
        send({ method: 'session/update', params: { sessionId: 's-cancel', update: { sessionUpdate: 'tool_call_update', toolCallId: 't-cancelled', status: 'cancelled' } } });
        send({ method: 'session/update', params: { sessionId: 's-cancel', update: { sessionUpdate: 'tool_call', toolCallId: 't-rejected', title: 'Run B', kind: 'execute', status: 'in_progress' } } });
        send({ method: 'session/update', params: { sessionId: 's-cancel', update: { sessionUpdate: 'tool_call_update', toolCallId: 't-rejected', status: 'rejected' } } });
        send({ method: 'session/update', params: { sessionId: 's-cancel', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All handled' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    }
  `);
  const finished = [];
  const events = {
    ...stubEvents(),
    steps: {
      started() {},
      finished: (id, res) => finished.push([id, res]),
    },
  };
  const out = await runHarness({ adapter: 'OpenCode', model: '' }, { root, projectRoot: root, message: 'hi' }, events, new AbortController().signal);
  assert.equal(out.reply, 'All handled');
  assert.deepEqual(finished, [
    ['t-cancelled', { failed: true }],
    ['t-rejected', { failed: true }],
  ]);
});

test('T2-17: agyModelRequest and modelIdentity recognize none, minimal, and ultra effort levels', () => {
  for (const effort of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
    assert.deepEqual(agyModelRequest('gemini-4-neon-' + effort), { model: 'gemini-4-neon', effort });
    assert.deepEqual(agyModelRequest('Gemini 4 Neon (' + effort + ')'), { model: 'gemini-4-neon', effort });
    assert.deepEqual(modelIdentity('gemini-4-neon-' + effort), { model: 'gemini-4-neon', author: 'google', effort });
  }
  assert.deepEqual(agyModelRequest('gemini-4-ultra'), { model: 'gemini-4-ultra', effort: '' });
  assert.deepEqual(modelIdentity('gemini-4-ultra'), { model: 'gemini-4-ultra', author: 'google' });
});

test('T2-17: Claude can_use_tool allow sends updatedInput {} when q.input is missing', async (t) => {
  const { dir, root, claudeDir, writeBin } = await isolatedEnv(t);
  const replyFile = join(dir, 'claude-perm-reply.json');
  await writeBin('claude', `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const sidIndex = process.argv.indexOf('--session-id');
    const sid = sidIndex >= 0 ? process.argv[sidIndex + 1] : 'test-sid';
    if (process.argv.includes('--no-session-persistence')) {
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.request?.subtype === 'initialize') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: [] }] } },
          }));
          process.exit(0);
        }
        if (msg.request?.subtype === 'get_settings') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { sources: [], effective: { permissions: {} } } },
          }));
          process.exit(0);
        }
      }
    }
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.type === 'user') {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' }));
        console.log(JSON.stringify({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'StatusTool' } }));
      } else if (msg.type === 'control_response' && msg.response?.request_id === 'req-1') {
        writeFileSync(${JSON.stringify(replyFile)}, JSON.stringify(msg.response.response));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'Allowed ok' }));
        process.exit(0);
      }
    }
  `);
  const events = { ...stubEvents(), permission: async () => true };
  const out = await runClaude({ model: 'sonnet', effort: '' }, { root, message: 'hi' }, events, new AbortController().signal, claudeDir);
  assert.equal(out.reply, 'Allowed ok');
  const sent = JSON.parse(await readFile(replyFile, 'utf8'));
  assert.deepEqual(sent, { behavior: 'allow', updatedInput: {} });
});

test('T2-17: openCodePicker kills parallel opencode api child when opencode models fails early', async (t) => {
  const { dir, writeBin, trackPid } = await isolatedEnv(t);
  const pidFile = trackPid(join(dir, 'opencode-api.pid'));
  await writeBin('opencode', `
    import { writeFileSync } from 'node:fs';
    if (process.argv[2] === 'api') {
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      // Ignore SIGTERM to verify SIGKILL cleans it up promptly on abort.
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    } else if (process.argv[2] === 'models') {
      // Give the parallel api process a moment to start and record its pid.
      setTimeout(() => {
        process.stderr.write('models failed\\n');
        process.exit(1);
      }, 80);
    }
  `);
  const accounts = { view: () => ({ profiles: [] }), lookup: () => null };
  const res = await listModels({ harness: 'OpenCode' }, accounts);
  assert.equal(res.sources.OpenCode, 'unavailable');
  const apiPid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim());
  assert.ok(apiPid > 1, 'expected opencode api child to have started');
  let alive = true;
  for (let i = 0; i < 10 && alive; i++) {
    try { process.kill(apiPid, 0); await new Promise((r) => setTimeout(r, 20)); }
    catch { alive = false; }
  }
  assert.equal(alive, false, 'opencode api child was leaked after opencode models failed');
});

test('resumed Codex thread with huge history still resumes via excludeTurns: true', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('codex', `
    import { createInterface } from 'node:readline';
    const send = (m) => console.log(JSON.stringify(m));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'config/read') send({ id: msg.id, result: { config: {} } });
      else if (msg.method === 'thread/resume') {
        if (msg.params?.excludeTurns === true) {
          send({ id: msg.id, result: { thread: { id: 'th-huge', turns: [] }, model: 'test', modelProvider: 'openai' } });
        } else {
          // Mirror real Codex wire order: thread.turns (> 8 MiB) precedes top-level model/modelProvider.
          const turns = [{ id: 't-1', items: [{ id: 'm-1', type: 'agentMessage', text: 'x'.repeat(9 * 1024 * 1024) }] }];
          send({ id: msg.id, result: { thread: { id: 'th-huge', turns }, model: 'test', modelProvider: 'openai' } });
        }
      } else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 't-21' } } });
        send({ method: 'turn/started', params: { threadId: 'th-huge', turnId: 't-21' } });
        send({ method: 'item/completed', params: { threadId: 'th-huge', turnId: 't-21', item: { id: 'm21', type: 'agentMessage', phase: 'final_answer', text: 'Huge thread resumed' } } });
        send({ method: 'turn/completed', params: { threadId: 'th-huge', turn: { id: 't-21', status: 'completed' } } });
      }
    }
  `);
  const events = stubEvents();
  const out = await runHarness({ adapter: 'Codex', model: 'test' }, { root, projectRoot: root, thread: 'th-huge', message: 'follow up' }, events, new AbortController().signal);
  assert.equal(out.reply, 'Huge thread resumed');
});

test('resumed Codex turn recovers baseline from first in-turn total minus last and reports actual delta', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('codex', `
    import { createInterface } from 'node:readline';
    const send = (m) => console.log(JSON.stringify(m));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'config/read') send({ id: msg.id, result: { config: {} } });
      else if (msg.method === 'thread/resume') {
        send({ id: msg.id, result: { thread: { id: 'th-old', turns: [] }, model: 'test', modelProvider: 'openai' } });
      } else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 't-2' } } });
        send({ method: 'turn/started', params: { threadId: 'th-old', turnId: 't-2' } });
        // Prior cumulative total: input 1000 (cached 200), output 300.
        // Call 1: input 1500 (cached 800), output 120 -> total 2500/1000/420.
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'th-old',
            turnId: 't-2',
            tokenUsage: {
              total: { totalTokens: 2920, inputTokens: 2500, cachedInputTokens: 1000, outputTokens: 420 },
              last: { totalTokens: 1620, inputTokens: 1500, cachedInputTokens: 800, outputTokens: 120 },
              modelContextWindow: 475000,
            },
          },
        });
        // Call 2: input 2100 (cached 1400), output 250 -> total 4600/2400/670.
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: 'th-old',
            turnId: 't-2',
            tokenUsage: {
              total: { totalTokens: 5270, inputTokens: 4600, cachedInputTokens: 2400, outputTokens: 670 },
              last: { totalTokens: 2350, inputTokens: 2100, cachedInputTokens: 1400, outputTokens: 250 },
              modelContextWindow: 475000,
            },
          },
        });
        send({ method: 'item/completed', params: { threadId: 'th-old', turnId: 't-2', item: { id: 'm2', type: 'agentMessage', phase: 'final_answer', text: 'Delta ok' } } });
        send({ method: 'turn/completed', params: { threadId: 'th-old', turn: { id: 't-2', status: 'completed' } } });
      }
    }
  `);
  const events = stubEvents();
  const out = await runHarness({ adapter: 'Codex', model: 'test' }, { root, projectRoot: root, thread: 'th-old', message: 'next' }, events, new AbortController().signal);
  assert.equal(out.reply, 'Delta ok');
  assert.deepEqual(out.usage, { input: 1400, cached: 2200, output: 370 });
  const liveUsage = events.log.filter(([kind]) => kind === 'usage').map(([, u]) => u);
  assert.deepEqual(liveUsage, [
    { input: 700, cached: 800, output: 120 },
    { input: 1400, cached: 2200, output: 370 },
  ]);
});

test('CodexTurnUsage baseline recovery handles late prior-turn replay and missing or invalid last', () => {
  // 1. Late replay from a prior turn arriving after turnStarted sets baseline without subtracting last.
  const late = new CodexTurnUsage(false, () => 100);
  late.turnStarted('t-2');
  late.total({
    turnId: 't-1',
    tokenUsage: {
      total: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300 },
      last: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300 },
    },
  });
  late.total({
    turnId: 't-2',
    tokenUsage: {
      total: { inputTokens: 2500, cachedInputTokens: 1000, outputTokens: 420 },
      last: { inputTokens: 1500, cachedInputTokens: 800, outputTokens: 120 },
    },
  });
  assert.deepEqual(late.turnCompleted('t-2'), {
    turn_id: 't-2', elapsed_ms: 0, input_tokens: 700, cached_input_tokens: 800, output_tokens: 120,
  });

  // 2. If the first in-turn notification omits last, a later notification must not recover a wrong baseline.
  const missingFirstLast = new CodexTurnUsage(false, () => 100);
  missingFirstLast.turnStarted('t-2');
  missingFirstLast.total({
    turnId: 't-2',
    tokenUsage: { total: { inputTokens: 2500, cachedInputTokens: 1000, outputTokens: 420 } },
  });
  missingFirstLast.total({
    turnId: 't-2',
    tokenUsage: {
      total: { inputTokens: 4600, cachedInputTokens: 2400, outputTokens: 670 },
      last: { inputTokens: 2100, cachedInputTokens: 1400, outputTokens: 250 },
    },
  });
  assert.deepEqual(missingFirstLast.turnCompleted('t-2'), { turn_id: 't-2', elapsed_ms: 0 });

  // 3. Invalid last (exceeding total) refuses to fabricate a baseline.
  const invalidLast = new CodexTurnUsage(false, () => 100);
  invalidLast.turnStarted('t-2');
  invalidLast.total({
    turnId: 't-2',
    tokenUsage: {
      total: { inputTokens: 1000, cachedInputTokens: 200, outputTokens: 300 },
      last: { inputTokens: 2000, cachedInputTokens: 500, outputTokens: 400 },
    },
  });
  assert.deepEqual(invalidLast.turnCompleted('t-2'), { turn_id: 't-2', elapsed_ms: 0 });
});

test('runClaude disables background tasks, cron and Monitor on headless turns', async (t) => {
  const { dir, root, claudeDir, writeBin } = await isolatedEnv(t);
  const seenFile = join(dir, 'claude-launch.json');
  await writeBin('claude', `
    import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const sidIndex = process.argv.indexOf('--session-id');
    const sid = sidIndex >= 0 ? process.argv[sidIndex + 1] : 'test-sid';
    if (process.argv.includes('--no-session-persistence')) {
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.request?.subtype === 'initialize') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: [] }] } },
          }));
          process.exit(0);
        }
        if (msg.request?.subtype === 'get_settings') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { sources: [], effective: { permissions: {} } } },
          }));
          process.exit(0);
        }
      }
    }
    const disallowedIdx = process.argv.indexOf('--disallowedTools');
    writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({
      disableBg: process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS,
      disableCron: process.env.CLAUDE_CODE_DISABLE_CRON,
      disallowedTools: disallowedIdx >= 0 ? process.argv[disallowedIdx + 1] : null,
    }));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.type === 'user') {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: sid, user_message_uuid: msg.uuid, result: 'Done' }));
        process.exit(0);
      }
    }
  `);
  const events = stubEvents();
  const out = await runClaude({ model: 'sonnet', effort: '' }, { root, message: 'review' }, events, new AbortController().signal, claudeDir);
  assert.equal(out.reply, 'Done');
  const seen = JSON.parse(await readFile(seenFile, 'utf8'));
  assert.equal(seen.disableBg, '1');
  assert.equal(seen.disableCron, '1');
  const disallowed = seen.disallowedTools?.split(',') || [];
  for (const tool of ['mcp__rh__*', 'Monitor', 'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage'])
    assert.ok(disallowed.includes(tool), 'expected ' + tool + ' disallowed: ' + seen.disallowedTools);
  for (const kept of ['TaskCreate', 'TaskUpdate', 'TaskList'])
    assert.ok(!disallowed.includes(kept), 'expected ' + kept + ' kept: ' + seen.disallowedTools);
});

test('runClaude and runAntigravity terminate background grandchildren in the harness process group after a turn ends', async (t) => {
  const { dir, root, claudeDir, writeBin, trackPid } = await isolatedEnv(t);
  const claudeChildPidFile = trackPid(join(dir, 'claude-bg-child.pid'));
  const agyChildPidFile = trackPid(join(dir, 'agy-bg-child.pid'));
  await writeBin('claude', `
    import { createInterface } from 'node:readline';
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const sidIndex = process.argv.indexOf('--session-id');
    const sid = sidIndex >= 0 ? process.argv[sidIndex + 1] : 'test-sid';
    if (process.argv.includes('--no-session-persistence')) {
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.request?.subtype === 'initialize') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: [] }] } },
          }));
          process.exit(0);
        }
        if (msg.request?.subtype === 'get_settings') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { sources: [], effective: { permissions: {} } } },
          }));
          process.exit(0);
        }
      }
    }
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.type === 'user') {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' }));
        // Non-detached background child (shares harness process group) that would outlive the turn.
        const bg = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
        writeFileSync(${JSON.stringify(claudeChildPidFile)}, String(bg.pid));
        bg.unref();
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: sid, result: 'Claude done' }));
        process.exit(0);
      }
    }
  `);
  await writeBin('agy', `
    import { createInterface } from 'node:readline';
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    for await (const line of createInterface({ input: process.stdin })) {
      JSON.parse(line);
      console.log(JSON.stringify({ event: 'init', init: { cwd: process.cwd(), model: 'test', permission_mode: 'default' } }));
      const bg = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(agyChildPidFile)}, String(bg.pid));
      bg.unref();
      console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv-bg', step_type: 'agent_response', step_index: 0, state: 'DONE', text_delta: 'Agy done', usage: { input_tokens: 4, output_tokens: 2 } } }));
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-bg', status: 'SUCCESS', response: 'Agy done', usage: { input_tokens: 4, output_tokens: 2 } } }));
      process.exit(0);
    }
  `);
  const claudeOut = await runClaude({ model: 'sonnet', effort: '' }, { root, message: 'hi' }, stubEvents(), new AbortController().signal, claudeDir);
  assert.equal(claudeOut.reply, 'Claude done');
  const agyOut = await runAntigravity({ model: 'test', effort: '' }, { root, projectRoot: root, message: 'hi' }, stubEvents(), new AbortController().signal);
  assert.equal(agyOut.reply, 'Agy done');

  for (const [label, file] of [['Claude', claudeChildPidFile], ['Antigravity', agyChildPidFile]]) {
    const pid = Number((await readFile(file, 'utf8')).trim());
    assert.ok(pid > 1, label + ' background grandchild should have started');
    let alive = true;
    for (let i = 0; i < 20 && alive; i++) {
      try { process.kill(pid, 0); await new Promise((r) => setTimeout(r, 25)); }
      catch { alive = false; }
    }
    assert.equal(alive, false, label + ' background grandchild outlived its turn (pid ' + pid + ')');
  }
});

test('resumed runClaude ignores empty unfinished_at_resume bookkeeping result and returns the real follow-up answer', async (t) => {
  const { dir, root, claudeDir, writeBin } = await isolatedEnv(t);
  const otherProfile = join(dir, 'claude-other');
  await mkdir(otherProfile);
  await writeFile(join(claudeDir, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'auto' } }));
  await writeBin('claude', `
    import { createInterface } from 'node:readline';
    const resumeIdx = process.argv.indexOf('--resume');
    const sid = resumeIdx >= 0 ? process.argv[resumeIdx + 1] : 'test-sid';
    if (process.argv.includes('--no-session-persistence')) {
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.request?.subtype === 'get_settings') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { sources: [], effective: { permissions: {} } } },
          }));
          process.exit(0);
        }
      }
    }
    // Mirror real Claude Code --resume with orphaned background shells from a previous turn:
    // d7n() enqueues a shouldQuery:false task-notification that runs BEFORE the stdin user prompt,
    // emitting system/init, system/task_notification (reason: unfinished_at_resume), and an empty
    // num_turns:0 result without user_message_uuid.
    const emitOrphanBookkeeping = () => {
      console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' }));
      console.log(JSON.stringify({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-1',
        status: 'stopped',
        reason: 'unfinished_at_resume',
        summary: "Background shell command didn't finish before the previous session ended",
        session_id: sid,
      }));
      console.log(JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        duration_api_ms: 0,
        num_turns: 0,
        stop_reason: null,
        session_id: sid,
        result: '',
      }));
    };
    let bookkeepingSent = false;
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.type === 'control_request' && msg.request?.subtype === 'get_settings') {
        // Also test when bookkeeping result arrives before promptSent (during get_settings).
        emitOrphanBookkeeping();
        bookkeepingSent = true;
        console.log(JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: msg.request_id, response: { effective: { permissions: { defaultMode: 'default' } } } },
        }));
      } else if (msg.type === 'user') {
        if (!bookkeepingSent) {
          emitOrphanBookkeeping();
          bookkeepingSent = true;
        }
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet', user_message_uuids: msg.uuid ? [msg.uuid] : undefined }));
        console.log(JSON.stringify({ type: 'assistant', session_id: sid, message: { id: 'm-follow', content: [{ type: 'text', text: 'Follow-up findings' }] } }));
        console.log(JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 1,
          stop_reason: 'end_turn',
          session_id: sid,
          user_message_uuid: msg.uuid,
          user_message_uuids: msg.uuid ? [msg.uuid] : undefined,
          result: 'Follow-up findings',
          usage: { input_tokens: 20, output_tokens: 10 },
        }));
        process.exit(0);
      }
    }
  `);
  // Case 1: direct follow-up (same profile, promptSent before bookkeeping result)
  const out1 = await runClaude({ model: 'sonnet', effort: '' }, { root, thread: 'sid-orphan-1', message: 'continue' }, stubEvents(), new AbortController().signal, claudeDir);
  assert.equal(out1.reply, 'Follow-up findings');
  assert.deepEqual(out1.usage, { input: 20, cached: null, output: 10 });

  // Case 2: follow-up on another profile with generalAuto enabled (bookkeeping result arrives during get_settings, before promptSent)
  const out2 = await runClaude({ model: 'sonnet', effort: '' }, { root, thread: 'sid-orphan-2', message: 'continue' }, stubEvents(), new AbortController().signal, otherProfile);
  assert.equal(out2.reply, 'Follow-up findings');
});

test('runClaude still rejects an empty result that belongs to the prompt itself', async (t) => {
  const { root, claudeDir, writeBin } = await isolatedEnv(t);
  await writeBin('claude', `
    import { createInterface } from 'node:readline';
    const resumeIdx = process.argv.indexOf('--resume');
    const sid = resumeIdx >= 0 ? process.argv[resumeIdx + 1] : 'test-sid';
    if (process.argv.includes('--no-session-persistence')) {
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.request?.subtype === 'get_settings') {
          console.log(JSON.stringify({
            type: 'control_response',
            response: { subtype: 'success', request_id: msg.request_id, response: { sources: [], effective: { permissions: {} } } },
          }));
          process.exit(0);
        }
      }
    }
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.type === 'user') {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' }));
        console.log(JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          num_turns: 0,
          stop_reason: null,
          session_id: sid,
          user_message_uuid: msg.uuid,
          user_message_uuids: msg.uuid ? [msg.uuid] : undefined,
          result: '',
        }));
        process.exit(0);
      }
    }
  `);
  await assert.rejects(
    runClaude({ model: 'sonnet', effort: '' }, { root, thread: 'sid-empty-own', message: 'continue' }, stubEvents(), new AbortController().signal, claudeDir),
    /Claude did not confirm a session and answer\./,
  );
});

test('runAntigravity waits briefly for stdout ACTIVE step when PreToolUse arrives first', async (t) => {
  const { dir, root, writeBin } = await isolatedEnv(t);
  await mkdir(join(dir, '.gemini/antigravity-cli'), { recursive: true });
  await mkdir(join(dir, '.gemini/config/projects'), { recursive: true });
  await writeFile(join(dir, '.gemini/antigravity-cli/settings.json'), JSON.stringify({ modelProvider: 'gemini', permissions: { allow: ['read_file(*)'] } }));
  await writeFile(join(dir, '.gemini/config/projects/default-cli-project.json'), JSON.stringify({ id: 'default-cli-project', name: 'CLI Project', projectResources: {} }));
  const outsidePath = '/etc/rh-mod-antigravity-race-check.txt';
  const decisionsFile = join(dir, 'hook-decisions.json');
  await writeBin('agy', `
    import { createInterface } from 'node:readline';
    import { spawn } from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const addDirIdx = process.argv.indexOf('--add-dir');
    const hookDir = addDirIdx >= 0 ? process.argv[addDirIdx + 1] : null;
    const hooks = JSON.parse(readFileSync(join(hookDir, '.agents', 'hooks.json'), 'utf8'));
    const command = Object.values(hooks)[0].PreToolUse[0].hooks[0].command;
    const runHook = (payload) => new Promise((ok, fail) => {
      const child = spawn(command, { shell: true, cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('error', fail);
      child.on('close', (code) => code === 0 ? ok(JSON.parse(out)) : fail(Error('hook exited ' + code)));
      child.stdin.end(JSON.stringify(payload));
    });
    const conv = 'conv-race-1';
    for await (const line of createInterface({ input: process.stdin })) {
      JSON.parse(line);
      console.log(JSON.stringify({ event: 'init', init: { cwd: process.cwd(), model: 'test', permission_mode: 'request-review' } }));
      // Fire PreToolUse BEFORE stdout emits the matching ACTIVE step_update (and before session is bound).
      const hookPromise = runHook({
        hookEventName: 'PreToolUse',
        cwd: process.cwd(),
        workspacePaths: [process.cwd(), hookDir],
        conversationId: conv,
        stepIdx: 4,
        toolCall: { id: 'call-write', name: 'write_file', args: { Path: ${JSON.stringify(outsidePath)}, Content: 'attempted', Overwrite: true } },
      });
      await new Promise((r) => setTimeout(r, 40));
      console.log(JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: conv,
          step_type: 'tool',
          step_index: 4,
          state: 'ACTIVE',
          tool_name: 'write_file',
          tool_info: { name: 'write_file', parameters: { Path: ${JSON.stringify(outsidePath)} } },
        },
      }));
      const first = await hookPromise;
      // An unrelated conversation's hook call must return immediately without prompting.
      const t0 = Date.now();
      const foreign = await runHook({
        hookEventName: 'PreToolUse',
        cwd: process.cwd(),
        workspacePaths: [process.cwd(), hookDir],
        conversationId: 'conv-other',
        stepIdx: 5,
        toolCall: { id: 'call-other', name: 'write_file', args: { Path: ${JSON.stringify(outsidePath)}, Content: 'other', Overwrite: true } },
      });
      const foreignMs = Date.now() - t0;
      writeFileSync(${JSON.stringify(decisionsFile)}, JSON.stringify({ first, foreign, foreignMs }));
      console.log(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: conv, step_type: 'tool', step_index: 4, state: 'DONE', tool_name: 'write_file' },
      }));
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'Done after race', usage: { input_tokens: 4, output_tokens: 2 } } }));
      process.exit(0);
    }
  `);
  const prompts = [];
  const events = {
    ...stubEvents(),
    permission: async (description) => {
      prompts.push(description);
      return { allowed: true };
    },
  };
  const out = await runAntigravity({ model: 'test', effort: '' }, { root, projectRoot: root, message: 'hi' }, events, new AbortController().signal);
  assert.equal(out.reply, 'Done after race');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /write_file/);
  assert.ok(prompts[0].includes(outsidePath), prompts[0]);
  const recorded = JSON.parse(await readFile(decisionsFile, 'utf8'));
  assert.deepEqual(recorded.first, { decision: 'auto_approve' });
  assert.deepEqual(recorded.foreign, { decision: 'allow' });
  assert.ok(recorded.foreignMs < 500, 'foreign conversation must not wait for the active-step timeout: ' + recorded.foreignMs);
});

test('runAntigravity names the denied tool and target when denied_actions arrives with a DONE step', async (t) => {
  const { dir, root, writeBin } = await isolatedEnv(t);
  await mkdir(join(dir, '.gemini/antigravity-cli'), { recursive: true });
  await mkdir(join(dir, '.gemini/config/projects'), { recursive: true });
  await writeFile(join(dir, '.gemini/antigravity-cli/settings.json'), JSON.stringify({ modelProvider: 'gemini', permissions: { allow: ['read_file(*)'], ask: ['write_file(*)'] } }));
  await writeFile(join(dir, '.gemini/config/projects/default-cli-project.json'), JSON.stringify({ id: 'default-cli-project', name: 'CLI Project', projectResources: {} }));
  const target = join(root, 'note.txt');
  await writeBin('agy', `
    import { createInterface } from 'node:readline';
    import { spawn } from 'node:child_process';
    import { readFileSync } from 'node:fs';
    import { join } from 'node:path';
    const hookDir = process.argv[process.argv.indexOf('--add-dir') + 1];
    const hooks = JSON.parse(readFileSync(join(hookDir, '.agents', 'hooks.json'), 'utf8'));
    const command = Object.values(hooks)[0].PreToolUse[0].hooks[0].command;
    const runHook = (payload) => new Promise((ok, fail) => {
      const child = spawn(command, { shell: true, cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('error', fail);
      child.on('close', (code) => code === 0 ? ok(JSON.parse(out)) : fail(Error('hook exited ' + code)));
      child.stdin.end(JSON.stringify(payload));
    });
    const conv = 'conv-done-denied';
    for await (const line of createInterface({ input: process.stdin })) {
      JSON.parse(line);
      console.log(JSON.stringify({ event: 'init', init: { cwd: process.cwd(), model: 'test', permission_mode: 'request-review' } }));
      console.log(JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: conv, step_type: 'tool', step_index: 4, state: 'ACTIVE', tool_name: 'write_file',
          tool_info: { name: 'write_file', parameters: { Path: ${JSON.stringify(target)} } },
        },
      }));
      await runHook({
        hookEventName: 'PreToolUse', cwd: process.cwd(), workspacePaths: [process.cwd(), hookDir],
        conversationId: conv, stepIdx: 4,
        toolCall: { id: 'call-write', name: 'write_file', args: { Path: ${JSON.stringify(target)}, Content: 'x', Overwrite: true } },
      });
      console.log(JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: conv, step_type: 'tool', step_index: 4, state: 'DONE', tool_name: 'write_file',
          tool_info: { name: 'write_file', parameters: { Path: ${JSON.stringify(target)} } },
        },
      }));
      process.stderr.write('a tool required the "write_file" permission that headless mode cannot prompt for\\n');
      console.log(JSON.stringify({
        event: 'result',
        result: { conversation_id: conv, status: 'SUCCESS', response: '', denied_actions: [{ action: 'write_file', display_name: 'Edit' }] },
      }));
      process.exit(0);
    }
  `);
  const events = { ...stubEvents(), permission: async () => ({ allowed: true }) };
  await assert.rejects(
    runAntigravity({ model: 'test', effort: '' }, { root, projectRoot: root, message: 'hi' }, events, new AbortController().signal),
    (err) => {
      assert.ok(err.message.includes('approval in its own interface'), err.message);
      assert.ok(err.message.includes('write_file') && err.message.includes(target), err.message);
      return true;
    },
  );
  assert.ok(events.log.some(([tag, kind, , body]) => tag === 'record' && kind === 'permission-denied' && typeof body === 'string' && body.includes('write_file') && body.includes(target)));
});

test('runAntigravity masks credentials in permission denial errors while keeping the prompt text intact', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  const cmd = 'curl -H "Authorization: Bearer abc123" https://api.example.com/v1';
  await writeBin('agy', `
    import { createInterface } from 'node:readline';
    import { spawn } from 'node:child_process';
    import { readFileSync } from 'node:fs';
    import { join } from 'node:path';
    const hookDir = process.argv[process.argv.indexOf('--add-dir') + 1];
    const hooks = JSON.parse(readFileSync(join(hookDir, '.agents', 'hooks.json'), 'utf8'));
    const command = Object.values(hooks)[0].PreToolUse[0].hooks[0].command;
    const runHook = (payload) => new Promise((ok, fail) => {
      const child = spawn(command, { shell: true, cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('error', fail);
      child.on('close', (code) => code === 0 ? ok(JSON.parse(out)) : fail(Error('hook exited ' + code)));
      child.stdin.end(JSON.stringify(payload));
    });
    const conv = 'conv-sec-deny';
    const cmd = ${JSON.stringify(cmd)};
    for await (const line of createInterface({ input: process.stdin })) {
      if (!line.trim()) continue;
      console.log(JSON.stringify({ event: 'init', init: { cwd: process.cwd(), model: 'test', permission_mode: 'request-review' } }));
      console.log(JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: conv, step_type: 'tool', step_index: 2, state: 'ACTIVE', tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: cmd } },
        },
      }));
      await runHook({
        hookEventName: 'PreToolUse', cwd: process.cwd(), workspacePaths: [process.cwd(), hookDir],
        conversationId: conv, stepIdx: 2,
        toolCall: { id: 'call-run', name: 'run_command', args: { CommandLine: cmd } },
      });
      console.log(JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: conv, step_type: 'tool', step_index: 2, state: 'ERROR', tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: cmd }, error: { message: 'permission denied' } },
        },
      }));
      process.stderr.write('a tool required the "run_command" permission that headless mode cannot prompt for\\n');
      console.log(JSON.stringify({
        event: 'result',
        result: { conversation_id: conv, status: 'SUCCESS', response: '', denied_actions: [{ action: 'run_command', display_name: 'Run' }] },
      }));
      process.exit(0);
    }
  `);
  const prompts = [];
  const events = {
    ...stubEvents(),
    permission: async (description) => {
      prompts.push(description);
      return { allowed: false };
    },
  };
  await assert.rejects(
    runAntigravity({ model: 'test', effort: '' }, { root, projectRoot: root, message: 'hi' }, events, new AbortController().signal),
    (err) => {
      assert.match(err.message, /Permission denied for /);
      assert.match(err.message, /Authorization: Bearer •••/);
      assert.equal(err.message.includes('abc123'), false, err.message);
      return true;
    },
  );
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes('Authorization: Bearer abc123'), prompts[0]);
});

test('Codex remembers fileChange paths from item/started for approval and drops them on item/completed', async (t) => {
  const { root, writeBin } = await isolatedEnv(t);
  await writeBin('codex', `
    import { createInterface } from 'node:readline';
    const send = (m) => console.log(JSON.stringify(m));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'config/read') send({ id: msg.id, result: { config: {} } });
      else if (msg.method === 'model/list') send({ id: msg.id, result: { data: [{ id: 'test', displayName: 'Test', supportedReasoningEfforts: [] }] } });
      else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'th-fc' }, model: 'test', modelProvider: 'openai' } });
      else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 't-fc' } } });
        send({ method: 'turn/started', params: { threadId: 'th-fc', turnId: 't-fc' } });
        send({
          method: 'item/started',
          params: {
            threadId: 'th-fc', turnId: 't-fc',
            item: {
              id: 'fc-1', type: 'fileChange', status: 'inProgress',
              changes: [{ path: '/proj/alpha.txt', kind: { type: 'add' }, diff: '+a\\n' }],
            },
          },
        });
        send({ id: 'perm-1', method: 'item/fileChange/requestApproval', params: { threadId: 'th-fc', turnId: 't-fc', itemId: 'fc-1' } });
      } else if (msg.id === 'perm-1') {
        send({
          method: 'item/completed',
          params: {
            threadId: 'th-fc', turnId: 't-fc',
            item: { id: 'fc-1', type: 'fileChange', status: 'completed', changes: [] },
          },
        });
        // Re-requesting with the same itemId after item/completed must not reuse the dropped fileChange entry.
        send({ id: 'perm-2', method: 'item/fileChange/requestApproval', params: { threadId: 'th-fc', turnId: 't-fc', itemId: 'fc-1' } });
      } else if (msg.id === 'perm-2') {
        send({ method: 'item/completed', params: { threadId: 'th-fc', turnId: 't-fc', item: { id: 'm-1', type: 'agentMessage', phase: 'final_answer', text: 'Done' } } });
        send({ method: 'turn/completed', params: { threadId: 'th-fc', turn: { id: 't-fc', status: 'completed' } } });
      }
    }
  `);
  const descriptions = [];
  const events = {
    ...stubEvents(),
    permission: async (description) => {
      descriptions.push(description);
      return { allowed: true };
    },
  };
  const out = await runHarness({ adapter: 'Codex', model: 'test' }, { root, projectRoot: root, message: 'edit' }, events, new AbortController().signal);
  assert.equal(out.reply, 'Done');
  assert.equal(descriptions.length, 2);
  assert.match(descriptions[0], /add \/proj\/alpha\.txt/);
  assert.equal(descriptions[1].includes('/proj/alpha.txt'), false, 'expected fileChange entry to be dropped on item/completed: ' + descriptions[1]);
});

test('Codex agent runs pass no-nesting flags while read-only withCodexAppServer stays unchanged', async (t) => {
  const { dir, root, writeBin } = await isolatedEnv(t);
  const seenFile = join(dir, 'codex-argv.jsonl');
  await writeBin('codex', `
    import { createInterface } from 'node:readline';
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(seenFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    const send = (m) => console.log(JSON.stringify(m));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: {} });
      else if (msg.method === 'config/read') send({ id: msg.id, result: { config: {} } });
      else if (msg.method === 'model/list') send({ id: msg.id, result: { data: [{ id: 'test', displayName: 'Test', supportedReasoningEfforts: [] }] } });
      else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'th-1' }, model: 'test', modelProvider: 'openai' } });
      else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 't-1' } } });
        send({ method: 'turn/started', params: { threadId: 'th-1', turnId: 't-1' } });
        send({ method: 'item/completed', params: { threadId: 'th-1', turnId: 't-1', item: { id: 'm-1', type: 'agentMessage', phase: 'final_answer', text: 'Codex direct' } } });
        send({ method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 't-1', status: 'completed' } } });
      }
    }
  `);
  const out = await runHarness({ adapter: 'Codex', model: 'test' }, { root, projectRoot: root, message: 'work' }, stubEvents(), new AbortController().signal);
  assert.equal(out.reply, 'Codex direct');
  await withCodexAppServer((conn) => conn.request('model/list', {}));
  const [agentArgv, probeArgv] = (await readFile(seenFile, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(agentArgv, [
    'app-server', '--listen', 'stdio://',
    '-c', 'agents.enabled=false',
    '--disable', 'multi_agent',
    '--disable', 'multi_agent_v2',
  ]);
  assert.deepEqual(probeArgv, ['app-server', '--listen', 'stdio://']);
});

test('OpenCode sets OPENCODE_CONFIG_CONTENT to deny subagents, merging valid JSON and replacing invalid JSON', async (t) => {
  const { dir, root, writeBin } = await isolatedEnv(t);
  const savedConfig = process.env.OPENCODE_CONFIG_CONTENT;
  t.after(() => {
    if (savedConfig === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = savedConfig;
  });
  const seenFile = join(dir, 'opencode-env.jsonl');
  await writeBin('opencode', `
    import { createInterface } from 'node:readline';
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(seenFile)}, JSON.stringify(process.env.OPENCODE_CONFIG_CONTENT ?? null) + '\\n');
    const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1 } });
      else if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: 's1' } });
      else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OpenCode direct' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    }
  `);
  const denyPerm = { action: 'subagent', resource: '*', effect: 'deny' };
  const denyPolicy = { action: 'tool.use', resource: 'subagent:*', effect: 'deny' };

  delete process.env.OPENCODE_CONFIG_CONTENT;
  await runHarness({ adapter: 'OpenCode', model: '' }, { root, projectRoot: root, message: 'work' }, stubEvents(), new AbortController().signal);

  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    model: 'openai/gpt-5',
    permissions: [{ action: 'read', resource: '*', effect: 'allow' }],
    policies: [{ action: 'mcp.use', resource: 'other', effect: 'deny' }],
  });
  await runHarness({ adapter: 'OpenCode', model: '' }, { root, projectRoot: root, message: 'work' }, stubEvents(), new AbortController().signal);

  process.env.OPENCODE_CONFIG_CONTENT = '{not valid json';
  await runHarness({ adapter: 'OpenCode', model: '' }, { root, projectRoot: root, message: 'work' }, stubEvents(), new AbortController().signal);

  const [fresh, merged, overwritten] = (await readFile(seenFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(JSON.parse(line)));
  assert.deepEqual(fresh, { permissions: [denyPerm], policies: [denyPolicy] });
  assert.deepEqual(merged, {
    model: 'openai/gpt-5',
    permissions: [{ action: 'read', resource: '*', effect: 'allow' }, denyPerm],
    policies: [{ action: 'mcp.use', resource: 'other', effect: 'deny' }, denyPolicy],
  });
  assert.deepEqual(overwritten, { permissions: [denyPerm], policies: [denyPolicy] });
});

test('runAntigravity mounts PreToolUse hook even without permission/steering and ignores hook-denied actions in denied_actions', async (t) => {
  const { dir, root, writeBin } = await isolatedEnv(t);
  const decisionsFile = join(dir, 'agy-hook-policy.json');
  await writeBin('agy', `
    import { createInterface } from 'node:readline';
    import { spawn } from 'node:child_process';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const addDirIdx = process.argv.indexOf('--add-dir');
    const hookDir = addDirIdx >= 0 ? process.argv[addDirIdx + 1] : null;
    if (!hookDir) throw Error('Expected --add-dir hook workspace');
    const hooks = JSON.parse(readFileSync(join(hookDir, '.agents', 'hooks.json'), 'utf8'));
    const command = Object.values(hooks)[0].PreToolUse[0].hooks[0].command;
    const runHook = (payload) => new Promise((ok, fail) => {
      const child = spawn(command, { shell: true, cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('error', fail);
      child.on('close', (code) => code === 0 ? ok(JSON.parse(out)) : fail(Error('hook exited ' + code)));
      child.stdin.end(JSON.stringify(payload));
    });
    const conv = 'conv-no-nest';
    for await (const line of createInterface({ input: process.stdin })) {
      JSON.parse(line);
      console.log(JSON.stringify({ event: 'init', init: { cwd: process.cwd(), model: 'test', permission_mode: 'default' } }));
      const base = { hookEventName: 'PreToolUse', cwd: process.cwd(), workspacePaths: [process.cwd(), hookDir], conversationId: conv, stepIdx: 1 };
      const timerRes = await runHook({ ...base, toolCall: { id: 'c1', name: 'schedule', args: { DurationSeconds: 10 } } });
      const subagentRes = await runHook({ ...base, toolCall: { id: 'c2', name: 'invoke_subagent', args: { Prompt: 'hi' } } });
      const readRes = await runHook({ ...base, toolCall: { id: 'c3', name: 'read_file', args: { Path: 'a.txt' } } });
      writeFileSync(${JSON.stringify(decisionsFile)}, JSON.stringify({ timerRes, subagentRes, readRes }));
      console.log(JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: conv, step_type: 'tool', step_index: 1, state: 'ERROR', tool_name: 'schedule',
          tool_info: { name: 'schedule', parameters: { DurationSeconds: 10 }, error: { message: 'Tool call denied by pre-tool hook: ' + timerRes.reason } },
        },
      }));
      console.log(JSON.stringify({
        event: 'result',
        result: {
          conversation_id: conv, status: 'SUCCESS', response: 'Done directly',
          denied_actions: [{ action: 'schedule', display_name: 'Schedule' }, { action: 'invoke_subagent', display_name: 'Subagent' }],
        },
      }));
      process.exit(0);
    }
  `);
  const out = await runAntigravity({ model: 'test', effort: '' }, { root, projectRoot: root, message: 'hi' }, stubEvents(), new AbortController().signal);
  assert.equal(out.reply, 'Done directly');
  const recorded = JSON.parse(await readFile(decisionsFile, 'utf8'));
  assert.deepEqual(recorded.timerRes, {
    decision: 'deny',
    reason: "Timers are turned off in this run. Don't wait; continue the work directly or return your answer.",
  });
  assert.deepEqual(recorded.subagentRes, {
    decision: 'deny',
    reason: 'Subagents are turned off in this run. Do the work directly in this turn.',
  });
  assert.deepEqual(recorded.readRes, {}, "other tools keep Antigravity's own permission flow");
});

test('Antigravity editor mode mounts PreToolUse hook without steering and does not set OPENCODE_CONFIG_CONTENT', async (t) => {
  const { dir, root, writeBin } = await isolatedEnv(t);
  const savedConfig = process.env.OPENCODE_CONFIG_CONTENT;
  delete process.env.OPENCODE_CONFIG_CONTENT;
  t.after(() => {
    if (savedConfig === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = savedConfig;
  });
  const profile = join(dir, '.gemini/antigravity-cli');
  const projects = join(dir, '.gemini/config/projects');
  await Promise.all([mkdir(profile, { recursive: true }), mkdir(projects, { recursive: true })]);
  await writeFile(join(profile, 'settings.json'), JSON.stringify({ modelProvider: 'gemini', agentMode: 'default' }));
  await writeFile(join(projects, 'default-cli-project.json'), JSON.stringify({ id: 'default-cli-project' }));
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, project_id TEXT, app_data_dir TEXT)');
    db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)').run('ed-1', 'default-cli-project', 'antigravity-cli');
  } finally { db.close(); }
  const seenFile = join(dir, 'agy-acp-seen.json');
  await writeBin('agy', `
    import { createInterface } from 'node:readline';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const addDirIdx = process.argv.indexOf('--add-dir');
    const hookDir = addDirIdx >= 0 ? process.argv[addDirIdx + 1] : null;
    const hooks = hookDir ? JSON.parse(readFileSync(join(hookDir, '.agents', 'hooks.json'), 'utf8')) : null;
    writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({
      argv: process.argv.slice(2),
      hasPreToolUse: Boolean(hooks && Object.values(hooks)[0]?.PreToolUse?.[0]?.hooks?.[0]?.command),
      opencodeConfig: process.env.OPENCODE_CONFIG_CONTENT ?? null,
    }));
    const send = (m) => console.log(JSON.stringify({ jsonrpc: '2.0', ...m }));
    for await (const line of createInterface({ input: process.stdin })) {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') send({ id: msg.id, result: {
        protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
        agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
      } });
      else if (msg.method === 'session/new' || msg.method === 'session/resume') send({ id: msg.id, result: {
        sessionId: 'ed-1', modes: { currentModeId: 'default' },
        configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] }],
      } });
      else if (msg.method === 'session/close') send({ id: msg.id, result: {} });
      else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 'ed-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Editor direct' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    }
  `);
  const out = await runHarness(
    { adapter: 'agy', model: 'gemini-4-neon' },
    { root, projectRoot: root, message: 'work' },
    stubEvents(),
    new AbortController().signal,
  );
  assert.equal(out.reply, 'Editor direct');
  const seen = JSON.parse(await readFile(seenFile, 'utf8'));
  assert.equal(seen.hasPreToolUse, true);
  assert.equal(seen.opencodeConfig, null);
});
