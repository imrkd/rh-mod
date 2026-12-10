import { canonicalHarnessName, claudeEfforts, effortLevels, agentModelDisplayName } from '../models.js';
import { accountTarget, disabledMessage, harnessTarget, routeTarget } from '../disabled-harnesses.js';
import { modelTypeNames, refreshNamedAgentTypes } from './agent-types.js';
import { commands } from './command-menu.js';
import { gateway } from './gateway.js';
import { effortSupported, modelEffortChoices, namedAgentName, namedAgentRouteModel, namedAgentSnapshot, writeNamedAgents } from './named-agent-store.js';

const reservedCommands = new Set(commands.map(([command]) => command).filter(Boolean));

function present(snapshot, inventory) {
  const models = inventory.models || [];
  const disabledSet = new Set(inventory.disabled || []);
  const disabledNames = inventory.disabledNames || {};
  const signedOutTargets = inventory.signedOutTargets || {};
  const reserved = modelTypeNames(models);
  const rows = snapshot.items.map(record => {
    const target = routeTarget(record);
    const disabled = Boolean(target && disabledSet.has(target));
    const signedOut = !disabled && target ? signedOutTargets[target] || '' : '';
    const model = disabled || signedOut ? undefined : namedAgentRouteModel(record, models);
    const invalidEffort = Boolean(model && !effortSupported(record, model));
    return {
      ...record,
      account: model?.harness || (disabled && disabledNames[target]) || record.harness,
      available: Boolean(model && !reserved.has(record.name)),
      ...(disabled ? { disabled: true } : {}),
      ...(signedOut ? { signedOut } : {}),
      ...(invalidEffort ? { invalidEffort: true, offeredEfforts: modelEffortChoices(model) } : {}),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return {
    rows,
    models,
    disabled: inventory.disabled || [],
    disabledNames,
    signedOutTargets,
    version: snapshot.version,
  };
}

export async function readNamedAgents($) {
  const [snapshot, inventory] = await Promise.all([
    namedAgentSnapshot($), gateway($, 'agent-models', {}).catch(() => ({models:[]})),
  ]);
  await refreshNamedAgentTypes($, inventory);
  return present(snapshot, inventory);
}

export function namedAgentDetail(row) {
  return [
    row.account,
    agentModelDisplayName(row.model),
    row.effort + ' effort',
    row.disabled ? 'Disabled' : row.signedOut ? 'Signed out' : !row.available ? 'Unavailable' : row.invalidEffort && 'Effort not offered — edit to fix',
  ].filter(Boolean).join(' · ');
}

export function namedRoute(row) {
  if (row.disabled) throw Error(disabledMessage(row.account));
  if (row.signedOut) throw Error(row.signedOut);
  if (!row.available) throw Error('Named agent “' + row.name + '” is unavailable. Check Settings for its route.');
  if (row.invalidEffort) throw Error('Named agent “' + row.name + '” uses “' + row.effort + '” effort, which ' + agentModelDisplayName(row.model) + ' does not offer. Edit it in Settings.');
  return {harness:row.account, model:row.model, adapter:row.profileId ? 'Claude' : row.account,
    ...(row.profileId ? {profileId:row.profileId} : {}), exactModel:true,
    effort:row.effort === 'default' ? '' : row.effort};
}

export async function saveNamedAgent($, input, prior, forceVersion) {
  const name = namedAgentName(input.name);
  if (!name || name.length > 64) throw Error('Choose a name of 1–64 letters, digits or hyphens.');
  if (reservedCommands.has(name)) throw Error('“' + name + '” is a /rh command. Choose another name.');
  const [snapshot, inventory] = await Promise.all([namedAgentSnapshot($), gateway($, 'agent-models', {})]);
  if (prior && snapshot.version !== forceVersion)
    throw Error('Named agents changed in another session. Reopen Settings and try again.');
  if (modelTypeNames(inventory.models || []).has(name))
    throw Error('“rh:' + name + '” is reserved for a model type. Choose another name.');
  const harness = canonicalHarnessName(String(input.harness || '').trim()).toLowerCase();
  const disabledSet = new Set(inventory.disabled || []);
  const disabledNames = inventory.disabledNames || {};
  const signedOutTargets = inventory.signedOutTargets || {};
  const blockedTarget = input.profileId
    ? accountTarget(input.profileId)
    : harnessTarget(input.harness) || Object.entries(disabledNames).find(([, label]) => label.toLowerCase() === harness)?.[0];
  if (blockedTarget && disabledSet.has(blockedTarget))
    throw Error(disabledMessage(disabledNames[blockedTarget] || input.harness));
  if (blockedTarget && signedOutTargets[blockedTarget])
    throw Error(signedOutTargets[blockedTarget]);
  if ([...Object.keys(inventory.sources || {}), ...Object.values(disabledNames)].some(label => namedAgentName(label) === name))
    throw Error('“' + name + '” names a harness or account. Choose another name.');
  if (snapshot.items.some(row => row.name === name && row.name !== prior))
    throw Error('A named agent already uses “' + name + '”. Change it in Settings.');
  const picked = inventory.models?.find(row => row.model === input.model &&
    (input.profileId ? input.profileId === row.profileId : row.harness.toLowerCase() === harness));
  if (!picked) throw Error('Choose an available harness or account and its exact model from list_models.');
  const effort = String(input.effort || '').toLowerCase();
  if (effort !== 'default') {
    if (!effortLevels.includes(effort)) throw Error('Choose an effort or use default.');
    const {models} = await gateway($, 'list-models', {harness:picked.harness, exactModel:picked.model});
    const row = models?.find(row => row.model === picked.model && row.profileId === picked.profileId);
    if (!row) throw Error('That model is no longer available on this harness or account.');
    const offered = Array.isArray(row.efforts) ? row.efforts
      : (picked.profileId || picked.harness === 'Claude') ? claudeEfforts : null;
    if (offered && !offered.includes(effort))
      throw Error(offered.length
        ? picked.model + ' offers these efforts: default, ' + offered.join(', ') + '.'
        : picked.model + ' does not offer effort choices. Use default.');
  }
  const record = {name, harness:picked.harness, model:picked.model, effort,
    ...(picked.profileId ? {profileId:picked.profileId} : {})};
  await writeNamedAgents($, snapshot, [...snapshot.items.filter(row => row.name !== prior), record]);
  await refreshNamedAgentTypes($, inventory);
  return record;
}

export async function deleteNamedAgent($, name, version) {
  const snapshot = await namedAgentSnapshot($);
  if (snapshot.version !== version) throw Error('Named agents changed in another session. Reopen Settings and try again.');
  await writeNamedAgents($, snapshot, snapshot.items.filter(row => row.name !== name));
  await refreshNamedAgentTypes($);
}
