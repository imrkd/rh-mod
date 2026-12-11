import { color } from './colors.js';
import { MARGIN } from './ledger.js';
import { S, redraw, PANE } from './state.js';
import { observesProject } from './pane-data.js';
import { consumeFocus, navigate, openHome, openAgents, openSettings, panePlaced } from './pane-navigation.js';
import { drawClearHistory, drawSettings } from './screen-settings.js';
import { drawAgents } from './screen-agents.js';
import { drawAgent } from './screen-agent.js';
import { drawHome } from './screen-harnesses.js';
import { drawAddAccount, drawAccount } from './screen-accounts.js';

// The side pane draws tabs, the current screen and any notices.
export async function drawPane($, e, next) {
  if (e.requestId !== PANE) return next(e);
  panePlaced($);
  const ui = $.ui.resolve(e);
  const { Box, Text, Button, Input, Select } = ui;
  const col = (...children) =>
    Box({ flexDirection: 'column', children: children.filter(Boolean) });
  const txt = (children, extra = {}) => Text({ children, ...extra });
  const sub = (text) => txt(text, { dimColor: true });
  const field = (key, label, placeholder, value, change, submit, extra = {}) =>
    Input({
      key,
      label,
      placeholder,
      value,
      onInput: change,
      onSubmit: (v) => {
        change(v);
        if (submit) return submit();
      },
      ...extra,
    });
  const select = (key, label, value, entries, pick, extra = {}) =>
    Select({
      key,
      ...(label ? { label } : {}),
      value,
      options: entries,
      onSelect: async (v) => {
        await pick(v);
        redraw($);
      },
      ...extra,
    });
  // In the terminal every tab is drawn with one cell either side, selected or not. The row then
  // starts at the screens' margin and the names keep their places whichever tab is selected.
  // Off the terminal the active tab uses the surface's primary button style.
  const tab = (key, label, active, pick) =>
    Button({ key, label, dimColor: !active, onPress: pick, ...(active && consumeFocus(key) ? {autoFocus:true} : {}),
      ...(e.surface === 'terminal' ? { plain: true, children: txt(' ' + label + ' ', { wrap: 'truncate-end', ...(active
        ? { weight: 'bold', color: color.selectedTabText, backgroundColor: color.selectedTab }
        : { color: color.dim }) }) } : { variant: active ? 'primary' : 'secondary' }) });
  const tabs = (...children) => Box({ flexDirection: 'row', flexWrap: 'wrap', gap: e.surface === 'terminal' ? 0 : 'xs',
    marginBottom: 1, ...(e.surface === 'terminal' ? {} : { paddingX: MARGIN }),
    children: children.filter(Boolean) });
  const nav = tabs(
    tab('home', 'Harnesses', ['home','account','add-account'].includes(S.screen),
      () => navigate($, () => openHome($))),
    tab('agents', 'Agents', ['agents','agent'].includes(S.screen), () => navigate($, () => openAgents($))),
    tab('settings', 'Settings', ['settings','clear-history'].includes(S.screen), () => navigate($, () => openSettings($))),
  );
  const ctx = { e, ui, field, select };
  const body = drawScreen($, ctx);
  // Notices sit at the screen's margin, with a line of space above.
  const under = [
    S.agentRefreshFailed && observesProject() && sub('Agent updates paused · retrying the local gateway.'),
    S.busy && sub('Working…'),
    S.notice && txt(S.notice),
  ].filter(Boolean);
  return col(
    nav,
    body,
    under.length && Box({ flexDirection: 'column', gap: 1, paddingX: MARGIN, marginTop: 1, children: under }),
  );
}
// Choose the screen to draw. A screen whose data has not loaded draws Agents, as does an unknown screen.
function drawScreen($, ctx) {
  if (S.screen === 'account' && S.accountDraft) return drawAccount($, ctx);
  if (S.screen === 'add-account' && S.accountDraft) return drawAddAccount($, ctx);
  if (S.screen === 'home') return drawHome($, ctx);
  if (S.screen === 'clear-history' && S.historyPreview) return drawClearHistory($, ctx);
  if (S.screen === 'settings') return drawSettings($, ctx);
  if (S.screen === 'agent' && S.agentView) return drawAgent($, ctx);
  return drawAgents($, ctx);
}
