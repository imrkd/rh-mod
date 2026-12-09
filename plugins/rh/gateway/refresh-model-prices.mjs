import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const catalogueUrl = 'https://models.dev/api.json';
const valid = n => Number.isFinite(n) && n >= 0;
const maxBytes = 12 * 1024 * 1024;

// Fetch exposes the decoded stream, so count its bytes even when Content-Length is absent or compressed.
export async function readCatalogue(response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    return;
  }
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body.cancel();
    return;
  }
  const reader = response.body.getReader(), decoder = new TextDecoder(), parts = [];
  let bytes = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return;
      }
      parts.push(decoder.decode(value, {stream:true}));
    }
    parts.push(decoder.decode());
    return parts.join('');
  } finally { reader.releaseLock(); }
}

function mergePrices(prior, incoming) {
  const merged = {};
  if (prior && typeof prior === 'object' && !Array.isArray(prior)) {
    for (const [provider, value] of Object.entries(prior)) {
      if (!value || typeof value !== 'object' || !value.models || typeof value.models !== 'object' || Array.isArray(value.models)) continue;
      merged[provider] = { models: { ...value.models } };
    }
  }
  for (const [provider, value] of Object.entries(incoming)) {
    const models = merged[provider]?.models || {};
    for (const [id, entry] of Object.entries(value.models)) {
      const prev = models[id];
      models[id] = prev && typeof prev === 'object' && !Array.isArray(prev)
        ? { ...prev, ...entry }
        : entry;
    }
    merged[provider] = { models };
  }
  return merged;
}

// The fetch is a parameter so tests replace it, including the slow and failed cases.
export async function refreshPrices(db, fetchCatalogue = fetch) {
  try {
    const response = await fetchCatalogue(catalogueUrl, {signal:AbortSignal.timeout(2500), redirect:'error'});
    const text = await readCatalogue(response);
    if (text === undefined) return false;
    const raw = JSON.parse(text), compact = {};
    for (const [provider, value] of Object.entries(raw)) {
      const models = {};
      for (const [id, model] of Object.entries(value?.models || {})) {
        const cost = model?.cost;
        const hasCost = valid(cost?.input) && valid(cost?.output);
        const name = typeof model?.name === 'string' ? model.name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 120) : '';
        if (hasCost || name) models[id] = {...(hasCost ? {cost:{input:cost.input, output:cost.output}} : {}),
          ...(name ? {name} : {})};
      }
      if (Object.keys(models).length) compact[provider] = {models};
    }
    if (!Object.keys(compact).length) return false;
    let prior;
    try { prior = JSON.parse(db.prepare('SELECT data FROM model_price_catalog WHERE id=1').get()?.data || 'null'); }
    catch { /* Replace unreadable cache data. */ }
    const merged = mergePrices(prior, compact);
    db.prepare('UPDATE model_price_catalog SET data=? WHERE id=1').run(JSON.stringify(merged));
    return true;
  } catch { return false; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const db = new DatabaseSync(process.argv[2]);
    db.exec('PRAGMA busy_timeout=2000');
    await refreshPrices(db);
    db.close();
  } catch { /* The next day can try again. */ }
}
