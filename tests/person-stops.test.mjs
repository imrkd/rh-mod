import test from 'node:test';
import assert from 'node:assert/strict';
import { finishNotice } from '../plugins/rh/hooks/finish-notices.js';
import { carryPersonStop, notePersonStop, personStopContext } from '../plugins/rh/hooks/person-stops.js';

const notice = id => ({origin:{kind:'task-notification'},
  text:'<task-notification>\n<task-id>' + id + '</task-id>\n<status>killed</status>\n<summary>Agent "x" was stopped by Claude</summary>\n</task-notification>'});
const pass = e => (pass.seen = e, {});

test('a stop pressed in /rh tells Claude the person stopped the agent, once', async () => {
  notePersonStop('rh-agent');
  carryPersonStop('rh-agent', 'native-1');
  await finishNotice({}, notice('native-1'), pass);
  assert.deepEqual(pass.seen.context, [personStopContext]);
  pass.seen = undefined;
  assert.equal(finishNotice({}, notice('native-1'), pass), undefined, 'the note is used once');
  assert.equal(pass.seen, undefined);
});

test('a stop Claude made leaves the notice alone', () => {
  carryPersonStop('claude-stopped-agent', 'native-2');
  pass.seen = undefined;
  assert.equal(finishNotice({}, notice('native-2'), pass), undefined);
  assert.equal(pass.seen, undefined);
});
