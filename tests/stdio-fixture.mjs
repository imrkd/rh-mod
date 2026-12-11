// Protocol fixture for the three built-in commands. It never starts a model or opens a socket.
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fixtureEdits } from './fixture-edits.mjs';
import { antigravitySteps, codexSteps, editorSteps } from './fixture-steps.mjs';
import { oversized as largeLine } from './fixture-oversize.mjs';
const harness = process.argv[2],
  codex = harness === 'Codex',
  log = process.env.RH_MOD_TEST_LOG || '/dev/null';
const send = (m) => console.log(JSON.stringify(codex ? m : { jsonrpc: '2.0', ...m }));
const notify = (method, params) => send({ method, params });
const oversized = (message, split) =>
  largeLine(codex || message.event ? message : { jsonrpc: '2.0', ...message }, split);
let session = 'test-thread-' + harness,
  turn = 'agent-turn',
  resumed = false,
  held = false;
const splitPicker = harness === 'agy' && process.env.RH_MOD_TEST_AGY_PICKER === '1';
const verifiedEditor = harness === 'agy' && process.env.FIXTURE_AGY_VERIFIED_EDITOR === '1';
const liveApproval = 'fixture:approval-live';
const approvalCommand = 'git status';
const neon = 'gemini-4-neon';
const settings = harness === 'OpenCode'
  ? { model: 'test', mode: 'plan' }
  : { model: 'gemini-3.1-pro', thought_level: 'low', mode: 'default' };
const neonEfforts = ['low', 'medium', 'high', 'xhigh'];
let waitingPrompt, deniedThenQuiet;
let reloadWitness;
let oversizedSteer, completeOversizedRequest;
const codexAnswer = (text = 'Codex fixture answer') => {
  notify('item/completed', { threadId:session, turnId:turn,
    item:{id:'answer',type:'agentMessage',phase:'final_answer',text} });
  notify('turn/completed', { threadId:session, turn:{id:turn,status:'completed'} });
};
const codexLargeTool = async (id, split) => {
  notify('item/started', {threadId:session,turnId:turn,
    item:{id,type:'commandExecution',command:'print fixture output',status:'inProgress'}});
  await oversized({method:'item/completed',params:{threadId:session,turnId:turn,
    item:{id,type:'commandExecution',status:'completed',aggregatedOutput:'FIXTURE_OVERSIZED_BODY'}}}, split);
};
if (harness === 'OpenCode' && process.argv.slice(3).join(' ') === 'api --standalone GET /api/experimental/usage/limits') {
  console.log(JSON.stringify({location:{directory:process.cwd()}, data:null}));
  process.exit(0);
}
if (harness === 'OpenCode' && process.argv.slice(3).join(' ') === 'api --standalone GET /api/model') {
  console.log(process.env.RH_MOD_TEST_OPENCODE_API_MODELS || JSON.stringify({location:{directory:process.cwd()}, data:[
    {providerID:'zai',id:'glm-5.3',modelID:'glm-5.3',cost:[{input:1.7,output:4.8}]},
    {providerID:'relay',id:'glm-5.3',modelID:'glm-5.3',cost:[{input:0,output:0}]},
  ]}));
  process.exit(0);
}
if (harness === 'OpenCode' && process.argv[3] === '--standalone' && process.argv[4] === 'api' &&
    existsSync('.fixture-large-history')) {
  const path = process.argv[6];
  const delivered = existsSync('.fixture-delivered');
  const body = path.includes('/message?') ? {data:[
    ...(delivered ? [{id:'correction',type:'user',text:readFileSync('.fixture-delivered','utf8')}] : []),
    {payload:{toolOutput:'x'.repeat(17 * 1024 * 1024)}, type:'tool', id:'head'},
  ]} : {data:[]};
  await new Promise(resolve => process.stdout.write(JSON.stringify(body), resolve));
  process.exit(0);
}
if (harness === 'agy' && process.argv.slice(3).join(' ') === 'usage --json') {
  console.log(JSON.stringify({command:{data:{groups:[]}}}));
  process.exit(0);
}
if (harness === 'agy' && process.argv.includes('/permissions') && process.env.FIXTURE_SETUP_HANG === 'permissions') {
  appendFileSync(log, JSON.stringify({harness,method:'native-permissions'}) + '\n');
  await new Promise(() => setInterval(() => {}, 1000));
}
if (harness === 'OpenCode' && process.argv[3] === 'models') {
  console.log(process.env.RH_MOD_TEST_OPENCODE_MODELS || 'zai/glm-5.3\nrelay/glm-5.3');
  process.exit(0);
}
if (harness === 'OpenCode' && process.argv[3] === 'serve') {
  const {createServer} = await import('node:http');
  const values = {'/api/location':{directory:process.cwd(),project:{id:'fixture'}},'/api/agent':{data:[]},'/api/config':[], '/api/permission/saved':{data:[]}};
  const expected = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_SERVER_PASSWORD).toString('base64');
  const server = createServer((req,res) => {
    res.writeHead(req.headers.authorization === expected && Object.hasOwn(values,req.url) ? 200 : 403);
    res.end(JSON.stringify(values[req.url] ?? {}));
  });
  if (process.env.FIXTURE_WORKSPACE_DELAY) {
    appendFileSync(log, JSON.stringify({harness,method:'workspace-serve',cwd:process.cwd()}) + '\n');
    await new Promise(resolve => setTimeout(resolve, Number(process.env.FIXTURE_WORKSPACE_DELAY)));
  }
  server.listen(0,'127.0.0.1',() => console.log(JSON.stringify({url:'http://127.0.0.1:' + server.address().port})));
  process.stdin.resume();
  process.stdin.on('end',() => server.close());
  await new Promise(done => server.once('close',done));
  process.exit(0);
}
if (splitPicker && process.argv[3] === 'models') {
  console.log(
    neonEfforts
      .map((level) => neon + '-' + level + '\tGemini 4 Neon (' + level.toUpperCase() + ')')
      .concat(process.env.RH_MOD_TEST_AGY_CLAUDE_VARIANTS === '1'
        ? ['claude-opus-5-5-high\tClaude Opus 5.5 (High)', 'claude-opus-5-5-low\tClaude Opus 5.5 (Low)'] : [])
      .join('\n'),
  );
  process.exit(0);
}
if (harness === 'agy' && process.argv.includes('--input-format')) {
  const arg = flag => process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag)+1] : null;
  const model = arg('--model'), effort = arg('--effort'), conversation = arg('--conversation');
  if (effort && (model === 'test' || !neonEfforts.includes(effort))) {
    console.error('Available: low, medium, high, xhigh');
    process.exit(1);
  }
  for await (const line of createInterface({input:process.stdin})) {
    const message = JSON.parse(line).message.content;
    appendFileSync(log, JSON.stringify({harness,method:'antigravity-prompt',params:{model,effort,sessionId:conversation,message}}) + '\n');
    if (process.env.FIXTURE_SETUP_HANG === 'init') await new Promise(() => setInterval(() => {}, 1000));
    if (process.env.FIXTURE_SETUP_HANG) appendFileSync(log, JSON.stringify({harness,method:'antigravity-init'}) + '\n');
    console.log(JSON.stringify({event:'init',init:{cwd:process.cwd(),model}}));
    console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:session,step_type:'user_input',state:'DONE'}}));
    if (message.includes(liveApproval)) {
      const directory = arg('--add-dir'), name = 'run_command', args = {CommandLine:approvalCommand};
      console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:session,step_type:'tool',state:'ACTIVE',
        step_index:4, tool_name:name, tool_info:{name,parameters:args}}}));
      const config = JSON.parse(readFileSync(directory + '/.agents/hooks.json','utf8'));
      const {command} = Object.values(config)[0].PreToolUse[0].hooks[0];
      const result = execFileSync('/bin/sh', ['-c', command], {encoding:'utf8', input:JSON.stringify({
        hookEventName:'PreToolUse', cwd:process.cwd(), workspacePaths:[process.cwd(),directory],
        conversationId:session, stepIdx:4, toolCall:{name,id:'fixture-command',args},
      })});
      appendFileSync(log, JSON.stringify({harness,method:'permission-result',params:JSON.parse(result)}) + '\n');
      await new Promise(()=>setInterval(()=>{},1000));
    }
    if (message.includes('fixture:lost-tool')) {
      console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:session,step_type:'tool',step_index:4,state:'ACTIVE',
        tool_name:'read_file',tool_info:{name:'read_file',parameters:{Path:'notes'}}}}));
      console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:session,step_type:'agent_response',step_index:5,text_delta:'New inference.'}}));
      await new Promise(resolve => setTimeout(resolve, 3600));
    }
    if (message.includes('fixture:close-output')) {
      console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:session,step_type:'agent_response',text_delta:'Partial assessment'}}));
      break;
    }
    fixtureEdits(message);
    if (message.includes('fixture:oversized-tool')) {
      const tool = {conversation_id:session,step_type:'tool',step_index:8,tool_name:'read_file'};
      console.log(JSON.stringify({event:'step_update',step_update:{...tool,state:'ACTIVE',
        tool_info:{name:'read_file',parameters:{Path:'big.log'}}}}));
      await oversized({event:'step_update',step_update:{...tool,state:'DONE',output:'FIXTURE_OVERSIZED_BODY'}});
    }
    if (message.includes('fixture:oversized-native-result')) {
      console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:session,step_type:'agent_response',text_delta:'Partial assessment'}}));
      await oversized({event:'result',result:{conversation_id:session,status:'SUCCESS',response:'FIXTURE_OVERSIZED_BODY'}});
      await new Promise(() => setInterval(() => {}, 1000)); // No EOF to rescue a dropped terminal frame.
    }
    if (message.includes('fixture:step-usage'))
      console.log(JSON.stringify({event:'step_update',step_update:{conversation_id:session,step_type:'agent_response',step_index:1,state:'DONE',
        text_delta:'Checking.', usage:{input_tokens:1200, cache_read_tokens:48000, output_tokens:300}}}));
    if (message.includes('fixture:steps')) antigravitySteps((line) => console.log(JSON.stringify(line)), session);
    const agyGate = message.match(/fixture:until=(\S+)/)?.[1];
    while (agyGate && !existsSync(agyGate)) await new Promise(resolve => setTimeout(resolve, 20));
    if (process.env.RH_MOD_TEST_ANSWER_DELAY_MS) await new Promise(resolve=>setTimeout(resolve,Number(process.env.RH_MOD_TEST_ANSWER_DELAY_MS)));
    if (message.includes('keep waiting')) await new Promise(()=>setInterval(()=>{},1000));
    const usage = message.includes('fixture:step-usage') || message.includes('fixture:end-usage')
      ? {input_tokens:245609, cache_read_tokens:5602763, output_tokens:40129}
      : message.includes('fixture:usage')
      ? {input_tokens:160, output_tokens:20, ...(message.includes('fixture:zero-cache') ? {cache_read_tokens:0} : {})}
      : undefined;
    console.log(JSON.stringify({event:'result',result:{conversation_id:session,status:'SUCCESS',response:harness+' fixture answer',usage}}));
  }
  process.exit(0);
}
function configOptions() {
  const allowed = harness === 'OpenCode' ? {
    model: ['test', ...(process.env.RH_MOD_TEST_OPENCODE_MODELS || 'zai/glm-5.3\nrelay/glm-5.3').split(/\s+/)],
    mode: ['plan', 'build'],
  } : {
    model: ['gemini-3.1-pro', neon],
    thought_level: settings.model === neon ? neonEfforts : ['low', 'high'],
    mode: ['default', 'plan','accept-edits'],
  };
  return Object.entries(allowed).map(([id, values]) => ({
    id,
    category: id,
    currentValue: settings[id],
    options: values.map((value) => ({ value, name: value })),
  }));
}
for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line),
    p = m.params || {};
  if (m.id === 'oversized-request' && !m.method && completeOversizedRequest) {
    appendFileSync(log, JSON.stringify({harness, method:'oversized-request-reply', error:m.error}) + '\n');
    completeOversizedRequest();
    completeOversizedRequest = undefined;
    continue;
  }
  if (m.id === 'approval' && !m.method) {
    appendFileSync(log, JSON.stringify({harness,method:'permission-result',params:m.result}) + '\n');
    const allowed = codex ? m.result?.decision === 'accept' : m.result?.outcome?.optionId === 'only-once';
    if (held) continue;
    if (codex) notify('turn/completed',{threadId:session,turn:{id:turn,status:allowed?'completed':'failed',items:allowed?[{type:'agentMessage', phase:'final_answer',text:'Permission fixture answer'}]:[]}});
    else {
      if (!allowed && deniedThenQuiet) {
        setTimeout(() => send({id:waitingPrompt,result:{stopReason:'end_turn'}}), 3600);
        continue;
      }
      if (allowed) notify('session/update',{sessionId:session,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Permission fixture answer'}}});
      send({id:waitingPrompt,result:{stopReason:'end_turn'}});
    }
    continue;
  }
  if (m.id === 'question' && !m.method) {
    appendFileSync(log, JSON.stringify({harness,method:'question-result',params:m.result}) + '\n');
    const secretAnswer = m.result?.answers?.token?.answers?.[0];
    if (secretAnswer !== undefined) {
      notify('turn/completed',{threadId:session,turn:{id:turn,status:'completed',items:[{type:'agentMessage',phase:'final_answer',text:'Authenticated with secret (' + secretAnswer.length + ' chars)'}]}});
      continue;
    }
    const answer = m.result?.answers?.format?.answers?.[0];
    notify('turn/completed',{threadId:session,turn:{id:turn,status:'completed',items:[{type:'agentMessage',phase:'final_answer',text:'Agent used ' + answer}]}});
    continue;
  }
  if (!m.method) continue;
  appendFileSync(log, JSON.stringify({ harness, method: m.method, params: p }) + '\n');
  if (m.method === process.env.FIXTURE_SETUP_HANG) continue;
  const reply = (result) => send({ id: m.id, result });
  if (m.method === 'account/read') reply({account:null});
  if (m.method === 'account/rateLimits/read') reply({});
  if (m.method === 'config/read') reply({config:{},layers:[]});
  if (m.method === 'model/list') {
    const name = p.cursor ? 'gpt-6.2-astra' : 'gpt-6.2-sol';
    reply({data:[{model:name,displayName:name,supportedReasoningEfforts:[{reasoningEffort:'high'}]}, ...(!p.cursor ? [{model:'test'}] : [])],nextCursor:p.cursor?null:'two'});
  }
  if (m.method === 'initialize')
    reply(
      codex
        ? { userAgent: 'test' }
        : {
            protocolVersion: 1,
            ...(verifiedEditor ? {agentInfo:{name:'Antigravity ACP Server',version:'1.5.25'}} : {}),
            agentCapabilities:
              verifiedEditor ? {sessionCapabilities:{close:{},resume:{}}} :
                harness === 'agy' ? { loadSession: true } : { sessionCapabilities: { resume: {} } },
          },
    );
  if (m.method === 'thread/start' || m.method === 'thread/resume')
    reply({ thread: { id: p.threadId || session }, model: p.model || 'test',
      sandbox: { type: p.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', writableRoots: [], networkAccess: false },
      approvalPolicy: p.approvalPolicy, approvalsReviewer: p.approvalsReviewer });
  if (m.method === 'turn/steer') {
    if (!held || p.expectedTurnId !== turn || p.threadId !== session) {
      send({id:m.id,error:{code:-32602,message:'No active turn'}});
      continue;
    }
    held = false;
    if (oversizedSteer) {
      await oversized({id:m.id,result:{turnId:turn,extra:'FIXTURE_OVERSIZED_BODY'}});
      codexAnswer();
      continue;
    }
    reply({turnId:turn});
    if (reloadWitness) notify('item/completed',{threadId:session,turnId:turn,
      item:{id:'after-reload',type:'agentMessage',phase:'commentary',text:'Checking the corrected error path.'}});
    notify('turn/completed',{threadId:session,turn:{id:turn,status:'completed',items:[{type:'agentMessage',phase:'final_answer',text:'Applied ' + p.input[0].text}]}});
  }
  if (m.method === 'turn/start') {
    reloadWitness = p.input[0].text.includes('fixture:reload-witness');
    oversizedSteer = p.input[0].text.includes('fixture:oversized-reply');
    fixtureEdits(p.input[0].text);
    if (p.input[0].text.includes('fixture:disconnect-at-dispatch')) {
      process.stdout.end();
      continue;
    }
    if (p.input[0].text.includes('fixture:oversized-start-reply'))
      await oversized({id:m.id,result:{turn:{id:turn,items:'FIXTURE_OVERSIZED_BODY'}}});
    else reply({ turn: { id: turn } });
    notify('turn/started', { threadId: session, turn: { id: turn } });
    if (p.input[0].text.includes('fixture:fail')) {
      // The harness reports that the turn failed after the agent had edited files.
      notify('turn/completed', { threadId: session, turn: { id: turn, status: 'failed', error: { message: 'Fixture turn failed' } } });
      continue;
    }
    if (p.input[0].text.includes('fixture:question')) {
      const secret = p.input[0].text.includes('fixture:question-secret');
      const withOptions = p.input[0].text.includes('fixture:question-options');
      const card = p.input[0].text.includes('fixture:question-card');
      const large = p.input[0].text.includes('fixture:question-large');
      const options = ['Markdown','Plain text','HTML',...(large ? ['PDF','JSON'] : [])].map(label =>
        ({label,description:'Use ' + label + ' for the release note.'}));
      const questions = secret ? [
        {id:'token',header:'Token',question:'Enter the deployment token.',isOther:false,isSecret:true,options:null},
      ] : withOptions || large || card ? [
        {id:'format',header:'Format',question:'What format should I use?',isOther:large,isSecret:false,options},
        ...(card ? [] : [{id:'section',header:'Section',question:'Which release section should this go under?\n' +
          (large ? 'Keep the release note with the rest of the changes. '.repeat(8) + 'Use the exact section title.' : 'Give the exact title.'),
          isOther:false,isSecret:false,options:null}]),
      ] : [{id:'format',header:'Format',question:'What format should I use?',isOther:false,isSecret:false,options:null}];
      send({id:'question',method:'item/tool/requestUserInput',params:{threadId:session,turnId:turn,
        itemId:'input',isBlocking:true,autoResolutionMs:null,questions}});
      if (p.input[0].text.includes('fixture:question-fails')) setTimeout(() =>
        notify('turn/completed',{threadId:session,turn:{id:turn,status:'failed',error:{message:'Agent lost its input request.'}}}), 3000);
      continue;
    }
    if (p.input[0].text.includes(liveApproval)) {
      held = true;
      notify('item/started', {threadId:session,turnId:turn,item:{id:'command',type:'commandExecution',command:approvalCommand}});
      send({id:'approval',method:'item/commandExecution/requestApproval',params:{threadId:session,turnId:turn,command:approvalCommand}});
      continue;
    }
    if (p.input[0].text.includes('fixture:permission')) {
      send({id:'approval',method:'item/commandExecution/requestApproval',params:{threadId:session,turnId:turn,command:'git status',cwd:process.cwd()}});
      continue;
    }
    if (p.input[0].text.includes('fixture:close-output')) {
      // Remain alive with stdin open: the RPC pipe, not process exit, ends the turn.
      process.stdout.end();
      continue;
    }
    if (p.input[0].text.includes('fixture:many-model-requests')) {
      const last = {inputTokens:125000, cachedInputTokens:100000, outputTokens:70};
      for (let i = 1; i <= 400; i++) notify('thread/tokenUsage/updated', {
        threadId:session, turnId:turn, tokenUsage:{last,
          total:{inputTokens:i*125000, cachedInputTokens:i*100000, outputTokens:i*70}},
      });
    } else if (p.input[0].text.includes('fixture:cached-heavy')) {
      notify('thread/tokenUsage/updated', {
        threadId: session,
        turnId: turn,
        tokenUsage: { total: { inputTokens: 141431 + 2954624, cachedInputTokens: 2954624, outputTokens: 10919 } },
      });
    } else notify('thread/tokenUsage/updated', {
      threadId: session,
      turnId: turn,
      tokenUsage: { total: { inputTokens: 180, cachedInputTokens: 40, outputTokens: 25 } },
    });
    if (p.input[0].text.includes('fixture:long-log')) {
      const command = 'echo ' + 'detail-'.repeat(80) + 'END';
      notify('item/started', { threadId: session, turnId: turn,
        item: { id: 'long-step', type: 'commandExecution', command, status: 'inProgress' } });
      notify('item/completed', { threadId: session, turnId: turn,
        item: { id: 'long-step', type: 'commandExecution', command, status: 'completed', exitCode: 0 } });
      notify('item/completed', { threadId: session, turnId: turn,
        item: { id: 'long-comment', type: 'agentMessage', phase: 'commentary', text: 'Thought '.repeat(9000) + 'THE END' } });
    }
    if (p.input[0].text.includes('fixture:steps')) codexSteps(notify, session, turn, p.input[0].text.includes('keep waiting'));
    if (p.input[0].text.includes('fixture:oversized-notifications')) {
      await codexLargeTool('oversized-tool', false);
      await oversized({method:'turn/diff/updated',params:{threadId:session,turnId:turn,diff:'FIXTURE_OVERSIZED_BODY'}}, true);
      notify('item/started', {threadId:session,turnId:turn,item:{id:'after',type:'commandExecution',command:'echo after'}});
      notify('item/completed', {threadId:session,turnId:turn,item:{id:'after',type:'commandExecution',status:'completed'}});
      codexAnswer();
      continue;
    }
    if (p.input[0].text.includes('fixture:oversized-request')) {
      completeOversizedRequest = () => codexAnswer();
      await oversized({id:'oversized-request',method:'item/tool/requestUserInput',
        params:{threadId:session,turnId:turn,questions:'FIXTURE_OVERSIZED_BODY'}});
      continue;
    }
    if (p.input[0].text.includes('fixture:oversized-final-item')) {
      await oversized({method:'item/completed',params:{threadId:session,turnId:turn,
        item:{id:'answer',type:'agentMessage',phase:'final_answer',text:'FIXTURE_OVERSIZED_BODY'}}});
      const recovered = p.input[0].text.includes('fixture:final-in-completion');
      notify('turn/completed', {threadId:session,turn:{id:turn,status:'completed',items:recovered ?
        [{id:'answer',type:'agentMessage',phase:'final_answer',text:'Codex fixture answer'}] : []}});
      continue;
    }
    if (p.input[0].text.includes('fixture:oversized-completion')) {
      notify('item/completed', {threadId:session,turnId:turn,
        item:{id:'answer',type:'agentMessage',phase:'final_answer',text:'Codex fixture answer'}});
      await oversized({method:'turn/completed',params:{threadId:session,turn:{id:turn,status:'completed',items:'FIXTURE_OVERSIZED_BODY'}}});
      continue;
    }
    if (p.input[0].text.includes('keep waiting')) {
      held = true;
      continue;
    }
    const complete = () => {
      notify('item/completed', {
        threadId: session,
        turnId: turn,
        item: { type: 'agentMessage', phase: 'final_answer', text: p.input[0].text.includes('fixture:long-answer') ? 'A'.repeat(79000) + ' final passage'
          : p.input[0].text.includes('fixture:unicode-answer') ? 'begin\0' + '€'.repeat(66000) + ' end' : 'Codex fixture answer' },
      });
      notify('turn/completed', { threadId: session, turn: { id: turn, status: 'completed' } });
    };
    // The turn stays open until the test creates this file, so the test can edit the working directory meanwhile.
    const gate = p.input[0].text.match(/fixture:until=(\S+)/)?.[1];
    if (gate) {
      const timer = setInterval(() => {
        if (!existsSync(gate)) return;
        clearInterval(timer);
        complete();
      }, 20);
      continue;
    }
    complete();
  }
  if (m.method === 'turn/interrupt') {
    reply({});
    if (held)
      notify('turn/completed', { threadId: session, turn: { id: turn, status: 'interrupted' } });
  }
  if (['session/load', 'session/resume'].includes(m.method)) resumed = true;
  if (['session/new', 'session/load', 'session/resume'].includes(m.method))
    reply({
      sessionId: p.sessionId || session,
      ...(verifiedEditor ? {modes:{currentModeId:'default'}} : {}),
      configOptions: verifiedEditor ? [{id:'model',category:'model',currentValue:neon}] : splitPicker || harness === 'OpenCode'
        ? configOptions()
        : [
            { id: 'model', category: 'model', currentValue: 'test' },
            { id: 'mode', category: 'mode', currentValue: 'plan' },
          ],
    });
  if (verifiedEditor && m.method === 'session/close') reply({});
  if (m.method === '_session/steering' && existsSync('.fixture-large-history')) {
    writeFileSync('.fixture-delivered', p.prompt[0].text);
    reply({outcome:'injected'});
    notify('session/update',{sessionId:session,update:{sessionUpdate:'agent_message_chunk',
      content:{type:'text',text:'OpenCode applied the correction.'}}});
    send({id:waitingPrompt,result:{stopReason:'end_turn'}});
  }
  if (m.method === 'session/set_config_option' && (splitPicker || harness === 'OpenCode')) {
    const picker = configOptions().find((o) => o.id === p.configId);
    if (!picker?.options.some((o) => o.value === p.value))
      throw Error('Fixture received an unoffered option ' + p.value);
    settings[p.configId] = p.value;
    reply({ configOptions: configOptions() });
  }
  if (m.method === 'session/prompt') {
    const update = update => ({method:'session/update',params:{sessionId:session,update}});
    if (p.prompt[0].text.includes('fixture:oversized-tool')) {
      send(update({sessionUpdate:'tool_call',toolCallId:'big-read',kind:'read',status:'in_progress',locations:[{path:'big.log'}]}));
      await oversized(update({sessionUpdate:'tool_call_update',toolCallId:'big-read',status:'completed',rawOutput:'FIXTURE_OVERSIZED_BODY'}));
    }
    if (p.prompt[0].text.includes('fixture:oversized-answer-chunk')) {
      send(update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'First fragment. '}}));
      await oversized(update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'FIXTURE_OVERSIZED_BODY'}}));
    }
    if (p.prompt[0].text.includes('fixture:large-history')) {
      waitingPrompt = m.id;
      writeFileSync('.fixture-large-history','');
      send(update({sessionUpdate:'tool_call',toolCallId:'saved-output',kind:'read',status:'completed',locations:[{path:'large.log'}]}));
      continue;
    }
    if (p.prompt[0].text.includes('fixture:acp-orphan')) {
      const child = p.prompt[0].text.includes('child');
      notify('session/update', {sessionId:session, update:{sessionUpdate:'tool_call', toolCallId:'orphan',
        status:'in_progress', title:'Fixture tool', ...(child ? {_meta:{'opencode/child-session':true}} : {})}});
      if (!child) notify('session/update', {sessionId:session, update:{sessionUpdate:'agent_thought_chunk',
        content:{type:'text', text:'Main model resumed.'}}});
      setTimeout(() => {
        notify('session/update', {sessionId:session,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Late fixture answer.'}}});
        send({id:m.id,result:{stopReason:'end_turn'}});
      }, 3600);
      continue;
    }
    if (p.prompt[0].text.includes('fixture:close-output')) {
      notify('session/update',{sessionId:session,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Partial assessment'}}});
      process.stdout.end();
      continue;
    }
    if (p.prompt[0].text.includes('fixture:permission') || p.prompt[0].text.includes(liveApproval)) {
      waitingPrompt = m.id;
      deniedThenQuiet = p.prompt[0].text.includes('fixture:denied-quiet');
      held = p.prompt[0].text.includes(liveApproval);
      const call = held ? {toolCallId:'command',kind:'execute',title:'Run command',rawInput:{command:approvalCommand}}
        : {toolCallId:'read',kind:'read',title:'Read file',rawInput:{Path:'/other-project/guide.md' + 'x'.repeat(p.prompt[0].text.includes('fixture:permission-long') ? 9000 : 0)}};
      notify('session/update',{sessionId:session,update:{sessionUpdate:'tool_call',...call}});
      send({id:'approval',method:'session/request_permission',params:{sessionId:session,toolCall:call,options:[
        {kind:'allow_always',optionId:'forever'},{kind:'allow_once',optionId:'only-once'},{kind:'reject_once',optionId:'no'},
      ]}});
      continue;
    }
    fixtureEdits(p.prompt[0].text);
    if (p.prompt[0].text.includes('fixture:steps')) editorSteps((update) => notify('session/update', { sessionId: session, update }));
    if (process.env.RH_MOD_TEST_ANSWER_DELAY_MS)
      await new Promise((ready) => setTimeout(ready, Number(process.env.RH_MOD_TEST_ANSWER_DELAY_MS)));
    if (p.prompt[0].text.includes('fixture:failed-agent')) {
      send({id:m.id,error:{code:-32000,message:process.env.RH_MOD_TEST_HARNESS_ERROR || 'Fixture agent failed'}});
      continue;
    }
    if (p.prompt[0].text.includes('keep waiting')) {
      held = true;
      continue;
    }
    // The test can keep the turn open until it is done inspecting or editing its state.
    const gate = p.prompt[0].text.match(/fixture:until=(\S+)/)?.[1] ?? process.env.RH_MOD_TEST_ANSWER_GATE;
    while (gate && !existsSync(gate)) await new Promise((next) => setTimeout(next, 20));
    notify('session/update', {
      sessionId: session,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: p.prompt[0].text.includes('Check the other caller in parallel.')
          ? 'Second OpenCode fixture answer' : harness + ' fixture answer' },
      },
    });
    if (harness === 'OpenCode')
      notify('session/update', {
        sessionId: session,
        update: {
          sessionUpdate: 'usage_update',
          used: 205,
          size: 16384,
          cost: { amount: resumed ? 0.04 : 0.01, currency: 'USD' },
        },
      });
    if (p.prompt[0].text.includes('fixture:oversized-prompt-reply')) {
      await oversized({id:m.id,result:{stopReason:'end_turn',extra:'FIXTURE_OVERSIZED_BODY'}});
      continue;
    }
    reply({
      stopReason: 'end_turn',
      ...(harness === 'OpenCode'
        ? { usage: { inputTokens: 110, cachedWriteTokens: 30, cachedReadTokens: 40, outputTokens: 25 } }
        : {}),
    });
  }
}
