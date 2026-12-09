import { claudeEfforts, effortLevels } from '../models.js';

const key = 'named-agents';
export const namedAgentName = value => String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const namedEfforts = ['default', ...effortLevels];

export function modelEffortChoices(model) {
  if (!model) return ['default'];
  if (Array.isArray(model.efforts)) return ['default', ...model.efforts];
  if (model.profileId || model.harness === 'Claude') return ['default', ...claudeEfforts];
  return namedEfforts;
}

export function effortSupported(record, model) {
  if (!record?.effort || record.effort === 'default' || !model) return true;
  return modelEffortChoices(model).includes(record.effort);
}

export async function namedAgentSnapshot($) {
  const record = await $.store.get(key, {isVersioned:true});
  return {items:record?.value || [], version:record?.version ?? 0};
}

export const namedAgentRouteModel = (record, models) => models.find(row => row.model === record.model &&
  (record.profileId ? record.profileId === row.profileId : !row.profileId && record.harness === row.harness));

// One version for the catalogue makes changing a name and its route a single
// compare-and-set, even when Settings is open in more than one conversation.
export async function writeNamedAgents($, snapshot, items) {
  if (!(await $.store.set(key, items, {ifVersion:snapshot.version})).isSet)
    throw Error('Named agents changed in another session. Reopen Settings and try again.');
}
