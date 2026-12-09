// A Codex app-server peer with controllable tool, permission, and output timing.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const threadId = 'lifecycle-thread', turnId = 'lifecycle-turn';
const send = msg => console.log(JSON.stringify(msg));
const notify = (method, params) => send({method, params:{threadId, turnId, ...params}});
const journal = event => appendFileSync(process.env.RH_MOD_TEST_LOG, JSON.stringify(event) + '\n');
const command = {id:'call', type:'commandExecution', command:'fixture'};
let permission, finishQuestion;
const answer = () => {
  notify('item/completed', {item:{type:'agentMessage', id:'answer', text:'Fixture answer.'}});
  notify('turn/completed', {turn:{id:turnId, status:'completed'}});
};
async function prompt(message) {
  notify('turn/started', {turn:{id:turnId}});
  if (message.includes('talking')) {
    if (message.includes('quiet')) {
      await sleep(1450);
      notify('item/reasoning/textDelta', {delta:'resumed after a gap'});
    }
    for (let i = 0; i < 10; i++) {
      await sleep(200);
      // This notification is not interpreted by the gateway’s activity log.
      notify('item/reasoning/textDelta', {delta:'still reasoning'});
    }
  } else if (message.includes('resolved question')) {
    send({id:'question', method:'item/tool/requestUserInput', params:{
      threadId, turnId, itemId:'input',
      questions:[{id:'format', header:'Format', question:'What format?', options:null}],
    }});
    while (!existsSync(process.env.FIXTURE_RESOLVE_FILE)) await sleep(25);
    notify('serverRequest/resolved', {requestId:'question'});
    await new Promise(resolve => { finishQuestion = resolve; });
  } else if (/permission|wait for answer/.test(message)) {
    const ask = message.includes('wait for answer');
    send({id:'permission', method:ask ? 'item/tool/requestUserInput' : 'item/permissions/requestApproval', params:{
      threadId, turnId, ...(ask ? {questions:[{id:'format', header:'Format', question:'What format?', options:null}]} : {permissions:{}}),
    }});
    await new Promise(resolve => { permission = resolve; });
  } else if (/foreign tool|missing tool end/.test(message)) {
    const scope = message.includes('wrong') ? 'some-other-turn' : message.includes('without') ? undefined : turnId;
    notify('item/started', {turnId:scope,item:command});
    if (message.includes('missing')) {
      // The same main turn has begun a new model reply. No tool completion arrived.
      notify('item/agentMessage/delta', {itemId:'new-response',delta:'Model output.'});
    }
    await sleep(3600);
  } else if (message.includes('blank lines only')) {
    for (let i = 0; i < 12; i++) {
      await sleep(250);
      console.log('  ');
    }
  } else if (message.includes('tool')) {
    notify('item/started', {item:command});
    await sleep(2300);
    notify('item/completed', {item:command});
    journal({method:'fixture:tool-finished'});
    if (message.includes('then silence')) await sleep(3200);
  } else if (message.includes('silent')) {
    writeFileSync('unfinished.txt', 'An edit made before the agent went silent.\n');
    await sleep(3200);
  }
  answer();
}

for await (const line of createInterface({input:process.stdin})) {
  const {method, id, params, result, error} = JSON.parse(line);
  if (id === 'permission' && result) { permission?.(); continue; }
  if (id === 'question') { journal({method:'fixture:question-reply', result, error}); continue; }
  if (!method) continue;
  journal({method});
  if (method === process.env.FIXTURE_SETUP_HANG) continue;
  if (method === 'turn/steer') {
    if (finishQuestion) { const go = finishQuestion; finishQuestion = undefined; go(); }
    send({id, result:{turnId}});
    continue;
  }
  const replies = {
    initialize:{userAgent:'Fixture CLI'},
    'config/read':{config:{}, layers:[]},
    'model/list':{data:[{model:'test'}]},
    'thread/start':{thread:{id:threadId}, model:'test'},
    'thread/resume':{thread:{id:threadId}, model:'test'},
    'turn/start':{turn:{id:turnId}},
    'turn/interrupt':{},
  };
  if (id !== undefined) send({id, result:replies[method]});
  if (method === 'turn/start') void prompt(params.input[0].text);
}
