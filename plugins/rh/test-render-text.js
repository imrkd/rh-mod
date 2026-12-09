// Lay an element tree out as plain text lines, for tests and for the renders under
// tests/fixtures/renders. This is an approximation of how a terminal lays out Box and Text.
// It is not Claude Code's painter, and it draws no colour or weight.
const letters = (s) => Array.from(s);
const size = (s) => letters(s).length;
const cut = (s, n) => (size(s) <= n ? s : n <= 0 ? '' : letters(s).slice(0, n - 1).join('') + '…');

// Element constructors that build the same shape the test kit reports from `drawn()`.
export function plainElements() {
  const element = (type) => ({ children, ...props } = {}) => ({
    type, props,
    children: (Array.isArray(children) ? children.flat(Infinity) : children == null ? [] : [children])
      .filter((child) => child !== null && child !== undefined && child !== false && child !== ''),
  });
  return Object.fromEntries(['Box', 'Text', 'Button', 'Input', 'Select', 'Link', 'Image', 'Svg', 'Raster', 'Progress', 'Markdown', 'Code']
    .map((type) => [type, element(type)]));
}

function flat(node) {
  if (typeof node === 'string') return node;
  if (!node) return '';
  return (node.children || []).map(flat).join('');
}

function wrap(content, width, props = {}) {
  if (props.wrap && props.wrap !== 'wrap') return [cut(content.replace(/\n/g, ' '), width)];
  const lines = [];
  for (const paragraph of content.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/(?<=\s)(?=\S)/)) {
      if (size(line + word.trimEnd()) > width && line) { lines.push(line.trimEnd()); line = ''; }
      line += word;
      while (size(line.trimEnd()) > width) { lines.push(letters(line).slice(0, width).join('')); line = letters(line).slice(width).join(''); }
    }
    lines.push(line.trimEnd());
  }
  if (props.maxLines && lines.length > props.maxLines) {
    const kept = lines.slice(0, props.maxLines);
    kept[kept.length - 1] = cut(kept.at(-1) + '…', width);
    return kept;
  }
  return lines;
}

const spaceX = (value) => (typeof value === 'number' ? value : { xs: 1, sm: 1, md: 2, lg: 3, xl: 4 }[value] || 0);
const spaceY = (value) => (typeof value === 'number' ? value : { xs: 0, sm: 0, md: 1, lg: 1, xl: 2 }[value] || 0);

function layout(node, width) {
  if (typeof node === 'string') return wrap(node, width);
  const props = node.props || {};
  if (node.type === 'Text') return wrap(flat(node), width, props);
  if (node.type === 'Button') return node.children?.length ? row(node.children, width, {}) : wrap(props.label || '', width, { wrap: 'truncate-end' });
  if (node.type === 'Input') return wrap((props.label ? props.label + ': ' : '') + '‹' + (props.value || props.placeholder || '') + '›', width);
  if (node.type === 'Select') {
    const chosen = (props.options || []).find((option) => option.value === props.value);
    return wrap((props.label ? props.label + ': ' : '') + (chosen?.label || props.value || '') + ' ▾', width);
  }
  if (node.type === 'Link') return wrap(props.label || props.href || '', width);
  if (node.type === 'Image' || node.type === 'Svg') return wrap(props.alt || '', width);
  if (node.type === 'Raster') return ['[diagram ' + props.columns + '×' + props.rows + ']'];
  if (node.type !== 'Box') return wrap(flat(node) || props.text || props.source || props.label || '', width);
  const padX = spaceX(props.paddingX ?? props.padding), padY = spaceY(props.paddingY ?? props.padding);
  const left = padX + spaceX(props.paddingLeft) + spaceX(props.marginLeft);
  const inner = Math.max(1, Math.min(typeof props.width === 'number' ? props.width : width, width) - padX - left);
  const kids = node.children || [];
  const body = props.flexDirection === 'column' ? column(kids, inner, spaceY(props.gap ?? props.rowGap)) : row(kids, inner, props);
  const lines = [...Array(padY + spaceY(props.marginTop)).fill(''), ...body.map((line) => ' '.repeat(left) + line), ...Array(padY + spaceY(props.marginBottom)).fill('')];
  if (typeof props.width === 'number') {
    const sized = lines.length ? lines : [''];
    return sized.map((line) => line + ' '.repeat(Math.max(0, props.width - size(line))));
  }
  return lines;
}

function column(children, width, gap) {
  const out = [];
  children.forEach((child, i) => {
    if (i && gap) out.push(...Array(gap).fill(''));
    out.push(...layout(child, width));
  });
  return out;
}

function row(children, width, props) {
  const gap = spaceX(props.gap ?? props.columnGap);
  const grow = children.map((child) => (typeof child === 'object' && child.props?.flexGrow) || 0);
  const growing = grow.reduce((a, b) => a + b, 0);
  // Two or more growing flex siblings divide the row's width proportionally rather than laying out unbounded.
  if (grow.filter((g) => g > 0).length > 1 && width < 100000) {
    const fixed = children.map((child, i) => (grow[i] ? null : typeof child === 'string' && !child.includes('\n') ? [child] : layout(child, width)));
    const used = fixed.reduce((sum, lines) => sum + (lines ? Math.max(0, ...lines.map(size)) : 0), 0) + gap * Math.max(0, children.length - 1);
    const room = Math.max(1, width - used);
    const widths = children.map((_, i) => (grow[i] ? Math.max(1, Math.floor((room * grow[i]) / growing)) : Math.max(0, ...fixed[i].map(size))));
    const blocks = children.map((child, i) => (grow[i] ? layout(child, widths[i]) : fixed[i]));
    const height = Math.max(0, ...blocks.map((lines) => lines.length));
    const out = [];
    for (let y = 0; y < height; y++) {
      let line = '';
      blocks.forEach((lines, i) => {
        const cell = lines[y] || '';
        line += cell + ' '.repeat(Math.max(0, widths[i] - size(cell)));
        if (i < blocks.length - 1) line += ' '.repeat(gap);
      });
      out.push(line);
    }
    return out;
  }
  // A bare string beside other children is spacing or a short label, and keeps its spaces.
  const blocks = children.map((child) => (typeof child === 'string' && !child.includes('\n') ? [child] : layout(child, 100000)));
  const natural = blocks.map((lines) => Math.max(0, ...lines.map(size)));
  const total = natural.reduce((a, b) => a + b, 0) + gap * Math.max(0, children.length - 1);
  if (total > width && props.flexWrap === 'wrap' && children.length > 1) {
    const rows = [[]];
    let used = 0;
    children.forEach((child, i) => {
      if (rows.at(-1).length && used + gap + natural[i] > width) { rows.push([]); used = 0; }
      used += (rows.at(-1).length ? gap : 0) + natural[i];
      rows.at(-1).push(child);
    });
    return rows.flatMap((group) => row(group, width, { ...props, flexWrap: undefined }));
  }
  let widths = natural;
  if (total > width) {
    // The widest shrinkable child gives up the room, as a shrinking flex child would.
    const shrinkable = children.map((child, i) => (typeof child === 'object' && child.props?.flexShrink === 0 ? -1 : natural[i]));
    const target = Math.max(...shrinkable) >= 0 ? shrinkable.indexOf(Math.max(...shrinkable)) : natural.indexOf(Math.max(...natural));
    widths = natural.map((w, i) => (i === target ? Math.max(1, w - (total - width)) : w));
    blocks[target] = layout(children[target], widths[target]);
  }
  const spare = Math.max(0, width - widths.reduce((a, b) => a + b, 0) - gap * Math.max(0, children.length - 1));
  const between = props.justifyContent === 'space-between' && children.length > 1 && !growing ? Math.floor(spare / (children.length - 1)) : 0;
  const lead = props.justifyContent === 'flex-end' && !growing ? ' '.repeat(spare) : '';
  const height = Math.max(0, ...blocks.map((lines) => lines.length));
  const out = [];
  for (let y = 0; y < height; y++) {
    let line = lead;
    blocks.forEach((lines, i) => {
      const cellWidth = widths[i] + (growing ? Math.floor((spare * grow[i]) / growing) : 0);
      const cell = lines[y] || '';
      line += cell + ' '.repeat(Math.max(0, cellWidth - size(cell)));
      if (i < blocks.length - 1) line += ' '.repeat(gap + between);
    });
    out.push(line);
  }
  return out;
}

export function renderText(tree, width) {
  return layout(tree, width).map((line) => line.trimEnd());
}

// Every value of a colour prop in the tree, to check that only theme names are drawn.
export function drawnColors(node, found = new Set()) {
  if (!node || typeof node !== 'object') return found;
  for (const key of ['color', 'backgroundColor', 'borderColor'])
    if (node.props?.[key] !== undefined) found.add(node.props[key]);
  for (const child of node.children || []) drawnColors(child, found);
  return found;
}
