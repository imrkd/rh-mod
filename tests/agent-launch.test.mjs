import './support/container-only.mjs';
import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../plugins/rh/gateway/database.mjs';
import { register } from '../plugins/rh/hooks/register.js';
import { followUpNativeTask } from '../plugins/rh/hooks/native-task-controls.js';
import {
  attachTask, getFailure, isDelegatedId, recordEarlyReport, rememberDelegatedId,
  resetNativeTasks, setFailure,
} from '../plugins/rh/hooks/native-tasks.js';
import { submitSingleAgent } from '../plugins/rh/hooks/agent-submission.js';
import { applyDisabledHarnesses, isFirstPartyModel, modelAgentTypes, registerAgentTypes, withSessionAllowances } from '../plugins/rh/hooks/agent-types.js';
import { publishQuota } from '../plugins/rh/hooks/gateway.js';
import { toolDefinitions } from '../plugins/rh/hooks/tool-definitions.js';
import { startSession, systemPromptLine } from '../plugins/rh/hooks/session-hooks.js';
import { gateway } from '../plugins/rh/hooks/gateway.js';
import { catalogFor, isMonitorActive, loadAllowances, readClaudeAccounts, readLoop, resetPaneData, watch } from '../plugins/rh/hooks/pane-data.js';
import { agentRowElapsed } from '../plugins/rh/hooks/meter.js';
import { S } from '../plugins/rh/hooks/state.js';
import { plainElements, renderText } from '../plugins/rh/test-render-text.js';
import { gatewayProject } from './support/gateway-project.mjs';
import { agentView } from '../plugins/rh/hooks/screen-agent.js';
import { readNamedAgents, saveNamedAgent } from '../plugins/rh/hooks/named-agents.js';

const sol = { harness: 'Codex', model: 'gpt-6.2-sol', name: 'Sol 6.2', alias: 'Sol' };
const curatedSignals = { price: { input: 1, output: 5 }, score: { value: 40, source: 'Artificial Analysis Engineering Index' } };
const event = { tool: 'Agent', tool_use_id: 'assign-sol', subagent_type: 'rh:sol', prompt: 'Read the API', description: 'Review API' };
const summaries = 'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES';
const flush = () => new Promise(resolve => setImmediate(resolve));
const response = value => ({ exitCode: 0, stdout: JSON.stringify(value) });
const done = answer => ({requestId:event.tool_use_id, agents:[{agentId:'agent-1', agent:'Sol', turn_id:1, state:'done', answer}]});
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return {promise, resolve};
};
function expireStart({ timers }) {
  const entry = [...timers].find(({ms}) => ms > 5600 && ms <= 6500);
  assert.ok(entry, 'the start deadline is armed');
  entry.fire();
}

let fixtureId = 0;
const cleanup = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose();
});
function fixture() {
  const session = 'test-chat-' + ++fixtureId;
  const agentId = 'native-' + fixtureId;
  const definitions = new Map(), timers = new Set(), calls = [], notes = [], prompts = [], env = new Map(), envDuringSpawn = [];
  const f = { rows:[], progress:[], calls, definitions, timers, notes, prompts, session, agentId, known: [sol], discovered: [sol],
    roster:[{id:'agent-1',type:'rh:sol'}, {id:'helper',type:'Explore'}], returns:new Map(), bindings:new Map(), toolCalls:[], caught:[],
    start: async body => response([{ id: 'agent-1', turnId:1, state: 'running', receipt: body.requestId }]),
    startStatus: async () => response(null), registrationEvents: [], carrierSpawns: [] };
  const schedule = (ms, cb, repeat = false) => {
    const timer = {ms, cancel:() => timers.delete(timer), fire:() => {
      if (!timers.has(timer)) return;
      if (!repeat) timer.cancel();
      return cb();
    }};
    timers.add(timer);
    return timer;
  };
  f.timer = ms => [...timers].find(t => t.ms === ms)?.fire;
  f.host = {
    plugin: { root: '/plugin' },
    session: {
      root: async () => '/project', id: async () => session,
      info: async () => ({}), usage: async () => ({}),
      append: async ({ message, agentId }) => {
        if (message.name === 'rh.step') f.rows.push({agentId, kind:message.data.kind, text:message.content[0].text});
        else notes.push(message.content[0].text);
        return {};
      },
      messages: async () => [{ toolUses: [
        { tool: 'Agent', input: event, tool_use_id: 'old-agent', result: {} },
        { tool: 'Agent', input: { subagent_type: 'Explore' }, tool_use_id: 'native', result: {} },
      ] }],
    },
    agent: {
      register: async definition => {
        if (f.strictNames && !/^[a-z0-9-]{1,64}$/.test(definition.name))
          throw Error('name is letters, digits, _ or - (up to 64)');
        f.registrationEvents.push(['register', definition.name]);
        definitions.set(definition.name, definition);
        return { agent: f.bareNames ? definition.name : 'rh:' + definition.name,
          dispose: async () => {
            f.registrationEvents.push(['dispose', definition.name]);
            definitions.delete(definition.name);
          } };
      },
      limits: async () => ({isBackgroundEnabled:true}),
      list: async () => f.roster,
      async spawn(args) {
        f.carrierSpawns.push(args);
        const core = async payload => {
          if (f.carrierError) throw Error(f.carrierError);
          if (f.carrierDeny) return {deny:f.carrierDeny};
          const id = f.carrierSpawns.length === 1 ? agentId : `${agentId}-${f.carrierSpawns.length}`;
          f.roster.push({id,type:payload.subagentType,taskStatus:'running',hasRow:true});
          await f.dispatch('turn.start',{agentId:id,text:payload.prompt});
          envDuringSpawn.push(env.get(summaries));
          await f.beforeCarrierReturns?.(id);
          return {agentId:id};
        };
        const owner = {origin:{plugin:'rh',tier:'user'}};
        return f.dispatch('tool.call',{tool:'Agent',subagent_type:args.subagentType,prompt:args.prompt,description:args.description},
          () => f.skipCarrierSpawnHook ? core(args) : f.dispatch('agent.spawn',args,core,owner),owner);
      },
    },
    clock: { after: schedule, every: (ms, cb) => schedule(ms,cb,true) },
    env: {
      get: async name => env.get(name),
      set: async (name, value) => { if (value === undefined) env.delete(name); else env.set(name, value); return {}; },
    },
    ui: { invalidate() {}, toast() {}, log:async () => {} },
    tool: {call:async args => {
      f.toolCalls.push(args);
      if (args.tool === 'TaskStop') return await f.taskStop?.(args) ?? {result:'Stopped'};
      assert.equal(args.tool,'Monitor');
      const taskId = 'fixture-monitor-' + fixtureId;
      const marker = args.command.match(/rh-mod-return-[0-9a-f-]+/)[0];
      await f.dispatch('prompt.submit',{origin:{kind:'task-notification'},
        text:'<task-notification>\n<task-id>' + taskId + '</task-id>\n<event>' + marker + '</event>\n</task-notification>'},
      e => { prompts.push(e.text); notes.push(...e.context); return {text:e.text}; });
      return {result:{taskId}};
    }},
    prompt: { submit: async () => { assert.fail('Agent finishes must not submit a prompt'); } },
    process: {
      spawn({argv, input}) {
        const body = JSON.parse(input), action = argv.at(-1);
        calls.push({action,body});
        const reply = readWait(action, body);
        return {
          async *[Symbol.asyncIterator]() {
            const {exitCode,stdout,stderr} = await reply;
            yield exitCode === 0 ? {stream:'stdout',text:stdout} : {stream:'stderr',text:stderr};
          },
          result:reply.then(r => ({code:r.exitCode}), () => ({code:1})),
        };
      },
      async run(argv, init) {
        const action = argv.at(-1), body = JSON.parse(init.stdin);
        calls.push({ action, body, timeout: init.timeoutMs });
        if (action === 'agent-models') return response({ models: await (body.knownOnly ? f.known : f.discovered), sources: f.sources });
        if (action === 'quota-reading') return response({readings:f.readings || []});
        if (action === 'list-models') return response({models:f.discovered});
        if (action === 'start' || action === 'followup' || action === 'message-agent') {
          const result = await (action === 'start' ? f.start(body) : action === 'followup' ? f.followup(body) : f.message?.(body) ?? response({state:'accepted'}));
          if (body.returnToChat && result.exitCode === 0 && result.stdout.startsWith('['))
            f.returns.set(body.requestId,'pending');
          return result;
        }
        if (action === 'agent-start-status') return f.startStatus(body);
        if (action === 'active-loop') return response(f.active || []);
        if (action === 'completion') return response(f.completion);
        if (action === 'wait-native-return' && body.stopTurn !== undefined)
          return f.stop?.(body) ?? response({stopped:true});
        if (action.startsWith('wait-native-')) return readWait(action, body);
        if (action === 'native-task') {
          if (f.bindingError) return {exitCode:1,stderr:f.bindingError};
          if (body.action === 'attach') {
            const {requestId,agentId,turnId,delivery} = body;
            f.bindings.set(body.nativeId,{nativeId:body.nativeId,requestId,agentId,turnId,delivery,state:'running'});
          }
          if (body.action === 'list') return response([...f.bindings.values()]);
          const binding = body.nativeId ? f.bindings.get(body.nativeId) : [...f.bindings.values()]
            .filter(b => b.agentId === body.agentId).sort((a,b) => b.turnId-a.turnId)[0];
          if (!binding) return response(null);
          const receipt = f.completion?.agents?.[0];
          return response({...binding, returnState:f.returns.get(binding.requestId),
            state:receipt?.turn_id === binding.turnId ? receipt.state : binding.state});
        }
        if (action === 'chat-return') {
          if (f.returnAction) {
            const result = await f.returnAction(body);
            if (result) return result;
          }
          const {requestId,action} = body, state = f.returns.get(requestId);
          if (action === 'list') return response([...f.returns].filter(([,s]) => s === 'pending').map(([id]) => id));
          if (action === 'claim') {
            if (state !== 'pending') return response({claimed:false,state});
            f.returns.set(requestId,'offering');
            return response({claimed:true});
          }
          if (state === 'offering' || (action === 'dismiss' && state === 'pending'))
            f.returns.set(requestId,action === 'release' ? 'pending' : action);
          return response({recorded:state !== undefined});
        }
        return response([]);
      },
    },
  };
  async function readWait(action, body) {
    const reply = await f.waiterReply?.(action,body);
    if (reply) return response(reply);
    if (f.waiterError) {
      const error = await f.waiterError(action, body);
      if (error) return {exitCode:1,stderr:error};
    }
    const after = calls.length;
    return response(action !== 'wait-native-progress' ? {requestId:body.requestId, ...f.completion}
      : f.progress.length ? {after, events:f.progress.shift()}
      : {after, events:[], receipt:{requestId:body.requestId, ...f.completion}});
  }
  const hooks = new Map();
  const lookup = (name, e) => hooks.get(name)?.findLast(({filter}) =>
    Object.entries(filter).every(([key, value]) => value instanceof RegExp ? value.test(e[key]) : e[key] === value));
  function continuation(core, {signal = new AbortController().signal, remainingMs = 10000, rewrite, origin = {plugin:'engine',tier:'core'}} = {}) {
    let last, called = false;
    const trace = [], budget = typeof remainingMs === 'object' ? remainingMs : {remainingMs};
    const next = Object.assign(arg => {
      called = true;
      const received = rewrite ? rewrite(arg) : arg;
      const link = {plugin:'engine',tier:'core',received};
      trace.push(link);
      const value = core(received);
      return last = value?.then ? value.then(returned => (link.returned = returned)) : (link.returned = value);
    }, {signal, budget, trace, origin});
    const caught = error => Object.assign(arg => called ? last : next(arg),
      {called, signal:new AbortController().signal, budget:{remainingMs:1000}, trace, error});
    return {next, caught, get called() { return called; }, get last() { return last; }};
  }
  f.dispatch = async (name, e, core = () => ({}), options) => {
    const registration = lookup(name, e);
    if (!registration) return core(e);
    const {handler,recover} = registration;
    const frame = continuation(core, options);
    try {
      const result = await handler(f.host, e, frame.next);
      if (name === 'agent.spawn' && frame.called && result.deny && result !== await frame.last)
        throw Error('A deny after next answered fails the spawn hook');
      return result;
    } catch (error) {
      if (!recover) throw error;
      f.caught.push({name, error});
      return recover(f.host,e,frame.caught(error));
    }
  };
  register((name, filter, handler) => {
    if (typeof filter === 'function') [handler,filter] = [filter,{}];
    const entry = {handler,filter};
    if (!hooks.has(name)) hooks.set(name,[]);
    hooks.get(name).push(entry);
    if (name === 'ui.render' && filter.component === 'AgentRow') {
      f.host.ui.resolve = plainElements;
      f.renderRow = (e, next) => handler(f.host, e, next);
      f.row = ({surface = 'terminal', columns = 100, taskStatus = 'running', parentId} = {}) =>
        f.renderRow({component:'AgentRow', requestId:agentId, surface,
          props:{id:agentId, type:'rh:sol', hasRow:true, rowIds:[agentId], columns, taskStatus, parentId}},
        () => assert.fail('The attached agent should draw its own row'));
    }
    if (name === 'ui.render' && filter.component === 'ToolUse')
      f.renderUse = (e, next) => handler(f.host, e, next);
    if (name === 'tool.call' && filter.tool === 'Agent') f.call = (e, options) => f.dispatch('tool.call',e,async arg => {
      f.passed = arg;
      if (f.nativeError) throw f.nativeError;
      if (f.native || f.permissionDenied) return f.native || {deny:'Denied by the host'};
      const spawn = await f.dispatch('agent.spawn',
        {subagentType:e.subagent_type,description:e.description,prompt:e.prompt,tool_use_id:e.tool_use_id,parentAgentId:e.agentId}, async payload => {
          f.spawned = payload;
          if (f.spawnDenied) return {deny:f.spawnDenied};
          await f.beforeIsolate?.();
          // Claude asks for the copy after the spawn hooks, before the task starts.
          if (e.isolation === 'worktree') f.isolated = await f.dispatch('vcs.isolate',
            {name:'agent-' + agentId, from:'/project', for:'agent', agentId, base:'fresh'},
            async () => ({path:'/project/.claude/worktrees/agent-' + agentId, vcs:'git'}));
          f.roster.push({id:agentId,type:payload.subagentType});
          // Neither the spawn hook nor the Agent call has returned the id yet.
          if (!f.skipTurnStart) await f.dispatch('turn.start', {agentId,text:payload.prompt});
          if (!f.skipSubagentStart) await f.dispatch('classic.SubagentStart',{agent_id:agentId,agent_type:payload.subagentType});
          envDuringSpawn.push(env.get(summaries));
          await f.beforeSpawnReturns?.();
          return {agentId};
        },{...options,rewrite:f.retypeSpawn});
      return spawn.deny ? spawn : {result:{agentId:spawn.agentId,status:'async_launched'}};
    });
    return { catch(recover) { entry.recover = recover; } };
  });
  f.envDuringSpawn = envDuringSpawn;
  f.env = env;
  let index = 0;
  f.step = async (id = agentId, {faultAfterChunk, ...options} = {}) => {
    const chunks = [], e = {agentId:id,turnId:'test',index:index++};
    const {handler,recover} = lookup('turn.step', e);
    const frame = continuation(async function* () {
      yield {kind:'text',text:'Actual provider call'};
    }, options);
    try {
      for await (const c of handler(f.host,e,frame.next)) {
        chunks.push(c);
        // The dispatch can fail between pieces, outside the generator body.
        if (faultAfterChunk) throw Error('Engine rejected a streamed piece');
      }
    } catch (error) {
      if (!recover) throw error;
      f.caught.push({name:'turn.step',error});
      for await (const c of recover(f.host,e,frame.caught(error))) chunks.push(c);
    }
    return chunks;
  };
  f.report = async (status, id = agentId, core = async e => ({text:e.text}), subagentType = f.roster.find(a => a.id === id)?.type ?? 'general-purpose') => {
    const result = await f.dispatch('agent.report', {agentId:id,subagentType,status,text:''}, core);
    if (result && result.consumed === undefined && typeof result.text === 'string') {
      await f.dispatch('prompt.submit', {
        origin: { kind: 'task-notification' },
        text: '<task-notification>\n<task-id>' + id + '</task-id>\n<status>' + status + '</status>\n<result>' + result.text + '</result>\n</task-notification>',
      }, e => ({ text: e.text }));
    }
    return result;
  };
  f.send = e => f.dispatch('session.send', e, () => ({isDelivered:false,reason:'native path'}));
  f.isolate = (id, origin = {}) => f.dispatch('vcs.isolate', {name:'agent-' + id,from:'/project',for:'agent',agentId:id,base:'fresh',...origin},
    async () => ({path:'/project/.claude/worktrees/agent-' + id,vcs:'git'}));
  f.end = () => f.dispatch('session.end',{sessionId:session,reason:'unload'});
  cleanup.push(f.end);
  return f;
}

test('catalogue names are unique and stable across input order, including qualified or repeated model IDs', () => {
  const models = [sol, { harness: 'OpenCode', model: 'vendor/shared.v2', ...curatedSignals },
    { harness: 'Codex', model: 'vendor/shared.v2', ...curatedSignals }, { harness: 'agy', model: 'gemini-4-neon', alias: 'Neon' },
    { harness: 'OpenCode', model: 'vendor-shared.v2', ...curatedSignals }];
  const names = rows => Object.fromEntries(modelAgentTypes(rows).map(({ definition, route }) =>
    [route.harness + '/' + route.model, definition.name]));
  const actual = names(models);
  assert.deepEqual(actual, names(models.reverse()));
  assert.equal(new Set(Object.values(actual)).size, 5);
  assert.equal(actual['Codex/gpt-6.2-sol'], 'sol');
  assert.equal(actual['Codex/vendor/shared.v2'], 'codex-vendor-shared.v2');
  assert.match(actual['OpenCode/vendor/shared.v2'], /^opencode-vendor-shared\.v2(?:-\d+)?$/);
  assert.equal(actual['agy/gemini-4-neon'], 'neon');
});

test('Agent call rows use their registered model and harness without changing other calls', async () => {
  const f = fixture();
  f.bareNames = true; // Some hosts return a bare type instead of the plugin-qualified name.
  f.known = f.discovered = [
    { harness:'Codex', model:'gpt-6.1-terra', alias:'Terra' },
    { harness:'OpenCode', model:'gpt-6.1-terra', alias:'Terra', ...curatedSignals },
    { harness:'agy', model:'gemini-4-neon', alias:'Neon' },
  ];
  await registerAgentTypes(f.host);
  const event = (surface, tool, type) => ({
    component:'ToolUse', surface, requestId:'call-1',
    props:{tool_use_id:'call-1', tool, input:{subagent_type:type, description:'Review API', prompt:'Original'},
      isRunning:false, isErrored:false, isInterrupted:false, isExpanded:true, output:{status:'async_launched'}},
  });
  const render = async e => f.renderUse(e, async passed => passed);
  const hostRow = async e => '● ' + (e.props.tool === 'Agent' ? e.props.input.subagent_type : e.props.tool) +
    '(' + e.props.input.description + ')';
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile']) {
    const original = event(surface, 'Agent', 'rh:terra');
    const drawn = await render(original);
    assert.equal(drawn.props.input.subagent_type, 'Terra 6.1 · Codex');
    assert.deepEqual({...drawn.props.input, subagent_type:'rh:terra'}, original.props.input);
    assert.equal(original.props.input.subagent_type, 'rh:terra');
    assert.equal(drawn.props.output, original.props.output);
    assert.equal(drawn.props.isExpanded, true);
    const row = await f.renderUse(original, hostRow);
    assert.equal(row, '● Terra 6.1 · Codex(Review API)');
    assert.doesNotMatch(row, /rh:/);
    assert.equal((await render(event(surface, 'Agent', 'neon'))).props.input.subagent_type,
      'Gemini 4 Neon · Antigravity');
    assert.equal((await render(event(surface, 'Agent', 'rh:opencode-gpt-6.1-terra'))).props.input.subagent_type,
      'Terra 6.1 · OpenCode');
    for (const other of [event(surface, 'Read', 'rh:terra'),
      event(surface, 'Agent', 'general-purpose'), event(surface, 'Agent', 'rh:missing')]) {
      assert.equal(await render(other), other);
      assert.equal(await f.renderUse(other, hostRow), await hostRow(other));
    }
  }
});

test('a model id that starts with its harness is not prefixed twice, and the signed-in Claude account gets no type', () => {
  const types = modelAgentTypes([
    { harness: 'OpenCode', model: 'opencode-go/kimi-k3', ...curatedSignals },
    { harness: 'OpenCode', model: 'opencode/big-pickle', ...curatedSignals },
    { harness: 'Codex', model: 'gpt-6-luna', ...curatedSignals },
    { harness: 'Claude', model: 'claude-fable-5-2[1m]', name: 'Fable', ...curatedSignals },
    { harness: 'Claude', model: 'haiku', name: 'Haiku', ...curatedSignals },
    { harness: 'Personal', model: 'fable', name: 'Fable', profileId: 'p1', ...curatedSignals },
  ]);
  assert.deepEqual(types.map(t => t.definition.name).sort(),
    ['codex-gpt-6-luna', 'opencode-big-pickle', 'opencode-go-kimi-k3', 'personal-fable']);
  assert.equal(types.find(t => t.definition.name === 'personal-fable').route.adapter, 'Claude');
});

test('start adds known types within the cap, finishes discovery later, and removes disconnected models', async () => {
  const f = fixture();
  let finish;
  f.discovered = new Promise(resolve => { finish = resolve; });
  const startup = registerAgentTypes(f.host);
  await flush();
  assert.deepEqual([...f.definitions.keys()], ['agent', 'sol']);
  f.timer(450)();
  await startup;
  const other = { harness: 'agy', model: 'gemini-4-neon', alias: 'Neon' };
  finish([sol, other]);
  await flush();
  assert.deepEqual([...f.definitions.keys()], ['agent', 'sol', 'neon']);
  f.discovered = [other];
  await f.timer(15 * 60000)();
  assert.deepEqual([...f.definitions.keys()], ['agent', 'neon']);
  assert.match((await f.call(event)).deny, /no longer available/);
  assert.equal(f.passed, undefined);
});

test('a launch that arrives before the first model list waits for it, and says so when the list is late', async () => {
  const f = fixture();
  let list;
  f.known = new Promise(resolve => { list = resolve; });
  const startup = registerAgentTypes(f.host);
  await flush();
  f.timer(450)();
  await startup;
  const early = f.call(event);
  await flush();
  assert.equal(f.calls.some(call => call.action === 'start'), false);
  list([sol]);
  assert.equal((await early).result.agentId,f.agentId);
  assert.equal(f.spawned.background,true);

  const late = fixture();
  let lateList;
  late.known = new Promise(resolve => { lateList = resolve; });
  const lateStartup = registerAgentTypes(late.host);
  await flush();
  late.timer(450)();
  await lateStartup;
  const refused = late.call(event);
  await flush();
  late.timer(3000)();
  assert.deepEqual(await refused, { deny: 'rh-mod is still listing its models. Launch this agent again in a moment.' });
  assert.equal(late.calls.some(call => call.action === 'start'), false);
  lateList([sol]);
  await flush();
});

test('a launch during background quota re-registration waits for sync instead of denying as unavailable', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  const origRegister = f.host.agent.register;
  let resumeRegister;
  f.host.agent.register = async (definition) => {
    if (definition.name === 'sol') {
      await new Promise((resolve) => { resumeRegister = resolve; });
    }
    return origRegister(definition);
  };
  // Trigger a quota description update that retires and re-registers rh:sol.
  publishQuota([{ harness: 'Codex', window: 'weekly', usedPercent: 45 }]);
  await flush();
  await flush();
  assert.ok(resumeRegister, 're-registration paused between retire and register');
  const launch = f.call(event);
  await flush();
  resumeRegister();
  assert.equal((await launch).result.agentId, f.agentId);
});

test('a launch while re-enabling a harness waits for the new refresh instead of failing on stale startup discovery', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  // Disable Codex first.
  await applyDisabledHarnesses(f.host, ['harness:Codex'], { 'harness:Codex': 'Codex' }, false);
  assert.equal(f.definitions.has('sol'), false);
  // Now re-enable Codex with an in-flight model refresh.
  let finishRefresh;
  f.discovered = new Promise((resolve) => { finishRefresh = resolve; });
  const reenabling = applyDisabledHarnesses(f.host, [], {}, true);
  await flush();
  const launch = f.call(event);
  await flush();
  assert.equal(f.calls.some(call => call.action === 'start'), false, 'launch waits while re-enable refresh is in flight');
  finishRefresh([sol]);
  await reenabling;
  assert.equal((await launch).result.agentId, f.agentId);
});

test('an attached AgentRow puts the route first and aligns time and tokens at the right edge', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  const agent = {id:'agent-1', turnId:1, summary:'Review\n API', harness:'Codex', model:'gpt-6.2-sol',
    state:'running', elapsedMs:42000, activity:'Reading src/export.ts',
    usageTotal:{tokens:20500}};
  f.start = async () => response([agent]);
  await f.call(event);
  const row = f.row();
  const left = 'Codex · GPT-6.2-Sol  Review API  Reading src/export.ts';
  const right = '42s · ↓ 20.5k tok';
  const full = left + ' '.repeat(100 - left.length - right.length) + right;
  assert.deepEqual(renderText(row, 100), [full]);
  assert.equal(row.type, 'Button');
  assert.equal(typeof row.props.onPress, 'function');
  assert.equal(row.children[0].props.color, 'inactive');
  assert.equal(row.children[0].props.weight, undefined);
  assert.equal(row.children[1].props.color, 'inactive');
  assert.equal(row.children[1].props.weight, undefined);
  for (const surface of ['desktop', 'vscode']) {
    const desktopRow = f.row({surface, columns: 48});
    assert.equal(desktopRow.type, 'Box', `${surface} AgentRow uses a flex Box`);
    assert.equal(desktopRow.props.flexDirection, 'row');
    assert.equal(desktopRow.props.onPress, undefined, `${surface} AgentRow stays non-pressable`);
    const texts = [];
    const widths = [];
    const buttons = [];
    const walk = (node) => {
      if (typeof node === 'string') texts.push(node);
      else if (node && typeof node === 'object') {
        if (node.type === 'Button') buttons.push(node);
        if (typeof node.props?.width === 'number') widths.push(node.props.width);
        for (const child of node.children || []) walk(child);
      }
    };
    walk(desktopRow);
    assert.deepEqual(buttons, [], `${surface} AgentRow has no Button`);
    assert.deepEqual(widths, [], `${surface} AgentRow uses no character-cell widths`);
    assert.equal(texts.some(chunk => /^ {2,}| {2,}$/.test(chunk)), false, `${surface} AgentRow uses no space padding`);
    assert.ok(texts.includes('Codex · GPT-6.2-Sol'), `${surface} preserves full route without cell clipping`);
    assert.ok(texts.includes('Review API'), `${surface} preserves full task without cell clipping`);
    assert.ok(texts.includes('Reading src/export.ts'), `${surface} preserves full detail without cell clipping`);
    assert.ok(texts.includes('42s · ↓ 20.5k tok'), `${surface} keeps time and tokens`);
    assert.equal(desktopRow.children[0].props.flexGrow, 1);
    assert.equal(desktopRow.children[0].props.minWidth, 0);
    assert.equal(desktopRow.children[1].props.flexShrink, 0);
  }
  const nested = renderText(f.row({columns:100, parentId:'parent-agent'}), 98)[0];
  assert.equal(nested.length, 98);
  assert.match(nested, /42s · ↓ 20\.5k tok$/);
  const rowIds = [f.agentId, 'native-parent', 'native-grandparent'];
  const deeper = {component:'AgentRow', requestId:f.agentId, surface:'terminal',
    props:{id:f.agentId, type:'rh:sol', hasRow:true, rowIds, columns:100, parentId:'native-parent'}};
  assert.equal(renderText(f.renderRow(deeper, () => assert.fail('attached row')), 98)[0].length, 98);
  const parent = {component:'AgentRow', requestId:'native-parent', surface:'terminal',
    props:{id:'native-parent', type:'general-purpose', rowIds, parentId:'native-grandparent'}};
  f.renderRow(parent, () => ({}));
  const nestedAgain = renderText(f.renderRow(deeper, () => assert.fail('attached row')), 96)[0];
  assert.equal(nestedAgain.length, 96);
  assert.match(nestedAgain, /42s · ↓ 20\.5k tok$/);

  for (const [request, label] of [['awaitingAnswer', 'Needs answer'], ['awaitingPermission', 'Needs permission']]) {
    f.active = [{...agent, [request]:true, elapsedMs:65000}];
    await readLoop(f.host);
    const waiting = f.row();
    const text = renderText(waiting, 100)[0];
    assert.match(text, new RegExp('^▲ Codex · GPT-6\\.2-Sol  Review API  ' + label));
    assert.match(text, /1m 5s · ↓ 20\.5k tok$/);
    assert.equal(text.length, 100);
    assert.equal(waiting.children[0].props.color, 'warning');
  }
  const wide = renderText(f.row({columns:120}), 120)[0];
  assert.equal(wide.length, 120);
  assert.match(wide, /Needs permission +1m 5s · ↓ 20\.5k tok$/);
  const compact = renderText(f.row({columns:58}), 58)[0];
  assert.equal(compact.length, 58);
  assert.match(compact, /^▲ Codex · GPT-6\.2-Sol  Review API  Needs permission +1m 5s$/);
  const medium = renderText(f.row({columns:46}), 46)[0];
  assert.match(medium, /^▲ Codex  Review API/);
  assert.match(medium, /Needs permission/);
  assert.doesNotMatch(medium, /↓/);
  const narrow = renderText(f.row({columns:36}), 36)[0];
  assert.equal(narrow.length, 36);
  assert.match(narrow, /1m 5s$/);
  assert.match(narrow, /Needs permission/);
  const tight = renderText(f.row({columns:15}), 15)[0];
  assert.equal(tight.length, 15);
  assert.match(tight, /1m 5s$/);
  assert.doesNotMatch(tight, /tokens/);
});

test('agent row time follows the native unpadded units and keeps seconds after an hour', () => {
  for (const [ms, expected] of [[42000,'42s'],[65000,'1m 5s'],[3906000,'1h 5m 6s'],[86405000,'1d 0h 0m']])
    assert.equal(agentRowElapsed(ms), expected);
});

test('the AgentRow shows cumulative counts, a reported zero, and a partial sum', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  const agent = {id:'agent-1', turnId:2, summary:'Review API', harness:'Codex', model:'gpt-6.2-sol',
    state:'running', elapsedMs:42000, activity:'Thinking', usage:null};
  f.start = async () => response([agent]);
  await f.call(event);
  let row = renderText(f.row(), 100)[0];
  assert.equal(row.length, 100);
  assert.match(row, /42s$/);
  assert.doesNotMatch(row, /↓/);

  f.active = [{...agent, usageTotal:{tokens:151200, partial:true}}];
  await readLoop(f.host);
  row = renderText(f.row(), 100)[0];
  assert.match(row, /42s · ↓ ≥151k tok$/);

  f.active = [{...agent, usageTotal:{tokens:0}}];
  await readLoop(f.host);
  assert.match(renderText(f.row(), 100)[0], /42s · ↓ 0 tok$/);
});

test('a native row resumes its clock before polling and shows output-only usage without inventing request input', async t => {
  const f = fixture();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await registerAgentTypes(f.host);
  f.start = async () => response([{id:'agent-1', turnId:1, summary:'Review API', harness:'agy',
    model:'gemini-4-neon', state:'running'}]);
  await f.call(event);
  f.completion = {...done(''), agents:[{agentId:'agent-1',turn_id:1,state:'failed',error:'Failed'}]};
  await f.step();
  await f.report('failed');

  const agent = {id:'agent-1', turnId:2, summary:'Review API', harness:'agy', model:'gemini-4-neon',
    state:'running', started:now, usage:null};
  f.followup = async ({requestId}) => response([{...agent, elapsedMs:0, receipt:requestId}]);
  await f.dispatch('agent.spawn',{subagentType:event.subagent_type, prompt:'Resume without changing the title',
    resume:{agentId:f.agentId}}, () => ({agentId:f.agentId}));
  now += 3100;
  assert.match(renderText(f.row(),100)[0], /Review API.*3s$/);
  f.active = [{...agent, elapsedMs:3100, activity:'Running checks', usageTotal:{tokens:1200, partial:true}}];
  await readLoop(f.host);
  now += 1000;
  assert.match(renderText(f.row(),100)[0], /Review API.*Running checks.*4s · ↓ ≥1\.2k tok$/);

  f.active = []; // The pane's recent list can answer before the loop poll on reload.
  await readLoop(f.host);
  S.agents = [{...agent, usageTotal:{tokens:14400}}];
  assert.match(renderText(f.row(),100)[0], /4s · ↓ 14\.4k tok$/);
});

test('the native row, detail and usage exclude repeated cache reads from headline tokens', async t => {
  const project = await gatewayProject(t), f = fixture();
  const agent = await project.start('fixture:many-model-requests', {session:f.session});
  assert.equal(agent.state, 'done', agent.error);
  await registerAgentTypes(f.host);
  f.start = async () => response([agent]);
  await f.call(event);
  assert.match(renderText(f.row(), 100)[0], /↓ 10\.0M tok$/);
  const expected = {input:10000000, cached:40000000, output:28000};
  assert.deepEqual(agent.usage, expected);
  const detail = await project.call('status', {agentId:agent.id, session:f.session});
  assert.deepEqual(detail.turns[0].usage, expected);
  assert.equal(agentView(detail).tokens, '10.0M tok · 10.0M in · 28.0k out · 40.0M cached');
  const usage = await project.call('usage', {session:f.session});
  assert.equal(usage.tokens, 10028000);
  assert.deepEqual(usage.ledger.total, expected);
});

test('a cache-heavy Codex turn reports fresh input plus output in the native row, detail and usage', async t => {
  const project = await gatewayProject(t), f = fixture();
  const agent = await project.start('fixture:cached-heavy', {session:f.session});
  assert.equal(agent.state, 'done', agent.error);
  await registerAgentTypes(f.host);
  f.start = async () => response([agent]);
  await f.call(event);
  assert.match(renderText(f.row(), 100)[0], /↓ 152k tok$/);
  const detail = await project.call('status', {agentId:agent.id, session:f.session});
  assert.equal(agentView(detail).tokens, '152k tok · 141k in · 10.9k out · 2.95M cached');
  const usage = await project.call('usage', {scope:'chat', session:f.session});
  assert.equal(usage.tokens, 152350);
});

test('Antigravity shows mid-turn step usage when reported, stays silent when unreported, and displays the end figure', async t => {
  for (const [mode, midPattern] of [['fixture:step-usage', /↓ 1\.5k tok$/], ['fixture:end-usage', null]]) {
    const project = await gatewayProject(t), f = fixture();
    const gate = join(project.dir, mode.replace(':', '-') + '.go');
    const requestId = 'agy-' + mode;
    const [started] = await project.call('start', {
      message: `${mode} fixture:steps fixture:until=${gate}`,
      summary: 'Check usage',
      route: {harness:'agy', model:'test', workspace:'project'},
      session: f.session,
      requestId,
      waitMs: 0,
    });
    // Wait for the runner to record a real mid-turn progress observation (after step-usage, if any).
    const progress = await project.call('wait-native-progress', { requestId, session: f.session, waitMs: 8000 });
    assert.ok(progress?.events?.length > 0, 'Antigravity never reported mid-turn progress');
    const live = await project.call('status', { agentId: started.id, session: f.session });
    assert.equal(live.state, 'running');
    assert.equal(live.usageTotal?.tokens ?? null, midPattern ? 1500 : null);
    await registerAgentTypes(f.host);
    f.start = async () => response([live]);
    await f.call(event);
    f.active = [live];
    await readLoop(f.host);
    if (midPattern) assert.match(renderText(f.row(), 100)[0], midPattern);
    else assert.doesNotMatch(renderText(f.row(), 100)[0], /↓/);
    await writeFile(gate, 'go');
    const finished = await project.call('status', { agentId: started.id, session: f.session, waitMs: 8000 });
    assert.equal(finished.state, 'done', finished.error);
    assert.deepEqual(finished.usage, {input:245609, cached:5602763, output:40129});
    assert.equal(finished.usageTotal.tokens, 285738);
    assert.equal(agentView(finished).tokens, '286k tok · 246k in · 40.1k out · 5.60M cached');
    f.completion = {elapsedMs:4900, agents:[{agentId:finished.id, agent:'Antigravity', turn_id:finished.turnId,
      state:'done', answer:'Done.', usageTotal:finished.usageTotal}]};
    await f.step();
    await f.report('completed');
    assert.match(renderText(f.row({taskStatus:'completed'}), 100)[0], /↓ 286k tok$/);
    const usage = await project.call('usage', {scope:'chat', session:f.session});
    assert.equal(usage.tokens, 285738);
  }
});

for (const [state, taskStatus, cue, tone] of [
  ['done', 'completed', '✓', 'success'],
  ['failed', 'failed', '×', 'error'],
]) test('an attached AgentRow keeps the exact ' + state + ' receipt after activity polling ends', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.start = async () => response([{id:'agent-1', turnId:1, summary:'Review API', harness:'Codex',
    model:'gpt-6.2-sol', state:'running', activity:'Thinking', elapsedMs:2400}]);
  await f.call(event);
  f.completion = {elapsedMs:4900, agents:[{agentId:'agent-1', agent:'Sol', turn_id:1, state, answer:'Reviewed.'}]};
  await f.step();
  await f.report(taskStatus);
  await readLoop(f.host);
  const row = f.row({taskStatus});
  assert.equal(row.children[0].props.color, tone);
  const status = state === 'done' ? 'Done' : 'Failed';
  const left = cue + ' Codex · GPT-6.2-Sol  Review API  ' + status;
  const right = '4s · ↓ ? tok';
  assert.deepEqual(renderText(row, 100), [left + ' '.repeat(100 - left.length - right.length) + right]);
  S.agents = [{id:'agent-1', turnId:1, state:'running', editDisposition:'merged', mergedBranch:'main'}];
  const refreshed = f.row({taskStatus});
  assert.deepEqual(renderText(refreshed, 100), [left + ' '.repeat(100 - left.length - right.length) + right]);
  assert.doesNotMatch(refreshed.props.label, /merged|landed|worktree|branch/i);
});

test('an AgentRow without an attached native ID passes the original event through', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.host.ui.resolve = () => assert.fail('Only attached agent rows are drawn');
  const fallback = {type:'engine'};
  for (const [id, type] of [['other-native-task', 'Explore'], ['agent-1', 'rh:sol']]) {
    const props = Object.freeze({id, type, label:'Engine label', hasRow:true, rowIds:[id]});
    const e = Object.freeze({component:'AgentRow', requestId:id, surface:'terminal', props});
    assert.equal(f.renderRow(e, passed => {
      assert.equal(passed, e);
      return fallback;
    }), fallback);
  }
});

test('native Agent owns the exact receipt even if its step starts before spawn returns', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  assert.equal(f.definitions.get('sol').background,true);
  assert.deepEqual(f.definitions.get('sol').tools,[]);
  const answer = 'x'.repeat(29996) + ' END';
  f.completion = done(answer);
  f.completion.agents[0].truncated = true;
  f.skipTurnStart = f.skipSubagentStart = true;
  let step;
  f.beforeSpawnReturns = async () => {
    step = f.step();
    await flush();
    assert.ok(!f.calls.some(c => c.action === 'wait-native-progress'), 'The step cannot read a receipt before the spawn returns its ID');
    assert.ok([...f.timers].some(t => t.ms >= 3800 && t.ms <= 4000), 'The owned step reached its attachment wait');
  };
  const {result,context} = await f.call({...event,isolation:'worktree',effort:'high'});
  assert.ok(![...f.timers].some(t => t.ms >= 3800 && t.ms <= 4000), 'Attaching wakes the step and cancels only its own wait');
  const chunks = await step;
  assert.deepEqual(result,{agentId:f.agentId,status:'async_launched'});
  assert.match(context[0], /agent-1/);
  assert.deepEqual(f.isolated,{path:'/project/.claude/worktrees/agent-' + f.agentId,vcs:'git'});
  // The task opens with the real assignment, and asks no model for progress summaries.
  assert.equal(f.spawned.prompt,'Read the API');
  assert.deepEqual(f.envDuringSpawn,['1']);
  assert.equal(f.env.has('CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES'),false);
  // The task ends with the agent's own answer. The parent reads the findings.
  assert.equal(chunks[0].text,answer);
  assert.deepEqual(chunks.at(-1),{kind:'stop',stopReason:'end_turn',usage:null});
  f.completion.requestId = event.tool_use_id;
  await f.timer(1200)();
  assert.equal(f.prompts.length,0);
  const findings = (await f.report('completed')).text;
  assert.equal(JSON.parse(findings.split('\n').at(-1))[0].answer,answer);
  assert.match(findings,/truncated to a preview.*activity with agent_id, turn_id, and full_answer: true/);
  assert.deepEqual(f.calls.filter(c => c.action === 'chat-return').map(c => c.body.action),['claim','submitted']);
});

const carrierRequest = 'carrier-start';
const carrierInput = {requestId:carrierRequest,message:'Read the export API.'};
const carrierDone = (state = 'done', turn = 1, requestId = carrierRequest) => ({
  requestId, agents:[{agentId:'agent-1', agent:'OpenCode', turn_id:turn, state, answer:'The export is covered.'}],
});

test('the carrier is not an offer until it has an owned ID, and rejects foreign or nested starts', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  const {background,tools,omitClaudeMd} = f.definitions.get('agent');
  assert.deepEqual({background,tools,omitClaudeMd},{background:true,tools:[],omitClaudeMd:true});
  const offer = (agent,agentId) => f.dispatch('agent.offer',{agent,agentId},() => ({isOffered:true}));
  assert.deepEqual(await offer('rh:agent'),{isOffered:false});
  assert.deepEqual(await offer('rh:agent','helper'),{isOffered:false});
  assert.deepEqual(await offer('rh:sol'),{isOffered:true});
  assert.match((await f.call({...event,subagent_type:'rh:agent'})).deny,/reserved for rh-mod/);
  f.beforeCarrierReturns = async () => {
    const spawn = (plugin, more) => f.dispatch('agent.spawn',{subagentType:'rh:agent',...more},
      () => assert.fail('An unauthorized spawn must not reach the engine'),{origin:{plugin,tier:'user'}});
    assert.match((await spawn('peer')).deny,/reserved for rh-mod/);
    assert.match((await spawn('rh',{parentAgentId:'helper'})).deny,/main conversation/);
  };
  const launch = await submitSingleAgent(f.host,'start',carrierInput);
  assert.equal(launch.nativeId,f.agentId);
  assert.deepEqual(await offer('rh:agent',f.agentId),{isOffered:true});
  assert.equal(f.calls.filter(c => c.action === 'start').length,1);
});

test('a pane-style carrier binds only the returned ID, streams before finish, and leaves one Monitor return after reload', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.skipCarrierSpawnHook = true;
  f.completion = carrierDone();
  f.progress.push([{kind:'tool-call',body:'Read callers.mjs'}]);
  let step;
  f.beforeCarrierReturns = async id => {
    step = f.step(id);
    await flush();
    assert.equal(f.calls.some(c => c.action === 'wait-native-progress'),false);
  };
  const {nativeId} = await submitSingleAgent(f.host,'start',carrierInput);
  assert.equal(nativeId,f.agentId);
  assert.deepEqual(f.envDuringSpawn,['1']);
  assert.equal(f.env.has(summaries),false);
  assert.deepEqual(f.calls.filter(c => c.action === 'native-task' && c.body.action === 'attach').map(c => c.body),[
    {action:'attach',session:f.session,requestId:carrierRequest,nativeId,agentId:'agent-1',turnId:1,delivery:'monitor'},
  ]);
  assert.ok((await step).some(c => c.text === 'The export is covered.'));
  assert.deepEqual(f.rows,[{agentId:nativeId,kind:'step',text:'Read callers.mjs'}]);
  await f.end();
  assert.match((await f.report('completed',nativeId)).consumed,/Monitor/);
  await flush();
  await f.timer(1200)();
  assert.equal(f.returns.get(carrierRequest),'submitted');
  assert.equal(f.prompts.length,1);
  assert.match(f.notes.join('\n'),/The export is covered/);
  assert.match((await f.report('completed',nativeId)).consumed,/Monitor/);
  assert.equal(f.calls.filter(c => c.action === 'chat-return' && c.body.action === 'claim').length,1);

  f.followup = async ({requestId}) => response([{id:'agent-1',turnId:2,state:'running',receipt:requestId}]);
  await f.dispatch('agent.spawn',{subagentType:'rh:agent',prompt:'Check the caller too.',resume:{agentId:nativeId}},
    () => ({agentId:nativeId}));
  const resumed = f.bindings.get(nativeId);
  assert.equal(resumed.delivery,'native');
  f.completion = carrierDone('done',2,resumed.requestId);
  await f.step(nativeId);
  assert.match((await f.report('completed',nativeId)).text,/The export is covered/);
  assert.equal(f.returns.get(resumed.requestId),'submitted');
  assert.equal(f.prompts.length,1,'The resume did not send a second Monitor event');
});

test('a live carrier uses the exact turn for SendMessage and TaskStop, then Monitor returns the stop once', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  const {nativeId} = await submitSingleAgent(f.host,'start',carrierInput);
  assert.deepEqual(await f.send({to:nativeId,text:'Check errors too.',origin:{kind:'model'}}),{isDelivered:true});
  assert.deepEqual(f.calls.find(c => c.action === 'message-agent').body,
    {agentId:'agent-1',session:f.session,expectedTurn:1,message:'Check errors too.'});
  assert.deepEqual(await f.dispatch('tool.call',{tool:'TaskStop',task_id:nativeId},() => ({result:'engine stopped'})),{result:'engine stopped'});
  assert.match((await f.dispatch('tool.call',{tool:'TaskStop',task_id:nativeId,agentId:'subagent-1'},() => ({result:'engine stopped'}))).deny ?? '', /main conversation/);
  assert.match((await f.report('stopped',nativeId)).consumed,/Monitor/);
  assert.equal(f.calls.find(c => c.action === 'wait-native-return').body.stopTurn,1);
  f.completion = carrierDone('stopped');
  await f.timer(1200)();
  assert.equal(f.returns.get(carrierRequest),'submitted');
  assert.equal(f.prompts.length,1);
});

test('SendMessage to a running rh-mod agent reports delivered only when steering is accepted', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  const {nativeId} = await submitSingleAgent(f.host,'start',carrierInput);

  for (const state of ['pending', 'sending', 'unconfirmed']) {
    f.message = async () => response({ state });
    const result = await f.send({ to: nativeId, text: 'Focus on errors.', origin: { kind: 'model' } });
    assert.equal(result.isDelivered, false, `state ${state} must not report delivered`);
    assert.match(result.reason, /not (accepted|confirmed)/i);
  }

  for (const stderr of [
    'The turn already ended. Wait for its result before following up.',
    'This agent is waiting for a permission decision. Use review_agent_permission.',
    'This agent is waiting for an answer. Use answer_agent.',
  ]) {
    f.message = async () => ({ exitCode: 1, stdout: '', stderr });
    const result = await f.send({ to: nativeId, text: 'Focus on errors.', origin: { kind: 'model' } });
    assert.equal(result.isDelivered, false);
    assert.equal(result.reason, stderr);
  }

  f.message = async () => response({ state: 'accepted' });
  assert.deepEqual(
    await f.send({ to: nativeId, text: 'Focus on errors.', origin: { kind: 'model' } }),
    { isDelivered: true },
  );
});

test('a stop before spawn returns is applied only after the exact carrier ID is known', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.beforeCarrierReturns = async id => {
    assert.match((await f.report('stopped',id)).consumed,/Monitor/);
    assert.equal(f.calls.some(c => c.body.stopTurn),false);
  };
  assert.equal((await submitSingleAgent(f.host,'start',carrierInput)).nativeId,f.agentId);
  assert.equal(f.calls.find(c => c.body.stopTurn).body.requestId,carrierRequest);
  f.completion = carrierDone('stopped');
  await f.timer(1200)();
  assert.equal(f.prompts.length,1);
});

for (const fallback of ['refused','at the limit','background disabled']) test('an accepted gateway turn returns through Monitor when its carrier is ' + fallback, async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  if (fallback === 'refused') f.carrierDeny = 'The engine refused the spawn.';
  if (fallback === 'at the limit') f.carrierError = '20 spawns are running at once';
  if (fallback === 'background disabled') f.host.agent.limits = async () => ({isBackgroundEnabled:false});
  const {nativeId,result} = await submitSingleAgent(f.host,'start',carrierInput);
  assert.equal(nativeId,undefined);
  assert.equal(result[0].id,'agent-1');
  assert.equal(f.carrierSpawns.length,fallback === 'background disabled' ? 0 : 1);
  assert.equal(f.env.has(summaries),false);
  assert.equal(f.calls.filter(c => c.action === 'start').length,1);
  assert.equal(f.calls.some(c => c.body.stopTurn || c.body.action === 'dismiss'),false);
  f.completion = carrierDone();
  await f.timer(1200)();
  assert.equal(f.returns.get(carrierRequest),'submitted');
  assert.equal(f.prompts.length,1);
});

test('launch_unlisted_agent forwards an exact unlisted model and worktree request, only from main', async () => {
  const f = fixture();
  const unlisted = {harness:'OpenCode',model:'provider/model-exact',efforts:['high']};
  f.discovered = [sol,unlisted];
  f.start = async body => response([{id:'agent-1',turnId:1,state:'running',receipt:body.requestId,summary:body.summary}]);
  await registerAgentTypes(f.host);
  const [,description,fields,required] = toolDefinitions.find(([name]) => name === 'launch_unlisted_agent');
  assert.match(description,/For a registered type use Agent/);
  assert.deepEqual(required,['harness','model','prompt','description']);
  assert.deepEqual(fields.isolation.enum,['worktree']);
  const e = Object.freeze({tool:'mcp__rh__launch_unlisted_agent',tool_use_id:carrierRequest,
    harness:unlisted.harness,model:unlisted.model,prompt:'Inspect the export API.',description:'Inspect exports',effort:'high',isolation:'worktree'});
  for (const [overrides,error] of [[{agentId:'helper'},/main conversation/],
    [{model:'model-exact'},/exact model ID/], [{harness:sol.harness,model:sol.model},/registered type rh:sol/],
    [{effort:'low'},/effort advertised/],[{isolation:'other'},/Choose worktree isolation/]]) {
    const denied = await f.dispatch('tool.run',{...e,...overrides});
    assert.ok(denied.isError);
    assert.match(JSON.parse(denied.result).error,error);
  }
  assert.equal(f.calls.filter(c => c.action === 'start').length,0);
  const launch = await f.dispatch('tool.run',e);
  const body = f.calls.find(c => c.action === 'start').body;
  assert.deepEqual(body.route,{harness:unlisted.harness,model:unlisted.model,exactModel:true,effort:'high',workspace:'worktree'});
  assert.equal(body.message,e.prompt);
  assert.equal(body.summary,e.description);
  assert.equal(body.returnToChat,true);
  assert.deepEqual(JSON.parse(launch.result),{agent_id:'agent-1',native_agent_id:f.agentId,
    harness:unlisted.harness,model:unlisted.model,state:'running'});
  assert.match(launch.context[0],/rh-mod agent ID.*agent-1/);
  assert.match(launch.context[0],/SendMessage/);
  assert.equal(f.carrierSpawns[0].prompt,e.prompt);
  assert.match(f.carrierSpawns[0].description,/Inspect exports/);
  const nested = await f.dispatch('tool.run',{tool:'mcp__rh__message_agent',agent_id:'agent-1',agentId:'helper',message:'More'});
  assert.match(JSON.parse(nested.result).error,/main conversation/);
  assert.equal(f.calls.some(c => c.action === 'message-agent'),false);
});

test('the Agent call reaches Claude exactly as the model made it, with or without isolation', async () => {
  // Auto mode refuses a call whose input a hook changed after its review.
  for (const input of [event, {...event, tool_use_id:'assign-sol-2', isolation:'worktree'}]) {
    const f = fixture();
    await registerAgentTypes(f.host);
    const made = structuredClone(input);
    assert.equal((await f.call(input)).result.agentId, f.agentId);
    assert.deepEqual(f.passed, made);
    assert.equal(f.spawned.background, true);
    assert.equal(f.calls.find(c => c.action === 'start').body.route.workspace,
      input.isolation ? 'worktree' : 'project');
    assert.deepEqual(f.isolated, input.isolation ? {path:'/project/.claude/worktrees/agent-' + f.agentId,vcs:'git'} : undefined);
  }
});

test('overlapping worktree launches keep their own copies and setting', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  const spawn = (e, next) => f.dispatch('agent.spawn',e,next);
  let release;
  f.beforeIsolate = () => new Promise(resolve => { release = resolve; });
  const launch = f.call({...event, isolation:'worktree'});
  for (let i = 0; i < 50 && !release; i++) await flush();
  assert.ok(release, 'the rh-mod spawn reached the engine');
  // A native Claude subagent asks for a worktree while the rh-mod window is open.
  let nativeNext = false;
  const native = spawn({subagentType:'general-purpose', tool_use_id:'native-call', prompt:'Check', description:'Native'},
    async () => {
      nativeNext = true;
      return {agentId:'native-helper', copy:await f.isolate('native-helper'), summaries:f.env.get(summaries)};
    });
  for (let i = 0; i < 5; i++) await flush();
  assert.equal(nativeNext, false, 'the native spawn waits for the rh-mod spawn to settle');
  release();
  assert.equal((await launch).result.agentId, f.agentId);
  assert.deepEqual(f.isolated, {path:'/project/.claude/worktrees/agent-' + f.agentId, vcs:'git'});
  const answered = await native;
  assert.deepEqual(answered.copy, {path:'/project/.claude/worktrees/agent-native-helper', vcs:'git'});
  assert.equal(answered.summaries,undefined);
});

test('a lower spawn hook retyping the call leaves a native agent and dismisses the unassigned receipt', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.retypeSpawn = e => ({...e,subagentType:'Explore'});
  f.skipSubagentStart = true; // Only the core trace can tell launch that it was retyped.
  const {result,context} = await f.call(event);
  assert.equal(result.agentId,f.agentId);
  assert.equal(context,undefined);
  assert.equal(f.returns.get(event.tool_use_id),'dismiss');
  assert.deepEqual(await f.step(),[{kind:'text',text:'Actual provider call'}]);
});

test('a native permission refusal never starts work in the other harness',async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.permissionDenied = true;
  assert.match((await f.call(event)).deny,/Denied by the host/);
  assert.equal(f.calls.some(c=>c.action==='start'),false);
});

test('a transient native waiter failure keeps the task alive and delivers once',async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  assert.equal((await f.call(event)).result.agentId,f.agentId);
  let reads = 0;
  f.waiterError = () => ++reads === 1 ? 'SQLITE_BUSY' : undefined;
  f.completion = done('The API is fine.');
  const step = f.step();
  await flush();
  for (const {ms,fire} of f.timers) if (ms < 1000) await fire();
  assert.ok((await step).some(c => c.text === 'The API is fine.'));
  assert.equal(reads,2);
  assert.match((await f.report('completed')).text,/The API is fine/);
  await flush();
  await f.timer(1200)?.();
  assert.equal(f.prompts.length,0);
});

test('a host that refuses dots gets a valid type still bound to the exact catalogue model', async () => {
  const f = fixture();
  const model = { harness: 'OpenCode', model: 'vendor/model.v2', ...curatedSignals };
  f.strictNames = f.bareNames = true;
  f.known = f.discovered = [model];
  await registerAgentTypes(f.host);
  assert.deepEqual([...f.definitions.keys()], ['agent','opencode-vendor-model-v2']);
  const { result } = await f.call({ ...event, subagent_type: 'opencode-vendor-model-v2' });
  assert.equal(result.agentId, f.agentId);
  assert.equal(f.calls.find(call => call.action === 'start').body.route.model, model.model);
});

test('Agent denies refusals, exceptions, invalid isolation and a stalled start before starting the native task', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.start = async () => response({ refused: 'Worktree refused.' });
  assert.deepEqual(await f.call(event), { deny: 'Worktree refused.' });
  assert.equal(f.calls.some(c => c.action === 'agent-start-status'), false);
  f.start = async () => { throw Error('Harness unavailable.'); };
  assert.deepEqual(await f.call(event), { deny: 'Harness unavailable.' });
  assert.match((await f.call({ ...event, isolation: 'unknown' })).deny, /isolation/);
  f.start = () => new Promise(() => {});
  const blocked = f.call(event);
  await flush();
  expireStart(f);
  assert.match((await blocked).deny, /could not confirm/);
  assert.equal(f.spawned, undefined);
});

test('refresh keeps a transiently unavailable harness but retires a model missing from a successful listing', async () => {
  const f = fixture();
  const other = { harness: 'agy', model: 'gemini-4-neon', alias: 'Neon' };
  f.discovered = [sol, other];
  await registerAgentTypes(f.host);
  f.discovered = [];
  f.sources = { Codex: 'unavailable', agy: 'picker' };
  await f.timer(15 * 60000)();
  assert.deepEqual([...f.definitions.keys()], ['agent','sol']);
  f.sources.Codex = 'not installed';
  await f.timer(15 * 60000)();
  assert.deepEqual([...f.definitions.keys()], ['agent']);
});

test('aliases are valid on the first try and non-ASCII harness names get a stable fallback', () => {
  const rows = [
    { harness: 'OpenCode', model: 'zai/glm-5.3', alias: 'GLM 5.3', ...curatedSignals },
    { harness: '山田', model: 'fable', profileId: 'p1' },
    { harness: '--Team--', model: '--opus--', profileId: 'p2', ...curatedSignals },
  ];
  const names = models => modelAgentTypes(models).map(row => row.definition.name).sort();
  assert.deepEqual(names(rows), ['glm-5-3', 'harness-fable', 'team-opus']);
  assert.deepEqual(names(rows.toReversed()), names(rows));
});

test('the quick pass cannot reserve another harness’s short alias', async () => {
  const f = fixture();
  const foreign = { harness: 'OpenCode', model: 'vendor/gemini-4-neon', alias: 'Neon', ...curatedSignals };
  const own = { harness: 'agy', model: 'gemini-4-neon', alias: 'Neon' };
  f.known = [foreign];
  f.discovered = [foreign, own];
  await registerAgentTypes(f.host);
  assert.deepEqual([...f.definitions.keys()].sort(), ['agent','neon','opencode-vendor-gemini-4-neon']);
});

test('refreshing a picker name keeps the catalogue name on the registered agent', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.discovered = [{ ...sol, name: 'New Sol description' }];
  await f.timer(15 * 60000)();
  assert.deepEqual(f.registrationEvents, [['register', 'agent'], ['register', 'sol']]);
  assert.match(f.definitions.get('sol').description, /^GPT-6\.2-Sol through Codex$/);
});

test('a quota read updates the current types without another inventory read', async () => {
  const f = fixture();
  f.known = f.discovered = [{...sol,price:{input:2,output:10}}];
  await registerAgentTypes(f.host);
  const update = async usedPercent => {
    f.readings = [{harness:'Codex', window:'weekly', usedPercent}];
    await gateway(f.host, 'quota-reading', {});
    await flush();
  };
  const initial = f.calls.filter(c => c.action === 'agent-models').length;
  await update(39);
  assert.match(f.definitions.get('sol').description, /\$2 \/ \$10 per M · Week 39% used/);
  assert.equal(f.registrationEvents.length, 4);
  await update(39);
  assert.equal(f.registrationEvents.length, 4);
  await update(37);
  assert.match(f.definitions.get('sol').description, /Week 37% used/);
  assert.equal(withSessionAllowances({models:f.discovered}).models[0].allowance, 'Week 37% used');
  assert.equal(f.registrationEvents.length, 6);
  assert.equal(f.calls.filter(c => c.action === 'agent-models').length, initial);
  f.discovered = [];
  f.sources = {Codex:'unavailable'};
  await f.timer(15 * 60000)();
  await update(45);
  assert.match(f.definitions.get('sol').description, /Week 45% used/);
});

test('a named type uses the saved effort and is retired without losing its name when the model disappears', async () => {
  const f = fixture();
  let version = 0, value = [];
  f.host.store = {
    get:async () => ({value,version}),
    set:async (_, next, {ifVersion}) => {
      if (ifVersion !== version) return {isSet:false};
      value = next;
      version++;
      return {isSet:true};
    },
  };
  await registerAgentTypes(f.host);
  await saveNamedAgent(f.host,{name:'Reviewer',harness:'Codex',model:'gpt-6.2-sol',effort:'high'});
  assert.match(f.definitions.get('reviewer').description,/GPT-6\.2-Sol through Codex · high effort/);
  await f.call({...event,subagent_type:'rh:reviewer'});
  const step = f.calls.find(call => call.action === 'start').body.route;
  assert.deepEqual([step.harness,step.model,step.effort], ['Codex','gpt-6.2-sol','high']);
  assert.match((await f.call({...event,subagent_type:'rh:reviewer',effort:'low'})).deny,/person’s chosen effort/);
  f.discovered = [];
  f.sources = {Codex:'picker'};
  const listed = await readNamedAgents(f.host);
  assert.equal(listed.rows[0].name,'reviewer');
  assert.equal(listed.rows[0].available,false);
  assert.equal(f.definitions.has('reviewer'),false);
  assert.match((await f.call({...event,subagent_type:'rh:reviewer'})).deny,/no longer available/);
});

test('a named agent whose saved effort is no longer offered is not registered as an Agent type', async () => {
  const f = fixture();
  let version = 1;
  let value = [{ name: 'bad-effort', harness: 'Codex', model: 'gpt-6.2-sol', effort: 'xhigh' }];
  f.host.store = {
    get: async () => ({ value, version }),
    set: async (_, next, { ifVersion }) => {
      if (ifVersion !== version) return { isSet: false };
      value = next;
      version++;
      return { isSet: true };
    },
  };
  f.known = f.discovered = [{ ...sol, efforts: ['low', 'high'] }];
  await registerAgentTypes(f.host);
  assert.equal(f.definitions.has('bad-effort'), false, 'unsupported effort named agent must not register');
  // Changing the model to offer xhigh registers it on refresh.
  f.discovered = [{ ...sol, efforts: ['low', 'high', 'xhigh'] }];
  await readNamedAgents(f.host);
  assert.equal(f.definitions.has('bad-effort'), true, 'supported effort named agent registers');

  // Named agents on Antigravity (agy) show the display name, not raw agy.
  value = [{ name: 'neon-review', harness: 'agy', model: 'gemini-4-neon', effort: 'high' }];
  f.discovered = [{ harness: 'agy', model: 'gemini-4-neon', alias: 'Neon', efforts: ['high'] }];
  await readNamedAgents(f.host);
  assert.match(f.definitions.get('neon-review').description, /through Antigravity/);
  assert.doesNotMatch(f.definitions.get('neon-review').description, /through agy\b/);
});

test('a late allowance response rejected by the pane cannot replace the newer agent description', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  S.usageSample = {session:'test-chat', readings:[], at:0};
  const pending = [], run = f.host.process.run;
  f.host.process.run = async (argv, init) => argv.at(-1) === 'quota-reading'
    ? new Promise(resolve => pending.push(resolve)) : run(argv, init);
  const older = loadAllowances(f.host, true), newer = loadAllowances(f.host, true);
  await flush();
  assert.equal(pending.length, 2);
  pending[1](response({readings:[{harness:'Codex',window:'weekly',usedPercent:60}]}));
  await newer;
  await flush();
  pending[0](response({readings:[{harness:'Codex',window:'weekly',usedPercent:90}]}));
  await older;
  await flush();
  assert.match(f.definitions.get('sol').description, /Week 60% used/);
});

test('list_models can carry a refreshed price into an existing type without churning unchanged types', async () => {
  const f = fixture();
  f.known = f.discovered = [{...sol,price:{input:2,output:10}}];
  await registerAgentTypes(f.host);
  const result = {models:[{...sol,price:{input:3,output:12}}]};
  assert.deepEqual(withSessionAllowances(result).models[0].price, {input:3,output:12});
  await flush();
  assert.match(f.definitions.get('sol').description, /\$3 \/ \$12 per M/);
  const events = f.registrationEvents.length;
  withSessionAllowances(result);
  await flush();
  assert.equal(f.registrationEvents.length, events);
});

test('a bare agent type never reaches the native Agent during session rediscovery', async () => {
  const f = fixture();
  f.bareNames = true;
  await registerAgentTypes(f.host);
  f.known = f.discovered = new Promise(() => {});
  const starting = registerAgentTypes(f.host);
  await flush();
  const refused = f.call({ ...event, subagent_type: 'sol' });
  await flush();
  f.timer(3000)();
  assert.match((await refused).deny, /still listing its models/);
  assert.equal(f.passed, undefined);
  assert.deepEqual(f.registrationEvents.filter(([, name]) => name !== 'agent'), [['register', 'sol'], ['dispose', 'sol']]);
  f.timer(450)();
  await starting;
});

test('a native Agent rejection is not converted to an agent denial', async () => {
  const f = fixture();
  const native = { ...event, subagent_type: 'Explore' };
  f.nativeError = Error('Native failure');
  const dispatch = () => f.call(native);
  await assert.rejects(dispatch, { message: 'Native failure' });
});

test('a confirmed start received at the start deadline still succeeds', async t => {
  const f = fixture();
  await registerAgentTypes(f.host);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.start = async body => {
    now += 6500;
    return response([{ id: 'late-agent', turnId:1, receipt: body.requestId, state: 'running' }]);
  };
  assert.match((await f.call(event)).context[0],/late-agent/);
});

test('a timed-out or unreadable launch is recovered by its request ID without starting it again', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.startStatus = async body => response([{ id: body.requestId, turnId:1, state: 'failed', receipt: body.requestId }]);
  f.start = async () => ({ exitCode: 0, isStdoutTruncated: true, stdout: '' });
  assert.match((await f.call(event)).context[0],/assign-sol/);
  f.start = () => new Promise(() => {});
  const call = f.call({ ...event, tool_use_id: 'overdue' });
  await flush();
  expireStart(f);
  assert.match((await call).context[0],/overdue/);
  assert.deepEqual(f.calls.filter(c => c.action === 'start').map(c => c.body.requestId), [event.tool_use_id, 'overdue']);
  assert.deepEqual(f.calls.filter(c => c.action === 'agent-start-status').map(c => c.body.requestId), [event.tool_use_id, 'overdue']);
});

test('a launch without a tool-use id is refused before either task starts', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  assert.match((await f.call({...event,tool_use_id:undefined})).deny,/did not identify/);
});

test("Claude’s own subagent calls pass through unchanged", async () => {
  const f = fixture();
  const native = { ...event, subagent_type: 'Explore' };
  f.native = { result: 'Native tool result' };
  assert.equal(await f.call(native), f.native);
  assert.equal(f.passed, native);
});

test('one open step shows the agent’s messages and steps as they come, then its answer', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  assert.equal((await f.call(event)).result.agentId, f.agentId);
  f.progress = [[], [{kind:'commentary', body:'I will read the API first.\n'}, {kind:'tool-call', body:'Reading src/api.ts'}],
    [{kind:'tool-call', body:'Running npm   test'}]];
  f.completion = {agents:[{agentId:'agent-1', agent:'Sol', turn_id:1, state:'done', answer:'The API is fine.'}]};
  const chunks = await f.step();
  // Every wait the agent outlives is one empty piece of thinking, which the
  // engine counts as progress and does not keep.
  assert.deepEqual(chunks, [
    {kind:'thinking', index:0, text:''}, {kind:'thinking', index:0, text:''}, {kind:'thinking', index:0, text:''},
    {kind:'text', index:1, text:'The API is fine.'}, {kind:'stop', stopReason:'end_turn', usage:null}]);
  // The work joins the task's own transcript as rh-mod rows.
  assert.deepEqual(f.rows, [
    {agentId:f.agentId, kind:'message', text:'I will read the API first.'},
    {agentId:f.agentId, kind:'step', text:'Reading src/api.ts'},
    {agentId:f.agentId, kind:'step', text:'Running npm test'}]);
  // Each wait asked the gateway only for events after the last one shown.
  const waits = f.calls.filter(c => c.action === 'wait-native-progress').map(c => c.body);
  assert.equal(waits.length, 4);
  assert.equal(waits[0].after, 0);
  for (let i = 1; i < waits.length; i++) assert.ok(waits[i].after > waits[i - 1].after);
  assert.match((await f.report('completed')).text, /The API is fine\./);
});

test('an agent that answers at once leaves a plain answer, and a failed one a failed task', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = {agents:[{agentId:'agent-1', agent:'Sol', turn_id:1, state:'done', answer:'Done.'}]};
  assert.deepEqual(await f.step(), [{kind:'text', index:0, text:'Done.'}, {kind:'stop', stopReason:'end_turn', usage:null}]);
  const g = fixture();
  await registerAgentTypes(g.host);
  await g.call(event);
  g.progress = [[{kind:'tool-call', body:'Reading src/api.ts'}]];
  g.completion = {agents:[{agentId:'agent-1', agent:'Sol', turn_id:1, state:'failed', answer:'', error:'It broke'}]};
  assert.deepEqual(await g.step(), [{kind:'thinking', index:0, text:''}, {kind:'stop', stopReason:null, usage:null}]);
});

test('progress summaries are off only while an rh-mod task starts, and a person’s own setting stands', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  assert.deepEqual(f.envDuringSpawn, ['1']);
  assert.equal(f.env.has('CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES'), false);
  const g = fixture();
  await registerAgentTypes(g.host);
  g.env.set('CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', '0');
  await g.call(event);
  assert.deepEqual(g.envDuringSpawn, ['1']);
  assert.equal(g.env.get(summaries), '0');
});

test('a native worktree with the same prompt cannot bind the opening assignment or stall its step', async () => {
  const f = fixture(), nativeEntered = deferred(), stepWillStart = deferred(), releaseNative = deferred();
  await registerAgentTypes(f.host);
  f.roster.push({id:'native-peer',type:'general-purpose'});
  const native = f.dispatch('agent.spawn',{subagentType:'general-purpose',prompt:event.prompt}, async () => {
    const copy = await f.isolate('native-peer');
    nativeEntered.resolve();
    await stepWillStart.promise;
    await f.dispatch('turn.start',{agentId:'native-peer',text:event.prompt});
    let settled = false;
    const step = f.step('native-peer').then(chunks => { settled = true; return chunks; });
    await flush();
    const stalled = !settled;
    if (stalled) f.timer(4000)?.();
    await releaseNative.promise;
    return {agentId:'native-peer',copy,stalled,chunks:await step};
  });
  await nativeEntered.promise;
  // The delegated launch reaches the spawn queue while the native spawn is still open.
  const launch = f.call({...event,isolation:'worktree'});
  await flush();
  f.completion = done('Only for the delegated task');
  stepWillStart.resolve();
  await flush();
  releaseNative.resolve();
  const peer = await native;
  await launch;
  assert.equal(peer.copy.vcs,'git');
  assert.equal(peer.stalled,false);
  assert.deepEqual(peer.chunks,[{kind:'text',text:'Actual provider call'}]);
  assert.equal((await f.step())[0].text,'Only for the delegated task');
});

test('a known unrelated step never waits for an opening spawn', async () => {
  const f = fixture(), entered = deferred(), release = deferred();
  await registerAgentTypes(f.host);
  f.beforeSpawnReturns = () => { entered.resolve(); return release.promise; };
  const launch = f.call(event);
  await entered.promise;
  let settled = false;
  const step = f.step('helper').then(chunks => { settled = true; return chunks; });
  await flush();
  const stalled = !settled;
  if (stalled) f.timer(4000)?.();
  release.resolve();
  await launch;
  assert.equal(stalled,false);
  assert.deepEqual(await step,[{kind:'text',text:'Actual provider call'}]);
});

test('an aborted delegated spawn leaves the queue and closes its refused receipt before the native spawn answers', async () => {
  const f = fixture(), entered = deferred(), release = deferred(), abort = new AbortController();
  await registerAgentTypes(f.host);
  const peer = f.dispatch('agent.spawn',{subagentType:'Explore'}, () => { entered.resolve(); return release.promise; });
  await entered.promise;
  const launch = f.call({...event,isolation:'worktree'},{signal:abort.signal});
  await flush();
  abort.abort();
  await flush();
  const stopped = f.calls.some(c => c.body.stopTurn === 1);
  release.resolve({agentId:'helper'});
  await peer;
  assert.ok((await launch).deny);
  assert.ok(stopped,'cleanup did not wait for the native spawn');
  assert.equal(f.spawned,undefined,'a settled hook tried to spawn');
  assert.notEqual(f.returns.get(event.tool_use_id),'pending');
});

test('a low-budget native spawn preempts the setting but the accepted assignment remains stoppable and cannot fork', async () => {
  const f = fixture(), entered = deferred(), release = deferred();
  await registerAgentTypes(f.host);
  f.env.set(summaries,'false');
  f.beforeIsolate = () => { entered.resolve(); return release.promise; };
  const launch = f.call({...event,isolation:'worktree'});
  await entered.promise;
  let peer;
  const waiter = f.dispatch('agent.spawn',{subagentType:'Explore'}, async () => {
    peer = {agentId:'helper', summary:f.env.get(summaries), copy:await f.isolate('helper')};
    return peer;
  },{remainingMs:50});
  await flush();
  const beforeRelease = peer;
  release.resolve();
  await waiter;
  await launch;
  assert.equal(beforeRelease?.copy.vcs,'git');
  assert.equal(beforeRelease?.summary,'false');
  assert.equal(f.env.get(summaries),'false');
  assert.deepEqual(await f.step(),[{kind:'stop',stopReason:null,usage:null}]);
  assert.ok((await f.report('failed')).consumed);
  await f.send({to:f.agentId,text:'Focus on the callers.'});
  const retry = await f.dispatch('agent.spawn',{subagentType:'general-purpose',prompt:'Continue.',resume:{agentId:f.agentId}},
    () => ({agentId:f.agentId}));
  assert.match(retry.deny ?? '',/in progress/);
  assert.equal(f.calls.filter(c => c.action === 'followup').length,0);
  await f.dispatch('tool.call',{tool:'TaskStop',task_id:f.agentId},() => ({result:'Native task was already failed'}));
  assert.ok(f.calls.some(c => c.body.stopTurn === 1),
    'The exact accepted turn is stopped even after the native failure report');
});

for (const previous of ['0','true']) test('a slow accepted worktree keeps its native finish with summaries initially ' + previous, async () => {
  const f = fixture(), entered = deferred(), release = deferred();
  await registerAgentTypes(f.host);
  f.env.set(summaries,previous);
  f.beforeIsolate = () => { entered.resolve(); return release.promise; };
  const launch = f.call({...event,isolation:'worktree'});
  await entered.promise;
  let peerStarted = false, expired = false;
  const peer = f.dispatch('agent.spawn',{subagentType:'Explore'}, () => {
    peerStarted = true;
    return {agentId:'helper',setting:f.env.get(summaries)};
  });
  await flush();
  for (const {ms,fire} of [...f.timers]) if (ms > 100 && ms <= 4000 && ms !== 1200) {
    expired = true;
    await fire();
  }
  await flush();
  const early = peerStarted;
  release.resolve();
  assert.equal((await peer).setting,previous);
  assert.equal((await launch).result.agentId,f.agentId);
  f.completion = done('Finished after slow isolation.');
  assert.equal((await f.step())[0].text,'Finished after slow isolation.',`expired=${expired}`);
  assert.match((await f.report('completed')).text,/Finished after slow isolation/);
  assert.equal(early,previous === 'true','A personal setting needs no exclusive window');
});

test('a worktree request outside agent.spawn keeps its own isolation even while one is opening', async () => {
  for (const call of [event,{...event,isolation:'worktree'}]) {
    const f = fixture(), entered = deferred(), release = deferred();
    await registerAgentTypes(f.host);
    f.beforeIsolate = () => { entered.resolve(); return release.promise; };
    const launch = f.call(call);
    await entered.promise;
    const copy = await f.isolate('workflow-retry');
    release.resolve();
    await launch;
    assert.equal(copy.vcs,'git');
  }
});

test('a caught step failure on a roster-only delegated task cannot reach the Claude model', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  const chunks = await f.step('agent-1',{faultAfterChunk:true});
  assert.equal(f.caught[0]?.name,'turn.step');
  assert.ok(chunks.length);
  assert.ok(chunks.every(c => c.kind === 'stop' && c.stopReason === null));
});

test('unattached and unidentified tasks fail with a reason, never a fake assistant answer', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  assert.deepEqual(await f.step('agent-1'),[{kind:'stop',stopReason:null,usage:null}]);
  assert.match((await f.report('failed','agent-1')).consumed,/not attached/);
  f.host.agent.list = async () => { throw Error('roster temporarily offline'); };
  assert.deepEqual(await f.step('unknown'),[{kind:'stop',stopReason:null,usage:null}]);
  assert.match((await f.report('failed','unknown')).text,/could not identify/);
  assert.match((await f.report('failed','unknown',undefined,'rh:sol')).text,/could not identify/);
  const e = {component:'UserMessage',props:{task:{id:'unknown',status:'failed'},text:'Agent failed: No assistant messages found'}};
  assert.match((await f.dispatch('ui.render',e,x => x)).props.text,/could not identify/);
});

test('only the owned failed UserMessage is rewritten to show the agent error', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = done('');
  Object.assign(f.completion.agents[0],{state:'failed',error:'Fixture agent failed'});
  await f.step();
  await f.report('failed');
  const e = {component:'UserMessage',props:{task:{id:f.agentId,status:'failed'},text:'Agent "Review API" failed: No assistant messages found'}};
  const render = row => f.dispatch('ui.render',row,x => x);
  assert.equal((await render(e)).props.text,'Agent "Review API" failed: Fixture agent failed');
  const other = {...e,props:{...e.props,task:{id:'helper',status:'failed'}}};
  assert.equal(await render(other),other);
});

test('abort of a live task hands one later finish to Monitor without a native failure report', async () => {
  const f = fixture(), abort = new AbortController(), reading = deferred(), read = deferred();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.waiterError = () => { reading.resolve(); return read.promise; };
  const step = f.step(f.agentId,{signal:abort.signal});
  await reading.promise;
  abort.abort();
  read.resolve('Waiter cancelled');
  await step;
  const report = await f.report('failed');
  f.completion = done('Delivered after the native host stopped');
  await flush();
  await f.timer(1200)?.();
  assert.ok(report.consumed);
  assert.equal(f.prompts.length,1);
  assert.equal(f.notes.filter(n => n.includes('Delivered after the native host stopped')).length,1);
});

test('an existing delivery claim does not turn a successful agent into a second failure notice', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  // Another host restored the pending row before the first task read its finished receipt.
  f.returns.set(event.tool_use_id,'submitted');
  f.completion = done('Already delivered once');
  assert.equal((await f.step())[0]?.text,'Already delivered once');
  assert.ok((await f.report('completed')).consumed);
  assert.equal(f.prompts.length,0);
});

test('a refused spawn dismisses the receipt rather than announcing a stop', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.spawnDenied = 'Engine refused';
  f.completion = done('');
  f.completion.agents[0].state = 'stopped';
  assert.deepEqual(await f.call(event),{deny:'Engine refused'});
  await flush();
  await f.timer(1200)?.();
  assert.equal(f.prompts.length,0);
  assert.notEqual(f.returns.get(event.tool_use_id),'pending');
  assert.ok(f.calls.some(c => c.body.stopTurn === 1));
});

test('a launch awaiting native acceptance cannot announce a pending question', async () => {
  const f = fixture(), entered = deferred(), release = deferred();
  await registerAgentTypes(f.host);
  f.beforeSpawnReturns = () => { entered.resolve(); return release.promise; };
  f.completion = {requestId:event.tool_use_id,question:{id:'unconfirmed-question'}};
  const launch = f.call(event);
  await entered.promise;
  await f.timer(1200)?.();
  const readBeforeAcceptance = f.calls.some(c => c.action === 'completion');
  release.resolve();
  await launch;
  assert.equal(readBeforeAcceptance,false);
});

test('native stop with an unreadable receipt defers just one result to Monitor', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.waiterError = () => 'Stop has not yet settled';
  const report = await f.report('stopped');
  f.completion = done('');
  f.completion.agents[0].state = 'stopped';
  await flush();
  await f.timer(1200)?.();
  assert.ok(report.consumed);
  assert.equal(f.prompts.length,1);
});

test('a missing receipt ends the task and its return poll without a Monitor wake', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.returns.delete(event.tool_use_id);
  f.waiterReply = () => ({problem:'missing'});
  assert.deepEqual(await f.step(),[{kind:'stop',stopReason:null,usage:null}]);
  assert.match((await f.report('failed')).text,/receipt is missing/);
  await flush();
  await f.timer(1200)?.();
  assert.ok(!f.calls.some(c => c.action === 'completion' || c.body.action === 'list'));
  assert.equal(f.prompts.length,0);
});

test('a stop observed by the step calls TaskStop with its exact native ID and reports the recorded stop', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = done('');
  f.completion.agents[0].state = 'stopped';
  await f.step(); // The installed engine, not this mock, decides how an aborted stream is terminated.
  assert.deepEqual(f.toolCalls,[{tool:'TaskStop',task_id:f.agentId}]);
  assert.match((await f.report('stopped')).text,/"state":"stopped"/);
});

test('a post-next spawn error replays the answer without returning an invalid deny', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.skipTurnStart = true;
  f.host.ui.invalidate = () => { if (f.spawned) throw Error('Post-spawn redraw failed'); };
  const {result} = await f.call(event);
  assert.equal(result.agentId,f.agentId);
  assert.equal(f.caught[0]?.error.message,'Post-spawn redraw failed');
  assert.equal(f.bindings.get(f.agentId)?.requestId,event.tool_use_id);
});

test('nested delegated launches are refused before creating a task or editing the parent checkout', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  assert.match((await f.call({...event,agentId:'native-parent',isolation:'worktree'})).deny,/main conversation/);
  assert.equal(f.calls.some(c=>c.action==='start'),false);
  assert.equal(f.spawned,undefined);
  const refused = await f.dispatch('agent.spawn',{subagentType:event.subagent_type,parentAgentId:'native-parent'},
    () => assert.fail('Nested native dispatch reached the engine'));
  assert.match(refused.deny,/main conversation/);
});

test('restore the exact summary setting on spawn failure and on unload', async () => {
  const refused = fixture();
  await registerAgentTypes(refused.host);
  refused.env.set(summaries,'0');
  refused.beforeIsolate = () => { throw Error('Worktree creation failed'); };
  await assert.rejects(refused.call({...event,isolation:'worktree'}),/Worktree creation failed/);
  assert.equal(refused.env.get(summaries),'0');
  assert.equal(refused.returns.get(event.tool_use_id),'dismiss');
  const f = fixture(), entered = deferred(), release = deferred();
  await registerAgentTypes(f.host);
  f.env.set(summaries,'false');
  f.beforeSpawnReturns = () => { entered.resolve(); return release.promise; };
  const launch = f.call(event);
  await entered.promise;
  const during = f.env.get(summaries);
  await f.end();
  const afterUnload = f.env.get(summaries);
  release.resolve();
  await launch;
  assert.equal(during,'1');
  assert.equal(afterUnload,'false');
});

test('a failed restore releases the window and retries the prior setting on a healthy call', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.env.set(summaries,'false');
  const save = f.host.env.set;
  let healthy = false, failed = 0;
  f.host.env.set = async (name,value) => {
    if (!healthy && value === 'false') { failed++; return {deny:'Closing dispatch'}; }
    return save(name,value);
  };
  await f.call(event);
  assert.equal(f.env.get(summaries),'1');
  assert.equal(failed,2);
  healthy = true;
  let setting, entered = false;
  const peer = f.dispatch('agent.spawn',{subagentType:'Explore'}, () => {
    setting = f.env.get(summaries);
    entered = true;
    return {agentId:'helper'};
  });
  await flush();
  const enteredWithoutTimeout = entered;
  for (const {ms,fire} of [...f.timers]) if (ms < 400) await fire();
  await peer;
  assert.ok(enteredWithoutTimeout,'A failed restore does not leave a mutex for the next dispatch');
  assert.equal(setting,'false');
  assert.equal((await f.call({...event,tool_use_id:'after-restore'})).result.agentId,f.agentId);
});

test('a resume refusal restores the previous setting and dismisses the new receipt', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = done('Original result');
  await f.step();
  await f.report('completed');
  f.followup = async ({requestId}) => response([{id:'agent-1',turnId:2,state:'running',receipt:requestId}]);
  f.env.set(summaries,'0');
  const refused = await f.dispatch('agent.spawn',{subagentType:event.subagent_type,prompt:'Continue',resume:{agentId:f.agentId}},() => {
    assert.equal(f.env.get(summaries),'1');
    return {deny:'Could not resume'};
  });
  assert.equal(refused.deny,'Could not resume');
  assert.equal(f.env.get(summaries),'0');
  const follow = f.calls.find(c => c.action === 'followup').body.requestId;
  assert.equal(f.returns.get(follow),'dismiss');
  assert.equal(f.returns.get(event.tool_use_id),'submitted');
});

test('a queued plugin follow-up keeps the summary setting until that exact task starts', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = done('Original result');
  await f.step();
  await f.report('completed');
  f.roster.find(a => a.id === f.agentId).taskStatus = 'completed';
  f.followup = async ({requestId}) => response([{id:'agent-1',turnId:2,state:'running',receipt:requestId}]);
  f.host.session.send = async () => ({isDelivered:true});
  f.env.set(summaries,'false');
  const send = followUpNativeTask(f.host,'agent-1','Check once more.');
  await flush();
  const atQueue = f.env.get(summaries);
  await f.dispatch('turn.start',{agentId:'helper',text:'Check once more.'});
  const beside = f.env.get(summaries);
  await f.dispatch('turn.start',{agentId:f.agentId,text:'Check once more.'});
  assert.equal((await send)[0].turnId,2);
  assert.deepEqual([atQueue,beside],['1','1']);
  assert.equal(f.env.get(summaries),'false');
});

test('a plugin follow-up waits for its queued wake only within the caller’s clock margin', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = done('First turn');
  await f.step();
  await f.report('completed');
  f.roster.find(a => a.id === f.agentId).taskStatus = 'completed';
  f.followup = async () => response([{id:'agent-1',turnId:2,state:'running'}]);
  f.host.session.send = async () => ({isDelivered:true});
  const before = new Set(f.timers);
  const send = followUpNativeTask(f.host,'agent-1','Check the other caller.',{
    signal:new AbortController().signal,budget:{remainingMs:500},
  });
  await flush();
  const [wait] = [...f.timers].filter(t => !before.has(t));
  assert.ok(wait?.ms > 0 && wait.ms <= 300,'Wake observation preserves the caller’s remaining clock');
  await wait.fire();
  assert.equal((await send)[0].turnId,2);
  assert.equal(f.env.has(summaries),false);
});

test('a resume uses the durable address with no Agent call in the visible history', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = done('First turn finished.');
  await f.step();
  await f.report('completed');
  await f.end();
  f.host.session.messages = async () => { throw Error('No transcript after compaction'); };
  f.followup = async ({requestId}) => response([{id:'agent-1',turnId:2,state:'running',receipt:requestId}]);
  const request = id => ({subagentType:'general-purpose',prompt:'Check once more.',resume:{agentId:id}});
  let setting;
  await f.dispatch('agent.spawn',request(f.agentId),async () => {
    setting = f.env.get(summaries);
    await f.dispatch('classic.SubagentStart',{agent_id:f.agentId,agent_type:'general-purpose'});
    return {agentId:f.agentId};
  });
  assert.equal(setting,'1');
  const receipt = f.calls.find(c => c.action === 'followup').body.requestId;
  f.completion = {...done('The follow-up finished.'),requestId:receipt};
  f.completion.agents[0].turn_id = 2;
  assert.equal((await f.step())[0].text,'The follow-up finished.');
  assert.match((await f.report('completed')).text,/The follow-up finished/);
  const native = await f.dispatch('agent.spawn',request('older-native'),() => ({agentId:'older-native',setting:f.env.get(summaries)}));
  assert.deepEqual(native,{agentId:'older-native',setting:undefined});
  assert.equal(f.calls.filter(c => c.action === 'followup').length,1);
});

test('a reloaded step and report use the durable address even if SubagentStart names the fallback type', async () => {
  for (const resumeStep of [true,false]) {
    const f = fixture();
    f.bareNames = true;
    await registerAgentTypes(f.host);
    await f.call({...event,subagent_type:'sol'});
    await f.end();
    f.host.session.messages = async () => Array.from({length:300}, () => ({toolUses:[]}));
    f.roster.find(a => a.id === f.agentId).type = 'general-purpose';
    await f.dispatch('classic.SubagentStart',{agent_id:f.agentId,agent_type:'general-purpose'});
    f.completion = done('Recovered after reload.');
    if (resumeStep) assert.equal((await f.step())[0].text,'Recovered after reload.');
    const report = await f.report('completed');
    assert.match(report.text ?? '',/Recovered after reload/);
    assert.equal(f.returns.get(event.tool_use_id),'submitted');
    assert.deepEqual(await f.step('helper'),[{kind:'text',text:'Actual provider call'}]);
  }
});

test('an ambiguous resumed task never calls the provider on a binding read failure', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  await f.end();
  const entry = f.roster.find(a => a.id === f.agentId);
  entry.type = 'general-purpose';
  f.host.session.messages = async () => { throw Error('Transcript unavailable'); };
  f.bindingError = 'SQLITE_BUSY';
  const refused = await f.dispatch('agent.spawn',{subagentType:'general-purpose',prompt:'Resume.',resume:{agentId:f.agentId}},
    () => ({agentId:f.agentId}));
  assert.ok(refused.deny, 'An unknown resume cannot reach the engine');
  assert.deepEqual(await f.step(),[{kind:'stop',stopReason:null,usage:null}]);
  f.bindingError = undefined;
  f.completion = done('First turn finished.');
  assert.match((await f.report('completed')).text ?? '', /First turn finished/);
});

test('a lower report hook consuming the result dismisses the receipt without a Monitor wake', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = done('The lower hook wanted no delivery.');
  await f.step();
  assert.deepEqual(await f.report('completed',f.agentId,() => ({consumed:'Private report'})),{consumed:'Private report'});
  await flush();
  await f.timer(1200)?.();
  assert.equal(f.prompts.length,0);
  assert.equal(f.returns.get(event.tool_use_id),'dismiss');
});

test('a failing retry of consumed-result dismissal logs instead of rejecting unhandled', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = done('The lower hook wanted no delivery.');
  await f.step();
  const origRun = f.host.process.run;
  f.host.process.run = async (argv, init) => {
    const body = JSON.parse(init?.stdin || '{}');
    if (argv.at(-1) === 'chat-return' && body.action === 'dismiss')
      return { exitCode: 1, stdout: '', stderr: 'SQLITE_BUSY' };
    return origRun(argv, init);
  };
  assert.deepEqual(await f.report('completed', f.agentId, () => ({ consumed: 'Private report' })), { consumed: 'Private report' });
  const retry = f.timer(100);
  assert.ok(retry, 'dismissal retry timer was scheduled');
  await assert.doesNotReject(() => Promise.resolve(retry()));
});

test('session.end cancels the agent-types refresh timer and startSession cancels an active pane monitor', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  assert.ok(f.timer(15 * 60000), '15m agent-types refresh timer is armed');
  await f.end();
  assert.equal(f.timer(15 * 60000), undefined, 'session.end cancels the 15m agent-types refresh timer');

  watch(f.host, [{ id: 'a1', state: 'running' }]);
  assert.equal(isMonitorActive(), true, 'pane monitor timer is armed');
  assert.ok(f.timer(2500), '2.5s pane monitor timer is armed');
  f.host.command = { register: async () => {} };
  f.host.tool.register = async () => {};
  await startSession(f.host);
  assert.equal(f.timer(2500), undefined, 'startSession cancels any active pane monitor timer');
  assert.equal(isMonitorActive(), false);
});

test('startup with the gateway reporting nodeHelp shows the toast once per session', async () => {
  const f = fixture();
  const toasts = [];
  f.host.ui.toast = (text, options) => { toasts.push({ text, options }); };
  f.host.command = { register: async () => ({ dispose: async () => {} }) };
  f.host.tool.register = async () => ({ dispose: async () => {} });
  f.host.session.identity = async () => ({ kind: 'claude.ai', accountId: 'acct-1', organizationId: 'org-1' });
  f.host.session.usage = async () => ({ rateLimits: [{ kind: 'five_hour', percentUsed: 10, resetsAt: Date.now() + 3600000 }] });
  f.host.process.run = async () => ({ exitCode: 1, stdout: '', stderr: 'No such built-in module: node:sqlite' });

  await f.dispatch('session.start', { cwd: '/project', surface: 'terminal', isInteractive: true });
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(toasts.length, 1, 'nodeHelp toast is shown once despite multiple failing startup callers');
  assert.match(toasts[0].text, /Node\.js 22\.13/);
  assert.ok((toasts[0].options?.timeoutMs ?? 0) >= 8000, 'nodeHelp toast stays visible long enough to read');

  // After a session ends and a new session starts, the help is shown once again for the new session.
  await f.dispatch('session.end', { sessionId: 'chat-1', reason: 'clear' });
  await f.dispatch('classic.SessionStart', { hook_event_name: 'SessionStart', source: 'clear', session_id: 'chat-2', cwd: '/project', transcript_path: '' });
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(toasts.length, 2, 'new session shows the nodeHelp toast once again');
  assert.match(toasts[1].text, /Node\.js 22\.13/);
});

test('a second host cannot claim Monitor delivery while a lower report hook decides to consume it', async () => {
  const f = fixture(), entered = deferred(), exit = deferred();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = done('The lower hook wanted no delivery.');
  await f.step();
  const report = f.report('completed',f.agentId,async () => {
    entered.resolve();
    await exit.promise;
    return {consumed:'Private report'};
  });
  await entered.promise;
  const attempt = await f.host.process.run(['chat-return'],{stdin:JSON.stringify({action:'claim',requestId:event.tool_use_id})});
  exit.resolve();
  assert.equal((await report).consumed,'Private report');
  assert.equal(JSON.parse(attempt.stdout).claimed,false);
  assert.equal(f.returns.get(event.tool_use_id),'dismiss');
});

test('intermittent progress reads do not keep charging the same step clock', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = done('Finished after repeated retries.');
  f.progress = Array.from({length:25},() => [{kind:'tool-call',body:'Working'}]);
  const existing = new Set(f.timers);
  let reads = 0, spent = 0, settled = false;
  const budget = {get remainingMs() { return 10000 - spent; }};
  f.waiterError = () => ++reads % 5 ? 'SQLITE_BUSY' : undefined;
  const step = f.step(f.agentId,{remainingMs:budget}).finally(() => { settled = true; });
  for (let i = 0; i < 200 && !settled; i++) {
    await flush();
    for (const timer of [...f.timers]) if (!existing.has(timer) && [150,300,600,1200].includes(timer.ms)) {
      spent += timer.ms;
      await timer.fire();
    }
  }
  assert.ok((await step).some(c => c.text === 'Finished after repeated retries.'));
  assert.ok(spent < 4000, `The step spent ${spent} ms of its own clock sleeping`);
  assert.deepEqual(f.calls.filter(c => c.body.retryAfterMs).slice(0,4).map(c => c.body.retryAfterMs),[150,300,600,1200]);
});

test('refuse a delegated spawn when the host refuses to disable progress summaries', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  f.host.env.set = async () => ({deny:'The setting is protected'});
  assert.match((await f.call(event)).deny,/could not turn off progress summaries/);
  assert.equal(f.spawned,undefined);
  assert.equal(f.returns.get(event.tool_use_id),'dismiss');
});

test('native gateway waits fail fast on a missing record, bound a live-PID wait and page small transcript rows', async t => {
  const root = await mkdtemp(join(tmpdir(),'rh-mod-native-waits-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const db = await openDatabase(join(root,'activity.sqlite'));
  t.after(() => db.close());
  const cmd = fileURLToPath(new URL('../plugins/rh/gateway/agents.mjs',import.meta.url));
  const wait = (action, more = {}) => spawnSync(process.execPath,['--no-warnings',cmd,action],{
    cwd:root, env:{...process.env,HOME:root,RH_MOD_HOME:root}, timeout:8000, encoding:'utf8',
    input:JSON.stringify({session:'chat',requestId:'request', waitMs:80,...more}),
  });
  for (const action of ['wait-native-return','wait-native-progress']) {
    const missing = wait(action);
    assert.ifError(missing.error);
    assert.match(missing.stdout,/"problem":"missing"/,missing.stderr);
  }
  db.prepare("INSERT INTO agents(id,root,brief,route) VALUES('agent',?,'assignment','{}')").run(root);
  db.prepare("INSERT INTO receipts(root,op,digest,batch,session) VALUES(?,'request','digest','batch','chat')").run(root);
  db.prepare("INSERT INTO turns(id,agent,batch,input,state,created) VALUES(1,'agent','batch','assignment','running',?)")
    .run(Date.now());
  db.prepare("INSERT INTO run_owners(batch,root,created,pid) VALUES('batch',?,?,?)").run(root,Date.now(),process.pid);
  const waiting = wait('wait-native-return');
  assert.ifError(waiting.error);
  assert.equal(JSON.parse(waiting.stdout),null);
  const active = wait('wait-native-progress');
  assert.ifError(active.error);
  assert.deepEqual(JSON.parse(active.stdout),{after:0,events:[]});
  db.exec('UPDATE turns SET heartbeat=1');
  assert.equal(JSON.parse(wait('wait-native-progress').stdout).problem,'unresponsive');
  db.prepare('UPDATE turns SET heartbeat=?').run(Date.now());
  const record = db.prepare("INSERT INTO observations VALUES(1,'commentary',?,?,0)");
  for (let i = 0; i < 44; i++) record.run('line-' + i,'🧪'.repeat(64000));
  const first = wait('wait-native-progress');
  assert.ok(Buffer.byteLength(first.stdout) < 250000);
  const page = JSON.parse(first.stdout);
  assert.ok(page.events.length && page.events.length < 44);
  assert.ok(page.events.every(e => [...e.body].length <= 4001));
  assert.ok(JSON.parse(wait('wait-native-progress',{after:page.after}).stdout).after > page.after);
});

test('receipt actions never run the Git maintenance of a fresh conversation', async t => {
  const root = await mkdtemp(join(tmpdir(),'rh-mod-receipts-'));
  const agentId = '461ecab7-a86e-410c-8c4d-0441088b0701';
  t.after(() => rm(root,{recursive:true,force:true}));
  const witnessed = join(root,'git-called');
  await writeFile(join(root,'git'),'#!/bin/sh\n: > "$RH_MOD_FIXTURE_GIT"\nexit 1\n',{mode:0o700});
  const db = await openDatabase(join(root,'activity.sqlite'));
  try {
    db.prepare("INSERT INTO agents(id,root,brief,route) VALUES(?,?,'assignment','{}')").run(agentId,root);
    db.prepare("INSERT INTO receipts(root,op,digest,batch,session) VALUES(?,'request','digest','batch','chat')").run(root);
    db.prepare("INSERT INTO turns(id,agent,batch,input,state,created,return_state) VALUES(1,?,'batch','assignment','done',0,'pending')").run(agentId);
    db.prepare("INSERT INTO native_tasks(root,session,native_id,agent,op,turn) VALUES(?,'chat','native-id',?,'request',1)").run(root,agentId);
    for (const turn of [2,3]) {
      const batch = 'batch-' + turn, request = 'request-' + turn;
      db.prepare("INSERT INTO receipts(root,op,digest,batch,session) VALUES(?,?,?,?,'chat')").run(root,request,'digest',batch);
      db.prepare("INSERT INTO turns(id,agent,batch,input,state,created) VALUES(?,?,?,'follow-up','done',0)").run(turn,agentId,batch);
    }
  } finally { db.close(); }
  const cmd = fileURLToPath(new URL('../plugins/rh/gateway/agents.mjs',import.meta.url));
  const cli = (action, body) => {
    const run = spawnSync(process.execPath,['--no-warnings',cmd,action],{
      cwd:root, env:{...process.env,HOME:root,RH_MOD_HOME:root,PATH:root + ':' + process.env.PATH,RH_MOD_FIXTURE_GIT:witnessed},
      timeout:5000, encoding:'utf8',input:JSON.stringify({session:'chat',requestId:'request',...body}),
    });
    assert.ifError(run.error);
    assert.equal(run.status,0,run.stderr);
    return JSON.parse(run.stdout);
  };
  assert.deepEqual(cli('chat-return',{action:'claim'}),{claimed:true});
  assert.deepEqual(cli('chat-return',{action:'release'}),{recorded:true});
  assert.deepEqual(cli('chat-return',{action:'claim'}),{claimed:true});
  assert.deepEqual(cli('chat-return',{action:'submitted'}),{recorded:true});
  const expected = {nativeId:'native-id',agentId,requestId:'request',turnId:1,state:'done',returnState:'submitted',
    created:0,started:null,ended:null,brief:'assignment',detached:0,summary:null,harness:null,adapter:null,account:null,model:null,delivery:'native'};
  assert.deepEqual(cli('native-task',{action:'lookup',nativeId:'native-id'}),expected);
  assert.deepEqual(cli('native-task',{action:'attach',nativeId:'native-id',agentId,turnId:1}),expected);
  assert.deepEqual(cli('native-task',{action:'lookup',nativeId:'native-id'}),expected);
  assert.equal(cli('native-task',{action:'lookup',nativeId:'native-id',session:'a different conversation'}),null);
  assert.equal(cli('native-task',{action:'attach',nativeId:'wrong-task',agentId,turnId:2}),null);
  assert.deepEqual(cli('native-task',{action:'list',nativeIds:['native-id','elsewhere']}),[expected]);
  const carrier = {action:'attach',nativeId:'carrier-id',agentId,turnId:2,requestId:'request-2',delivery:'monitor'};
  assert.equal(cli('native-task',carrier).delivery,'monitor');
  assert.equal(cli('native-task',{action:'lookup',agentId}).nativeId,'carrier-id');
  assert.equal(cli('native-task',{action:'lookup',nativeId:'native-id'}).delivery,'native');
  assert.equal(cli('native-task',{...carrier,turnId:3,requestId:'request-3',delivery:'native'}).delivery,'native');
  assert.equal(cli('native-task',{action:'lookup',agentId}).turnId,3);
  assert.deepEqual(cli('wait-native-return',{requestId:'request-3',stopTurn:3,waitMs:0}),{stopped:true});
  assert.equal(existsSync(witnessed),false,'A report action must not query an unrelated Git worktree');
});

test('prompt.compose appends one session-scoped line for working-with-agents except in bare mode', async () => {
  const f = fixture();
  const base = { sections: [{ id: 'intro', text: 'Intro', scope: 'shared' }] };
  const composed = await f.dispatch('prompt.compose', { traits: ['skills'] }, () => base);
  assert.equal(composed.sections.length, 2);
  assert.deepEqual(composed.sections[1], {
    id: 'rh:working-with-agents',
    text: systemPromptLine,
    scope: 'session',
  });
  const bare = await f.dispatch('prompt.compose', { traits: ['bare'] }, () => base);
  assert.deepEqual(bare, base);
});

test('Agent launch note includes guidance, nudges working-with-agents once per session when unopened, and explains subagent refusal', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  const first = await f.call(event);
  assert.match(first.context[0], /review_agent_permission/);
  assert.match(first.context[0], /SendMessage/);
  assert.match(first.context[0], /Open the working-with-agents skill/);
  assert.doesNotMatch(first.context[0], /untracked-file warnings/);
  for (const name of ['stop_agent', 'discard_agent']) {
    const def = toolDefinitions.find(([toolName]) => toolName === name);
    assert.ok(def[3].includes('agent_id'), name + ' requires agent_id');
  }
  const second = await f.call({ ...event, tool_use_id: 'assign-sol-2' });
  assert.match(second.context[0], /SendMessage/);
  assert.doesNotMatch(second.context[0], /Open the working-with-agents skill/);

  const g = fixture();
  await registerAgentTypes(g.host);
  await g.dispatch('tool.call', { tool: 'Skill', skill: 'rh:working-with-agents' }, () => ({ result: { success: true } }));
  const opened = await g.call({ ...event, tool_use_id: 'assign-sol-3' });
  assert.match(opened.context[0], /SendMessage/);
  assert.doesNotMatch(opened.context[0], /Open the working-with-agents skill/);

  const denied = await g.call({ ...event, agentId: 'child-subagent' });
  assert.match(denied.deny, /because results, questions, and permission prompts only return there/);
  assert.match(denied.deny, /Return this assignment to the main conversation/);
});

test('every Codex, Antigravity and saved-account model registers while an OpenCode model needs both a price and an Eng score', async () => {
  const f = fixture();
  const codexUnscored = { harness: 'Codex', model: 'gpt-5.3-codex', price: { input: 1.75, output: 14 } };
  const codexO3 = { harness: 'Codex', model: 'o3' };
  const agyOrchestrator = { harness: 'agy', model: 'gemini-pro-orchestrator-neon' };
  const agyClaudeScored = { harness: 'agy', model: 'claude-opus-5-5-high', price: { input: 4, output: 20 }, score: { value: 65, source: 'Artificial Analysis Engineering Index' } };
  const agyClaudeUnscored = { harness: 'agy', model: 'claude-sonnet-4-5', price: { input: 3, output: 15 } };
  const agyRelayedOther = { harness: 'agy', model: 'gpt-oss-120b', price: { input: 0.1, output: 0.5 } };
  const savedSonnet = { harness: 'Personal', profileId: 'p1', model: 'sonnet' };
  const savedHaiku = { harness: 'Personal', profileId: 'p1', model: 'haiku' };
  const savedFable = { harness: 'Personal', profileId: 'p1', model: 'claude-fable-5-2[1m]', price: { input: 8, output: 40 }, score: { value: 73, source: 'Artificial Analysis Engineering Index' } };
  const signedInClaude = { harness: 'Claude', model: 'claude-fable-5-2[1m]', price: { input: 8, output: 40 }, score: { value: 73, source: 'Artificial Analysis Engineering Index' } };
  const openCodeFreeUnscored = { harness: 'OpenCode', model: 'opencode/big-pickle', price: { input: 0, output: 0 } };
  const openCodeFreeScored = { harness: 'OpenCode', model: 'opencode/gemma-4-31b-it', price: { input: 0, output: 0 }, score: { value: 12, source: 'Artificial Analysis Engineering Index' } };
  const openCodeGoScored = { harness: 'OpenCode', model: 'opencode-go/glm-5.4', price: { input: 1.4, output: 4.4 }, score: { value: 48, source: 'Artificial Analysis Engineering Index' } };
  const openCodeGoArenaOnly = { harness: 'OpenCode', model: 'opencode-go/unindexed', price: { input: 1, output: 2 }, score: { value: 50, source: 'Design Arena' } };
  const openCodeZenScored = { harness: 'OpenCode', model: 'opencode/gpt-6-luna', price: { input: 0.1, output: 0.5 }, score: { value: 33, source: 'Artificial Analysis Engineering Index' } };

  assert.equal(isFirstPartyModel(codexUnscored), true);
  assert.equal(isFirstPartyModel(codexO3), true);
  assert.equal(isFirstPartyModel(agyOrchestrator), true);
  assert.equal(isFirstPartyModel(agyClaudeScored), true);
  assert.equal(isFirstPartyModel(agyRelayedOther), true);
  assert.equal(isFirstPartyModel(savedSonnet), true);
  assert.equal(isFirstPartyModel(openCodeGoScored), false);

  f.known = f.discovered = [
    sol, codexUnscored, codexO3, agyOrchestrator, agyClaudeScored, agyClaudeUnscored, agyRelayedOther,
    savedSonnet, savedHaiku, savedFable, signedInClaude,
    openCodeFreeUnscored, openCodeFreeScored, openCodeGoScored, openCodeGoArenaOnly, openCodeZenScored,
  ];
  await registerAgentTypes(f.host);
  assert.deepEqual([...f.definitions.keys()].sort(), [
    'agent',
    'agy-claude-opus-5-5-high',
    'agy-claude-sonnet-4-5',
    'agy-gemini-pro-orchestrator-neon',
    'agy-gpt-oss-120b',
    'codex-gpt-5.3-codex',
    'codex-o3',
    'opencode-gemma-4-31b-it',
    'opencode-go-glm-5.4',
    'opencode-gpt-6-luna',
    'personal-claude-fable-5-2-1m',
    'personal-haiku',
    'personal-sonnet',
    'sol',
  ]);
  // First-party models without Eng or price still render clean descriptions.
  assert.equal(f.definitions.get('agy-gemini-pro-orchestrator-neon').description, 'gemini-pro-orchestrator-neon through Antigravity');
  assert.equal(f.definitions.get('codex-gpt-5.3-codex').description, 'Codex 5.3 through Codex · $1.75 / $14 per M');
  assert.equal(f.definitions.get('personal-sonnet').description, 'sonnet through Personal');
});

test('losing a signal retires the type, keeps its name reserved, and leaves a running agent unaffected', async () => {
  const f = fixture();
  const model = { harness: 'OpenCode', model: 'vendor/shared.v2', ...curatedSignals };
  const colliding = { harness: 'OpenCode', model: 'vendor-shared.v2', ...curatedSignals };
  f.known = f.discovered = [model];
  f.sources = { OpenCode: 'picker' };
  await registerAgentTypes(f.host);
  assert.deepEqual([...f.definitions.keys()], ['agent', 'opencode-vendor-shared.v2']);

  // Launch an agent on the model while it is registered.
  const launch = await f.call({ ...event, subagent_type: 'rh:opencode-vendor-shared.v2' });
  assert.equal(launch.result.agentId, f.agentId);

  // On refresh the original model loses its score and a colliding model appears.
  f.discovered = [{ harness: 'OpenCode', model: 'vendor/shared.v2', price: { input: 1, output: 5 } }, colliding];
  await f.timer(15 * 60000)();
  assert.equal(f.definitions.has('opencode-vendor-shared.v2'), false, 'retired after losing score');
  assert.deepEqual([...f.definitions.keys()], ['agent', 'opencode-vendor-shared.v2-2'], 'retired name stays reserved');

  // The already-running agent still finishes and reports normally.
  f.completion = done('Completed after type retirement.');
  const chunks = await f.step();
  assert.ok(chunks.some(c => c.text === 'Completed after type retirement.'));
  assert.match((await f.report('completed')).text, /Completed after type retirement/);
});

test('resetNativeTasks for one session keeps delegatedIds, failures and earlyReports of another session', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  rememberDelegatedId('stay-delegated', 'session-keep');
  rememberDelegatedId('drop-delegated', 'session-drop');
  setFailure('stay-failed', 'Keep this reason.', 'session-keep');
  setFailure('drop-failed', 'Drop this reason.', 'session-drop');
  recordEarlyReport('stay-early', 'completed', 'session-keep');
  recordEarlyReport('drop-early', 'completed', 'session-drop');

  await resetNativeTasks(f.host, 'session-drop');

  assert.equal(isDelegatedId('stay-delegated'), true);
  assert.equal(isDelegatedId('drop-delegated'), false);
  assert.equal(getFailure('stay-failed'), 'Keep this reason.');
  assert.equal(getFailure('drop-failed'), undefined);

  const kept = { session: 'session-keep', run: { phase: 'running', release() {} } };
  const dropped = { session: 'session-drop', run: { phase: 'running', release() {} } };
  attachTask(f.host, 'stay-early', kept);
  attachTask(f.host, 'drop-early', dropped);
  assert.equal(kept.reported, true);
  assert.equal(dropped.reported, undefined);

  // An unscoped reset still clears every session.
  await resetNativeTasks(f.host);
  assert.equal(isDelegatedId('stay-delegated'), false);
  assert.equal(getFailure('stay-failed'), undefined);
});

test('catalogFor and readClaudeAccounts discard responses that resolve after a session change', async () => {
  resetPaneData();
  let session = 'session-a';
  const pendingCatalog = deferred(), pendingAccounts = deferred();
  const $ = {
    plugin: { root: '/fixture' },
    session: { id: async () => session, root: async () => '/project' },
    process: {
      run: async (argv) => {
        const op = argv.at(-1);
        if (op === 'catalog') return response(await pendingCatalog.promise);
        if (op === 'accounts') return response(await pendingAccounts.promise);
        throw Error('Unexpected op ' + op);
      },
    },
  };

  const catalogRead = catalogFor($);
  const accountsRead = readClaudeAccounts($);
  await flush();

  // Session changes and pane data resets before the earlier reads settle.
  session = 'session-b';
  resetPaneData();

  pendingCatalog.resolve({
    harnesses: [{ name: 'Codex', found: true }],
    models: [{ adapter: 'Codex', model: 'stale-model' }],
  });
  pendingAccounts.resolve({
    profiles: [{ id: 'p1', name: 'Stale Account' }],
    currentAccount: { name: 'Stale Current' },
  });
  await Promise.all([catalogRead, accountsRead]);

  assert.deepEqual(S.installed, []);
  assert.deepEqual(S.configuredModels, []);
  assert.deepEqual(S.claudeAccounts, []);
  assert.equal(S.currentAccountName, '');

  // Also guard when the session ID changes mid-flight without resetPaneData.
  const midCatalog = deferred(), midAccounts = deferred();
  $.process.run = async (argv) => {
    const op = argv.at(-1);
    if (op === 'catalog') return response(await midCatalog.promise);
    if (op === 'accounts') return response(await midAccounts.promise);
    throw Error('Unexpected op ' + op);
  };
  const catalogMid = catalogFor($);
  const accountsMid = readClaudeAccounts($);
  await flush();
  session = 'session-c';
  midCatalog.resolve({
    harnesses: [{ name: 'OpenCode', found: true }],
    models: [{ adapter: 'OpenCode', model: 'mid-stale' }],
  });
  midAccounts.resolve({
    profiles: [{ id: 'p2', name: 'Mid Stale' }],
    currentAccount: { name: 'Mid Current' },
  });
  await Promise.all([catalogMid, accountsMid]);

  assert.deepEqual(S.installed, []);
  assert.deepEqual(S.configuredModels, []);
  assert.deepEqual(S.claudeAccounts, []);
  assert.equal(S.currentAccountName, '');
});

test('registered Agent worktree launches do not set strictIsolation so worktree.symlinkDirectories works', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call({ ...event, tool_use_id: 'assign-wt', isolation: 'worktree' });
  const wtStart = f.calls.find((c) => c.action === 'start' && c.body.requestId === 'assign-wt');
  assert.equal(wtStart.body.route.workspace, 'worktree');
  assert.equal(wtStart.body.route.strictIsolation, undefined);

  await f.call({ ...event, tool_use_id: 'assign-proj' });
  const projStart = f.calls.find((c) => c.action === 'start' && c.body.requestId === 'assign-proj');
  assert.equal(projStart.body.route.workspace, 'project');
  assert.equal(projStart.body.route.strictIsolation, undefined);
});

test('closing a busy chat before a queued native report reaches prompt.submit marks the receipt saved', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = { ...done('Queued while busy'), requestId: event.tool_use_id };
  await f.step();

  // agent.report returns the report text to Claude Code's queue, but the busy chat has not dequeued prompt.submit yet.
  const report = await f.dispatch('agent.report', { agentId: f.agentId, subagentType: event.subagent_type, status: 'completed', text: '' }, async e => ({ text: e.text }));
  assert.match(report.text ?? '', /Queued while busy/);
  assert.equal(f.returns.get(event.tool_use_id), 'offering', 'must not mark submitted before prompt.submit receives the notification');

  // The busy chat closes before prompt.submit runs.
  await f.end();
  assert.equal(f.returns.get(event.tool_use_id), 'saved', 'closing before delivery marks the receipt saved');
});

test('a follow-up whose native wake exceeds 4 seconds falls back to Monitor delivery', async () => {
  const f = fixture();
  await registerAgentTypes(f.host);
  await f.call(event);
  f.completion = { ...done('Turn 1 answer'), requestId: event.tool_use_id };
  await f.step();
  await f.report('completed');
  f.roster.find(a => a.id === f.agentId).taskStatus = 'completed';
  f.followup = async ({ requestId }) => response([{ id: 'agent-1', turnId: 2, state: 'running', receipt: requestId }]);
  f.host.session.send = async () => ({ isDelivered: true });
  f.env.set(summaries, 'false');

  const before = new Set(f.timers);
  const send = followUpNativeTask(f.host, 'agent-1', 'Check the other caller.');
  await flush();
  const [wait] = [...f.timers].filter(t => !before.has(t) && t.ms > 1200);
  assert.ok(wait, 'expected wake timeout timer');
  // The wake does not fire turn.start within 4 seconds.
  await wait.fire();
  assert.equal((await send)[0].turnId, 2);

  // Turn 2 finishes on the gateway; Monitor fallback must deliver the result instead of native ownership swallowing it.
  const followReq = f.calls.find(c => c.action === 'followup').body.requestId;
  f.completion = {
    requestId: followReq,
    noticeLabel: 'Sol',
    agents: [{ agentId: 'agent-1', agent: 'Sol', turn_id: 2, state: 'done', answer: 'Turn 2 via fallback' }],
  };
  await f.timer(1200)();
  assert.equal(f.returns.get(followReq), 'submitted');
  assert.equal(f.prompts.length, 1);
  assert.match(f.notes.join('\n'), /Turn 2 via fallback/);

  // A late native step/report arriving after the fallback must not duplicate delivery.
  assert.deepEqual(await f.step(), [{ kind: 'stop', stopReason: null, usage: null }]);
  assert.ok((await f.report('failed')).consumed);
  assert.equal(f.prompts.length, 1);
});
