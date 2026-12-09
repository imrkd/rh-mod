// Drawing pieces the ledger screens share: a heading with its count and spacing,
// a quiet link, a destructive link and a row with a growing label and trailing action.
import { color } from './colors.js';

// A ledger screen keeps one cell clear at each side of the pane.
export const MARGIN = 1;
export const innerWidth = (width = 58) => Math.max(12, width - 2 * MARGIN);

export function ledger(ui, _width = 58, surface = 'terminal') {
  const { Box, Text, Button } = ui;
  const terminal = surface === 'terminal';
  const text = (children, props = {}) => Text({ children, wrap: 'truncate-end', ...props });
  // `legend` sits at the trailing end of the heading row and names the columns below it.
  // Sections separate with heading typography and spacing rather than drawn rule characters.
  const section = (title, count, children, legend = '') => Box({ flexDirection: 'column', children: [
    Box({ flexDirection: 'row', gap: 2, alignItems: 'center', marginBottom: 'xs', children: [
      text(title, { size: 'heading', weight: 'semibold', color: color.heading }),
      count ? text(count, { size: 'footnote', color: color.dim, tabular: true }) : null,
      legend ? Box({ flexGrow: 1, flexShrink: 1, children: [] }) : null,
      legend ? text(legend, { size: 'footnote', color: color.dim }) : null,
    ].filter(Boolean) }),
    ...children.filter(Boolean),
  ] });
  // Off the terminal the button keeps the surface's own look and hit target.
  const link = (key, label, onPress, extra = {}) => Button({ key, label, plain: true, onPress, ...extra,
    ...(terminal ? { children: text(label, { color: color.action, underline: true }) } : {}) });
  // Destructive actions carry the error tone on every surface.
  const dangerLink = (key, label, onPress, extra = {}) => Button({ key, label, plain: true, onPress, ...extra,
    children: text(label, { color: color.removed, ...(terminal ? { underline: true } : {}) }) });
  // One row: `left` grows to take the available width and `right` stays at the trailing edge.
  const aside = (left, right, alignItems = 'center') => Box({
    flexDirection: 'row', gap: 2, alignItems,
    children: [
      Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: [left] }),
      Box({ flexShrink: 0, children: [right] }),
    ],
  });
  // Actions that belong together, side by side.
  const together = (...children) => Box({ flexDirection: 'row', gap: 3, flexWrap: 'wrap', children: children.filter(Boolean) });
  return { text, section, link, dangerLink, aside, together };
}
