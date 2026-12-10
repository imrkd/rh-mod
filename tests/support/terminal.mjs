// Run a program in a pseudo-terminal and read what it draws.
// node-pty supplies the terminal; @xterm/headless interprets the output so a
// test can assert on the visible screen instead of raw escape sequences.
import { chmodSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const pty = require('node-pty');
const { Terminal } = require('@xterm/headless');

// node-pty 1.1.0 publishes its macOS spawn helper without the executable bit.
try {
  const prebuilds = join(dirname(require.resolve('node-pty/package.json')), 'prebuilds');
  for (const platform of readdirSync(prebuilds))
    try { chmodSync(join(prebuilds, platform, 'spawn-helper'), 0o755); } catch { /* Other platforms have none. */ }
} catch { /* A source build has no prebuilds folder. */ }

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export function openTerminal(file, args = [], { cwd, env, cols = 120, rows = 40, answerCursor = '\x1b[1;1R' } = {}) {
  const child = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env });
  const screen = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 2000 });
  const chunks = [];
  let exit;
  let pending = Promise.resolve();
  const exited = new Promise((done) => child.onExit((status) => { exit = status; done(status); }));
  child.onData((data) => {
    chunks.push(Buffer.from(data, 'utf8'));
    pending = new Promise((done) => screen.write(data, done));
    // Claude Code asks where the cursor is before it draws. Answer as a terminal would.
    if (answerCursor && data.includes('\x1b[6n')) child.write(answerCursor);
  });
  const settled = async () => { await sleep(0); await pending; };
  const lines = () => {
    const buffer = screen.buffer.active, out = [];
    for (let y = 0; y < buffer.length; y++) out.push(buffer.getLine(y)?.translateToString(true) ?? '');
    while (out.length && !out.at(-1)) out.pop();
    return out;
  };
  return {
    pid: child.pid,
    exited,
    get exitStatus() { return exit; },
    get cols() { return screen.cols; },
    get rows() { return screen.rows; },
    // Everything the program wrote, including escape sequences.
    raw: () => Buffer.concat(chunks),
    write: (text) => child.write(text),
    resize: (c, r) => { child.resize(c, r); screen.resize(c, r); },
    // Let output arrive for a fixed time. Throws if the program ends first, as a closed terminal would.
    async pump(ms, { allowExit = false } = {}) {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        if (exit && !allowExit) throw Error('The program exited before the conversation completed.');
        await sleep(Math.min(40, Math.max(0, until - Date.now())));
      }
      await settled();
    },
    // The visible rows, top to bottom, without trailing blank rows.
    async visible() {
      await settled();
      const buffer = screen.buffer.active, out = [];
      for (let y = 0; y < screen.rows; y++) out.push(buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? '');
      return out;
    },
    // Every row including scrollback.
    async text() { await settled(); return lines().join('\n'); },
    // The cell at a visible column and row, for colour and weight assertions.
    async cell(x, y) {
      await settled();
      const buffer = screen.buffer.active;
      return buffer.getLine(buffer.viewportY + y)?.getCell(x);
    },
    // Locate a visible label within one settled frame so live redraws cannot
    // tear the row between finding its line and reading its display columns.
    async locate(label, offset = 0) {
      await settled();
      const buffer = screen.buffer.active;
      for (let y = 0; y < screen.rows; y++) {
        const line = buffer.getLine(buffer.viewportY + y);
        if (!line) continue;
        let row = '';
        const columns = [];
        for (let col = 0; col < screen.cols; col++) {
          const cell = line.getCell(col);
          if (!cell || cell.getWidth() === 0) continue;
          const chars = cell.getChars() || ' ';
          columns.push(...Array(chars.length).fill(col));
          row += chars;
        }
        const index = row.indexOf(label);
        if (index >= 0) {
          const pos = index + offset;
          if (pos >= 0 && pos < columns.length) return { x: columns[pos], y };
        }
      }
      return undefined;
    },
    async waitFor(test, { timeoutMs = 30000, label = String(test) } = {}) {
      const until = Date.now() + timeoutMs;
      for (;;) {
        await settled();
        const view = lines().join('\n');
        const found = typeof test === 'function' ? await test(view) : test instanceof RegExp ? test.test(view) : view.includes(test);
        if (found) return view;
        if (exit) throw Error('The program exited while waiting for ' + label + '.\n' + view.slice(-2000));
        if (Date.now() >= until) throw Error('Timed out waiting for ' + label + '.\n' + view.slice(-2000));
        await sleep(60);
      }
    },
    kill(signal = 'SIGHUP') {
      if (!exit) try { child.kill(signal); } catch { /* Already gone. */ }
      return exited;
    },
  };
}
