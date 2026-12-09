// The Harnesses screen: each Claude account and installed harness with its
// allowances. `harnessesPane` only draws. `drawHome` connects it.
import { color } from './colors.js';
import { cells, clip, meter, meterShare } from './meter.js';
import { accountCount } from './harness-view.js';
import { ledger, innerWidth, MARGIN } from './ledger.js';
import { S } from './state.js';
import { currentDirectory, loadAllowances } from './pane-data.js';
import { act, navigate, startAccountForm, openAccountDetails, openCurrentAccountName, toggleHarness } from './pane-navigation.js';
import { formatPercent } from '../allowance-pace.js';

const INDENT = 2, GAP = 2, METER_MAX = 18, METER_MIN = 6, LABEL_MIN = 5;
const DESKTOP_GAP = 1, DESKTOP_LABEL_MAX = 24, DESKTOP_METER_MAX = 10, DESKTOP_METER_MIN = 6;

// Column widths shared by every allowance line in the terminal, so meters line up down the page.
// The meter gives up width first, then labels are cut, then the meter goes, then the reset time.
function allowanceColumns(rows, width) {
  const measured = rows.filter(row => !row.header);
  const percent = measured.filter(row => row.used !== undefined);
  let label = Math.min(14, Math.max(LABEL_MIN, ...rows.map(row => cells(row.label))));
  const value = Math.max(4, ...percent.map(row => cells(formatPercent(row.used))));
  let time = Math.max(0, ...measured.map(row => cells(row.reset)));
  const fixed = () => INDENT + label + GAP + GAP + value + (time ? GAP + time : 0);
  let bar = Math.min(METER_MAX, width - fixed());
  if (bar < METER_MIN) {
    label = Math.max(LABEL_MIN, label - (METER_MIN - bar));
    bar = Math.min(METER_MAX, width - fixed());
  }
  if (bar < METER_MIN) {
    bar = 0;
    if (INDENT + label + GAP + value + GAP + time > width) time = 0;
    label = Math.min(label, Math.max(1, width - INDENT - GAP - value));
  }
  return { label, bar, value, time };
}

// Column widths shared by every allowance row on non-terminal surfaces (desktop, vscode).
// Uses Box numeric cell widths so every bar, percent and reset lines up across all sections,
// while leaving the label column wide enough for long sub-labels like "· Claude and GPT models".
function desktopAllowanceColumns(rows, width) {
  const measured = rows.filter(row => !row.header);
  const percent = measured.filter(row => row.used !== undefined);
  let label = Math.min(DESKTOP_LABEL_MAX, Math.max(LABEL_MIN, ...rows.map(row => cells(row.label))));
  const value = Math.max(5, ...percent.map(row => cells(formatPercent(row.used)) + 1));
  let time = width >= 42 ? Math.max(0, ...measured.map(row => cells(row.reset))) : 0;
  const fixed = () => INDENT + label + DESKTOP_GAP + DESKTOP_GAP + value + (time ? DESKTOP_GAP + time : 0);
  let bar = width >= 50 ? Math.min(DESKTOP_METER_MAX, width - fixed()) : 0;
  if (width >= 50 && bar < DESKTOP_METER_MIN) {
    label = Math.max(LABEL_MIN, label - (DESKTOP_METER_MIN - bar));
    bar = Math.min(DESKTOP_METER_MAX, width - fixed());
  }
  if (bar < DESKTOP_METER_MIN) {
    bar = 0;
    const room = () => INDENT + label + DESKTOP_GAP + value + (time ? DESKTOP_GAP + time : 0);
    if (room() > width) label = Math.max(LABEL_MIN, label - (room() - width));
    if (room() > width) {
      time = 0;
      label = Math.min(label, Math.max(1, width - INDENT - DESKTOP_GAP - value));
    }
  }
  return { label, bar, value, time };
}

export function harnessesPane(ui, view, actions, { width: paneWidth = 58, surface = 'terminal', placement = 'dock', viewport, checking = false } = {}) {
  const width = innerWidth(paneWidth);
  const terminal = surface === 'terminal';
  const { Box, Button } = ui;
  const { text, link } = ledger(ui, width, surface);
  // Off the terminal, docked panes stay single-column so meters and labels keep room;
  // full-window panes split into two flexible columns when the viewport is wide enough.
  const twoColumns = view.harnesses.length > 0 && (terminal ? paneWidth >= 120 : placement === 'full' && paneWidth >= 120);
  const columnWidth = twoColumns ? Math.floor((width - 4) / 2) : width;
  const { section, aside } = ledger(ui, columnWidth, surface);
  const all = [...view.claude, ...view.harnesses].flatMap(item => item.rows);
  const columns = terminal ? allowanceColumns(all, columnWidth) : desktopAllowanceColumns(all, columnWidth);

  const allowance = (row) => {
    const labelTone = row.depth || row.stale ? color.dim : color.body;
    if (!terminal) {
      const labelBox = Box({ flexDirection: 'column', width: columns.label, flexShrink: 0,
        children: [text(row.label, { color: labelTone, wrap: 'wrap' })] });
      if (row.header) return Box({ flexDirection: 'row', paddingLeft: INDENT, children: [labelBox] });
      const resetBox = columns.time && row.reset
        ? Box({ flexDirection: 'row', width: columns.time, flexShrink: 0,
            children: [text(row.reset, { color: color.dim, tabular: true })] }) : null;
      if (row.used === undefined) {
        const amountBox = resetBox && columns.bar
          ? Box({ width: columns.bar + DESKTOP_GAP + columns.value, flexShrink: 0,
              children: [text(row.amount, { color: row.stale ? color.dim : color.body, weight: 'semibold', tabular: true })] })
          : Box({ flexGrow: 1, flexShrink: 1, minWidth: 0,
              children: [text(row.amount, { color: row.stale ? color.dim : color.body, weight: 'semibold', tabular: true })] });
        return Box({ flexDirection: 'row', gap: DESKTOP_GAP, paddingLeft: INDENT, alignItems: 'center', children: [
          labelBox,
          amountBox,
          resetBox,
        ].filter(Boolean) });
      }
      const rawFigure = formatPercent(row.used);
      const fillTone = row.stale ? color.dim : color.meterFilled;
      const share = meterShare(row.used);
      const parts = [labelBox];
      // ProgressProps directs usage-against-a-limit levels to use a bar of Boxes rather than Progress.
      if (columns.bar) {
        parts.push(Box({
          flexDirection: 'row', width: columns.bar, height: 1, flexShrink: 0, overflow: 'hidden', backgroundColor: color.meterEmpty,
          children: [
            share.filled > 0 && Box({ width: share.filled + '%', height: '100%', backgroundColor: fillTone }),
          ].filter(Boolean),
        }));
      }
      parts.push(Box({ flexDirection: 'row', width: columns.value, flexShrink: 0, justifyContent: 'flex-end',
        children: [text(rawFigure, { color: row.stale ? color.dim : color.body, weight: 'semibold', tabular: true })] }));
      if (resetBox) parts.push(resetBox);
      return Box({ flexDirection: 'row', gap: DESKTOP_GAP, paddingLeft: INDENT, alignItems: 'center', children: parts });
    }
    const labelBox = Box({ width: columns.label, flexShrink: 0,
      children: [text(row.label, { color: labelTone })] });
    if (row.header) return Box({ flexDirection: 'row', paddingLeft: INDENT, children: [labelBox] });
    const resetBox = columns.time && row.reset
      ? Box({ flexShrink: 0,
          children: [text(row.reset, { color: color.dim, tabular: true })] }) : null;
    if (row.used === undefined) {
      const amount = clip(row.amount, Math.max(4, columnWidth - INDENT - columns.label - GAP - (resetBox ? GAP + cells(row.reset) : 0)));
      return Box({ flexDirection: 'row', gap: GAP, paddingLeft: INDENT, alignItems: 'center', children: [
        labelBox,
        Box({ flexGrow: 1, flexShrink: 1, minWidth: 0,
          children: [text(amount, { color: row.stale ? color.dim : color.body, weight: 'bold', tabular: true })] }),
        resetBox,
      ].filter(Boolean) });
    }
    const rawFigure = formatPercent(row.used);
    const parts = [labelBox];
    if (columns.bar) {
      const drawn = meter(row.used, columns.bar);
      parts.push(Box({ flexDirection: 'row', width: columns.bar, flexShrink: 0, children: [
        drawn.filled && text(drawn.filled, { color: row.stale ? color.dim : color.meterFilled }),
        drawn.empty && text(drawn.empty, { color: color.meterEmpty }),
      ].filter(Boolean) }));
    }
    parts.push(Box({ flexDirection: 'row', width: columns.value, flexShrink: 0, justifyContent: 'flex-end',
      children: [text(rawFigure, { color: row.stale ? color.dim : color.body, weight: 'bold', tabular: true })] }));
    if (resetBox) parts.push(resetBox);
    return Box({ flexDirection: 'row', gap: GAP, paddingLeft: INDENT, alignItems: 'center', children: parts });
  };

  const identity = (item) => {
    const toggleable = Boolean(item.id || item.harness);
    const actionLabel = item.disabled ? 'Enable' : 'Disable';
    const actionKey = item.id ? 'toggle-account-' + item.id : 'toggle-harness-' + item.harness;
    const toggleRoom = toggleable ? cells(actionLabel) + 2 : 0;
    const headingRoom = columnWidth - toggleRoom;
    const suffix = item.tag || (item.disabled ? 'Disabled' : item.attention) || (item.current ? 'Name it' : '');
    const headingName = terminal
      ? clip(item.name, item.current && !item.tag ? headingRoom : Math.max(5, headingRoom - (suffix ? cells(suffix) + 5 : item.id ? 2 : 0)))
      : item.name;
    const sep = text(terminal ? '  ' : ' · ', { color: color.dim });
    const name = text(headingName, { color: item.disabled ? color.dim : color.body });
    const tag = item.tag ? text(item.tag, { color: color.dim }) : null;
    const state = item.disabled
      ? text('Disabled', { color: color.dim })
      : item.attention
        ? text(item.attention, { color: color.needsYou, weight: 'bold' })
        : null;
    const chevron = text(' ›', { color: color.dim });
    const heading = item.id
      ? Button({ key: 'profile-' + item.id, plain: true, onPress: () => actions.account(item),
          label: [item.name, item.disabled ? 'Disabled' : item.attention].filter(Boolean).join(' · '),
          children: [name, ...(state ? [sep, state] : []), chevron] })
      // The current account's own row opens its name. Unnamed, it offers a link that drops under the label in a narrow pane.
      : item.current && item.tag
      ? Button({ key: 'name-current', plain: true, onPress: actions.nameCurrent, label: item.name + ' · ' + item.tag,
          children: [name, sep, tag, chevron] })
      : item.current
      ? Box({ flexDirection: 'row', gap: 2, flexWrap: 'wrap', alignItems: 'center', children: [name,
          Button({ key: 'name-current', plain: true, onPress: actions.nameCurrent, label: 'Name it',
            children: [text('Name it', { color: color.action, ...(terminal ? { underline: true } : {}) }), chevron] })] })
      : state
      ? Box({ flexDirection: 'row', alignItems: 'center', children: [name, sep, state] })
      : name;
    const toggle = toggleable ? link(actionKey, actionLabel, () => actions.toggle?.(item)) : null;
    return Box({ flexDirection: 'column', children: [
      toggle ? aside(heading, toggle) : heading,
      ...item.rows.flatMap(row => [allowance(row), ...(row.lastRead ? [
        Box({ paddingLeft: INDENT + (row.depth ? 2 : 0), children: [text(row.lastRead, { color: color.dim, wrap: 'wrap' })] }),
      ] : [])]),
      ...item.notes.map(note => Box({ paddingLeft: INDENT, children: [text(note.text, { color: note.caution ? color.stale : color.dim, wrap: 'wrap' })] })),
    ] });
  };

  const legend = all.some(row => row.used !== undefined) && paneWidth >= 44 ? (columns.time ? '% used · reset' : '% used') : '';
  const list = items => items.map((item, i) => Box({ flexDirection: 'column', marginTop: i ? 1 : 0, children: [identity(item)] }));
  const claude = section('Claude', accountCount(view.claude.length), [
      ...list(view.claude),
      link('add-account', 'Add account ›', actions.add),
    ], legend);
  const others = view.harnesses.length && section('Other harnesses', view.installedCount + ' installed', list(view.harnesses),
    twoColumns ? legend : '');
  const children = twoColumns ? [Box({ flexDirection: 'row', gap: 4, children: [claude, others].map(part =>
    Box({ flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, ...(terminal ? { width: columnWidth } : {}), children: [part] })) })]
    : [claude, ...(others ? [others] : [])];
  if (checking) children.push(text('Checking allowances…', { color: color.dim, wrap: 'wrap' }));
  const refresh = 'Refresh' + (view.checked ? ' · checked ' + view.checked : '');
  children.push(link('refresh-allowances', refresh, actions.refresh));
  return Box({ flexDirection: 'column', gap: 1, paddingX: MARGIN, children });
}

export function drawHome($, ctx) {
  const { e, ui } = ctx;
  return harnessesPane(ui, currentDirectory(), {
    add: () => startAccountForm($),
    account: (account) => openAccountDetails($, account),
    nameCurrent: () => openCurrentAccountName($),
    toggle: (item) => act($, () => toggleHarness($, item)),
    refresh: () => navigate($, () => loadAllowances($, true)),
  }, { width: e.props.bodyColumns, surface: e.surface, placement: e.props.placement, viewport: e.viewport, checking: S.usageSample.checking });
}
