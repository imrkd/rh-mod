import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { claudeSteps } from '../fixture-steps.mjs';
import { oversized } from '../fixture-oversize.mjs';

const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const args = process.argv.slice(2);
const path = (file) => join(dir, file);
const emit = (o) => console.log(JSON.stringify(o));
const log = (row) => appendFileSync(path('calls.ndjson'), JSON.stringify(row) + '\n');
for (const key of [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'RH_MOD_FIXTURE_TOKEN',
  'OPENAI_API_KEY',
])
  assert.equal(process.env[key], undefined, key);
if (args[0] === 'auth') {
  log({ auth: args[1] });
  if (args[1] === 'login') {
    assert.deepEqual(args, ['auth', 'login', '--claudeai']);
    writeFileSync(
      path('login.json'),
      JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        email: 'owner@fixture.invalid',
        orgId: basename(dir),
      }),
    );
  } else {
    assert.deepEqual(args, ['auth', 'status', '--json']);
    while (existsSync(path('auth-hold'))) await delay(20);
    let status = { loggedIn: false, authMethod: 'none' };
    try {
      status = JSON.parse(readFileSync(path('login.json')));
    } catch {}
    emit(status);
  }
} else {
  assert(args.includes('--print'));
  assert(!args.includes('--dangerously-skip-permissions'));
  const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const resume = !!flag('--resume');
  const sid = flag('--resume') || flag('--session-id');
  const lines = createInterface({ input:process.stdin })[Symbol.asyncIterator]();
  const packet = JSON.parse((await lines.next()).value);
  if (packet.type === 'control_request' && packet.request.subtype === 'get_usage') {
    assert.equal(packet.request.skip_behaviors, true);
    assert.equal(flag('--tools'), '');
    log({usageReport:true, at:Date.now()});
    if (existsSync(path('usage-unavailable'))) process.exit(1);
    while (existsSync(path('usage-hold'))) await delay(20);
    if (existsSync(path('usage-unavailable'))) process.exit(1);
    let plan = null;
    let sequence;
    try { sequence = JSON.parse(readFileSync(path('usage-sequence.json'), 'utf8')); } catch {}
    if (Array.isArray(sequence) && sequence.length) {
      plan = sequence.shift();
      writeFileSync(path('usage-sequence.json'), JSON.stringify(sequence));
    } else {
      try { plan = JSON.parse(readFileSync(path('usage-test.json'), 'utf8')); } catch {}
    }
    // The real CLI does not fetch figures when nonessential traffic is disabled.
    if (process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) plan = plan?.subtype ? plan : null;
    const response = plan?.subtype ? plan : {subtype:'success',
      response:{rate_limits_available:!!plan, rate_limits:plan,
        ...(plan?.subscription_type ? {subscription_type:plan.subscription_type} : {})}};
    emit({type:'control_response', response:{request_id:packet.request_id, ...response}});
    log({usageReply:true});
    process.exit(0);
  }
  if (packet.type === 'control_request' && packet.request.subtype === 'initialize') {
    if (existsSync(path('picker-hold'))) {
      log({pickerPid:process.pid});
      while (existsSync(path('picker-hold'))) await delay(30);
    }
    if (existsSync(path('oversized-setup-noise'))) await oversized({type:'system',subtype:'notice',body:'FIXTURE_OVERSIZED_BODY'});
    emit({ type: 'control_response', response: { request_id: packet.request_id, response: { models:
      ['sonnet', 'opus'].map(value => ({ value, supportedEffortLevels: ['high'] })) } } });
    process.exit(0);
  }
  if (packet.type === 'control_request' && packet.request.subtype === 'get_settings') {
    if (!args.includes('--no-session-persistence') && existsSync(path('startup-hold')))
      await new Promise(() => setInterval(() => {}, 1000));
    if (existsSync(path('oversized-setup-noise'))) await oversized({type:'system',subtype:'notice',body:'FIXTURE_OVERSIZED_BODY'});
    emit({type:'control_response', response:{request_id:packet.request_id, subtype:'success', response:{effective:{}, sources:[]}}});
    process.exit(0);
  }
  for (const option of ['--bare', '--strict-mcp-config', '--setting-sources', '--permission-mode', '--tools', '--allowedTools'])
    assert(!args.includes(option), option);
  const message = packet.message.content;
  log({
    sid,
    resume,
    message,
    model: flag('--model'),
    effort: flag('--effort'),
    mode: flag('--permission-mode'),
  });
  if (message === 'early exit') process.exit(1);
  emit({ type: 'system', subtype: 'init', session_id: sid, model: 'sonnet' });
  if (message.includes('fixture:oversized-tool')) {
    emit({type:'assistant', message:{id:'large-tool',content:[{type:'tool_use',id:'large-read',name:'Read',input:{file_path:'big.log'}}]}});
    await oversized({type:'user',message:{content:[{type:'tool_result',tool_use_id:'large-read',content:'FIXTURE_OVERSIZED_BODY'}]}});
  }
  if (message.includes('fixture:oversized-native-result')) {
    emit({type:'assistant',message:{id:'partial',content:[{type:'text',text:'Partial assessment'}]}});
    await oversized({type:'result',session_id:sid,subtype:'success',result:'FIXTURE_OVERSIZED_BODY'});
    // A real stream-json session may wait for its next input or EOF.
    await lines.next();
    process.exit(0);
  }
  if (message.includes('fixture:lost-tool')) {
    emit({type:'assistant', parent_tool_use_id:null,
      message:{id:'with-tool', content:[{type:'tool_use', id:'lost', name:'Read', input:{file_path:'notes'}}]}});
    emit({type:'stream_event', parent_tool_use_id:null,
      event:{type:'message_start', message:{id:'after-tool',usage:{input_tokens:900}}}});
    await delay(3600);
  }
  if (message === 'request a read' || message === 'leave during approval') {
    emit({type:'control_request', request_id:'read', request:{subtype:'can_use_tool',tool_name:'Read',input:{file_path:'/fixture/guide.md'}}});
    if (message === 'leave during approval') {
      await delay(900);
      process.exit(1);
    }
    const response = JSON.parse((await lines.next()).value).response;
    assert.equal(response.request_id, 'read');
    assert.equal(response.response.behavior, 'allow');
    assert.deepEqual(response.response.updatedInput, {file_path:'/fixture/guide.md'});
  }
  if (message === 'hold') await delay(15000);
  if (message === 'disconnect') process.exit(1);
  if (message === 'quota error') {
    emit({
      type: 'result',
      session_id: sid,
      subtype: 'error_during_execution',
      is_error: true,
      result: 'Usage limit reached',
    });
    process.exit(1);
  }
  if (message.includes('fixture:steps')) claudeSteps(emit);
  const prior = resume ? readFileSync(path(sid + '.txt'), 'utf8') : '';
  writeFileSync(path(sid + '.txt'), message);
  emit({
    type: 'assistant',
    message: {
      id: 'asst',
      content: [
        {
          type: 'tool_use',
          id: 'call',
          name: 'Read',
          input: { file_path: '.agents/skills/reviewer/SKILL.md' },
        },
      ],
    },
  });
  emit({
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: 'call', content: 'PRIVATE_TOOL_PAYLOAD' }],
    },
  });
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: message === 'wrong session' ? 'other' : sid,
    result: basename(dir) + ' replied to ' + message + (resume ? ' after ' + prior : ''),
    total_cost_usd: 42,
    usage: {
      input_tokens: 15,
      cache_creation_input_tokens: 3,
      cache_read_input_tokens: 8,
      output_tokens: 4,
    },
  });
}
