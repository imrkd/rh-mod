import { bold } from './markdown.js';
import { harnessDisplayName } from '../models.js';
import { allowanceRows, allowanceValue, reportedCosts } from './harness-view.js';
import { hostUsageItems } from './host-session.js';
import { formatPercent, formatAllowance } from '../allowance-pace.js';
import { elapsed } from './meter.js';
import { modelLabel } from './run-reading.js';
import { tokenCells, tokenLabels, tokenTotal, turnsText, unsplitNote } from './usage-format.js';

function formatAllowances(rows) {
  let window = '';
  return rows.flatMap(row => {
    if (!row.depth) window = row.label;
    if (row.header) return [];
    const part = row.depth ? row.label.replace(/^·\s*/, '') : '';
    const label = row.depth ? (window ? window + ' (' + part + ')' : part) : row.label;
    return [label + ' ' + allowanceValue(row)];
  }).join(' · ');
}

export function usageSummary(stats, host, scope, { markdown = false, readings = [], now = Date.now() } = {}) {
  const hostItems = scope === 'chat' ? hostUsageItems(host?.usage, now) : [];
  const costs = reportedCosts(stats, readings, now);
  const heading = scope === 'chat' ? 'Usage · Agents · This chat'
    : scope === 'project' ? 'Usage · Agents · Recent project work' : 'Usage · Agents · Selected run';
  const groups = stats.ledger?.harnesses || [];
  const groupName = group => group.account ? 'Claude · ' + group.account : harnessDisplayName(group.harness);
  const entries = groups.flatMap(group => {
    const name = groupName(group);
    const allowances = allowanceRows({name:group.harness, profileId:group.profileId}, readings, now);
    const allowance = formatAllowances(allowances);
    const label = markdown ? bold(name) : name;
    const rows = [[allowance ? label + ' · ' + allowance : label, group.unattributed]];
    for (const model of group.models) rows.push([
      (markdown ? (model.running ? '● ' : '↳ ') : (model.running ? '● ' : '') + name + ' · ') + modelLabel(model), model,
    ]);
    return rows;
  });
  if (groups.length) entries.push([markdown ? bold('Total') : 'Total', stats]);
  const summary = stats.turns ? tokenTotal(stats) + ' · ' + turnsText(stats.turns) + ' · ' + stats.reported +
    ' of ' + stats.turns + ' reported tokens.' : 'No delegated turns in this scope.';
  const notes = [summary];
  if (stats.ledger?.unsplitInput) notes.push(unsplitNote);
  if (entries.some(([, row]) => row && tokenCells(row).includes('?'))) notes.push('? = not reported.');
  if (scope === 'project' && stats.runs === stats.limit && stats.runs > 0) notes.push('Latest ' + stats.runs + ' runs.');
  const hostValue = item => item.kind === 'rateLimit'
    ? formatAllowance(item.percent) + (item.reset ? ' · resets in ' + item.reset : '')
    : [item.detail, item.percent !== undefined ? '(' + formatPercent(item.percent) + ')' : ''].filter(Boolean).join(' ');
  const hostLines = banner => hostItems.length ? [banner, ...hostItems.map(item =>
    (markdown ? '- ' : '') + item.label + ': ' + hostValue(item)), ''] : [];
  const costLines = costs.map(cost => (markdown ? '- ' : '') + groupName(cost) + ' · ' + cost.text);
  if (markdown) {
    const lines = entries.map(([label, row]) => row
      ? '- ' + [label, turnsText(row.turns), row.activeMs ? elapsed(row.activeMs) : '',
          ...tokenCells(row).map((value, i) => value + ' ' + tokenLabels[i])].filter(Boolean).join(' · ')
      : '- ' + label);
    return [
      ...hostLines(bold('Claude · This chat')), bold(heading),
      ...(lines.length ? lines : []),
      notes.join(' '), ...(costLines.length ? ['', ...costLines] : []),
    ].join('\n');
  }
  return [...hostLines('Claude · This chat'), heading, ...entries.map(([label, row]) => row
    ? [label, turnsText(row.turns), ...tokenCells(row).map((value, i) => value + ' ' + tokenLabels[i])].join(' · ')
    : label), ...notes, ...costLines].join('\n');
}
