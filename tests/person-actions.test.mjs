import test from 'node:test';
import assert from 'node:assert/strict';
import { forgetPersonActions, notePersonAction, withPersonActions } from '../plugins/rh/hooks/person-actions.js';

const host = session => ({session:{id:async () => session}});
const view = {title:'Pre-release review', carrier:'OpenCode'};
const notice = {origin:{kind:'task-notification'}, text:'<task-notification>\n<status>killed</status>\n</task-notification>'};

test('actions taken in /rh reach Claude once, with the next prompt of that session', async () => {
  const $ = host('chat-a');
  await notePersonAction($, view, 'Stopped');
  await notePersonAction($, view, 'Steered', 'Focus on\nthe gateway only.');
  await notePersonAction(host('chat-b'), view, 'Stopped');
  const seen = [];
  await withPersonActions($, notice, e => (seen.push(e), {}));
  assert.deepEqual(seen[0].context, ['The person did this in the /rh pane, not Claude:\n' +
    '- Stopped “Pre-release review” (OpenCode)\n- Steered “Pre-release review” (OpenCode): Focus on the gateway only.']);
  await withPersonActions($, notice, e => (seen.push(e), {}));
  assert.equal(seen[1].context, undefined, 'delivered actions are not repeated');
  forgetPersonActions();
});

test('a dropped prompt keeps the actions for the next one', async () => {
  const $ = host('chat-c');
  await notePersonAction($, view, 'Stopped');
  await withPersonActions($, notice, () => ({drop:'not this one'}));
  let context;
  await withPersonActions($, notice, e => (context = e.context, {}));
  assert.match(context[0], /Stopped “Pre-release review”/);
  forgetPersonActions();
});
