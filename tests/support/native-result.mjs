// Gateway unit tests observe the actual handoff onto the native wake. The
// installed-binary suite also verifies the engine's Monitor behavior.
import { finishNotice } from '../../plugins/rh/hooks/finish-notices.js';
let id = 0;
export function nativeTasks($, reports, refuse = false) {
  const queued = [];
  $.tool = {async call({tool, command, description}) {
    if (tool === 'TaskStop') return {};
    if (tool !== 'Monitor') throw Error('Expected the native Monitor tool');
    const taskId = 'fixture-monitor-' + ++id;
    const marker = command.match(/rh-mod-return-[0-9a-f-]+/)[0];
    const e = {origin:{kind:'task-notification'},
      text:'<task-notification>\n<task-id>' + taskId + '</task-id>\n<event>' + marker + '</event>\n</task-notification>'};
    queued.push(() => finishNotice($,e,event => {
      const line = event.text.match(/<event>(.*?)<\/event>/)[1];
      reports.push({description,text:line + '\n' + event.context.join('\n')});
      return refuse ? {drop:'Stopped'} : {text:event.text};
    }));
    return {result:{taskId}};
  }};
  return async () => { while (queued.length) await queued.shift()(); };
}

// The startup and stop timers are real registrations with independent
// cancellation, even when the receipt poll and the Monitor overlap.
export function timerQueue(timers) {
  return (ms,callback) => {
    const timer = Object.assign(() => callback(),{ms});
    timers.push(timer);
    return { cancel() {
      const position = timers.indexOf(timer);
      if (position !== -1) timers.splice(position,1);
    } };
  };
}

export async function deliverNativeTasks(deliver,timers) {
  await deliver();
  while (timers[0]?.ms === 100) await timers.shift()();
}
