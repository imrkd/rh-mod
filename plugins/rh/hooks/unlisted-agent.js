// Validation and launch for explicitly requested models without a registered Agent type.
import { canonicalHarnessName, effortLevels } from '../models.js';
import { registeredTypeForModel } from './agent-types.js';
import { gateway } from './gateway.js';
import { launchNote, requireMainConversation, startBudgetMs, submitSingleAgent } from './agent-submission.js';

export async function launchUnlistedAgent($, e, next) {
  requireMainConversation(e.agentId);
  if (e.isolation !== undefined && e.isolation !== 'worktree')
    throw Error('Choose worktree isolation or omit isolation to use the project.');
  if (typeof e.prompt !== 'string' || !e.prompt.trim()) throw Error('Give the agent an assignment.');
  if (typeof e.description !== 'string' || !e.description.trim() || e.description.length > 100)
    throw Error('Give the agent a description of up to 100 characters.');
  if (typeof e.harness !== 'string' || !e.harness.trim() || typeof e.model !== 'string' || !e.model.trim())
    throw Error('Choose a harness or account and its exact model ID from list_models.');
  if (e.effort !== undefined && !effortLevels.includes(e.effort)) throw Error('Choose an effort from list_models.');
  if (!e.tool_use_id) throw Error('Claude Code did not identify this launch call.');
  const session = await $.session.id();
  if (!session) throw Error('Open a Claude conversation in the project before assigning work.');
  const harness = canonicalHarnessName(e.harness).trim().toLowerCase();
  const {models} = await gateway($,'list-models',{harness:e.harness,exactModel:e.model,requireEnabled:true});
  const row = models?.find(row => row.harness.toLowerCase() === harness && row.model === e.model);
  if (!row) throw Error('Choose a harness or account and its exact model ID from list_models.');
  const type = registeredTypeForModel(row);
  if (type) throw Error('Use Agent with the registered type ' + type + '.');
  if (e.effort !== undefined && Array.isArray(row.efforts) && !row.efforts.includes(e.effort))
    throw Error('Choose an effort advertised for this model by list_models.');
  const deadline = Date.now() + startBudgetMs;
  const {result:[agent],nativeId} = await submitSingleAgent($,'start',{
    agentLaunch:true, session, requestId:e.tool_use_id, acceptBefore:deadline-750, waitMs:0,
    route:{harness:row.harness, model:row.model, exactModel:true, effort:e.effort,
      ...(row.profileId ? {adapter:'Claude', profileId:row.profileId} : {}),
      workspace:e.isolation === 'worktree' ? 'worktree' : 'project'},
    summary:e.description, message:e.prompt,
  },{deadline,next});
  const agentId = agent?.agentId || agent?.id;
  if (!agentId) throw Error('The gateway did not confirm an agent turn.');
  return {
    result:JSON.stringify({agent_id:agentId, ...(nativeId ? {native_agent_id:nativeId} : {}), harness:row.harness, model:row.model, state:agent.state}),
    context:[launchNote(session,agentId,Boolean(nativeId))],
  };
}
