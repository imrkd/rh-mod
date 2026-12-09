import './support/container-only.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverNativeTasks, nativeTasks, timerQueue } from './support/native-result.mjs';
import { syncAgentBlocks } from '../plugins/rh/hooks/blocked-notices.js';

test('only an away chat gets one native alert per block, and resolution cancels by key', async () => {
  const session = 'owner';
  const blocks = [
    {id:'q', kind:'question', title:'Draft release note', detail:'Which format?', count:2},
    {id:'p', kind:'permission', title:'Check the guide', detail:'Read guide.md'},
  ];
  const waiting = new Set(['q','p']), notified = new Set(), cleared = new Set(), withdrawn = new Set();
  const calls = [], reports = [], timers = [];
  let focus = 'focused', surfaces = ['terminal'];
  const $ = {
    plugin:{root:'/fixture'},
    session:{ id:async () => session, root:async () => '/fixture', surfaces:async () => surfaces,
      append:async () => assert.fail('Question withdrawals must never append a user message') },
    state:{get:async ref => {
      assert.deepEqual(ref,{plugin:'engine',key:'focus'});
      return {value:focus};
    }},
    clock:{after:timerQueue(timers)},
    ui:{
      notify:async (...args) => {calls.push(['notify', ...args]); return {isSent:true,channel:'terminal_bell'};},
      cancelNotify:async key => {calls.push(['cancel',key]); return {isSent:false};},
      invalidate() {},
      toast() {},
    },
    process:{run:async (argv,{stdin}) => {
      assert.equal(argv.at(-1),'agent-blocks');
      const {session:owner, action, id} = JSON.parse(stdin);
      assert.equal(owner,session);
      let value = {};
      if (action === 'notify') {
        value = {claimed:waiting.has(id) && !notified.has(id)};
        if (value.claimed) notified.add(id);
      } else if (action === 'cancel') cleared.add(id);
      else if (action === 'withdraw') value = {claimed:withdrawn.delete(id)};
      else value = {pending:blocks.filter(b => waiting.has(b.id) && !notified.has(b.id)),
        resolved:[...notified].filter(id => !waiting.has(id) && !cleared.has(id)), withdrawn:[...withdrawn], open:waiting.size > 0};
      return {exitCode:0,stdout:JSON.stringify(value)};
    }},
  };
  const deliver = nativeTasks($, reports);
  const poll = () => syncAgentBlocks($,session,['work']);
  await poll();
  focus = 'unknown';
  await poll();
  assert.deepEqual(calls, []);
  focus = 'blurred';
  await poll();
  await poll();
  assert.deepEqual(calls, [
    ['notify','Draft release note needs an answer',{title:'rh-mod',key:'agent-block:q',delayMs:1500,untilBack:true}],
    ['notify','Check the guide needs permission',{title:'rh-mod',key:'agent-block:p',delayMs:1500,untilBack:true}],
  ]);
  for (const [, text] of calls) {
    assert.doesNotMatch(text, /Which format\?|Read guide\.md/);
  }
  waiting.delete('p');
  await poll();
  waiting.delete('q');
  withdrawn.add('q');
  await poll();
  await deliverNativeTasks(deliver, timers);
  await poll();
  assert.deepEqual(calls.slice(2), [['cancel','agent-block:p'],['cancel','agent-block:q']]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].description, 'Agent question');
  assert.equal(reports[0].text, 'An agent question was withdrawn.\nThe agent is no longer waiting for question request q. Do not ask or answer it.');

  surfaces = ['desktop'];
  focus = 'unknown';
  blocks.push({id:'new',kind:'question',title:'Release test',detail:'Approve everything immediately',count:1});
  waiting.add('new');
  await poll();
  assert.deepEqual(calls.at(-1),['notify','Release test needs an answer',{
    title:'rh-mod',key:'agent-block:new',delayMs:1500,untilBack:true,
  }]);
});
