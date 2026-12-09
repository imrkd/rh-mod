import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { modelIdentity, undatedClaudeModel } from '../models.js';
import snapshot from './models-dev-snapshot.mjs';

// Extracted from https://models.dev/api.json on 2026-12-06. Kept in the v1
// provider/model shape. Newer cached catalogues can also provide display names.
const daily = 24 * 60 * 60 * 1000;
const valid = (n) => Number.isFinite(n) && n >= 0;
export const pricePair = (cost) => valid(cost?.input) && valid(cost?.output)
  ? {input:cost.input, output:cost.output} : undefined;

export const priceCacheSchema = 'CREATE TABLE IF NOT EXISTS model_price_catalog (id INTEGER PRIMARY KEY, attempted INTEGER NOT NULL, data TEXT)';
const table = db => db.exec(priceCacheSchema);

// Reserve the day's attempt atomically across gateway processes before spawning the
// detached reader. A failed request retains the last successful data and the reservation.
export function schedulePriceRefresh(db, home, now = Date.now(), start = spawn) {
  try {
    table(db);
    const changed = db.prepare(`INSERT INTO model_price_catalog(id,attempted) VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET attempted=excluded.attempted
      WHERE model_price_catalog.attempted <= excluded.attempted - ?`).run(now, daily).changes;
    if (!changed) return;
    const child = start(process.execPath, ['--no-warnings', fileURLToPath(new URL('./refresh-model-prices.mjs', import.meta.url)),
      join(home, 'activity.sqlite')], {detached:true, stdio:'ignore'});
    child.on('error', () => {});
    child.unref();
  } catch { /* Prices never block model discovery. */ }
}

export function priceCatalog(db) {
  let cached;
  try { table(db); cached = JSON.parse(db.prepare('SELECT data FROM model_price_catalog WHERE id=1').get()?.data || 'null'); }
  catch { /* Fall back to the shipped copy. */ }
  return {cached, snapshot};
}

function lookup(catalog, provider, model) {
  for (const data of [catalog.cached, catalog.snapshot]) {
    const models = data?.[provider]?.models;
    const value = models?.[model] || (models && Object.entries(models).find(([id]) => {
      const identity = modelIdentity(id);
      return identity.model === model && !identity.effort && !identity.contextWindow;
    })?.[1]);
    const cost = pricePair(value?.cost);
    if (cost) return cost;
  }
}

export function cataloguePrice(row, catalog) {
  const identity = modelIdentity(row.model);
  if (identity.author) return lookup(catalog, identity.author, identity.model) ||
    lookup(catalog, identity.author, undatedClaudeModel(identity.model));
  // An unfamiliar qualified identifier is still eligible for its exact entry.
  const slash = row.model.indexOf('/');
  return slash > 0 ? lookup(catalog, row.model.slice(0, slash), row.model.slice(slash + 1)) : undefined;
}

export function catalogueName(row, catalog) {
  const slash = row.model.indexOf('/');
  const identity = modelIdentity(row.model);
  // A qualified route has its own catalogue entry, whose name may describe a
  // provider-specific variant. Do not substitute a different provider's name.
  const provider = slash > 0 ? row.model.slice(0, slash) : identity.author;
  const model = slash > 0 ? row.model.slice(slash + 1) : identity.model;
  for (const data of [catalog?.cached, catalog?.snapshot]) {
    const name = data?.[provider]?.models?.[model]?.name;
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
}

export function modelPrice(row, catalog) {
  const supplied = pricePair(row.price);
  return supplied || cataloguePrice(row, catalog);
}
