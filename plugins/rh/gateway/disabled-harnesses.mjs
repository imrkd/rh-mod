import { accountTarget, disabledMessage, harnessTarget } from '../disabled-harnesses.js';
import { canonicalHarnessName, harnessDisplayName } from '../models.js';

export const disabledHarnessSchema =
  'CREATE TABLE IF NOT EXISTS disabled_harnesses (target TEXT PRIMARY KEY)';

export function disabledHarnesses(db) {
  const q = (sql) => db.prepare(sql);
  const list = () => q('SELECT target FROM disabled_harnesses ORDER BY target').all().map((row) => row.target);
  const has = (target) => Boolean(target && q('SELECT 1 FROM disabled_harnesses WHERE target=?').get(target));
  const isHarnessDisabled = (name) => has(harnessTarget(name));
  const isAccountDisabled = (profileId) => has(accountTarget(profileId));
  const accountName = (profileId) => q('SELECT name FROM claude_profiles WHERE id=?').get(profileId)?.name || '';

  function disabledRoute(route) {
    if (!route) return null;
    if (route.profileId) {
      if (!isAccountDisabled(route.profileId)) return null;
      return {
        target: accountTarget(route.profileId),
        label: accountName(route.profileId) || route.account || route.harness || 'This Claude account',
      };
    }
    const adapter = canonicalHarnessName(route.adapter || route.harness);
    const target = harnessTarget(adapter);
    if (!target || !has(target)) return null;
    return { target, label: harnessDisplayName(adapter) };
  }

  function requireEnabled(route) {
    const blocked = disabledRoute(route);
    if (blocked) throw Error(disabledMessage(blocked.label));
  }

  function labels() {
    const map = {};
    for (const target of list()) {
      if (target.startsWith('harness:')) {
        map[target] = harnessDisplayName(target.slice('harness:'.length));
      } else if (target.startsWith('account:')) {
        const id = target.slice('account:'.length);
        map[target] = accountName(id) || id;
      }
    }
    return map;
  }

  function dropQuotaHarness(harness) {
    const rows = q('SELECT root,session,readings FROM quota_samples').all();
    for (const row of rows) {
      let data;
      try { data = JSON.parse(row.readings); } catch { continue; }
      if (!Array.isArray(data?.rows) || !Array.isArray(data?.samples)) continue;
      const nextRows = data.rows.filter((item) => item.harness !== harness);
      const nextSamples = data.samples.filter((item) => item.harness !== harness);
      if (nextRows.length !== data.rows.length || nextSamples.length !== data.samples.length) {
        const updated = {
          ...data,
          ...(harness === 'Codex' ? { account: null } : {}),
          rows: nextRows,
          samples: nextSamples,
        };
        q('UPDATE quota_samples SET readings=? WHERE root=? AND session=?')
          .run(JSON.stringify(updated), row.root, row.session);
      }
    }
  }

  function setDisabled(input) {
    if (typeof input?.disabled !== 'boolean')
      throw Error('Choose whether to disable or enable this harness.');
    let target = '';
    let harnessName = '';
    if (input.profileId) {
      const profile = typeof input.profileId === 'string' &&
        q('SELECT id FROM claude_profiles WHERE id=?').get(input.profileId);
      if (!profile)
        throw Error('This Claude account was disconnected. Choose an account in Harnesses.');
      target = accountTarget(profile.id);
    } else if (input.harness) {
      const canonical = canonicalHarnessName(String(input.harness).trim());
      if (/^claude(?:\s+code)?$/i.test(canonical))
        throw Error('The current Claude session cannot be disabled.');
      target = harnessTarget(canonical);
      if (!target) throw Error('Choose a harness or saved Claude account.');
      harnessName = canonical;
    } else {
      throw Error('Choose a harness or saved Claude account.');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      if (input.disabled) {
        q('INSERT OR IGNORE INTO disabled_harnesses(target) VALUES(?)').run(target);
        if (harnessName) dropQuotaHarness(harnessName);
      } else {
        q('DELETE FROM disabled_harnesses WHERE target=?').run(target);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { disabled: list(), disabledNames: labels() };
  }

  function forgetAccount(profileId) {
    const target = accountTarget(profileId);
    if (target) q('DELETE FROM disabled_harnesses WHERE target=?').run(target);
  }

  return {
    list,
    labels,
    isHarnessDisabled,
    isAccountDisabled,
    disabledRoute,
    requireEnabled,
    setDisabled,
    forgetAccount,
  };
}
