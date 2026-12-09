import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { modelIdentity, undatedClaudeModel } from '../models.js';
import snapshot from './model-score-snapshot.mjs';

const daily = 24 * 60 * 60 * 1000;
const fields = {
  engineering: {output:'score', source:'Artificial Analysis Engineering Index'},
  intelligence: {output:'intelligence', source:'Artificial Analysis Intelligence Index'},
  webapps: {output:'arena_web', source:'Design Arena'},
};
const valid = (field, n) => Number.isFinite(n) && (field !== 'webapps' || (n >= 0 && n <= 100));

export const scoreCacheSchema = 'CREATE TABLE IF NOT EXISTS model_score_catalog (id INTEGER PRIMARY KEY, attempted INTEGER NOT NULL, data TEXT)';
const table = db => db.exec(scoreCacheSchema);

export function scheduleScoreRefresh(db, home, now = Date.now(), start = spawn) {
  try {
    table(db);
    const changed = db.prepare(`INSERT INTO model_score_catalog(id,attempted) VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET attempted=excluded.attempted
      WHERE model_score_catalog.attempted <= excluded.attempted - ?`).run(now, daily).changes;
    if (!changed) return;
    const child = start(process.execPath, ['--no-warnings', fileURLToPath(new URL('./refresh-model-scores.mjs', import.meta.url)),
      join(home, 'activity.sqlite')], {detached:true, stdio:'ignore'});
    child.on('error', () => {});
    child.unref();
  } catch { /* Scores never block model discovery. */ }
}

function index(data) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data?.date || '')) return;
  const models = new Map();
  for (const [id, scores] of Object.entries(data.models || {})) {
    const identity = modelIdentity(id);
    if (identity.effort || identity.contextWindow) continue;
    const model = identity.model;
    if (!models.has(model)) models.set(model, {});
    const found = models.get(model);
    for (const field of Object.keys(fields)) {
      if (!valid(field, scores?.[field])) continue;
      const date = /^\d{4}-\d{2}-\d{2}$/.test(scores?.dates?.[field] || '') ? scores.dates[field] : data.date;
      if (!(field in found) || date > found[field].date) found[field] = {value:scores[field], date};
    }
  }
  return {date:data.date, models};
}

export function scoreCatalog(db) {
  let cached;
  try { table(db); cached = JSON.parse(db.prepare('SELECT data FROM model_score_catalog WHERE id=1').get()?.data || 'null'); }
  catch { /* Fall back to the shipped copy. */ }
  return {cached:index(cached), snapshot:index(snapshot)};
}

export function modelScores(row, catalog) {
  const model = modelIdentity(row.model).model;
  const result = {};
  for (const [data, key] of [
    [catalog?.cached, model], [catalog?.snapshot, model],
    [catalog?.cached, undatedClaudeModel(model)], [catalog?.snapshot, undatedClaudeModel(model)],
  ]) {
    const scores = data?.models?.get(key) || {};
    for (const [field, {output, source}] of Object.entries(fields)) {
      const entry = scores[field];
      if (!(output in result) && entry && valid(field, entry.value))
        result[output] = {value:entry.value, source, date:entry.date};
    }
  }
  return result;
}
