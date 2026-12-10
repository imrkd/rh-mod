import './support/container-only.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { completeCommand, runCommand } from '../plugins/rh/hooks/commands.js';
import { panePlaced } from '../plugins/rh/hooks/pane-navigation.js';
import { paneClosed } from '../plugins/rh/hooks/session-hooks.js';
import { S } from '../plugins/rh/hooks/state.js';

function fakeClock() {
  let now = 0;
  const timers = new Set();
  return {
    after(ms, fn) {
      const entry = { at: now + ms, fn, cancelled: false };
      timers.add(entry);
      return {
        cancel() {
          entry.cancelled = true;
          timers.delete(entry);
        },
      };
    },
    every() { return { cancel() {} }; },
    pending() { return timers.size; },
    async advance(ms) {
      now += ms;
      for (const entry of [...timers].sort((a, b) => a.at - b.at)) {
        if (entry.cancelled || entry.at > now) continue;
        timers.delete(entry);
        await entry.fn();
      }
    },
  };
}

function fixture({surfaces = [], placed = false, forbidOpen = false, customAgents, summaryPermissions = []} = {}) {
  const route = {harness:'Codex',model:'gpt-6.2-sol',inSession:true};
  const agents = customAgents || [
    {...route,id:'a34f1111',brief:'Review export API',state:'running',activity:'Running npm test',turnId:13,elapsedMs:134000,created:2},
    {...route,id:'a34f2222',brief:'Update the changelog',state:'running',awaitingAnswer:true,asks:'Under 2.4 or 3.0?',created:1},
    {...route,id:'d7fc1111',brief:'Draft the release note',state:'done',outcome:{files:2,application:'in worktree'}},
  ];
  const calls = [], opens = [], asks = [], events = [], logs = [];
  const clock = fakeClock();
  S.paneVisible = false;
  S.panePending = false;
  S.paneOpenReason = '';
  const $ = {
    plugin:{root:'/plugin'},
    store:{get:async () => ({value:[]})},
    clock,
    session:{id:async () => 'text-chat', root:async () => '/project', surfaces:async () => surfaces},
    ui:{
      open:async args => {
        if (forbidOpen) assert.fail('Bridge command must leave a terminal-only or mobile-only host alone');
        events.push('ui.open');
        opens.push(args);
        return placed ? {isPlaced:true} : {isPlaced:false, reason:'no-surface'};
      },
      ask:async (title, options) => {
        if (!placed && !surfaces.length) assert.fail('Command without a control surface must not open a chooser');
        asks.push({title, options});
        const list = Array.isArray(options) ? options : options?.options || [];
        return list.includes('Allow once') ? 'Allow once' : list[0];
      },
      invalidate() {},
      log(text, opts) { logs.push({text, opts}); },
      toast() {},
    },
    process:{run:async (argv, init) => {
      const op = argv.at(-1), body = JSON.parse(init.stdin || '{}');
      events.push('gateway:' + op);
      calls.push({op,body});
      const stopTarget = agents.find(a => a.id === body.agentId) || agents[0];
      const data = {
        'chat-summary':{agents:agents.filter(a => a.state === 'running'), permissions:summaryPermissions},
        catalog:{harnesses:[{name:'Codex',found:true}]}, accounts:{profiles:[]},
        list:agents, 'active-loop':[], 'agent-models':{models:[]},
        'quota-reading':{readings:[{harness:'Codex',window:'weekly',usedPercent:92}]},
        permissions:{grants:[{adapter:'Codex',label:'Default Codex profile',project:'/project'}],
          pending:summaryPermissions.length ? summaryPermissions
            : [{id:'p1',requestId:'r1',adapter:'Codex',agent:'Review export API',agentId:agents[0].id,project:'/project',description:'Read the caller'}]},
        'permission-answer':{applied:true},
        'answer-agent':{answered:true},
        usage:{turns:2,reported:1,tokens:1000,partial:true,ledger:{harnesses:[]}},
        stop:{...stopTarget,state:'stopping'},
        activity:{run:agents[2]?.id || agents[0].id,agent:agents[2] || agents[0],events:[],turns:[{reply:'Drafted.'}],total:0},
        status:{...(agents[2] || agents[0]),turns:[{reply:'Drafted.'}]},
        start:[{id:'11112222',run:'r1',state:'running',...body.route}],
      };
      return {exitCode:0,stdout:JSON.stringify(data[op] ?? []),stderr:''};
    }},
  };
  return {$,calls,agents,opens,asks,events,logs,clock};
}

test('bridge commands open the pane before fetching on Desktop and still return text; terminal-only stays untouched', async () => {
  const {$,opens,asks,events} = fixture({surfaces:['desktop'], placed:true});
  for (const args of ['agents', 'settings', '']) {
    events.length = 0;
    const result = await runCommand($, {args, origin:{kind:'bridge'}});
    assert.equal(events[0], 'ui.open');
    assert.equal(opens.at(-1).focus, true);
    assert.equal(result.isTextDisplayOnly, true);
    assert.ok(result.text.length > 0);
  }
  const detail = await runCommand($, {args:'agents d7fc', origin:{kind:'bridge'}});
  assert.equal(detail.isTextDisplayOnly, true);
  assert.match(detail.text, /Drafted\./);
  await runCommand($, {args:'permissions', origin:{kind:'bridge'}});
  assert.ok(asks.length >= 1);

  const local = fixture({surfaces:['terminal'], placed:true});
  assert.deepEqual(await runCommand(local.$, {args:'', origin:{kind:'composer'}}), {});
  assert.equal(local.events[0], 'ui.open');
});

test('bridge commands stay display-only and leave a terminal-only host untouched', async () => {
  const {$,calls} = fixture({surfaces:['terminal','mobile'], forbidOpen:true});
  const command = async args => {
    const result = await runCommand($, {args,origin:{kind:'bridge'}});
    assert.equal(result.isTextDisplayOnly, true);
    return result.text;
  };
  assert.match(await command(''), /Review export API/);
  const listed = await command('agents');
  assert.ok(listed.indexOf('Update the changelog') < listed.indexOf('Review export API'));
  assert.match(listed, /Asks: Under 2\.4 or 3\.0\?/);
  assert.match(listed, /a34f1/);
  assert.match(listed, /Done · 2 edited files/);
  assert.doesNotMatch(listed, /not landed|worktree|branch/i);
  assert.match(await command('agents d7fc'), /Drafted\./);
  assert.match(await command('usage'), /Usage · Agents · This chat/);
  assert.match(await command('settings'), /Open Settings on the host Claude Code/);
  assert.match(await command('permissions'), /Allow once/);
  const helpText = await command('help');
  assert.match(helpText, /\/rh stop <handle>/);
  assert.doesNotMatch(helpText, /list harnesses/i);
  assert.match(helpText, /Open Harnesses or check active agents/);
  assert.match(await command('stop'), /\/rh stop a34f1/);
  assert.match(await command('stop a34f'), /ambiguous/);
  assert.equal(await command('stop a34f1'), 'Stopping Review export API (a34f1).');
  assert.deepEqual(calls.find(call => call.op === 'stop').body, {agentId:'a34f1111',expectedTurn:13,session:'text-chat'});
  for (const cmd of ['harnesses','home','project','accounts','setup','spend','stats','status','summary','clear-history','controls','?','reply','discard','sol'])
    assert.equal(await command(cmd), 'Unknown command "' + cmd + '". /rh help lists the commands.');
});

test('stop completion matches case-insensitively and suggests only pending agents, waiting first', async () => {
  const {$} = fixture();
  const at = async token => {
    const prefix = '/rh stop ', text = prefix + token;
    const result = await completeCommand($,{text,token,start:prefix.length,cursor:text.length},async () => ({suggestions:[]}));
    return result.suggestions;
  };
  const [waiting, running] = await at('CoDeX');
  assert.deepEqual([waiting.text,running.text], ['a34f2','a34f1']);
  assert.match(running.label,/Review export API/);
  assert.match(running.description,/Codex · GPT-6\.2-Sol · Running npm test/);
  assert.deepEqual(await at('a34f1'), []);
  assert.deepEqual(await at('Draft'), []);
  assert.deepEqual(await at(''), []);
  $.process.run = async () => { throw Error('offline'); };
  assert.deepEqual(await at('c'), []);
});

test('/rh ask completion omits named agents with unsupported effort', async () => {
  const {$} = fixture();
  const saved = [
    { name: 'good-agent', harness: 'Codex', model: 'gpt-6.2-sol', effort: 'high' },
    { name: 'bad-agent', harness: 'Codex', model: 'gpt-6.2-sol', effort: 'xhigh' },
  ];
  $.store.get = async () => ({ value: saved, version: 1 });
  const origRun = $.process.run;
  $.process.run = async (argv, init) => {
    if (argv.at(-1) === 'agent-models')
      return { exitCode: 0, stdout: JSON.stringify({ models: [{ harness: 'Codex', model: 'gpt-6.2-sol', efforts: ['low', 'high'] }] }), stderr: '' };
    return origRun(argv, init);
  };
  const prefix = '/rh ask ', text = prefix;
  const result = await completeCommand($, { text, token: '', start: prefix.length, cursor: text.length }, async () => ({ suggestions: [] }));
  const names = result.suggestions.map(s => s.text);
  assert.ok(names.includes('good-agent'), 'supported named agent is suggested');
  assert.equal(names.includes('bad-agent'), false, 'unsupported effort named agent is omitted');
});

test('a local session with no surfaces receives plain, display-only replies', async () => {
  const {$} = fixture();
  $.session.surfaces = async () => [];
  for (const [args, copy] of [
    ['', /Codex/], ['agents', /Review export API.*a34f1/], ['usage', /Usage · Agents · This chat/],
    ['permissions', /Pending permissions/], ['settings', /Named agents/], ['help', /\/rh help ·/],
    ['stop', /\/rh stop a34f1/],
  ]) {
    const result = await runCommand($, {args});
    assert.equal(result.isTextDisplayOnly, true);
    assert.match(result.text, copy);
    assert.doesNotMatch(result.text, /\| ---/);
  }
});

test('/rh ask parses multi-word named models without leaving model tokens in the task', async () => {
  for (const [args, expectedModel, expectedEffort, expectedMessage] of [
    ['ask glm 5.3 Review the API', 'glm-5.3', '', 'Review the API'],
    ['ask gemini 4 neon Check the docs', 'gemini-4-neon', '', 'Check the docs'],
    ['ask astra 6.2 on high Check the docs', 'gpt-6.2-astra', 'high', 'Check the docs'],
  ]) {
    const {$,calls} = fixture();
    await runCommand($, {args});
    const started = calls.find(call => call.op === 'start');
    assert.ok(started, args + ' should start an agent');
    assert.equal(started.body.route.model, expectedModel);
    assert.equal(started.body.route.effort, expectedEffort);
    assert.equal(started.body.message, expectedMessage);
  }
});

test('remote /rh skips free-text and multipart questions to offer the next choosable waiting item', async () => {
  const route = {harness:'Codex',adapter:'Codex',model:'gpt-6.2-sol',inSession:true};
  const permAgent = {...route,id:'p2222222',brief:'Publish package',state:'running',awaitingPermission:true,wants:'npm publish',created:10};
  const perm = {id:'perm-9999aaaa',requestId:'r-perm',adapter:'Codex',agent:'Codex',agentId:'p2222222',project:'/project',description:'npm publish'};
  const choosableQuestion = {...route,id:'q3333333',brief:'Pick release',state:'running',awaitingAnswer:true,asks:'2.4 or 3.0?',
    question:{id:'q-choice',questions:[{id:'rel',question:'2.4 or 3.0?',options:[{label:'2.4'},{label:'3.0'}]}]},created:10};
  const cases = [
    {
      label: 'free-text before permission',
      agents: [{...route,id:'f1111111',brief:'Configure server',state:'running',awaitingAnswer:true,asks:'Which port?',
        question:{id:'q-free',questions:[{id:'port',question:'Which port?'}]},created:20}, permAgent],
      permissions: [perm],
      expectAsk: /npm publish/,
      expectResolved: /Allow once · Publish package/,
      expectListed: /Which port\?[\s\S]*Reply in chat to answer\./,
    },
    {
      label: 'multipart before permission',
      agents: [{...route,id:'m1111111',brief:'Configure server',state:'running',awaitingAnswer:true,asks:'Which port?\n\nEnable TLS?',
        question:{id:'q-multi',questions:[
          {id:'port',question:'Which port?',options:[{label:'3000'},{label:'8080'}]},
          {id:'tls',question:'Enable TLS?',options:[{label:'Yes'},{label:'No'}]},
        ]},created:20}, permAgent],
      permissions: [perm],
      expectAsk: /npm publish/,
      expectResolved: /Allow once · Publish package/,
      expectListed: /Which port\?[\s\S]*Enable TLS\?[\s\S]*Reply in chat to answer\./,
    },
    {
      label: 'free-text before choosable question',
      agents: [{...route,id:'f1111111',brief:'Configure server',state:'running',awaitingAnswer:true,asks:'Which port?',
        question:{id:'q-free',questions:[{id:'port',question:'Which port?'}]},created:20}, choosableQuestion],
      permissions: [],
      expectAsk: /2\.4 or 3\.0\?/,
      expectResolved: /Answered Pick release: 2\.4/,
      expectListed: /Which port\?[\s\S]*Reply in chat to answer\./,
    },
    {
      label: '5-option question before permission',
      agents: [{...route,id:'o5555555',brief:'Pick region',state:'running',awaitingAnswer:true,asks:'Which region?',
        question:{id:'q-five',questions:[{id:'reg',question:'Which region?',options:['us','eu','ap','ca','au'].map(label => ({label}))}]},created:20}, permAgent],
      permissions: [perm],
      expectAsk: /npm publish/,
      expectResolved: /Allow once · Publish package/,
      expectListed: /Choices: us \/ eu \/ ap \/ ca \/ au\. Reply in chat to answer\./,
    },
    {
      label: 'multiSelect question before permission',
      agents: [{...route,id:'ms666666',brief:'Pick targets',state:'running',awaitingAnswer:true,asks:'Which targets?',
        question:{id:'q-ms',questions:[{id:'tgt',question:'Which targets?',multiSelect:true,options:[{label:'mac'},{label:'linux'}]}]},created:20}, permAgent],
      permissions: [perm],
      expectAsk: /npm publish/,
      expectResolved: /Allow once · Publish package/,
      expectListed: /Choices: mac \/ linux\. Reply in chat to answer\./,
    },
  ];
  for (const {label, agents, permissions, expectAsk, expectResolved, expectListed} of cases) {
    const {$,asks} = fixture({surfaces:['terminal'], forbidOpen:true, customAgents:agents, summaryPermissions:permissions});
    const result = await runCommand($, {args:'', origin:{kind:'bridge'}});
    assert.equal(asks.length, 1, label + ': offers chooser for first choosable waiting item');
    assert.match(asks[0].title, expectAsk, label);
    assert.match(result.text, expectResolved, label);
    assert.match(result.text, expectListed, label);
  }
});

test('bridged /rh handles a question closing mid-chooser without losing the rest of the status reply', async () => {
  const route = {harness:'Codex',adapter:'Codex',model:'gpt-6.2-sol',inSession:true};
  const choosable = {...route,id:'q3333333',brief:'Pick release',state:'running',awaitingAnswer:true,asks:'2.4 or 3.0?',
    question:{id:'q-choice',questions:[{id:'rel',question:'2.4 or 3.0?',options:[{label:'2.4'},{label:'3.0'}]}]},created:20};
  const running = {...route,id:'r4444444',brief:'Run checks',state:'running',activity:'Running unit tests',created:10};
  const {$,asks} = fixture({surfaces:['terminal'], forbidOpen:true, customAgents:[choosable, running]});
  const origRun = $.process.run;
  $.process.run = async (argv, init) => {
    if (argv.at(-1) === 'answer-agent')
      return {exitCode:1, stdout:'', stderr:'This agent is no longer waiting for an answer.'};
    return origRun(argv, init);
  };
  const result = await runCommand($, {args:'', origin:{kind:'bridge'}});
  assert.equal(asks.length, 1);
  assert.match(result.text, /question has already closed/i);
  assert.match(result.text, /Run checks/);
});

test('bridged /rh still offers the chooser and returns text when a desktop or vscode host places the pane', async () => {
  const route = {harness:'Codex',adapter:'Codex',model:'gpt-6.2-sol',inSession:true};
  const permAgent = {...route,id:'p2222222',brief:'Publish package',state:'running',awaitingPermission:true,wants:'npm publish',created:10};
  const perm = {id:'perm-9999aaaa',requestId:'r-perm',adapter:'Codex',agent:'Codex',agentId:'p2222222',project:'/project',description:'npm publish'};
  for (const surface of ['desktop', 'vscode']) {
    const {$,asks,opens} = fixture({
      surfaces:[surface],
      placed:true,
      customAgents:[permAgent],
      summaryPermissions:[perm],
    });
    const result = await runCommand($, {args:'', origin:{kind:'bridge'}});
    assert.equal(opens.length, 1, surface + ': host pane was requested');
    assert.equal(result.isTextDisplayOnly, true, surface + ': bridged command returns display-only text');
    assert.equal(asks.length, 1, surface + ': bridged command still offers the chooser');
    assert.match(asks[0].title, /npm publish/);
    assert.match(result.text, /Allow once · Publish package/);
  }
});

test('local composer no-surface /rh falls back to transcript text after a delay, uses one timer, and cancels on draw or close', async () => {
  // Never attaches: returns {} immediately, keeps one timer across repeated commands, then posts text.
  const unattached = fixture({surfaces:[], placed:false});
  const transcriptLogs = (f) => f.logs.filter(l => l.opts?.to === 'transcript');
  assert.deepEqual(await runCommand(unattached.$, {args:'', origin:{kind:'composer'}}), {});
  assert.equal(transcriptLogs(unattached).length, 0);
  assert.equal(unattached.clock.pending(), 1);
  assert.deepEqual(await runCommand(unattached.$, {args:'', origin:{kind:'composer'}}), {});
  assert.equal(unattached.clock.pending(), 1);
  await unattached.clock.advance(2999);
  assert.equal(transcriptLogs(unattached).length, 0);
  await unattached.clock.advance(1);
  assert.equal(transcriptLogs(unattached).length, 1);
  assert.match(transcriptLogs(unattached)[0].text, /Review export API/);

  // /rh agents and /rh settings also fall back if no surface attaches.
  for (const [args, expectText] of [['agents', /Review export API/], ['settings', /Named agents/]]) {
    const f = fixture({surfaces:[], placed:false});
    assert.deepEqual(await runCommand(f.$, {args, origin:{kind:'composer'}}), {});
    assert.equal(f.clock.pending(), 1);
    await f.clock.advance(3000);
    assert.equal(transcriptLogs(f).length, 1);
    assert.match(transcriptLogs(f)[0].text, expectText);
  }

  // Pane draws before timeout: timer is cleared and no fallback text is logged.
  const attached = fixture({surfaces:[], placed:false});
  assert.deepEqual(await runCommand(attached.$, {args:'', origin:{kind:'composer'}}), {});
  assert.equal(attached.clock.pending(), 1);
  panePlaced(attached.$);
  assert.equal(attached.clock.pending(), 0);
  await attached.clock.advance(10000);
  assert.equal(transcriptLogs(attached).length, 0);

  // Pane closes before timeout: timer is cleared and no fallback text is logged.
  const closed = fixture({surfaces:[], placed:false});
  assert.deepEqual(await runCommand(closed.$, {args:'', origin:{kind:'composer'}}), {});
  assert.equal(closed.clock.pending(), 1);
  paneClosed(closed.$, {}, () => ({}));
  assert.equal(closed.clock.pending(), 0);
  await closed.clock.advance(10000);
  assert.equal(transcriptLogs(closed).length, 0);
});

test('/rh stop accepts the short handle printed by remote /rh when a finished agent shares its prefix', async () => {
  const route = {harness:'Codex',adapter:'Codex',model:'gpt-6.2-sol',inSession:true};
  const finished = {...route,id:'a34f1111',brief:'Earlier task',state:'done',created:1};
  const running = {...route,id:'a34f2222',brief:'Current task',state:'running',activity:'Running tests',turnId:7,created:2};
  const {$,calls} = fixture({
    surfaces:['terminal'],
    forbidOpen:true,
    customAgents:[finished, running],
  });
  const summary = await runCommand($, {args:'', origin:{kind:'bridge'}});
  const match = summary.text.match(/\/rh stop ([0-9a-f]+)/i);
  assert.ok(match, 'remote summary should print a stop command');
  assert.equal(match[1], 'a34f');
  const stopped = await runCommand($, {args:'stop ' + match[1], origin:{kind:'bridge'}});
  assert.doesNotMatch(stopped.text, /ambiguous/);
  assert.match(stopped.text, /Stopping Current task/);
  assert.deepEqual(calls.find(c => c.op === 'stop')?.body, {agentId:'a34f2222',expectedTurn:7,session:'text-chat'});

  // A finished agent can still be queried by a unique handle, and two matching finished agents remain ambiguous.
  const onlyDone = fixture({
    surfaces:['terminal'],
    forbidOpen:true,
    customAgents:[
      {...route,id:'d7fc1111',brief:'First done',state:'done',created:1},
      {...route,id:'d7fc2222',brief:'Second done',state:'done',created:2},
    ],
  });
  assert.match((await runCommand(onlyDone.$, {args:'stop d7fc', origin:{kind:'bridge'}})).text, /ambiguous/);
  assert.match((await runCommand(onlyDone.$, {args:'stop d7fc1', origin:{kind:'bridge'}})).text, /First done.*Done\./);
});

test('bridged /rh skips secret questions instead of prompting or echoing answers in chat', async () => {
  const route = {harness:'Codex',adapter:'Codex',model:'gpt-6.2-sol',inSession:true};
  const secretAgent = {
    ...route, id:'sec99999', brief:'Deploy release', state:'running',
    awaitingAnswer:true, awaitingSecretAnswer:true, asks:'Enter the API key',
    question:{id:'q-sec', questions:[{id:'key', question:'Enter the API key', isSecret:true, options:[{label:'Key A'}, {label:'Key B'}]}]},
    created:20,
  };
  const {$, asks} = fixture({surfaces:['terminal'], forbidOpen:true, customAgents:[secretAgent]});
  const result = await runCommand($, {args:'', origin:{kind:'bridge'}});
  assert.equal(asks.length, 0, 'never opens a chat chooser for a secret question');
  assert.match(result.text, /Waiting for a secret answer/i);
  assert.match(result.text, /\/rh agents/);
  assert.doesNotMatch(result.text, /Enter the API key|Reply in chat to answer/);
});
