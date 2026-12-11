import { deliverNativeTasks, nativeTasks, timerQueue } from './support/native-result.mjs';
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runCommand } from '../plugins/rh/hooks/commands.js';
import { watch } from '../plugins/rh/hooks/pane-data.js';
import { agentsView } from '../plugins/rh/hooks/screen-agents.js';
import { service } from '../plugins/rh/hooks/tools.js';
import { watchReturn } from '../plugins/rh/hooks/work-returns.js';
import { gatewayProject } from './support/gateway-project.mjs';

function fixtureHost(call, session = 'owner') {
  return {
    plugin: { root: '/fixture' },
    session: { id: async () => session, root: async () => '/fixture' },
    store: { keys: async () => [], get: async () => undefined },
    process: { run: async (argv, {stdin}) => {
      try { return {exitCode: 0, stdout: JSON.stringify(await call(argv.at(-1), JSON.parse(stdin)))}; }
      catch (error) { return {exitCode: 1, stderr: error.message}; }
    } },
    ui: { invalidate() {} },
  };
}

test('agents and usage reply with the same model names in plain text and Markdown', async () => {
  const cases = [
    ['Codex', 'gpt-6.2-sol', 'GPT-6.2-Sol'],
    ['agy', 'gemini-4-neon', 'Gemini 4 Neon'],
    ['OpenCode', 'zai/glm-5.3', 'GLM 5.3'],
    ['OpenCode', 'relay/gpt-7-ember', 'Ember 7'],
  ];
  const agents = cases.map(([harness, model], i) => ({
    id: 'w' + i, harness, model, brief: 'Review step ' + i, inSession: true, state: 'running',
  }));
  const $ = fixtureHost(action => {
    if (action === 'list') return agents;
    if (action === 'catalog') return {harnesses:[]};
    if (action === 'usage') return {
      runs:1, turns:4, reported:4, ledger:{harnesses:agents.map(({harness, model}) =>
        ({harness, models:[{model, input:1, cached:0, output:2}]})), total:{input:4, cached:0, output:8}},
    };
    throw Error('Unexpected action ' + action);
  });
  $.ui.open = async () => ({isPlaced:false});
  $.session.surfaces = async () => [];
  for (const kind of ['composer', 'bridge']) {
    for (const args of ['agents', 'usage']) {
      const {text, isTextDisplayOnly} = await runCommand($, {args, origin:{kind}});
      assert.equal(isTextDisplayOnly, true);
      for (const [, , name] of cases) assert.ok(text.includes(name), args + ' (' + kind + '): ' + text);
    }
  }
});

test('completion reports and toasts name the Agents tab model', async t => {
  const project = await gatewayProject(t);
  const session = 'owner', reports = [], polls = [], monitors = [], toasts = [];
  let omitAnswer = false;
  const $ = fixtureHost((action, body) => project.call(action, action === 'completion' && omitAnswer
    ? {...body, omitAnswer:true} : body), session);
  const deliver = nativeTasks($, reports);
  $.clock = {
    after: timerQueue(polls),
    every: (_, cb) => { monitors.push(cb); return {cancel() {}}; },
  };
  $.ui.toast = text => toasts.push(text);
  const cases = [
    {harness:'OpenCode', model:'zai/glm-5.3', name:'GLM 5.3', message:'Review', state:'done', suffix:' finished.'},
    {harness:'agy', model:'gemini-4-neon', name:'Gemini 4 Neon', message:'Review', state:'done', suffix:' finished.'},
    {harness:'Codex', model:'gpt-6.2-sol', name:'GPT-6.2-Sol', message:'Review', state:'done', suffix:' finished.'},
    {harness:'Codex', model:'relay/gpt-7-ember', name:'Ember 7', message:'Review', state:'failed', suffix:' could not finish.'},
    {harness:'Codex', model:'gpt-6.2-sol', name:'GPT-6.2-Sol', message:'fixture:fail', state:'failed', suffix:' could not finish.'},
    {harness:'Codex', model:'gpt-6.2-sol', name:'GPT-6.2-Sol', message:'fixture:close-output', state:'unknown', suffix:' has a result to check.'},
  ];
  for (const [i, {harness, model, name, message, state, suffix}] of cases.entries()) {
    const requestId = 'finish-' + i;
    const finished = await project.start(message, {
      session, requestId, returnToChat:true, route:{harness, model},
    });
    assert.equal(finished.state, state, finished.error);
    const wasPending = [{...finished, state:'running'}];
    omitAnswer = state !== 'done';
    watchReturn($, session, requestId, wasPending);
    await polls.shift()();
    await deliverNativeTasks(deliver,polls);
    assert.equal(reports.at(-1).text.split('\n')[0], name + suffix);
    assert.equal(JSON.parse(reports.at(-1).text.split('\n').at(-1))[0].agent, name);
    watch($, wasPending, true);
    await monitors.shift()();
    assert.equal(toasts.at(-1), name + ' ' + ({done:'✓ Done', failed:'× Failed', stopped:'■ Stopped', unknown:'? Outcome unconfirmed'})[state]);
    const row = agentsView([finished]).finished[0];
    assert.ok(row.route.endsWith(' · ' + name), row.route);
  }
});

test('stop_agent distinguishes project edits from worktree edits before and after capture', async t => {
  const project = await gatewayProject(t);
  const session = 'owner', $ = fixtureHost(project.call, session);
  $.clock = { after: () => ({cancel() {}}) };
  const stop = agent => service($, 'stop_agent', {agent_id:agent.id});
  for (const workspace of ['worktree', 'project']) {
    const held = await project.startHeld('fixture:partial fixture:steps', {
      session, route:{harness:'Codex', model:'test', workspace},
    });
    // Wait for the tool-step observations, not just the harness's usage notification.
    const db = project.database();
    const recorded = db.prepare("SELECT 1 FROM observations WHERE turn_id=? AND kind='tool-step' AND body LIKE '%notes/new.txt%'");
    for (let i = 0; i < 100 && !recorded.get(held.turnId); i++)
      await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(recorded.get(held.turnId));
    const stopping = await stop(held);
    if (workspace === 'worktree') {
      assert.equal(stopping.projectEdits, undefined);
      assert.match(stopping.note, /isolated edits remain in the worktree as partial work/);
      assert.equal((await project.call('status', {agentId:held.id, session, waitMs:8000})).state, 'stopped');
      const stopped = await stop(held);
      assert.equal(stopped.projectEdits, undefined);
      assert.equal(stopped.work.application, 'in worktree');
      assert.equal(stopped.work.incomplete, true);
      assert.deepEqual(stopped.work.files, ['partial.txt']);
      assert.match(stopped.note, /isolated edits remain in the worktree as partial work.*work\.incomplete/);
      await assert.rejects(project.read('partial.txt'), {code:'ENOENT'});
    } else {
      assert.equal(stopping.note, undefined);
      assert.equal(stopping.projectEdits.note,
        'This agent ran in the project folder, so these edits are already in the checkout. Edits made by a shell command are not listed.');
      assert.equal(await project.read('partial.txt'), 'Work so far\n');
      await project.call('status', {agentId:held.id, session, waitMs:8000});
    }
  }
});

test('a bare /rh target must resolve before any start, while /rh ask retains explicit model routing', async () => {
  const starts = [];
  const $ = fixtureHost(async (action, body) => {
    if (action === 'catalog') return {
      harnesses:[{name:'Codex'}, {name:'OpenCode'}, {name:'agy'}, {name:'Work Claude', adapter:'Claude', profileId:'work'}],
       models:[{adapter:'OpenCode', model:'relay/custom'}, {adapter:'Codex', model:'o3'}],
    };
    if (action === 'start') {
      starts.push(body);
      return [{id:'agent-1', harness:body.route.harness, state:'done', brief:body.message}];
    }
    return [];
  });
  const command = args => runCommand($, {args});
  for (const unknown of ['fake/model', 'typo', 'gpt-6.2-slo', 'gemini-bogus', 'glm-8.8', 'claude-typo'])
    assert.equal((await command(unknown + ' Review the plan.')).text,
      'Unknown command "' + unknown + '". /rh help lists the commands.');
  assert.equal(starts.length, 0);
  for (const [input, adapter, model, profileId] of [
    ['Sol', 'Codex', 'gpt-6.2-sol'],
    ['glm 5.3', 'OpenCode', 'glm-5.3'],
    ['Antigravity Neon ::', 'agy', 'gemini-4-neon'],
    ['relay/custom', 'OpenCode', 'relay/custom'],
    ['o3', 'Codex', 'o3'],
    ['work-claude sonnet ::', 'Claude', 'sonnet', 'work'],
    ['some-provider/unlisted', 'OpenCode', 'some-provider/unlisted'],
  ]) {
    assert.match((await command('ask ' + input + ' Review the plan.')).text, / · agent-1 · ✓ Done$/);
    const step = starts.at(-1).route;
    assert.deepEqual([step.adapter, step.model, step.profileId], [adapter, model, profileId]);
  }
  assert.equal(starts.length, 7);
});

test('/rh ask preserves newlines and indentation in the message', async () => {
  const starts = [];
  const $ = fixtureHost(async (action, body) => {
    if (action === 'catalog') return {
      harnesses:[{name:'Codex'}, {name:'OpenCode'}, {name:'agy'}, {name:'Work Claude', adapter:'Claude', profileId:'work'}],
      models:[{adapter:'OpenCode', model:'relay/custom'}],
    };
    if (action === 'start') {
      starts.push(body);
      return [{id:'agent-1', harness:body.route.harness, state:'done', brief:body.message}];
    }
    return [];
  });
  const command = args => runCommand($, {args});
  const codeBlock = 'Review this function:\n  if (ready) {\n    run();\n  }\n\n  return true;';
  const cases = [
    ['ask Sol ' + codeBlock + '\n  ', {adapter:'Codex', model:'gpt-6.2-sol', effort:''}, codeBlock],
    ['ask Gemini 4 Neon\n  const x = 1;\n    const y = 2;\n', {adapter:'agy', model:'gemini-4-neon', effort:''}, '  const x = 1;\n    const y = 2;'],
    ['ask codex gpt-6.2-sol ::\n context line\n-old\n+new\n', {adapter:'Codex', model:'gpt-6.2-sol', effort:''}, ' context line\n-old\n+new'],
    ['ask work-claude sonnet :: on high ' + codeBlock, {adapter:'Claude', model:'sonnet', effort:'high', profileId:'work'}, codeBlock],
    ['ask astra on high\n  first line\n    nested :: value\n', {adapter:'Codex', model:'gpt-6.2-astra', effort:'high'}, '  first line\n    nested :: value'],
  ];
  for (const [args, route, expectedMessage] of cases) {
    assert.match((await command(args)).text, / · agent-1 · ✓ Done$/);
    const sent = starts.at(-1);
    for (const [key, value] of Object.entries(route)) assert.equal(sent.route[key], value, args + ' route.' + key);
    assert.equal(sent.message, expectedMessage, args);
  }
});
