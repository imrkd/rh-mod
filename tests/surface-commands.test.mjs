import './support/container-only.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { runCommand } from '../plugins/rh/hooks/commands.js';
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

test('bridge /rh opens the pane before fetching on Desktop and still returns text; terminal-only stays untouched', async () => {
  for (const args of ['', 'agents', 'settings']) {
    const {$,opens,events} = fixture({surfaces:['desktop'], placed:true});
    const result = await runCommand($, {args, origin:{kind:'bridge'}});
    assert.equal(events[0], 'ui.open');
    assert.equal(opens.at(-1).focus, true);
    assert.equal(result.isTextDisplayOnly, true);
    assert.match(result.text, /Review export API/);
  }

  const local = fixture({surfaces:['terminal'], placed:true});
  assert.deepEqual(await runCommand(local.$, {args:'', origin:{kind:'composer'}}), {});
  assert.equal(local.events[0], 'ui.open');
});

test('bridge /rh stays display-only and leaves a terminal-only host untouched, with or without arguments', async () => {
  const {$} = fixture({surfaces:['terminal','mobile'], forbidOpen:true});
  const command = async args => {
    const result = await runCommand($, {args,origin:{kind:'bridge'}});
    assert.equal(result.isTextDisplayOnly, true);
    return result.text;
  };
  const bare = await command('');
  assert.match(bare, /Review export API/);
  assert.match(bare, /Under 2\.4 or 3\.0\?/);
  assert.doesNotMatch(bare, /Draft the release note/);
  for (const args of ['agents', 'usage', 'permissions', 'stop', 'ask codex test', 'settings', 'help', 'anything'])
    assert.equal(await command(args), bare);
});

test('a local session with no surfaces receives plain, display-only status text for /rh', async () => {
  const {$} = fixture();
  $.session.surfaces = async () => [];
  for (const args of ['', 'agents', 'help']) {
    const result = await runCommand($, {args});
    assert.equal(result.isTextDisplayOnly, true);
    assert.match(result.text, /Review export API/);
    assert.doesNotMatch(result.text, /\| ---/);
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
  assert.match(result.text, /`\/rh` Agents pane/);
  assert.doesNotMatch(result.text, /Enter the API key|Reply in chat to answer/);
});
