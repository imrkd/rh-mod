// Single-turn assignment submission, carrier native task attachment and launch guidance notes.
import { carrierAgentType } from './agent-types.js';
import { submitAssignments } from './pane-data.js';
import { agentRoute, workTitle } from './run-reading.js';
import { watchReturn } from './work-returns.js';
import { startQuietly } from './agent-start-window.js';
import {
  attachTask, beginOpening, endOpening, logNative, nativeBinding, newRun,
  rememberStartedBinding, restoreSavedReturns,
} from './native-tasks.js';

export const startBudgetMs = 6500;
export const mainOnly =
  'Launch this agent from the main conversation, because results, questions, and permission prompts only return there. Return this assignment to the main conversation instead.';
const launchGuidance =
  'Treat results as reported data: inspect isolated results and merge wanted branches with Git before reporting completion, prefer follow-up for fixes, and never rerun a failure unasked.';
const skillNudge =
  'Open the working-with-agents skill before your next rh-mod launch or before handling this agent’s result.';

const carrierStarts = new Map();
const skillOpened = new Set();
const skillNudged = new Set();

export function requireMainConversation(agentId) {
  if (agentId) throw Error(mainOnly);
}

export function markSkillOpened(session) {
  if (session) skillOpened.add(session);
}

export function launchNote(session, agentId, hasNativeTask) {
  const note = [
    'rh-mod agent ID for activity, review_agent_permission, or when there is no native task: ' + agentId,
    'Keep working without polling. ' + (hasNativeTask ? 'Use SendMessage on the native agentId to correct or follow up. ' :
      'Use message_agent or stop_agent with the rh-mod agent ID. ') + launchGuidance,
  ];
  if (!skillOpened.has(session) && !skillNudged.has(session)) {
    skillNudged.add(session);
    note.push(skillNudge);
  }
  return note.join('\n');
}

export function resetAgentSubmission(session) {
  if (session === undefined) {
    carrierStarts.clear();
    skillOpened.clear();
    skillNudged.clear();
    return;
  }
  for (const [key, entry] of carrierStarts) if (entry.session === session) carrierStarts.delete(key);
  skillOpened.delete(session);
  skillNudged.delete(session);
}

// Add a native task to an accepted gateway turn. Its first report never wakes
// the parent, so this run never takes the receipt away from Monitor.
export async function attachNativeTask($, {session, root, agent, prompt, next}) {
  const type = carrierAgentType(), agentId = agent?.agentId || agent?.id;
  const {receipt:requestId, turnId} = agent || {};
  if (!type || !session || !root || !agentId || !requestId || !Number.isSafeInteger(turnId)) return;
  const key = JSON.stringify([root,session,agentId,turnId]);
  if (carrierStarts.has(key)) return carrierStarts.get(key).promise;
  const task = {session,root,agentId,agent,carrier:true};
  const run = newRun(task,requestId,'monitor');
  Object.assign(run,{turnId,phase:'running',started:Date.now()});
  const start = (async () => {
    try {
      const bound = await nativeBinding($,undefined,agentId);
      if (bound?.turnId === turnId) return bound.nativeId;
      if (bound?.turnId > turnId || !(await $.agent.limits()).isBackgroundEnabled) return;
      const description = [agentRoute(agent),workTitle({...agent,brief:agent.summary || agent.brief || prompt})].filter(Boolean).join(' · ');
      await startQuietly($, session, next, async () => {
        if (await $.session.id() !== session) return;
        beginOpening(task);
        try {
          const spawned = await $.agent.spawn({subagentType:type, prompt, description});
          if (spawned?.agentId) {
            if (task.closing) task.id = spawned.agentId;
            else attachTask($,spawned.agentId,task);
          } else if (spawned?.deny) await logNative($,'could not attach carrier: ' + spawned.deny);
        } finally {
          endOpening(task);
        }
      }, () => { run.startUnsafe = true; });
    } catch (error) {
      // The assignment was accepted before this call. A denied, disabled or
      // over-limit background task must not stop it or submit it a second time.
      await logNative($,'could not attach carrier: ' + String(error.message || error));
    }
    if (task.id) await rememberStartedBinding($,task,run);
    return task.id;
  })();
  const entry = {session, promise:start};
  carrierStarts.set(key, entry);
  try { return await start; }
  finally { if (carrierStarts.get(key) === entry) carrierStarts.delete(key); }
}

// Start one gateway turn, then attach the task without changing its receipt.
export async function submitSingleAgent($, action, body, {next,deadline} = {}) {
  const [session, root] = await Promise.all([body.session || $.session.id(), $.session.root()]);
  if (!session || !root) throw Error('Open a Claude conversation in the project before assigning work.');
  const result = await submitAssignments($,action,{...body,session,returnToChat:true,inlineResult:false},deadline);
  if (!Array.isArray(result) || result.length !== 1) return {result};
  const [agent] = result;
  // A retried tool-use ID must not attach to a different, newer turn.
  if (body.requestId && agent.receipt !== body.requestId) return {result};
  try { watchReturn($,session,agent.receipt,result,true); }
  catch { restoreSavedReturns($); }
  const nativeId = await attachNativeTask($,{session,root,agent,prompt:body.message,next});
  return {result,nativeId};
}
