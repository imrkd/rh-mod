import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { announceFinish, announceQuestion, finishNotice, forgetFinishNotices } from '../plugins/rh/hooks/finish-notices.js';

const notification = (id, payload) => ({
  origin:{kind:'task-notification'},
  text:'<task-notification>\n<task-id>' + id + '</task-id>\n<event>' + payload + '</event>\n</task-notification>',
});

function fixture({early = false, queue = false, deny, startGate, stopDenied, lower, owner = 'chat'} = {}) {
  const calls = [], timers = [];
  let event, emit, done;
  const acknowledged = [];
  const delivered = new Promise(resolve => { done = resolve; });
  const $ = {
    plugin:{root:'/plugin'},
    session:{id:async () => owner, append:async () => assert.fail('The payload belongs only to the accepted prompt')},
    process:{run:async (argv,{stdin}) => {
      assert.equal(argv.at(-1),'chat-return');
      const {action,requestId} = JSON.parse(stdin);
      assert.equal(requestId,'receipt');
      assert.ok(['submitted','saved','release'].includes(action));
      acknowledged.push(action === 'submitted');
      done(action === 'submitted');
      return {exitCode:0,stdout:'{"recorded":true}'};
    }},
    ui:{invalidate() {},toast() {}},
    clock:{after:(ms, callback) => {
      const timer = {ms,callback,cancel:() => { timer.cancelled = true; }};
      timers.push(timer);
      return timer;
    }},
    tool:{call:async input => {
      calls.push(input);
      if (input.tool === 'TaskStop') return stopDenied ? {deny:'Already ended'} : {};
      assert.equal(input.tool,'Monitor');
      if (deny) return {deny};
      const payload = execFileSync('sh',['-c',input.command.replace(/; sleep 30$/,'')],{encoding:'utf8'}).trim();
      emit = () => {
        event = finishNotice($,notification('owned-monitor',payload), e => {
          calls.push(e);
          return lower ? lower(e) : {text:e.text};
        });
        return event;
      };
      if (!queue && early) { emit(); await tick(); }
      else if (!queue) setImmediate(emit);
      if (startGate) await startGate;
      return {result:{taskId:'owned-monitor'}};
    }},
  };
  return {$,calls,timers,delivered,acknowledged,emit:() => emit(),get event() { return event; }};
}

function announce(f, line = 'Done') {
  const started = announceFinish(f.$,{session:'chat',root:'/project',requestId:'receipt'},line,'Private answer.');
  return {started,delivered:f.delivered,acknowledged:f.acknowledged};
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const atFiveSeconds = async f => {
  for (const timer of f.timers.filter(t => t.ms === 5000 && !t.cancelled)) await timer.callback();
  await tick();
};

for (const early of [false,true]) test('exactly one private Monitor wake when its event arrives ' + (early ? 'before' : 'after') + ' the tool returns', async () => {
  const f = fixture({early});
  const {$,calls,timers} = f;
  const label = "O'Reilly $(echo not-executed)\nfinished.";
  assert.equal(finishNotice($,notification('unrelated','Done'),() => assert.fail('not ours')),undefined);
  const {delivered} = announce(f,label);
  assert.ok(await delivered);
  assert.equal(calls[0].tool,'Monitor');
  assert.doesNotMatch(calls[0].command,/Private answer|not-executed|sleep 0\.25/);
  const event = calls[1];
  assert.match(event.text,/<event>O'Reilly \$\(echo not-executed\) finished\.<\/event>/);
  assert.doesNotMatch(event.text,/Private answer|rh-mod-return-/);
  assert.deepEqual(event.context,['Private answer.']);
  assert.deepEqual(await f.event,{text:event.text});
  const [stop] = timers.filter(t => !t.cancelled);
  assert.equal(stop.ms,100);
  await stop.callback();
  assert.deepEqual(calls[2],{tool:'TaskStop',task_id:'owned-monitor'});
  await forgetFinishNotices($,'chat');
});

test('a refused Monitor does not leave a hidden answer or wake another chat', async () => {
  const refused = fixture({deny:'Monitor unavailable'});
  assert.equal(await announce(refused).delivered,false);
  assert.deepEqual(refused.calls.map(c => c.tool),['Monitor']);
  const closed = fixture({owner:'another chat'});
  assert.equal(await announce(closed).delivered,false);
  assert.deepEqual(closed.calls,[]);
});

test('a queued Monitor still attaches its findings after the conversation was busy for five seconds', async () => {
  const f = fixture({queue:true});
  const announced = announce(f);
  try {
    await announced.started;
    await atFiveSeconds(f);
    assert.deepEqual(announced.acknowledged,[]);
    const event = await f.emit();
    assert.match(event?.text ?? '', /<event>Done<\/event>/);
    assert.deepEqual(f.calls.find(c => c.context)?.context,['Private answer.']);
    assert.ok(await announced.delivered);
  } finally { await forgetFinishNotices(f.$,'chat'); }
});

test('a lower prompt hook holding the matched event does not mark its receipt saved', async () => {
  let accept;
  const f = fixture({lower:e => new Promise(resolve => { accept = () => resolve({text:e.text}); })});
  const announced = announce(f);
  await tick();
  await tick();
  assert.ok(accept,'the lower prompt hook received the rewritten event');
  await atFiveSeconds(f);
  assert.deepEqual(announced.acknowledged,[]);
  accept();
  try {
    assert.ok(await announced.delivered,'the completed delivery is acknowledged');
    assert.match((await f.event).text,/<event>Done<\/event>/);
  } finally { await forgetFinishNotices(f.$,'chat'); }
});

test('an unmatched nonce is dropped and a denied stop still suppresses its Monitor exit', async () => {
  const f = fixture({stopDenied:true});
  try {
    await announce(f).delivered;
    await f.timers.find(t => t.ms === 100).callback();
    const exit = notification('owned-monitor','');
    exit.text = exit.text.replace('<event></event>','<status>completed</status>\n<summary>Monitor "Agent result" stream ended</summary>');
    assert.ok(finishNotice(f.$,exit,() => assert.fail('a denied stop still owns its exit')).drop);
    const stale = notification('another-monitor','rh-mod-return-4d5fa3db-3b49-461a-aaec-c3e641c45273');
    assert.ok(finishNotice(f.$,stale,() => assert.fail('an unmatched nonce is not model input'))?.drop);
  } finally { await forgetFinishNotices(f.$,'chat'); }
});

test('a Monitor that never starts times out, and a late start cannot leak its marker', async () => {
  let release;
  const f = fixture({queue:true,startGate:new Promise(resolve => { release = resolve; })});
  try {
    const announced = announce(f);
    await tick();
    await atFiveSeconds(f);
    assert.equal(await announced.delivered,false);
    release();
    await tick();
    assert.ok((await f.emit()).drop);
    assert.deepEqual(f.calls.at(-1),{tool:'TaskStop',task_id:'owned-monitor'});
    assert.deepEqual(announced.acknowledged,[false]);
  } finally { await forgetFinishNotices(f.$,'chat'); }
});

test('only the exit of the owned Monitor with no event saves its receipt', async () => {
  const f = fixture({queue:true});
  const announced = announce(f);
  try {
    await announced.started;
    const exit = id => ({origin:{kind:'task-notification'},text:`<task-notification>\n<task-id>${id}</task-id>\n<status>failed</status>\n</task-notification>`});
    assert.equal(finishNotice(f.$,exit('someone-else'),() => {}),undefined);
    assert.deepEqual(announced.acknowledged,[]);
    assert.ok((await finishNotice(f.$,exit('owned-monitor'),() => assert.fail('our own Monitor exit is private'))).drop);
    assert.equal(await announced.delivered,false);
  } finally { await forgetFinishNotices(f.$,'chat'); }
});

test('announceQuestion delivers question data through Monitor context without chat-return writes', async () => {
  const toasts = [];
  const f = fixture();
  f.$.process.run = async () => assert.fail('announceQuestion must not call chat-return');
  f.$.ui.toast = text => toasts.push(text);
  await announceQuestion(f.$, 'chat', 'An agent has a question about its assignment.', 'Question payload');
  await tick();
  assert.equal(f.calls[0].tool, 'Monitor');
  assert.equal(f.calls[0].description, 'Agent question');
  assert.doesNotMatch(f.calls[0].command, /Question payload/);
  assert.match(f.calls[1].text, /<event>An agent has a question about its assignment\.<\/event>/);
  assert.deepEqual(f.calls[1].context, ['Question payload']);
  assert.deepEqual(toasts, []);
  await forgetFinishNotices(f.$, 'chat');

  const refused = fixture({ deny: 'Monitor unavailable' });
  refused.$.process.run = async () => assert.fail('refused question must not call chat-return');
  refused.$.ui.toast = text => toasts.push(text);
  await announceQuestion(refused.$, 'chat', 'An agent has a question about its assignment.', 'Question payload');
  assert.match(toasts[0], /agent question.*Agents pane/i);
});

test('closing a busy chat before a queued Monitor notice reaches it releases the receipt instead of marking it saved', async () => {
  const actions = [], toasts = [];
  const f = fixture({ queue: true });
  f.$.ui.toast = text => toasts.push(text);
  f.$.process.run = async (argv, { stdin }) => {
    assert.equal(argv.at(-1), 'chat-return');
    actions.push(JSON.parse(stdin).action);
    return { exitCode: 0, stdout: '{"recorded":true}' };
  };
  const announced = announce(f);
  await announced.started;
  assert.deepEqual(actions, [], 'receipt is still offering while queued in a busy chat');
  await forgetFinishNotices(f.$, 'chat');
  assert.deepEqual(actions, ['release']);
  assert.deepEqual(toasts, []);
});
