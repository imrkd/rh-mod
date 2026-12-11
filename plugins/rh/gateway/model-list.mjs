import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { agyModelRequest, canonicalHarnessName, effortLevels, findModel, modelChoiceDisplayName } from '../models.js';
import { accountTarget, disabledMessage, harnessTarget } from '../disabled-harnesses.js';
import { isSignedOutText, signedOutMessage } from '../signed-out.js';
import { installedHarnesses } from './installed.mjs';
import { profileEnv } from './claude-accounts.mjs';
import { withCodexAppServer } from './codex-app-server.mjs';
import { hasOpenCodeAuthFile, SignedOutError } from './harness-auth.mjs';
import { catalogueName, modelPrice, pricePair } from './model-prices.mjs';
import { modelScores } from './model-scores.mjs';
import { readClaudeControl } from './claude-setup-output.mjs';

const levels = (values) => [...new Set((values || []).filter((v) => effortLevels.includes(v)))];

function openCodeVariants(variants) {
  if (Array.isArray(variants)) return levels(variants.map((v) => (typeof v === 'string' ? v : v?.id)));
  if (variants && typeof variants === 'object')
    return levels(Object.keys(variants).filter((v) => !variants[v]?.disabled));
  return undefined;
}

export async function openCodeConfig(root) {
  const rows = new Map();
  for (const file of [
    join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode/opencode.json'),
    join(root, 'opencode.json'),
  ]) {
    try {
      const config = JSON.parse(await readFile(file, 'utf8'));
      for (const [provider, setup] of Object.entries(config.provider || config.providers || {})) {
        for (const [id, m] of Object.entries(setup.models || {})) {
          const model = provider + '/' + id;
          const efforts = openCodeVariants(m.variants);
          rows.set(model, { model, name: m.name, ...(efforts !== undefined ? { efforts } : {}), price:pricePair(m.cost) });
        }
      }
    } catch {
      /* A local declaration is optional. */
    }
  }
  return [...rows.values()];
}

export async function codexCache() {
  try {
    const directory = process.env.CODEX_HOME || join(homedir(), '.codex');
    const { models } = JSON.parse(await readFile(join(directory, 'models_cache.json'), 'utf8'));
    return models
      .filter((m) => m.slug && m.visibility !== 'hide' && !m.hidden)
      .map((m) => ({
        model: m.slug,
        name: m.display_name,
        efforts: levels(m.supported_reasoning_levels?.map((e) => e.effort)),
      }));
  } catch {
    return [];
  }
}

export function requireSelection(models, model, effort, harness) {
  const selected = models.find((m) => m.model === model);
  if (!selected) {
    const choices = models.slice(0, 12).map((m) => m.model).join(', ');
    throw Error(harness + ' does not offer ' + model + '. ' +
      (choices ? 'Available models include ' + choices + '. Use list_models for the full list.' : 'Its model list is empty.'));
  }
  if (effort && Array.isArray(selected.efforts) && !selected.efforts.includes(effort))
    throw Error(selected.efforts.length
      ? harness + ' offers these effort levels for ' + model + ': ' + selected.efforts.join(', ') + '.'
      : harness + ' does not offer effort levels for ' + model + '.');
}

export async function codexModels(conn) {
  const models = [],
    cursors = new Set();
  let cursor;
  do {
    const page = await conn.request('model/list', {
      includeHidden: false,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    for (const m of page.data)
      if (!m.hidden && (m.model || m.id))
        models.push({
          model: m.model || m.id,
          name: m.displayName,
          efforts: levels(m.supportedReasoningEfforts?.map((e) => e.reasoningEffort)),
        });
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw Error('Repeated model page.');
    cursors.add(cursor);
  } while (cursor);
  return models;
}

async function codexPickerModels(conn) {
  let account;
  try {
    account = await conn.request('account/read', { refreshToken: false });
  } catch (error) {
    if (isSignedOutText(error?.message)) throw new SignedOutError('Codex');
  }
  if (account && account.account == null && account.requiresOpenaiAuth === true) {
    throw new SignedOutError('Codex');
  }
  return codexModels(conn);
}

async function openCodePicker(config, timeout = 6000) {
  const env = {
    ...process.env,
    NO_COLOR: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
  };
  const opts = { env, timeout, maxBuffer: 1024 * 1024 };
  const run = promisify(execFile);
  const metaAbort = new AbortController();
  let metaChild, output;
  // The CLI's list is the authority for availability. Its local model API adds
  // metadata (prices and effort variants), but can answer before the list has
  // settled, so never use it to add or remove model choices.
  const metadata = new Promise((resolve) => {
    metaChild = execFile('opencode', ['api', '--standalone', 'GET', '/api/model'],
      {...opts, signal: metaAbort.signal, killSignal: 'SIGKILL', maxBuffer: 12 * 1024 * 1024},
      (error, stdout) => {
        if (error) return resolve(new Map());
        try { resolve(openCodeModelMetadata(JSON.parse(stdout))); }
        catch { resolve(new Map()); }
      });
  });
  try {
    try {
      output = await run('opencode', ['models', '--standalone'], opts);
    } catch (error) {
      if (
        !/unknown (argument|option)|unrecognized|unexpected argument/i.test(
          error.stderr || error.message,
        )
      )
        throw error;
      output = await run('opencode', ['models'], opts);
    }
  } catch (error) {
    metaAbort.abort();
    if (metaChild?.exitCode === null && metaChild.signalCode === null) metaChild.kill('SIGKILL');
    await metadata;
    if (!error?.killed && isSignedOutText([error?.stderr, error?.stdout, error?.message].filter(Boolean).join('\n')))
      throw new SignedOutError('OpenCode');
    throw error;
  }
  if (isSignedOutText([output.stdout, output.stderr].filter(Boolean).join('\n'))) {
    metaAbort.abort();
    if (metaChild?.exitCode === null && metaChild.signalCode === null) metaChild.kill('SIGKILL');
    await metadata;
    throw new SignedOutError('OpenCode');
  }
  const declared = new Map(config.map((m) => [m.model, m]));
  const details = await metadata;
  const listed = output.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^[\w.-]+\/[^\s]+$/.test(s))
    .map((model) => {
      const row = declared.get(model) || {model};
      const api = details.get(model);
      const efforts = row.efforts !== undefined ? row.efforts : api?.efforts;
      return {
        ...row,
        price: api?.price || row.price,
        ...(efforts !== undefined ? { efforts } : {}),
      };
    });
  if (!listed.length && !config.length && !(await hasOpenCodeAuthFile()))
    throw new SignedOutError('OpenCode');
  return listed;
}

export function openCodeModelMetadata(envelope) {
  const entries = new Map();
  for (const model of Array.isArray(envelope?.data) ? envelope.data : []) {
    if (!model?.providerID || !model?.id) continue;
    const first = Array.isArray(model.cost) ? model.cost.find(t => !t.tier) : undefined;
    const price = pricePair(first);
    // The local API also represents missing prices as zero; do not claim those
    // are free. Explicit configuration and the public catalogue can say zero.
    const knownPrice = price && (price.input || price.output) ? price : undefined;
    const efforts = openCodeVariants(model.variants);
    if (knownPrice || efforts !== undefined)
      entries.set(model.providerID + '/' + model.id, {
        ...(knownPrice ? { price: knownPrice } : {}),
        ...(efforts !== undefined ? { efforts } : {}),
      });
  }
  return entries;
}

export async function claudePicker(dir, signal) {
  const env = profileEnv(dir);
  const args = [
    '--print',
    '--verbose',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--setting-sources',
    'user',
    '--settings',
    JSON.stringify({ disableAllHooks: true, enabledPlugins: { 'rh@rh-mod': false } }),
  ];
  const reply = await readClaudeControl(args, { env, signal, timeout:signal ? undefined : 12000, maxLineBytes:1024 * 1024 },
    'rh-mod-models', 'initialize');
  if (!Array.isArray(reply?.models)) throw Error('Claude did not return its model list.');
  return reply.models.filter(m => m.value && m.value !== 'default').map(m => ({
    model:m.value, name:m.displayName, efforts:levels(m.supportedEffortLevels),
  }));
}

export async function listModels(input, accounts, { registration = false, knownOnly = false, prices = {snapshot:{}}, scores = {}, disabled, auth } = {}) {
  const filter = String(canonicalHarnessName(input.harness) || '')
    .trim()
    .toLowerCase();
  const wanted = (h) => !filter || filter === h.toLowerCase();
  const term = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/[\s._-]+/g, '');
  const needle = term(input.query);
  const offset = input.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw Error('Use the next offset returned by list_models.');
  const installed = await installedHarnesses();
  const claudeFound = installed.find((h) => h.name === 'Claude')?.found;
  const profiles = accounts.view().profiles;
  const allEntries = [
    ...installed,
    ...profiles.filter((p) => p.state === 'ready' || p.state === 'needs sign-in').map((p) => ({
      name: p.name,
      found: claudeFound,
      profile: accounts.lookup(p.id).dir,
      profileId: p.id,
      state: p.state,
    })),
  ];
  const isDisabled = (h) => h.profileId
    ? Boolean(disabled?.isAccountDisabled(h.profileId))
    : Boolean(disabled?.isHarnessDisabled(h.name));
  if (filter) {
    const blocked = allEntries.find((h) => wanted(h.name) && isDisabled(h)) ||
      profiles.find((p) => wanted(p.name) && disabled?.isAccountDisabled(p.id));
    if (blocked) {
      if (input.requireEnabled) throw Error(disabledMessage(blocked.name));
      return { models: [], total: 0, sources: {} };
    }
  }
  const entries = allEntries.filter((h) => !isDisabled(h));
  const groups = await Promise.all(
    entries
      .filter((h) => wanted(h.name))
      .map(async (h) => {
        let models = [],
          source = 'picker',
          signedOutError = '';
        if (!h.found) return { harness: h.name, source: 'not installed', models, profileId: h.profileId };
        if (h.profileId && h.state === 'needs sign-in') {
          return {
            harness: h.name,
            source: 'signed out',
            models: [],
            profileId: h.profileId,
            signedOutError: signedOutMessage(h.name, { savedClaude: true }),
          };
        }
        try {
          if (knownOnly) {
            if (!h.profileId && auth?.isSignedOut(h.name)) {
              source = 'signed out';
              signedOutError = signedOutMessage(h.name);
            } else {
              if (h.name === 'Codex') models = await codexCache();
              if (h.name === 'OpenCode') models = await openCodeConfig(process.cwd());
            }
          } else if (h.name === 'Codex') {
            try {
              models = await withCodexAppServer(codexPickerModels);
              auth?.set('Codex', 'ready');
            } catch (error) {
              if (error instanceof SignedOutError || isSignedOutText(error?.message)) {
                auth?.set('Codex', 'signed out');
                source = 'signed out';
                signedOutError = signedOutMessage('Codex');
              } else {
                models = await codexCache();
                source = models.length ? 'local cache' : 'unavailable';
              }
            }
          } else if (h.name === 'OpenCode') {
            const config = await openCodeConfig(process.cwd());
            try {
              models = await openCodePicker(config);
              auth?.set('OpenCode', 'ready');
            } catch (error) {
              if (error instanceof SignedOutError || isSignedOutText(error?.message)) {
                auth?.set('OpenCode', 'signed out');
                source = 'signed out';
                signedOutError = signedOutMessage('OpenCode');
              } else {
                models = config;
                source = models.length ? 'local configuration' : 'unavailable';
              }
            }
          } else if (h.name === 'agy') {
            const picker = await agyPicker();
            if (picker.signedOut) {
              auth?.set('agy', 'signed out');
              source = 'signed out';
              signedOutError = signedOutMessage('agy');
            } else if (picker.error) {
              source = 'unavailable';
            } else {
              auth?.set('agy', 'ready');
              models = picker.models || [];
            }
          } else {
            models = await claudePicker(
              h.profile || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
            );
            if (!h.profileId) auth?.set('Claude', 'ready');
          }
        } catch (error) {
          if (error instanceof SignedOutError || isSignedOutText(error?.message)) {
            if (!h.profileId) auth?.set('Claude', 'signed out');
            source = 'signed out';
            signedOutError = signedOutMessage(h.profileId ? h.name : 'Claude', { savedClaude: Boolean(h.profileId) });
          } else {
            source = 'unavailable';
          }
        }
        return { harness: h.name, source, models, profileId: h.profileId, signedOutError };
      }),
  );
  if (!groups.length)
    throw Error(
      'Choose a harness or a connected Claude account: ' + entries.map((h) => h.name).join(', '),
    );
  const sources = {},
    signedOut = {},
    signedOutTargets = {},
    rows = new Map();
  for (const { harness, source, models, profileId, signedOutError } of groups) {
    sources[harness] = source;
    if (signedOutError) {
      signedOut[harness] = signedOutError;
      const target = profileId ? accountTarget(profileId) : harnessTarget(harness);
      if (target) signedOutTargets[target] = signedOutError;
    }
    for (const m of models) {
      const alias = findModel(m.model.split('/').at(-1))?.name;
      const nativeName = m.name && m.name !== m.model && m.name !== m.model.split('/').at(-1) ? m.name : '';
      const listedName = nativeName || catalogueName(m, prices);
      const row = {
        harness,
        model: m.model,
        ...(listedName && listedName !== m.model ? { name: listedName } : {}),
        ...(alias && (registration || alias !== m.name) ? { alias } : {}),
        ...(Array.isArray(m.efforts) && (m.efforts.length || harness === 'OpenCode') ? { efforts: m.efforts } : {}),
        ...(profileId ? { profileId } : {}),
      };
      const price = modelPrice({...row, price:m.price}, prices);
      if (price) row.price = price;
      Object.assign(row, modelScores(row, scores));
      rows.set(harness + '\0' + m.model, row);
    }
  }
  const singleSignedOut = filter && groups.length === 1 && groups[0].signedOutError ? groups[0].signedOutError : '';
  if (singleSignedOut && input.requireEnabled) throw Error(singleSignedOut);
  const choices = [...rows.values()];
  const all = choices.flatMap(row => {
    if (input.exactModel !== undefined && row.model !== input.exactModel) return [];
    const name = modelChoiceDisplayName(row, choices);
    if (needle && ![row.harness, row.name, row.model, row.alias, name].some((value) => term(value).includes(needle))) return [];
    const {name: _listedName, ...rest} = row;
    return [{...rest, ...(name && name !== row.model ? {name} : {})}];
  }).sort(
    (a, b) => a.model.localeCompare(b.model) || a.harness.localeCompare(b.harness),
  );
  return {
    models: registration ? all : all.slice(offset, offset + 40),
    total: all.length,
    ...(!registration && offset + 40 < all.length ? { next_offset: offset + 40 } : {}),
    sources,
    ...(Object.keys(signedOut).length ? { signedOut } : {}),
    ...(registration && Object.keys(signedOutTargets).length ? { signedOutTargets } : {}),
    ...(singleSignedOut ? { error: singleSignedOut } : {}),
  };
}

function agyErrorText(stdout, stderr) {
  let parsedError = '';
  if (typeof stdout === 'string' && stdout.trim().startsWith('{')) {
    try {
      const data = JSON.parse(stdout);
      parsedError = [data?.error, data?.message].filter((v) => typeof v === 'string').join(' ');
    } catch { /* Non-JSON output is checked directly below. */ }
  }
  return [parsedError, stderr, stdout].filter(Boolean).join('\n');
}

export async function agyPicker(timeout = 4000) {
  try {
    const { stdout, stderr } = await promisify(execFile)('agy', ['models'], {
      timeout,
      maxBuffer: 128 * 1024,
    });
    const families = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      const [id, name] = line.split('\t');
      if (!id || !name) continue;
      const parsed = agyModelRequest(id);
      const model = parsed?.model || id;
      if (!families.has(model))
        families.set(model, {
          model,
          name: parsed?.effort ? name.replace(/\s*\([^()]+\)$/, '') : name,
          efforts: [],
        });
      const efforts = families.get(model).efforts;
      if (parsed?.effort && !efforts.includes(parsed.effort)) efforts.push(parsed.effort);
    }
    if (families.size) return { models: [...families.values()] };
    if (isSignedOutText(agyErrorText(stdout, stderr)))
      return { signedOut: true, error: signedOutMessage('agy') };
  } catch (error) {
    if (!error?.killed && isSignedOutText(agyErrorText(error?.stdout, error?.stderr)))
      return { signedOut: true, error: signedOutMessage('agy') };
    // An offline or signed-out picker should not hide the other installed harnesses.
  }
  return { error: 'Could not read the Antigravity model list. Run `agy models` in this project.' };
}

// Re-verify a harness previously recorded as signed out before refusing a launch,
// so a developer who just ran the sign-in command can immediately retry.
export async function recheckSignedOutHarness(adapter, { accounts, root, auth, budget = 2500 } = {}) {
  if (adapter === 'Codex') {
    try {
      const data = await withCodexAppServer(
        (conn) => conn.request('account/read', { refreshToken: false }),
        budget,
      );
      if (data && data.account == null && data.requiresOpenaiAuth === true) return true;
      auth?.set('Codex', 'ready');
      return false;
    } catch (error) {
      return isSignedOutText(error?.message);
    }
  }
  if (adapter === 'agy') {
    const picker = await agyPicker(budget);
    if (picker.models?.length) {
      auth?.set('agy', 'ready');
      return false;
    }
    return Boolean(picker.signedOut);
  }
  if (adapter === 'OpenCode') {
    try {
      const config = await openCodeConfig(root || process.cwd());
      const models = await openCodePicker(config, budget);
      if (models.length || config.length) {
        auth?.set('OpenCode', 'ready');
      }
      return false;
    } catch (error) {
      return error instanceof SignedOutError || (!error?.killed && isSignedOutText(error?.message));
    }
  }
  if (adapter === 'Claude') {
    try {
      const result = await accounts?.inspectPrimary(AbortSignal.timeout(budget));
      if (result?.status === 'signed-out') return true;
      if (result) auth?.set('Claude', 'ready');
      return false;
    } catch {
      return false;
    }
  }
  return false;
}
