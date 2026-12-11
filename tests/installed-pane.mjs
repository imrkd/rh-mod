// Check the installed terminal keys that can otherwise background the Claude chat.
import { dataFolder } from '../plugins/rh/gateway/data-folder.mjs';
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { which } from './installed-clis.mjs';
import { configured, install } from './review-journey.mjs';
import { openTerminal } from './support/terminal.mjs';

const COLS = 150, ROWS = 44;
const SESSION = 'a0cbe102-0e99-40e4-8111-111111111111';

async function check(repo, env) {
  const terminal = openTerminal(which('claude'), ['--session-id', SESSION], { cwd: repo, env, cols: COLS, rows: ROWS });
  const display = async () => (await terminal.visible()).join('\n');

  // Wait until `text` is on the screen, or with `visible` false until it has left it.
  const until = async (text, visible = true) => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      await terminal.pump(120, { allowExit: true });
      if ((await display()).replaceAll(' ', ' ').includes(text) === visible) return;
    }
    assert.fail(`Waiting for ${JSON.stringify(text)} (visible=${visible}):\n` + await display());
  };

  const typeRh = async () => {
    terminal.write('/rh');
    await until('Open the Harnesses pane');
    assert.ok(!(await display()).includes('/rh-permissions'), 'The picker still exposes a second rh-mod command');
  };

  const openPane = async () => {
    await typeRh();
    terminal.write('\r');
    await until('Other harnesses');
    // The command yields the keyboard after the first pane frame.
    await terminal.pump(500, { allowExit: true });
  };

  const activate = async (key, label) => {
    terminal.write(key);
    await terminal.pump(300, { allowExit: true });
    terminal.write('\r');
    await until(label);
  };
  const click = async (label) => {
    await until(label);
    const screen = await terminal.visible();
    const y = screen.findIndex(line => line.includes(label));
    let row = '', columns = [];
    for (let col = 0; col < terminal.cols; col++) {
      const cell = await terminal.cell(col, y);
      if (!cell || cell.getWidth() === 0) continue;
      const chars = cell.getChars() || ' ';
      columns.push(...Array(chars.length).fill(col));
      row += chars;
    }
    const x = columns[row.indexOf(label) + 1];
    terminal.write(`\x1b[<0;${x + 1};${y + 1}M`);
    await terminal.pump(90, { allowExit: true });
    terminal.write(`\x1b[<0;${x + 1};${y + 1}m`);
  };

  try {
    await until('Claude Code');
    await terminal.pump(700, { allowExit: true });
    await openPane();
    await activate('\x1b[D', 'No named agents.');
    await activate('\x1b[C', 'Other harnesses');
    await activate('\x1b[C', 'No agents yet.');
    await activate('\x1b[C', 'No named agents.');
    await activate('\x1b[C', 'Other harnesses');
    terminal.write('\x1b');
    await until('Other harnesses', false);
    await openPane();
    terminal.write('\x1b');
    await until('Other harnesses', false);
    // Give the installed pane a recorded two-turn agent in this conversation.
    const db = new DatabaseSync(join(dataFolder(env), 'activity.sqlite'));
    db.exec('PRAGMA busy_timeout=5000');
    const root = realpathSync(repo), id = 'a1111111-1111-4111-8111-111111111111';
    const first = 'b1111111-1111-4111-8111-111111111111', second = 'b2222222-2222-4222-8222-222222222222';
    const now = Date.now() - 10000;
    db.prepare('INSERT INTO agents(id,root,brief,route,model) VALUES(?,?,?,?,?)')
      .run(id, root, 'Inspect the pane fixture', JSON.stringify({ harness:'Codex', adapter:'Codex', workspace:'project', taskSummary:'Inspect the pane fixture' }), 'test');
    const turn = db.prepare(`INSERT INTO turns(agent,batch,input,state,created,started,ended,reply)
      VALUES(?,?,?,'done',?,?,?,?)`);
    const one = Number(turn.run(id, first, 'Inspect the first caller.', now, now, now + 1000, 'First answer.').lastInsertRowid);
    const two = Number(turn.run(id, second, 'Inspect the other caller.', now + 2000, now + 2000, now + 3000, 'Second answer.').lastInsertRowid);
    const receipt = db.prepare('INSERT INTO receipts(root,op,digest,batch,session) VALUES(?,?,?,?,?)');
    for (const [op, batch] of [['pane-first', first], ['pane-second', second]]) {
      receipt.run(root, op, 'fixture', batch, SESSION);
    }
    const observation = db.prepare("INSERT INTO observations(turn_id,kind,event_key,body,at) VALUES(?,'tool-call','step',?,?)");
    observation.run(one, 'Reading first.ts', now + 500);
    observation.run(two, 'Reading second.ts', now + 2500);
    db.close();
    await openPane();
    await activate('\x1b[C', 'Inspect the pane fixture');
    await click('Inspect the pane fixture');
    await until('Inspect the other caller.');
    let log = await display();
    if (!log.includes('Inspect the first caller.')) {
      terminal.write('\x1b[5~');
      await until('Inspect the first caller.');
      log = await display();
    }
    assert.ok(log.includes('Inspect the first caller.') && log.includes('Inspect the other caller.'), log);
    assert.ok(log.includes('Reading first.ts') && log.includes('Reading second.ts'), log);
    // Grow the open log by more than one page. It follows at the end, then keeps
    // the reader's place when another step arrives after they page upward.
    const liveDb = new DatabaseSync(join(dataFolder(env), 'activity.sqlite'));
    liveDb.exec('PRAGMA busy_timeout=5000');
    const step = liveDb.prepare("INSERT INTO observations(turn_id,kind,event_key,body,at) VALUES(?,'tool-call',?,?,?)");
    liveDb.prepare("UPDATE turns SET state='running',heartbeat=? WHERE id=?").run(Date.now(), two);
    await until('Running');
    liveDb.prepare("INSERT INTO observations(turn_id,kind,event_key,body,at) VALUES(?,'commentary','wide',?,?)")
      .run(two, 'WIDE-START ' + '界'.repeat(32) + ' WIDE-END', now + 3001);
    step.run(two, 'wide-step', 'TOOL-START ' + '語'.repeat(32) + ' TOOL-END', now + 3002);
    await until('TOOL-START');
    const wideLog = (await display()).split('Update').at(-1).split('Steer:')[0];
    assert.ok(wideLog.includes('WIDE-END'), wideLog);
    assert.equal((wideLog.match(/界/g) || []).length, 32, wideLog);
    assert.ok(wideLog.includes('TOOL-END'), wideLog);
    assert.equal((wideLog.match(/語/g) || []).length, 32, wideLog);
    for (let i = 0; i < 30; i++) step.run(two, 'live-' + i, 'Reading live-' + i + '.ts', now + 4000 + i);
    await until('Reading live-29.ts');
    terminal.write('\x1b[5~');
    await terminal.pump(100, { allowExit: true });
    terminal.write('\x1b[5~');
    await until('Reading live-29.ts', false);
    const beforeScrollRefresh = await display();
    step.run(two, 'live-30', 'Reading live-30.ts', now + 4030);
    await terminal.pump(3500, { allowExit: true });
    const afterScrollRefresh = await display();
    assert.ok(!afterScrollRefresh.includes('Reading live-30.ts'), afterScrollRefresh);
    const anchor = beforeScrollRefresh.split('\n').find(line => line.includes('Reading live-'))?.trim();
    assert.ok(anchor && afterScrollRefresh.includes(anchor), afterScrollRefresh);
    liveDb.close();
    terminal.write('\x1b');
    await until('Reading live-', false);
    await openPane();
    await activate('\x1b[C', 'Inspect the pane fixture');
    await click('Inspect the pane fixture');
    await until('Reading live-29.ts');
    assert.ok(!(await display()).includes('Reading live-0.ts'), await display());
    if (!(await display()).includes('Show earlier ›')) terminal.write('\x1b[5~');
    await click('Show earlier ›');
    await until('Reading live-0.ts');
    if (!(await display()).includes('Show earlier ›')) terminal.write('\x1b[5~');
    await click('Show earlier ›');
    await until('Inspect the first caller.');
    terminal.write('\x1b');
    await until('Inspect the first caller.', false);
    console.log('PASS · The installed Agent pane shows the assignment and follow-up with both turns’ steps.');
    console.log('PASS · A long log follows new steps and keeps its place after scrolling away.');
    console.log('PASS · Reopening a long log shows its newest page and loads earlier pages on request.');
    console.log('PASS · One Enter opens /rh, arrows select pane tabs, and Escape closes the pane so /rh can reopen it.');
  } finally {
    await terminal.kill('SIGHUP');
  }
}

async function main() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mod-pane-')));
  let failed = false;
  try {
    await configured(base, { journey: true }, async (repo, env) => {
      await install(base, repo, env);
      await check(repo, env);
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { rmSync(base, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 }); }
    catch (error) { if (!failed) throw error; console.error('Fixture cleanup:', error.message); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
