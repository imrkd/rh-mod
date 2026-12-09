import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readCatalogue } from './refresh-model-prices.mjs';

export const catalogueUrl = 'https://openrouter.ai/api/v1/models';
const valid = n => Number.isFinite(n);

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const scoreFields = ['engineering', 'intelligence', 'webapps'];
const validField = (field, value) => valid(value) && (field !== 'webapps' || (value >= 0 && value <= 100));

function mergeScores(prior, incoming, date) {
  const models = {};
  const priorDate = datePattern.test(prior?.date || '') ? prior.date : '';
  if (priorDate && prior?.models && typeof prior.models === 'object' && !Array.isArray(prior.models)) {
    for (const [id, prev] of Object.entries(prior.models)) {
      if (!prev || typeof prev !== 'object') continue;
      const entry = {}, dates = {};
      for (const field of scoreFields) {
        if (!validField(field, prev[field])) continue;
        entry[field] = prev[field];
        const fieldDate = datePattern.test(prev.dates?.[field] || '') ? prev.dates[field] : priorDate;
        if (fieldDate !== date) dates[field] = fieldDate;
      }
      if (Object.keys(entry).length) {
        if (Object.keys(dates).length) entry.dates = dates;
        models[id] = entry;
      }
    }
  }
  for (const [id, next] of Object.entries(incoming)) {
    const prev = models[id];
    const entry = prev ? { ...prev } : {};
    const dates = prev?.dates ? { ...prev.dates } : {};
    for (const field of scoreFields) {
      if (!(field in next)) continue;
      entry[field] = next[field];
      delete dates[field];
    }
    if (Object.keys(dates).length) entry.dates = dates;
    else delete entry.dates;
    models[id] = entry;
  }
  return { date, models };
}

export async function refreshScores(db, fetchCatalogue = fetch, now = () => new Date()) {
  try {
    const response = await fetchCatalogue(catalogueUrl, {signal:AbortSignal.timeout(2500), redirect:'error'});
    const text = await readCatalogue(response);
    if (text === undefined) return false;
    const raw = JSON.parse(text), models = {};
    if (!Array.isArray(raw.data)) return false;
    for (const item of raw.data) {
      if (typeof item?.id !== 'string' || !item.id.includes('/')) continue;
      const scores = {};
      const analysis = item.benchmarks?.artificial_analysis;
      if (valid(analysis?.engineering_index)) scores.engineering = analysis.engineering_index;
      if (valid(analysis?.intelligence_index)) scores.intelligence = analysis.intelligence_index;
      for (const entry of Array.isArray(item.benchmarks?.design_arena) ? item.benchmarks.design_arena : []) {
        if (entry?.arena === 'agents' && entry.category === 'webapps' && valid(entry.win_rate) && entry.win_rate >= 0 && entry.win_rate <= 100)
          scores.webapps = entry.win_rate;
      }
      if (Object.keys(scores).length) models[item.id] = scores;
    }
    if (!Object.keys(models).length) return false;
    let prior;
    try { prior = JSON.parse(db.prepare('SELECT data FROM model_score_catalog WHERE id=1').get()?.data || 'null'); }
    catch { /* Replace unreadable cache data. */ }
    const merged = mergeScores(prior, models, now().toISOString().slice(0, 10));
    db.prepare('UPDATE model_score_catalog SET data=? WHERE id=1').run(JSON.stringify(merged));
    return true;
  } catch { return false; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const db = new DatabaseSync(process.argv[2]);
    db.exec('PRAGMA busy_timeout=2000');
    await refreshScores(db);
    db.close();
  } catch { /* The next day can try again. */ }
}
