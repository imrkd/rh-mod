// What the Harnesses screen shows, worked out from the gateway's readings and samples.
// Nothing here draws. The screen and the plain-text summary both read this view.
import { bold, code, table } from './markdown.js';
import { harnessDisplayName } from '../models.js';
import { signedOutNote } from '../signed-out.js';
import { timeLeft } from './meter.js';
import { formatAllowance, percentUsed, isLastKnownReading } from '../allowance-pace.js';
import { agentPhase } from './agent-outcome.js';

const NO_WINDOW = 'no allowance window';
const NO_FIGURES = "No reading yet. Claude Code reports one after this account's next request.";
const UNREADABLE = 'Could not read its allowance.';
// The harness can report an allowance once the developer signs in where it keeps one.
const CONSOLE_SIGNED_OUT = { OpenCode: 'sign in to OpenCode Console to see Go' };
const attention = { 'needs sign-in': 'Needs sign-in', 'login changed': 'Sign-in changed' };
const windowOrder = ['session', 'weekly', 'monthly', 'other', 'resets'];
const windowNames = { session: 'Session', weekly: 'Week', monthly: 'Month', resets: 'Resets' };

// A named login supplies its own profile ID. Unpinned Claude readings belong to the current account.
function matches(entry, item) {
  if (entry.profileId || item.profileId)
    return Boolean(entry.profileId) && entry.profileId === item.profileId &&
      ['Claude', 'Claude Code'].includes(item.harness);
  const primary = entry.name === 'Claude' || entry.name === 'Claude Code';
  return primary ? ['Claude Code', 'Claude'].includes(item.harness) : entry.name === item.harness;
}

function monetaryBalance(r) {
  if (!Number.isFinite(r.balance) || r.balance < 0 || !/^[A-Z]{3}$/.test(r.currency || '')) return '';
  return r.currency + ' ' + r.balance.toLocaleString('en-US', {
    minimumFractionDigits:2, maximumFractionDigits:6,
  }) + ' left';
}

// Reported session costs are cumulative and attributed only when all included
// turns belong to the requested scope. Subscription windows take precedence.
export function reportedCosts(usage, readings = [], now = Date.now()) {
  const costs = new Map();
  for (const {harness, profileId, account, amount, currency} of usage?.sessionCosts || []) {
    if (!Number.isFinite(amount) || amount < 0 || !/^[A-Z]{3}$/.test(currency || '')) continue;
    if (readings.some(row => matches({name:harness, profileId}, row) && percentUsed(row) !== undefined &&
        (!row.resetAt || row.resetAt > now))) continue;
    const key = JSON.stringify([harness, profileId || '', currency]);
    const sum = costs.get(key) || {harness, profileId, account, currency, amount:0};
    sum.amount += amount;
    costs.set(key, sum);
  }
  return [...costs.values()].map(cost => {
    const {currency, amount} = cost;
    const figure = amount > 0 && amount < 0.005 ? '<' : '';
    const number = figure ? '0.01' : amount.toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2});
    return {...cost, text:figure + (currency === 'USD' ? '$' + number : number + ' ' + currency) + ' reported'};
  });
}

function duration(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '';
  if (minutes % 1440 === 0) return minutes / 1440 + (minutes === 1440 ? ' day' : ' days');
  if (minutes % 60 === 0) return minutes / 60 + (minutes === 60 ? ' hour' : ' hours');
  return minutes + ' min';
}

const two = (n) => String(n).padStart(2, '0');
export const clock = (at) => { const d = new Date(at); return two(d.getHours()) + ':' + two(d.getMinutes()); };
const lastRead = at => 'Last read ' + (Number.isFinite(at) ? clock(at) : 'earlier') + '.';

// One line per allowance. A window limited to a model or a named scope is nested under
// the window of the same kind and length. `used` is a percentage; `amount` is a balance or a count.
export function allowanceRows(entry, readings = [], now = Date.now()) {
  const groups = new Map();
  for (const r of readings) {
    if (!matches(entry, r) || (r.resetAt && r.resetAt <= now)) continue;
    const kind = windowOrder.includes(r.window) ? r.window : 'other';
    const money = monetaryBalance(r);
    const resets = Number.isSafeInteger(r.limitResets) && r.limitResets > 0 ? r.limitResets + ' available' : '';
    const used = money || resets ? undefined : percentUsed(r);
    if (!money && !resets && used === undefined) continue;
    const named = kind === 'other' ? r.period || duration(r.windowMinutes) || 'Allowance' : windowNames[kind];
    const key = [kind, r.windowMinutes || '', kind === 'other' ? named : ''].join('/');
    if (!groups.has(key)) groups.set(key, {kind, minutes:r.windowMinutes || 0, label:named, base:[], nested:[]});
    const part = r.model?.name || r.model?.id || r.scope || '';
    const row = {
      ...(used === undefined ? {amount:money || resets} : {used}),
      reset:r.resetAt ? timeLeft(r.resetAt - now) : '',
      ...(isLastKnownReading(r, now) ? {stale:true, observedAt:r.observedAt} : {}),
    };
    if (part) groups.get(key).nested.push({...row, depth:1, label:'· ' + part});
    else groups.get(key).base.push({...row, depth:0, label:money ? 'Budget' : named});
  }
  const ordered = [...groups.values()].sort((a, b) =>
    windowOrder.indexOf(a.kind) - windowOrder.indexOf(b.kind) || a.minutes - b.minutes);
  // Two session windows of different lengths are told apart by their length.
  for (const kind of ['session', 'other']) {
    const same = ordered.filter(g => g.kind === kind && g.label === windowNames[kind]);
    if (same.length > 1) for (const g of same) {
      const length = duration(g.minutes);
      if (length) { for (const row of g.base) if (row.label === g.label) row.label = length; g.label = length; }
    }
  }
  const rows = ordered.flatMap(g => [
    ...(g.base.length ? g.base : [{depth:0, label:g.label, header:true}]),
    ...g.nested,
  ]);
  const figures = rows.filter(row => !row.header);
  const stale = figures.filter(row => row.stale);
  // One note suffices for a shared observation. In a mixed sample, date
  // only the stale figures so it does not look like the live ones are old.
  if (stale.length !== figures.length || new Set(stale.map(row => row.observedAt)).size > 1)
    for (const row of stale) row.lastRead = lastRead(row.observedAt);
  return rows;
}

// Notes say in words what a meter cannot: figures that are old, or a source that reports nothing.
function notesFor(entry, rows, samples, costs, sampled) {
  const mine = samples.filter(s => matches(entry, s));
  const notes = [];
  const stale = rows.filter(row => row.stale && !row.lastRead);
  if (stale.length) {
    // Figures that are minutes old are shown as ordinary readings. These are old enough to say so, once and quietly.
    const at = Math.max(...stale.map(row => row.observedAt).filter(Number.isFinite));
    notes.push({text:lastRead(at), lastRead:true});
  }
  if (!rows.length) {
    if (mine.some(s => s.harness === 'Claude Code' && s.source === 'plan' && s.status === 'none'))
      notes.push({text:NO_FIGURES});
    else if ((mine.some(s => s.status === 'failed') || (!mine.length && samples.some(s => s.all && s.status === 'failed'))) && !mine.some(s => s.status === 'none'))
      notes.push({text:UNREADABLE, caution:true});
    else if (sampled || costs.length) {
      // The harness answered and has no window to report, as when it is paid for by use.
      const status = mine.some(s => s.status === 'console-signed-out') ? CONSOLE_SIGNED_OUT[entry.name] || NO_WINDOW : NO_WINDOW;
      notes.push({text:sentence(status) + (costs.length ? ' · ' + costs.join(' · ') : '.')});
      return notes;
    }
  }
  if (costs.length) notes.push({text:costs.join(' · ')});
  return notes;
}

export function harnessesView({installed = [], accounts = [], currentName = '', readings = [], samples = [],
  usage, sampled = false, now = Date.now(), checkedAt = now}) {
  const reported = reportedCosts(usage, readings, now);
  const identity = (entry, extra) => {
    if (extra.disabled) return {...extra, rows:[], notes:[]};
    const mine = samples.filter(s => matches(entry, s));
    const sampleSignedOut = mine.some(s => s.status === 'signed out');
    const sampleAnswered = mine.some(s => s.status && s.status !== 'signed out' && s.status !== 'failed' && s.status !== 'console-signed-out');
    const signedOut = extra.id
      ? extra.state === 'needs sign-in' || sampleSignedOut
      : sampleSignedOut || (Boolean(extra.signedOut) && !sampleAnswered);
    const loginChanged = Boolean(extra.id && extra.state === 'login changed');
    if (signedOut) {
      return {...extra, signedOut:true, rows:[], notes:[{text:signedOutNote(entry), caution:true}]};
    }
    if (loginChanged) {
      return {...extra, signedOut:false, rows:[], notes:[]};
    }
    const rows = allowanceRows(entry, readings, now);
    const costs = reported.filter(row => matches(entry, row)).map(row => row.text);
    return {...extra, rows, notes:notesFor(entry, rows, samples, costs, sampled && extra.found !== false)};
  };
  const claudeInstalled = installed.find(item => !item.profileId && (item.name === 'Claude' || item.name === 'Claude Code'));
  const claude = [
    // The account this Claude Code session is signed in to. Its name is a label the developer chose.
    identity({name:'Claude'}, {
      ...(currentName ? {key:'current', current:true, name:currentName, tag:'current account'}
        : {key:'current', current:true, name:'Current account'}),
      signedOut:Boolean(claudeInstalled?.signedOut),
    }),
    ...accounts.map(item => identity({name:item.name, adapter:'Claude', profileId:item.id}, {
      key:item.id, id:item.id, state:item.state, name:item.name, disabled:Boolean(item.disabled),
      attention:item.disabled ? '' : (attention[item.state] || ''), signedOut:item.state === 'needs sign-in',
    })),
  ];
  const harnesses = installed
    .filter(item => !item.profileId && item.name !== 'Claude' && item.name !== 'Claude Code')
    .map(item => identity(item, {
      key:item.name, harness:item.name, name:harnessDisplayName(item.name),
      found:Boolean(item.found), disabled:Boolean(item.disabled), signedOut:Boolean(item.signedOut),
    }))
    .filter(item => item.found || item.rows.length);
  return {
    claude, harnesses, installedCount:harnesses.filter(item => item.found).length,
    checked:sampled ? clock(checkedAt) : '',
  };
}

export const accountCount = (n) => n + (n === 1 ? ' account' : ' accounts');
export const allowanceValue = row => row.amount || formatAllowance(row.used);

// The same reading as plain text, for a host that does not place the pane. Such a host may draw
// it in a proportional font, so each harness is a short block: its name, then one line a window.
const sentence = (text) => text[0].toUpperCase() + text.slice(1);
// A Remote Control client is sent Markdown: one table, a row a window, the harness named once.
export function harnessesSummary(view, agents = [], { markdown = false } = {}) {
  const read = (item, name, nested = false) => {
    if (item.disabled) return { name, windows: [], notes: ['Disabled'] };
    const scopes = new Set(item.rows.filter(row => row.depth).map(row => row.label.slice(2)));
    const oneScope = !nested && scopes.size === 1 && item.rows.every(row => row.header || row.depth);
    if (oneScope) name += ' · ' + [...scopes][0];
    let window;
    const windows = item.rows.flatMap(row => {
      if (!row.depth) window = row.label;
      if (row.header) return nested ? [{label:row.label, value:'', reset:''}] : [];
      return [{
        label: nested ? row.label : row.depth && !oneScope ? window + ' (' + row.label.slice(2) + ')' : window,
        value: allowanceValue(row),
        reset: row.reset || '', lastRead:row.lastRead,
      }];
    });
    const notes = [...(item.attention && !item.signedOut ? [item.attention] : []), ...item.notes.map(note => note.text)];
    if (!windows.length && !notes.length) notes.push(sentence(NO_WINDOW) + '.');
    return { name, windows, notes };
  };
  const items = [
    ...view.claude.map(item => read(item, 'Claude · ' + item.name + (item.current && item.tag ? ' (current account)' : ''), true)),
    ...view.harnesses.map(item => read(item, item.name)),
  ];
  let work = '';
  if (agents.length) {
    const phases = agents.map(agentPhase);
    const running = phases.filter(phase => phase === 'running').length;
    const waiting = phases.filter(phase => phase === 'permission' || phase === 'answer').length;
    const finished = phases.length - running - waiting;
    const counts = [waiting && waiting + ' waiting', running && running + ' active', finished && finished + ' finished'].filter(Boolean);
    work = sentence(counts.join(', ')) + '.';
  }
  if (markdown) {
    const rows = items.flatMap(({ name, windows, notes }) => [
      ...windows.flatMap(w => [[w.label, w.value, w.reset], ...(w.lastRead ? [[w.lastRead, '', '']] : [])]),
      ...notes.map(note => [note, '', '']),
    ].map((cells, at) => [at ? '' : bold(name), ...cells]));
    return [
      bold('Harnesses'), '',
      table(['Harness', 'Allowance', 'Reading', 'Resets in'], rows),
      ...(work ? ['', bold('Agents') + ' · ' + work + ' ' + code('/rh agents') + ' lists them.'] : []),
    ].join('\n');
  }
  const lines = ['Harnesses', '', ...items.flatMap(({ name, windows, notes }) => [
    name,
    ...windows.map(w => w.label + (w.value ? ': ' + w.value : '') + (w.reset ? ', resets in ' + w.reset : '') +
      (w.lastRead ? ' · ' + w.lastRead : '')),
    ...notes,
    '',
  ])];
  if (work) lines.push('Agents', work + ' /rh agents lists them.');
  while (lines.at(-1) === '') lines.pop();
  return lines.join('\n');
}
