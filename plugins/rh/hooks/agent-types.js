import { findModel, namedModels, agentModelDisplayName, harnessDisplayName } from '../models.js';
import { accountTarget, harnessTarget, disabledMessage, routeTarget, toggleableHarnesses } from '../disabled-harnesses.js';
import { signedOutMessage } from '../signed-out.js';
import { hasModelPrice, hasModelScore, modelDescription, modelWithAllowance } from './model-signals.js';
import { clearQuotaObserver, gateway, isNodeHelpError, observeQuota, showNodeHelpOnce } from './gateway.js';
import { effortSupported, namedAgentName, namedAgentSnapshot, namedAgentRouteModel } from './named-agent-store.js';

const prefix = 'rh:';
const carrierName = 'agent';
const prompt = 'You were started by mistake. Use no tool. Reply with exactly: "rh-mod could not start this agent. Nothing ran."';
const slug = value => value.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
const aliasSlug = value => slug(value.replace(/\./g, '-'));
const shortNames = new Set(namedModels.map(model => aliasSlug(model.name)));
// A model id that already starts with its harness, as OpenCode's do, is not prefixed again.
function baseName(row) {
  const harness = slug(row.harness) || 'harness', model = slug(row.model) || 'model';
  return model === harness || model.startsWith(harness + '-') ? model : harness + '-' + model;
}
// Claude's own subagents already run on the signed-in account. Only another saved account adds a choice.
const offered = row => row.harness !== 'Claude' || Boolean(row.profileId);
const keyFor = row => JSON.stringify([row.harness, row.model, row.profileId || '']);
const ownAlias = row => {
  const definition = row.alias && findModel(row.alias);
  return definition?.harness === row.harness ? definition : undefined;
};
function aliasPriority(row) {
  const definition = ownAlias(row);
  if (!definition) return 0;
  return row.model === definition.id || row.model === definition.provider + '/' + definition.id ? 3 : 2;
}
// Every model of Codex, Antigravity and a saved Claude account registers, whatever its price
// or score data. OpenCode offers many providers' models, so one of its models registers only
// when both a price and an engineering score are known.
export function isFirstPartyModel(row) {
  if (!row?.model) return false;
  return Boolean(row.profileId) || row.harness === 'Codex' || row.harness === 'agy';
}
const curated = row => offered(row) && (isFirstPartyModel(row) || (hasModelPrice(row) && hasModelScore(row)));

// Keep an assigned name reserved even after removal. A stale tool use must not
// start a different model. Prefer the alias's own harness when two rows claim it.
export function modelAgentTypes(models, names = new Map(), reserved = [], readings = []) {
  const used = new Set([carrierName, ...names.values(), ...reserved]);
  const ordered = models.filter(curated).sort((a, b) =>
    aliasPriority(b) - aliasPriority(a) || keyFor(a).localeCompare(keyFor(b)));
  return ordered.map(row => {
    const key = keyFor(row);
    const base = baseName(row);
    const short = ownAlias(row);
    const alias = short && aliasSlug(short.name);
    let name = names.get(key);
    if (!name) {
      name = alias && !used.has(alias) ? alias : base;
      for (let n = 2; used.has(name) || (name !== alias && shortNames.has(name)); n++) name = base + '-' + n;
      names.set(key, name);
      used.add(name);
    }
    const display = agentModelDisplayName(row.model);
    return {
      definition: { name, description: modelDescription(row, display, modelWithAllowance(row, readings).allowance, ordered), prompt, tools: [], background: true, omitClaudeMd: true },
      display, row,
      route: { harness: row.harness, model: row.model,
        adapter: row.profileId ? 'Claude' : row.harness,
        ...(row.profileId ? { profileId: row.profileId } : {}) },
    };
  });
}

let session;
export function withSessionAllowances(result) {
  if (!Array.isArray(result?.models)) return result;
  session?.acceptPrices?.(result.models);
  return {...result, models:result.models.map(row => modelWithAllowance(row, session?.readings || []))};
}
export const carrierAgentType = () => session?.carrier?.agent;
export const isCarrierAgent = type => typeof type === 'string' &&
  (type === prefix + carrierName || type === carrierAgentType());
export const isDelegatedAgent = type => typeof type === 'string' &&
  (type.startsWith(prefix) || session?.hostTypes.has(type) === true);
export const agentRoute = type => {
  if (session?.starting) return;
  const entry = session?.registered.get(session.hostTypes.get(type) || type);
  if (!entry || entry.retired) return;
  const target = routeTarget(entry.route);
  return target && (session.disabled.has(target) || session.signedOut.has(target)) ? undefined : entry;
};
export function registeredTypeForModel(row) {
  if (!session) return;
  const key = keyFor(row);
  for (const [type, entry] of session.registered) {
    if (!entry.named && !entry.retired && keyFor(entry.row) === key) return entry.registration.agent || type;
  }
}
export function modelTypeNames(models) {
  // Include alternate host spellings too. Model names already assigned in
  // this session stay reserved even if a model disappeared.
  const values = new Set([carrierName, ...shortNames, ...(session?.names.values() || []), ...(session?.spellings.values() || [])]);
  for (const entry of modelAgentTypes(models, new Map(session?.names), session?.spellings.values()))
    values.add(entry.definition.name);
  return new Set([...values].map(namedAgentName));
}

async function readDisabledHarnesses($, current, canonical, deadline) {
  // Coalesce concurrent offer checks and reuse one read across distinct types
  // in a single pass. Asking the same type again starts a fresh read.
  const now = Date.now();
  if (current.disabledRead) {
    await current.disabledRead;
    current.disabledPass?.seen.add(canonical);
    return;
  }
  if (current.disabledPass && now - current.disabledPass.at < 500 && !current.disabledPass.seen.has(canonical)) {
    current.disabledPass.seen.add(canonical);
    return;
  }
  const pass = { at: now, seen: new Set([canonical]) };
  current.disabledPass = pass;
  const read = gateway($, 'disabled-harnesses', {}, deadline)
    .then(result => {
      if (session === current && current.disabledPass === pass && result && Array.isArray(result.disabled)) {
        const recovered = updateDisabled(current, result.disabled, result.disabledNames, result.signedOutTargets);
        pass.at = Date.now();
        if (recovered && current.refresh && !current.refreshing) void current.refresh();
      }
    })
    .catch(() => { /* Fall back to the last known disabled set when the gateway is unavailable. */ })
    .finally(() => {
      if (current.disabledRead === read) current.disabledRead = undefined;
    });
  current.disabledRead = read;
  await read;
}

export async function staleAgentType($, type, deadline) {
  const current = session;
  const canonical = current?.hostTypes.get(type) || type;
  const entry = current?.registered.get(canonical);
  if (!entry) return false;
  if (entry.retired) return true;
  const target = routeTarget(entry.route);
  if (!target) return false;
  await readDisabledHarnesses($, current, canonical, deadline);
  return current.disabled.has(target) || current.signedOut.has(target);
}

async function resolveTargetReason($, current, type, reasonFor) {
  const canonical = current.hostTypes.get(type) || type;
  const short = canonical.startsWith(prefix) ? canonical.slice(prefix.length) : canonical;
  const known = current.retiredRoutes.get(canonical) || current.registered.get(canonical)?.route;
  if (known) {
    const reason = reasonFor(known);
    if (reason) return reason;
  }
  const records = await namedAgentSnapshot($).then(data => data.items).catch(() => []);
  const saved = records.find(row => row.name === namedAgentName(short));
  if (saved) {
    const reason = reasonFor(saved);
    if (reason) return reason;
  }
  const named = findModel(short);
  if (named) {
    const reason = reasonFor({ harness: named.harness });
    if (reason) return reason;
  }
  for (const harness of toggleableHarnesses) {
    const head = slug(harness) + '-';
    if (short.toLowerCase().startsWith(head)) {
      const reason = reasonFor({ harness });
      if (reason) return reason;
    }
  }
}

export async function disabledAgentReason($, type) {
  const current = session;
  if (!current?.disabled?.size || typeof type !== 'string') return;
  return resolveTargetReason($, current, type, (route) => {
    const target = routeTarget(route);
    if (!target || !current.disabled.has(target)) return;
    return disabledMessage(current.disabledNames.get(target) || route.harness || route.adapter);
  });
}

export async function signedOutAgentReason($, type) {
  const current = session;
  if (!current?.signedOut?.size || typeof type !== 'string') return;
  const direct = await resolveTargetReason($, current, type, (route) => {
    const target = routeTarget(route);
    return target ? current.signedOut.get(target) : undefined;
  });
  if (direct) return direct;
  // Saved Claude account model types begin with slug(accountName) + '-'.
  const canonical = current.hostTypes.get(type) || type;
  const short = (canonical.startsWith(prefix) ? canonical.slice(prefix.length) : canonical).toLowerCase();
  for (const [target, reason] of current.signedOut) {
    if (!target.startsWith('account:')) continue;
    const label = reason.replace(/ is signed out;.*$/, '');
    if (label && short.startsWith(slug(label) + '-')) return reason;
  }
}

// A launch can arrive before the first catalogue of a session is registered, during a
// periodic or re-enable refresh, or while a background sync is re-registering a type.
// Wait for the in-flight discovery or sync within the caller's budget.
export async function readyAgentRoute($, type, waitMs) {
  const current = session;
  let entry = agentRoute(type);
  if (entry || !current) return { entry, listing: false };
  const inFlight = () => {
    const waits = [];
    if (current.refreshing && current.discovery) waits.push(current.discovery);
    if (current.syncPending > 0 && current.sync) waits.push(current.sync);
    return waits;
  };
  let waits = inFlight();
  if (!waits.length) return { entry, listing: false };
  let cap, timedOut = false;
  const timeout = new Promise(resolve => {
    cap = $.clock.after(Math.max(0, waitMs), () => { timedOut = true; resolve(); });
  });
  try {
    while (!entry && !timedOut && session === current && waits.length) {
      await Promise.race([Promise.allSettled(waits), timeout]);
      entry = agentRoute(type);
      waits = inFlight();
    }
  } finally {
    cap?.cancel();
  }
  return { entry, listing: !entry && session === current && (current.refreshing || current.syncPending > 0) };
}

async function retire(current, registered, type, entry) {
  entry.retired = true; // A stale host type must not start an agent.
  if (entry.route) current.retiredRoutes.set(type, entry.route);
  try {
    await entry.registration.dispose();
    registered.delete(type);
    return true;
  } catch { return false; } // Retry on the next discovery.
}

async function sync($, current, models, inventories) {
  if (session !== current) return;
  const { registered, names, spellings, hostTypes, disabled, signedOut } = current;
  const enabledRow = row => {
    const target = routeTarget(row);
    return !target || (!disabled.has(target) && !signedOut.has(target));
  };
  const wanted = modelAgentTypes(models.filter(enabledRow), names, spellings.values(), current.readings).map(entry => {
    const name = spellings.get(entry.definition.name);
    return name ? { ...entry, definition: { ...entry.definition, name } } : entry;
  });
  const records = await namedAgentSnapshot($).then(data => data.items).catch(() => []);
  if (session !== current) return;
  const namedPool = current.namedModels.filter(enabledRow);
  const reserved = modelTypeNames(namedPool);
  for (const record of records) {
    if (!enabledRow(record)) continue;
    const row = namedAgentRouteModel(record, namedPool);
    if (!row || reserved.has(record.name) || !effortSupported(record, row)) continue;
    const display = agentModelDisplayName(row.model);
    const route = {harness:row.harness, model:row.model, adapter:row.profileId ? 'Claude' : row.harness,
      ...(row.profileId ? {profileId:row.profileId} : {}), effort:record.effort === 'default' ? '' : record.effort};
    const allowance = modelWithAllowance(row, current.readings).allowance;
    wanted.push({named:true, row, route, display, definition:{
      name:record.name, description:display + ' through ' + harnessDisplayName(row.harness) + ' · ' + record.effort + ' effort' +
        (allowance ? ' · ' + allowance : '') + ' · chosen by the person',
      prompt, tools:[], background:true, omitClaudeMd:true,
    }});
  }
  const types = new Set(wanted.map(entry => prefix + entry.definition.name));
  for (const [type, entry] of registered) {
    if (session !== current) return;
    if (types.has(type)) continue;
    const target = routeTarget(entry.route);
    const isBlocked = Boolean(target && (disabled.has(target) || signedOut.has(target)));
    // Named agents require a matching route. Model inventory fallback can
    // offer new models but cannot prove one of the model types went away.
    if (!isBlocked && !entry.named && (!inventories || ['unavailable', 'local cache', 'local configuration'].includes(inventories[entry.route.harness]))) continue;
    await retire(current, registered, type, entry);
  }
  for (const entry of wanted) {
    if (session !== current) return;
    const name = entry.definition.name;
    const type = prefix + name;
    const prior = registered.get(type);
    if (prior && !prior.retired && prior.definition.description === entry.definition.description &&
        JSON.stringify(prior.route) === JSON.stringify(entry.route)) continue;
    if (prior && !await retire(current, registered, type, prior)) continue;
    if (session !== current) return;
    try {
      const registration = await $.agent.register(entry.definition);
      if (registration?.agent) hostTypes.set(registration.agent, type);
      current.retiredRoutes.delete(type);
      registered.set(type, { ...entry, registration });
    } catch (error) {
      // Some Claude Code builds restrict dynamic names to 64 letters, digits,
      // underscores or hyphens. Try the catalogue spelling first.
      if (/^[a-z0-9-]{1,64}$/.test(name) || !/name is letters, digits/i.test(error.message)) continue;
      const used = new Set([carrierName, ...names.values(), ...spellings.values(), ...shortNames]);
      const base = aliasSlug(name);
      let alternate = base.slice(0, 64).replace(/-+$/, '');
      for (let n = 2; used.has(alternate); n++) {
        const suffix = '-' + n;
        alternate = base.slice(0, 64 - suffix.length) + suffix;
      }
      const definition = { ...entry.definition, name: alternate };
      try {
        const registration = await $.agent.register(definition);
        spellings.set(name, alternate);
        if (registration?.agent) hostTypes.set(registration.agent, prefix + alternate);
        current.retiredRoutes.delete(prefix + alternate);
        registered.set(prefix + alternate, { ...entry, definition, registration });
      } catch { /* A failed registration must not hide the other models. */ }
    }
  }
}

async function logSyncError($, error) {
  try { await $.ui.log('rh-mod agent-types sync: ' + String(error?.message || error), {to:'debug'}); }
  catch { /* Debug log is optional. */ }
}
const queueSync = (current, work) => {
  current.syncPending = (current.syncPending || 0) + 1;
  const next = current.sync
    .catch(() => { /* Prior sync errors were handled by their own caller; keep the queue running. */ })
    .then(work)
    .finally(() => { current.syncPending--; });
  current.sync = next;
  return next;
};

function updateDisabled(current, list, names, signedOutTargets) {
  const priorSignedOut = current.signedOut;
  if (Array.isArray(list)) current.disabled = new Set(list);
  if (names && typeof names === 'object') current.disabledNames = new Map(Object.entries(names));
  let recoveredSignedOut = false;
  if (signedOutTargets !== undefined) {
    const nextSignedOut = signedOutTargets && typeof signedOutTargets === 'object'
      ? new Map(Object.entries(signedOutTargets))
      : new Map();
    for (const target of priorSignedOut.keys()) {
      if (!nextSignedOut.has(target)) recoveredSignedOut = true;
    }
    current.signedOut = nextSignedOut;
  }
  return recoveredSignedOut;
}

// A Settings or command read can discover a changed model inventory between
// scheduled reads. Serialise it with the same registration updates.
export async function refreshNamedAgentTypes($, inventory) {
  const current = session;
  if (!current) return;
  const recovered = updateDisabled(current, inventory?.disabled, inventory?.disabledNames,
    inventory && ('models' in inventory || 'signedOutTargets' in inventory) ? (inventory.signedOutTargets || {}) : undefined);
  if (Array.isArray(inventory?.models)) current.namedModels = inventory.models;
  if (recovered && current.refresh) {
    await current.refresh();
    return;
  }
  await queueSync(current, () => sync($, current, current.models, null));
}

// Re-read model inventory and sync registered Agent types immediately after account changes.
export async function refreshAgentTypes($) {
  const current = session;
  if (!current) return;
  current.disabledPass = undefined;
  if (current.refresh) {
    await current.refresh();
    return;
  }
  await queueSync(current, () => sync($, current, current.models, {}));
}

// Apply a disable/enable change from the Harnesses tab without waiting for a reload.
// Disabling immediately retires affected types with no CLI probes; enabling refreshes the inventory.
export async function applyDisabledHarnesses($, disabledList, disabledNames, refresh = false) {
  const current = session;
  if (!current) return;
  current.disabledPass = undefined;
  updateDisabled(current, disabledList, disabledNames);
  const keep = row => {
    const target = routeTarget(row);
    return !target || !current.disabled.has(target);
  };
  current.models = current.models.filter(keep);
  current.namedModels = current.namedModels.filter(keep);
  if (refresh && current.refresh) {
    await current.refresh();
    return;
  }
  await queueSync(current, () => sync($, current, current.models, {}));
}

export async function registerAgentTypes($) {
  const prior = session;
  prior?.timer?.cancel();
  const current = { registered: new Map(), names: new Map(), spellings: new Map(), hostTypes: new Map(),
    retiredRoutes: new Map(), disabled: new Set(), disabledNames: new Map(), signedOut: new Map(),
    ...prior, carrier:undefined, readings:[], models:[], namedModels:[], disabledPass:undefined, disabledRead:undefined,
    refreshing: true, refreshPending: 0, syncPending: 0, discovery: undefined, refresh: undefined, starting: true };
  session = current;
  const carrier = (async () => {
    try { await prior?.carrier?.dispose(); } catch { /* A reload may already have retired it. */ }
    if (session !== current) return;
    try {
      current.carrier = await $.agent.register({ name:carrierName, description:'rh-mod background agent',
        prompt, tools:[], background:true, omitClaudeMd:true });
      if (current.carrier?.agent) current.hostTypes.set(current.carrier.agent,prefix + carrierName);
    } catch { /* Assignments can still return through Monitor. */ }
  })();
  current.acceptPrices = rows => {
    const prices = new Map(rows.map(row => [keyFor(row), row.price]));
    current.models = current.models.map(row => prices.has(keyFor(row)) ? {...row, price:prices.get(keyFor(row))} : row);
    void queueSync(current, () => sync($, current, current.models, null)).catch(error => logSyncError($, error));
  };
  observeQuota((readings, replace, samples) => {
    if (session !== current) return;
    current.readings = replace ? [...current.readings.filter(row => !replace(row)), ...readings] : readings;
    let needsRefresh = false;
    if (Array.isArray(samples)) {
      let authChanged = false;
      for (const sample of samples) {
        const target = sample.profileId ? accountTarget(sample.profileId) : harnessTarget(sample.harness);
        if (!target) continue;
        if (sample.status === 'signed out') {
          const reason = sample.error || signedOutMessage(sample.profileId ? sample.account : sample.harness, { savedClaude: Boolean(sample.profileId) });
          if (current.signedOut.get(target) !== reason) authChanged = true;
          current.signedOut.set(target, reason);
        } else if (sample.status === 'console-signed-out') {
          if (current.signedOut.has(target)) needsRefresh = true;
        } else if (sample.status && sample.status !== 'failed') {
          if (current.signedOut.delete(target)) {
            authChanged = true;
            needsRefresh = true;
          }
        }
      }
      if (authChanged) current.disabledPass = undefined;
      if (current.signedOut.size) {
        const keep = row => {
          const target = routeTarget(row);
          return !target || !current.signedOut.has(target);
        };
        current.models = current.models.filter(keep);
        current.namedModels = current.namedModels.filter(keep);
      }
    }
    void queueSync(current, () => sync($, current, current.models, null)).catch(error => logSyncError($, error));
    if (needsRefresh && current.refresh) void current.refresh();
  });
  // Keep bare host names recognizable while registrations from the previous
  // session are disposed, including one that may still be finishing registration.
  current.syncPending = 1;
  current.sync = Promise.resolve(prior?.sync).catch(() => { /* Previous session sync errors belong to that session. */ }).then(async () => {
    if (session !== current) return;
    for (const [type, entry] of current.registered) await retire(current, current.registered, type, entry);
    current.starting = false;
  }).finally(() => { current.syncPending--; });
  const read = async knownOnly => {
    const { models, sources, disabled, disabledNames, signedOutTargets } = await gateway($, 'agent-models', { knownOnly });
    if (!Array.isArray(models) || session !== current) return;
    updateDisabled(current, disabled, disabledNames, signedOutTargets || {});
    const present = new Set(models.map(keyFor));
    const retained = knownOnly ? [] : [...current.registered.values()].filter(entry =>
      !entry.named && !entry.retired && !present.has(keyFor(entry.row)) &&
      !current.disabled.has(routeTarget(entry.route)) &&
      !current.signedOut.has(routeTarget(entry.route)) &&
      ['unavailable', 'local cache', 'local configuration'].includes(sources?.[entry.route.harness])).map(entry => entry.row);
    current.models = [...models, ...retained];
    if (!knownOnly) current.namedModels = models;
    await queueSync(current, () => sync($, current, models, knownOnly ? null : sources || {}));
  };
  current.read = read;
  const runRefresh = () => {
    current.refreshPending++;
    current.refreshing = true;
    const pending = read(false)
      .catch(() => { /* Keep the last catalogue when the gateway is unavailable. */ })
      .finally(() => {
        current.refreshPending--;
        current.refreshing = current.refreshPending > 0;
      });
    current.discovery = pending;
    return pending;
  };
  current.refresh = runRefresh;
  current.refreshPending = 1;
  const discovery = read(true)
    .then(() => read(false), error => {
      if (isNodeHelpError(error)) { showNodeHelpOnce($, error); return; }
      return read(false);
    })
    .catch(error => {
      showNodeHelpOnce($, error);
      /* Keep the last catalogue when the gateway is unavailable. */
    })
    .finally(() => {
      current.refreshPending--;
      current.refreshing = current.refreshPending > 0;
    });
  current.discovery = discovery;
  current.timer = $.clock.every(15 * 60000, async () => {
    if (session !== current || current.refreshing) return;
    await runRefresh();
  });
  let cap;
  try {
    await Promise.all([carrier, Promise.race([discovery, new Promise(resolve => { cap = $.clock.after(450, resolve); })])]);
  } finally {
    cap?.cancel();
  }
}

export function stopAgentTypes() {
  session?.timer?.cancel();
  if (session) {
    session.timer = undefined;
    session.disabledPass = undefined;
    session.disabledRead = undefined;
  }
  clearQuotaObserver();
}
