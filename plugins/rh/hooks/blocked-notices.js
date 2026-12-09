import { harnessDisplayName } from '../models.js';
import { announceQuestion } from './finish-notices.js';
import { gateway } from './gateway.js';

const key = id => 'agent-block:' + id;
const line = text => String(text || '').replace(/[\s\p{Cc}]+/gu, ' ').trim();

async function canNotify($) {
  const { value: focus } = await $.state.get({ plugin: 'engine', key: 'focus' });
  if (focus === 'blurred') return true;
  if (focus === 'focused') return false;
  // The engine reports terminal focus only. Other hosts arbitrate delayed
  // notifications themselves via untilBack. An unreporting terminal would
  // ring immediately even while in view, so do not send to it on a guess.
  const surfaces = await $.session.surfaces();
  return surfaces.length > 0 && !surfaces.includes('terminal');
}

export async function syncAgentBlocks($, session, requests) {
  const update = (action, id) => gateway($, 'agent-blocks', {session, action, id}, Date.now() + 4000);
  const { pending, resolved, withdrawn, open } = await gateway($, 'agent-blocks', {session, requests}, Date.now() + 4000);
  if (await $.session.id() !== session) return false;
  for (const id of resolved) {
    if (await $.session.id() !== session) return false;
    await $.ui.cancelNotify(key(id));
    await update('cancel', id);
  }
  for (const id of withdrawn) {
    if (await $.session.id() !== session) return false;
    if (!(await update('withdraw', id)).claimed || await $.session.id() !== session) continue;
    await announceQuestion(
      $,
      session,
      'An agent question was withdrawn.',
      'The agent is no longer waiting for question request ' + id + '. Do not ask or answer it.',
    );
  }
  let claimed = false;
  if (pending.length && await canNotify($)) for (const block of pending) {
    if (await $.session.id() !== session) return false;
    if (!(await update('notify', block.id)).claimed || await $.session.id() !== session) continue;
    claimed = true;
    const name = line(block.title) || harnessDisplayName(block.harness) || 'An agent';
    const wants = block.kind === 'question' ? ' needs an answer' : ' needs permission';
    await $.ui.notify(name + wants, {
      title:'rh-mod', key:key(block.id), delayMs:1500, untilBack:true,
    }).catch(() => { /* A refused channel is not retried. */ });
  }
  return open || claimed;
}
