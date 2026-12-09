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

test('two oversized Codex notifications, one split into many chunks, do not lose steps or edits', async t => {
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
});

test('Codex gets an error for its oversized request and can finish the same turn', async t => {
  const project = await gatewayProject(t);
  const turn = await project.start('fixture:oversized-request');
  done(turn);
  const reply = (await project.events()).find(event => event.method === 'oversized-request-reply');
  assert.ok(Number.isInteger(reply?.error?.code));
  assert.match(reply.error.message, /item\/tool\/requestUserInput.*9,437,184 bytes/);
});

test('an oversized Codex steering reply rejects only that request and preserves the answer', async t => {
  const project = await gatewayProject(t);
  const held = await project.startHeld('fixture:oversized-reply', {session:'owner'});
  const receipt = await project.call('steer', {agentId:held.id, session:'owner', message:'One small correction'});
  assert.equal(receipt.state, 'unconfirmed');
  assert.match(receipt.detail, /turn\/steer.*9,437,184 bytes/);
  done(await project.call('status', {agentId:held.id, waitMs:8000}));
});

test('a Codex final item can be recovered from a normal completion that carries it', async t => {
  const project = await gatewayProject(t);
  done(await project.start('fixture:oversized-final-item fixture:final-in-completion'));
});

test('Codex turn notifications can confirm a turn whose acknowledgement was oversized', async t => {
  const project = await gatewayProject(t);
  done(await project.start('fixture:oversized-start-reply'));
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

for (const [harness, model, answer] of [
  ['OpenCode', 'test', 'OpenCode fixture answer'],
  ['agy', 'test', 'agy fixture answer'],
]) {
  test(harness + ' reports a skipped tool result and still returns its answer', async t => {
    const project = await gatewayProject(t);
    const turn = await project.start('fixture:oversized-tool', {route:{harness,model,workspace:'project'}});
    done(turn, answer);
    const events = await activity(project, turn);
    assert.equal(events.find(event => event.body === 'Reading big.log')?.step?.outputOmittedBytes, 9437184);
  });
}

test('OpenCode cannot confirm an answer with a missing chunk or a missing prompt reply', async t => {
  const project = await gatewayProject(t);
  for (const [trigger, method] of [['oversized-answer-chunk','session/update'], ['oversized-prompt-reply','session/prompt']]) {
    const turn = await project.start('fixture:' + trigger, {route:{harness:'OpenCode',model:'test',workspace:'project'}});
    assert.equal(turn.state, 'unknown', turn.error);
    assert.ok(turn.error.includes(method) && turn.error.includes(size), turn.error);
    assert.ok(turn.partialOutput.endsWith('OpenCode fixture answer'));
  }
});

test('OpenCode can confirm steering through a saved message page larger than 16 MiB', async t => {
  const project = await gatewayProject(t);
  const session = 'owner';
  const [turn] = await project.call('start', {message:'fixture:large-history',session,
    route:{harness:'OpenCode',model:'test',workspace:'project'}});
  let seen = [];
  for (let attempt = 0; attempt < 30 && !seen.some(e => e.kind === 'tool-call'); attempt++)
    seen = await activity(project, turn);
  assert.ok(seen.some(e => e.kind === 'tool-call'), 'the fixture has a live prompt');
  const receipt = await project.call('steer', {agentId:turn.id, session, message:'Use the saved information.'});
  assert.equal(receipt.state, 'accepted', receipt.detail);
  done(await project.call('status', {agentId:turn.id, waitMs:8000}), 'OpenCode applied the correction.');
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
