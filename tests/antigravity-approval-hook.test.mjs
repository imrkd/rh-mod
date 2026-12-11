import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openAntigravityApprovalHook } from '../plugins/rh/gateway/antigravity-approval-hook.mjs';
import { antigravityProjectSettings } from '../plugins/rh/gateway/native-workspace.mjs';

async function fixture(t, onTool, onInvocation, onOversized) {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'rh-mod-hook-test-')));
  t.after(() => rm(project, {recursive:true, force:true}));
  const stop = new AbortController();
  const hook = await openAntigravityApprovalHook(project, onTool, stop.signal, onInvocation, onOversized);
  assert.ok(hook);
  t.after(hook.close);
  const file = join(hook.directory, '.agents', 'hooks.json');
  const config = JSON.parse(await readFile(file, 'utf8'));
  const hooks = Object.values(config)[0];
  const {command} = hooks.PreToolUse[0].hooks[0];
  const event = {hookEventName:'PreToolUse', cwd:project, workspacePaths:[project,hook.directory],
    conversationId:'session-1', stepIdx:3, toolCall:{name:'read_file', id:'call-1', args:{Path:join(project, 'doc')}}};
  async function invokePacket(payload, script = command) {
    const client = spawn(script, {shell:true, cwd:project, stdio:['pipe','pipe','pipe']});
    let output = '', diagnostic = '';
    client.stdout.on('data', data => {output += data;});
    client.stderr.on('data', data => {diagnostic += data;});
    const exit = new Promise((ok, fail) => {client.once('close', ok); client.once('error', fail);});
    client.stdin.end(JSON.stringify(payload));
    assert.equal(await exit, 0);
    return {output:JSON.parse(output), diagnostic};
  }
  const invoke = async payload => (await invokePacket(payload)).output.decision;
  return {project, ...hook, stop, command, hooks, event, invoke, invokePacket};
}

test('only a valid native event invokes the scoped callback once', async t => {
  const calls = [];
  const f = await fixture(t, async call => {calls.push(call); return 'auto_approve';});
  assert.equal(await f.invoke({...f.event, hookEventName:'Stop'}), 'deny');
  assert.equal(await f.invoke({...f.event, cwd:f.directory}), 'deny');
  assert.equal(await f.invoke({...f.event, stepIdx:-1}), 'deny');
  assert.equal(await f.invoke({...f.event, workspacePaths:[f.project]}), 'deny');
  assert.equal(await f.invoke(f.event), 'auto_approve');
  assert.equal(await f.invoke(f.event), 'deny');
  assert.deepEqual(calls, [{...f.event.toolCall, conversationId:'session-1', stepIdx:3}]);
  const channel = join(dirname(f.directory), 'channel.json');
  assert.equal((await stat(channel)).mode & 0o777, 0o600);
  const {port, token} = JSON.parse(await readFile(channel));
  assert.ok(!f.command.includes(token));
  const status = await new Promise((ok, fail) => {
    const req = request({host:'127.0.0.1', port, method:'POST'}, res => {res.resume(); ok(res.statusCode);});
    req.on('error', fail);
    req.end(JSON.stringify({...f.event, toolCall:{...f.event.toolCall, id:'new-id'}}));
  });
  assert.equal(status, 403);
  assert.equal(calls.length, 1);
});

test('cancel closes a pending native decision, the client, and its credential', async t => {
  const pending = Promise.withResolvers();
  const f = await fixture(t, async (_call, live) => {
    pending.resolve();
    await new Promise(resolve => live.addEventListener('abort', resolve, {once:true}));
    return 'auto_approve';
  });
  const answer = f.invoke(f.event);
  await pending.promise;
  f.stop.abort();
  await f.close();
  assert.equal(await answer, 'deny');
  await assert.rejects(stat(dirname(f.directory)), {code:'ENOENT'});
});

test('fallback preserves a project that contains every available scratch location', async () => {
  assert.equal(await openAntigravityApprovalHook('/', () => 'auto_approve'), null);
});

test('pass-through delegates an ordinary action to native policy', async t => {
  const f = await fixture(t, async () => 'allow');
  assert.equal(await f.invoke(f.event), 'allow');
});

test('PreToolUse denies timer and subagent tools locally with reasons while forwarding other tools', async t => {
  const calls = [];
  const f = await fixture(t, async call => { calls.push(call); return 'auto_approve'; });
  assert.equal(f.hooks.PreToolUse.length, 1);
  const timerReason = "Timers are turned off in this run. Don't wait; continue the work directly or return your answer.";
  const subagentReason = 'Subagents are turned off in this run. Do the work directly in this turn.';
  for (const name of ['schedule', 'wait', 'wait_5_seconds']) {
    const res = await f.invokePacket({ ...f.event, toolCall: { id: 'id-' + name, name, args: {} } });
    assert.deepEqual(res.output, { decision: 'deny', reason: timerReason });
    assert.doesNotMatch(res.output.reason, /permission denied|permission check failed/i);
  }
  for (const name of [
    'invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message',
    'browser_subagent', 'run_workflow', 'swarm', 'swarm_wait', 'swarm_post_message',
  ]) {
    const res = await f.invokePacket({ ...f.event, toolCall: { id: 'id-' + name, name, args: {} } });
    assert.deepEqual(res.output, { decision: 'deny', reason: subagentReason });
    assert.doesNotMatch(res.output.reason, /permission denied|permission check failed/i);
  }
  assert.deepEqual(calls, [], 'denied timer/subagent tools must not invoke onTool or wait on HTTP');
  assert.equal(await f.invoke(f.event), 'auto_approve');
  assert.equal(calls.length, 1);

  // Policy-only mode (no onTool, e.g. agy acp editor mode) matches only the blocked tools
  // and never answers allow, so other tools keep Antigravity's own permission flow.
  const policyOnly = await fixture(t, null);
  assert.equal(policyOnly.hooks.PreToolUse.length, 1);
  const matcher = new RegExp('^(?:' + policyOnly.hooks.PreToolUse[0].matcher + ')$');
  assert.ok(matcher.test('schedule') && matcher.test('invoke_subagent') && matcher.test('wait'));
  assert.ok(!matcher.test('write_file') && !matcher.test('run_command') && !matcher.test('wait_for'));
  await assert.rejects(stat(join(dirname(policyOnly.directory), 'channel.json')), { code: 'ENOENT' });
  assert.deepEqual((await policyOnly.invokePacket({ ...policyOnly.event, toolCall: { id: 't1', name: 'schedule', args: {} } })).output, {
    decision: 'deny', reason: timerReason,
  });
  assert.deepEqual((await policyOnly.invokePacket({ ...policyOnly.event, toolCall: { id: 's1', name: 'invoke_subagent', args: {} } })).output, {
    decision: 'deny', reason: subagentReason,
  });
  assert.deepEqual((await policyOnly.invokePacket({
    ...policyOnly.event,
    toolCall: { id: 'w1', name: 'write_file', args: { Path: '/tmp/a', Content: 'x'.repeat(2 * 1024 * 1024) } },
  })).output, {});
});

test('large irrelevant hook output does not hide a later invocation or alter permission evidence', async t => {
  const seen = [], skipped = [];
  const f = await fixture(t, call => { seen.push(call); return 'auto_approve'; },
    event => event.lastUserInput === 'é🙂' ? 'Apply the correction.' : '', (bytes, reason) => skipped.push({bytes,reason}));
  const body = 'x'.repeat(2 * 1024 * 1024);
  const post = f.hooks.PostInvocation[0].command;
  const result = await f.invokePacket({modelOutput:body, hookEventName:'PostInvocation', cwd:f.project,
    workspacePaths:[f.project,f.directory], conversationId:'session-1', invocationNum:7, lastUserInput:'é🙂'}, post);
  assert.deepEqual(result.output, {injectSteps:[{userMessage:'Apply the correction.'}]});
  const packet = {...f.event, toolCall:{...f.event.toolCall, args:{Path:body}}};
  const refused = await f.invokePacket(packet);
  assert.equal(refused.output.decision, 'deny');
  assert.equal(skipped[0]?.bytes, Buffer.byteLength(JSON.stringify(packet)));
  assert.match(refused.diagnostic, /Antigravity tool approval hook.*bytes/);
  assert.deepEqual(seen, []);
  assert.equal(await f.invoke({lastToolOutput:body,...f.event}), 'auto_approve');
  assert.deepEqual(seen[0].args, f.event.toolCall.args);
});

test('resumed settings follow the saved conversation project and CLI profile', async t => {
  const home = await mkdtemp(join(tmpdir(), 'rh-mod-agy-profile-'));
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await rm(home, {recursive:true, force:true});
  });
  const profile = join(home, '.gemini/antigravity-cli');
  const projects = join(home, '.gemini/config/projects');
  await mkdir(join(profile, 'cache'), {recursive:true});
  await mkdir(projects, {recursive:true});
  const named = '7cc53b1c-7f11-4c06-a0c9-af9ed5664e48';
  const grant = {permissionGrants:{deny:['write_file(*)']}};
  await writeFile(join(profile, 'cache/default_project_id.txt'), 'default-cli-project');
  await writeFile(join(projects, 'default-cli-project.json'), JSON.stringify({id:'default-cli-project'}));
  await writeFile(join(projects, named + '.json'), JSON.stringify({id:named, permissionGrants:grant}));
  const db = new DatabaseSync(join(profile, 'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, project_id TEXT, app_data_dir TEXT)');
    const save = db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)');
    save.run('named-session', named, 'antigravity-cli');
    save.run('other-profile', 'default-cli-project', 'other');
  } finally { db.close(); }
  assert.equal((await antigravityProjectSettings()).project.id, 'default-cli-project');
  assert.deepEqual((await antigravityProjectSettings('named-session')).project, {id:named, permissionGrants:grant});
  await assert.rejects(antigravityProjectSettings('other-profile'), /original conversation project/);
  await assert.rejects(antigravityProjectSettings('missing-session'), /original conversation project/);
});
