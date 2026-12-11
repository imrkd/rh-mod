import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { gatewayProject } from './support/gateway-project.mjs';
import { agentView } from '../plugins/rh/hooks/screen-agent.js';

const size = '9,437,184';
const done = (turn, answer = 'Codex fixture answer') => {
  assert.equal(turn.state, 'done', turn.error);
  assert.equal(turn.turns.at(-1).reply, answer);
};
const activity = async (project, turn) =>
  (await project.call('activity', {run:turn.run, agentId:turn.id})).events;

test('oversized Codex notifications and recoverable final items do not lose steps or edits', async t => {
  const project = await gatewayProject(t);
  const turn = await project.start('fixture:partial fixture:oversized-notifications');
  done(turn);
  assert.deepEqual(turn.work.files, ['partial.txt']);
  const events = await activity(project, turn);
  const skipped = events.filter(event => event.kind === 'oversized-output').map(event => event.body);
  assert.equal(skipped.length, 2);
  assert.match(skipped[0], /item\/completed/);
  assert.match(skipped[1], /turn\/diff\/updated/);
  assert.ok(skipped.every(body => body.includes(size)));
  assert.equal(events.find(event => event.body === 'Running print fixture output')?.step?.outputOmittedBytes, 9437184);
  assert.ok(events.some(event => event.body === 'Running echo after'));
  const step = agentView(turn, events).log.find(row => row.step === 'Running print fixture output');
  assert.equal(step.outputNote, 'Output was too large to show (9,437,184 bytes).');
  done(await project.start('fixture:oversized-final-item fixture:final-in-completion'));
});

test('a lost Codex final item or completion is recorded as an unconfirmed outcome with edits', async t => {
  for (const [trigger, method] of [['oversized-final-item','item/completed'], ['oversized-completion','turn/completed']]) {
    const project = await gatewayProject(t);
    const turn = await project.start('fixture:partial fixture:' + trigger);
    assert.equal(turn.state, 'unknown', turn.error);
    assert.ok(turn.error.includes(method) && turn.error.includes(size), turn.error);
    assert.equal(turn.work.incomplete, true);
    assert.deepEqual(turn.work.files, ['partial.txt']);
    if (trigger === 'oversized-completion') assert.equal(turn.partialOutput, 'Codex fixture answer');
  }
});

test('OpenCode and agy report a skipped tool result and still return their answer', async t => {
  const project = await gatewayProject(t);
  for (const [harness, answer] of [['OpenCode', 'OpenCode fixture answer'], ['agy', 'agy fixture answer']]) {
    const turn = await project.start('fixture:oversized-tool', {route:{harness, model:'test', workspace:'project'}});
    done(turn, answer);
    const events = await activity(project, turn);
    assert.equal(events.find(event => event.body === 'Reading big.log')?.step?.outputOmittedBytes, 9437184);
  }
});

test('OpenCode cannot confirm an answer with a missing chunk or a missing prompt reply', async t => {
  const project = await gatewayProject(t);
  for (const [trigger, method] of [['oversized-answer-chunk','session/update'], ['oversized-prompt-reply','session/prompt']]) {
    const turn = await project.start('fixture:' + trigger, {route:{harness:'OpenCode',model:'test',workspace:'project'}});
    assert.equal(turn.state, 'unknown', turn.error);
    assert.ok(turn.error.includes(method) && turn.error.includes(size), turn.error);
    assert.ok(turn.partialOutput.endsWith('OpenCode fixture answer'));
  }
});

test('Antigravity does not wait for EOF or call a partial answer final when its result was oversized', async t => {
  const project = await gatewayProject(t);
  const turn = await project.start('fixture:oversized-native-result', {route:{harness:'agy',model:'test',workspace:'project'}});
  assert.equal(turn.state, 'unknown', turn.error);
  assert.match(turn.error, /Antigravity result.*9,437,184 bytes/);
  assert.equal(turn.partialOutput, 'Partial assessment');
});

test('a retained reply preserves embedded NUL and Unicode in hook previews and in its answer file', async t => {
  const project = await gatewayProject(t);
  const turn = await project.start('fixture:unicode-answer', {requestId:'unicode'});
  assert.equal(turn.state, 'done', turn.error);
  const receipt = await project.call('completion', {requests:['unicode']});
  const answer = receipt.agents[0];
  assert.equal(answer.truncated, true);
  assert.ok(answer.answer.startsWith('begin\0€'));
  assert.doesNotMatch(answer.answer, /�/);
  const status = await project.call('status', {agentId:turn.id, latestOnly:true, fullAnswer:true});
  const preview = status.turns[0];
  assert.ok(preview.reply.startsWith('begin\0€'));
  assert.doesNotMatch(preview.reply, /�/);
  assert.equal(await readFile(preview.answerFile, 'utf8'), 'begin\0' + '€'.repeat(66000) + ' end');
});
