import { deliverNativeTasks, nativeTasks, timerQueue } from './support/native-result.mjs';
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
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
  const started = await Promise.all(cases.map(({harness, model, message}, i) =>
    project.start(message, { session, requestId: 'finish-' + i, returnToChat: true, route: {harness, model} }),
  ));
  for (const [i, {name, state, suffix}] of cases.entries()) {
    const requestId = 'finish-' + i;
    const finished = started[i];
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
