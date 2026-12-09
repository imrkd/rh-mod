import { formatAllowance, isLastKnownReading, percentUsed } from '../allowance-pace.js';
import { harnessDisplayName, modelChoiceDisplayName, agentModelDisplayName } from '../models.js';

const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const oneLine = value => String(value || '').replace(/\s+/g, ' ').trim();
function modelMatches(row, value) {
  const term = normalize(value);
  if (!term) return false;
  const names = [row.model, row.model.split('/').at(-1), row.name, row.alias, agentModelDisplayName(row.model)]
    .map(normalize).filter(Boolean);
  if (names.includes(term)) return true;
  // Claude reports family allowances such as "Sonnet", rather than a model ID.
  return ['sonnet', 'opus', 'haiku', 'fable'].includes(term) && names.some(name =>
    name === term || name.startsWith('claude' + term) || name.startsWith(term));
}

function relevant(row, reading, now) {
  if (reading.resetAt && reading.resetAt <= now) return false;
  if (row.profileId) {
    if (reading.profileId !== row.profileId || !['Claude', 'Claude Code'].includes(reading.harness)) return false;
  } else if (reading.profileId || reading.harness !== (row.harness === 'Claude' ? 'Claude Code' : row.harness)) return false;
  if (reading.model && ![reading.model.id, reading.model.name].some(name => modelMatches(row, name))) return false;
  if (reading.scope && !reading.scope.split(',').some(name => modelMatches(row, name))) return false;
  // OpenCode's Go meters apply to Go models, not the workspace's other providers.
  if (row.harness === 'OpenCode' && / · Go$/.test(reading.allowance || '') && !row.model.startsWith('opencode-go/')) return false;
  return true;
}

const labels = {session:'Session', weekly:'Week', monthly:'Month', credits:'Credits'};
export function modelAllowance(row, readings = [], now = Date.now()) {
  const candidates = readings.filter(reading => relevant(row, reading, now)).map(reading => ({reading, used:percentUsed(reading)}));
  const percentages = candidates.filter(item => item.used !== undefined)
    .sort((a, b) => b.used - a.used || Number(isLastKnownReading(a.reading, now)) - Number(isLastKnownReading(b.reading, now)));
  if (percentages.length) {
    const {reading, used} = percentages[0];
    const label = labels[reading.window] || oneLine(reading.period) || 'Allowance';
    return label + ' ' + formatAllowance(used) +
      (isLastKnownReading(reading, now) ? ' (last known)' : '');
  }
  // Balances and percentages have no common scale. Use a balance only when no
  // relevant percentage exists, preferring a model-specific balance.
  const money = candidates.filter(({reading:r}) => Number.isFinite(r.balance) && r.balance >= 0 && /^[A-Z]{3}$/.test(r.currency || ''))
    .sort((a, b) => Number(Boolean(b.reading.model)) - Number(Boolean(a.reading.model)) || a.reading.balance - b.reading.balance)[0]?.reading;
  if (money) return (labels[money.window] || oneLine(money.period) || 'Allowance') + ' ' + money.currency + ' ' +
    money.balance.toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:6}) + ' left' +
    (isLastKnownReading(money, now) ? ' (last known)' : '');
}

export function modelWithAllowance(row, readings, now = Date.now()) {
  const allowance = modelAllowance(row, readings, now);
  return {...row, ...(allowance ? {allowance} : {})};
}

export const hasModelPrice = row =>
  Boolean(row.price && Number.isFinite(row.price.input) && Number.isFinite(row.price.output) &&
    row.price.input >= 0 && row.price.output >= 0);

export const hasModelScore = row =>
  row.score?.source === 'Artificial Analysis Engineering Index' && Number.isFinite(row.score.value);

export function modelDescription(row, display, allowance, choices = []) {
  display = modelChoiceDisplayName(row, choices, display);
  const price = hasModelPrice(row) ? '$' + row.price.input + ' / $' + row.price.output + ' per M' : '';
  const score = hasModelScore(row) ? 'Eng ' + Math.round(row.score.value) : '';
  const details = [price, score, allowance].filter(Boolean).map(value => ' · ' + value).join('');
  const harness = ' through ' + oneLine(harnessDisplayName(row.harness));
  // Preserve the decision signals and the route even for unusually long model IDs.
  const room = Math.max(12, 160 - harness.length - details.length);
  display = oneLine(display);
  const short = display.length > room ? display.slice(0, room - 1) + '…' : display;
  return short + harness + details;
}
