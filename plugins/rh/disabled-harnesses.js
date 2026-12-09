import { canonicalHarnessName, harnessDisplayName } from './models.js';

export const toggleableHarnesses = ['Codex', 'OpenCode', 'agy'];
const toggleable = new Set(toggleableHarnesses);

export function harnessTarget(name) {
  const canonical = canonicalHarnessName(typeof name === 'string' ? name.trim() : '');
  return toggleable.has(canonical) ? 'harness:' + canonical : '';
}

export function accountTarget(profileId) {
  return typeof profileId === 'string' && profileId ? 'account:' + profileId : '';
}

export function routeTarget(route) {
  if (!route) return '';
  if (route.profileId) return accountTarget(route.profileId);
  return harnessTarget(route.adapter || route.harness);
}

export function disabledMessage(label) {
  return harnessDisplayName(label) + ' is disabled; enable it on the Harnesses tab.';
}
