// Markdown for a reply to a Remote Control client, which renders it. Every other host that
// draws no pane is sent plain text.
const cell = (value) => String(value ?? '').replace(/\s+/g, ' ').replaceAll('|', '\\|');
export const bold = (text) => '**' + text + '**';
export const code = (text) => '`' + text + '`';
// Columns named in `right` hold figures and are set flush right.
export const table = (headings, rows, right = []) => [
  '| ' + headings.map(cell).join(' | ') + ' |',
  '| ' + headings.map((_, at) => (right.includes(at) ? '---:' : '---')).join(' | ') + ' |',
  ...rows.map(row => '| ' + row.map(cell).join(' | ') + ' |'),
].join('\n');
