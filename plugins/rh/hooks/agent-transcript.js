// The native task of an rh-mod agent shows the agent's work while it runs.
//
// Claude Code fails a background task that shows no progress for ten minutes.
// The task's one step stays open while the agent works, and sends an empty
// piece of thinking each time it looks for news: every piece counts as
// progress, and thinking a hook makes up is not recorded. What the agent said
// and did joins the task's transcript as rows of rh-mod's own, which no model
// reads. The task holds no assistant message until the answer, so an assignment
// that fails still ends its task as failed. Nothing here reaches the parent
// conversation.
import { gateway } from './gateway.js';

// How long the gateway waits for news before the step sends its next piece.
const quietMs = 15000;
const retryMs = [150, 300, 600, 1200];

const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();

// One row per message the agent wrote and per action it took, in order.
export function workRows(events) {
  return events.flatMap(event => {
    const text = event.kind === 'tool-call' ? oneLine(event.body) : String(event.body ?? '').trim();
    return text ? [{kind:event.kind === 'tool-call' ? 'step' : 'message', text}] : [];
  });
}

async function showWork($, agentId, events) {
  for (const {kind, text} of workRows(events))
    await $.session.append({agentId, message:{type:'system', name:'rh.step', content:[{type:'text', text}], data:{kind}}});
}

// The open step, until the agent's result is in or the step is aborted, which
// the engine also passes on to its subprocess. A short retry still writes a
// thinking tick. A lost receipt ends the wait, and an unresponsive runner
// leaves its pending delivery to Monitor without inventing a harness outcome.
export async function* holdStep($, task, run, agentId, signal) {
  let blocks = 0, failures = 0;
  while (!run.result && !signal.aborted) {
    let update;
    try {
      update = await gateway($, 'wait-native-progress', {
        session:task.session, requestId:run.requestId, after:run.after || 0, waitMs:quietMs,
        ...(failures ? {retryAfterMs:retryMs[failures-1]} : {}),
      }, Date.now() + quietMs + 3500, task.root);
      if (!update?.problem && (!Array.isArray(update?.events) || !Number.isSafeInteger(update.after)))
        throw Error('The progress receipt could not be read.');
    } catch (error) {
      if (signal.aborted) break;
      if (failures >= retryMs.length) throw error;
      yield {kind:'thinking', index:0, text:''};
      blocks = 1;
      failures++;
      continue;
    }
    if (signal.aborted) break;
    if (update.problem === 'missing') {
      run.receiptMissing = true;
      throw Error('The return receipt is missing.');
    }
    if (update.problem) throw Error('The agent has not sent a heartbeat.');
    failures = 0;
    const {after, events, receipt} = update;
    run.after = after;
    // A row that could not join is still in activity and the Agent screen.
    if (receipt) {
      run.result = receipt;
      break;
    }
    yield {kind:'thinking', index:0, text:''};
    blocks = 1;
    if (signal.aborted) break;
    if (events.length) await showWork($, agentId, events).catch(async error => {
      try { await $.ui.log('rh-mod native: transcript row: ' + String(error?.message || error), {to:'debug'}); }
      catch { /* Debug log is optional. */ }
    });
  }
  return blocks;
}

// A step reads as the engine's own tool rows do, a message as its text does.
export function transcriptRows(on) {
  on('ui.render', {plugin:'rh', component:'step'}, ($, e) => {
    const {Box, Text} = $.ui.resolve(e);
    const step = e.props.data?.kind === 'step';
    return Box({flexDirection:'row', children:[
      Text({children:'● ', dimColor:step}),
      Text({children:String(e.props.text ?? '')}),
    ]});
  });
}
