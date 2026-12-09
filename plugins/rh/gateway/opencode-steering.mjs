import { setTimeout as delay } from 'node:timers/promises';
import { spawnHarness, stopChild } from './wire.mjs';
import { projectJson } from './json-projection.mjs';

const historyFields = {
  data:[{id:true,type:true,text:'smallText',payload:{text:'smallText'}}],
  cursor:{next:true},
};

// The ACP server owns the live execution. A short-lived local API reader has
// access to the same profile's persisted inbox and message history.
// Private OpenCode CLI coupling: relies on `--standalone api` `/api/session/:id/{message,inbox}` shapes and `idle` turn markers.
async function api(cwd, method, path) {
  const child = spawnHarness('opencode', 'opencode', ['--standalone', 'api', method, path], {
    cwd,
    env: {},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let diagnostic = '';
  const timer = setTimeout(() => {
    void stopChild(child, 200, 400);
  }, 8000);
  child.stderr.on('data', (chunk) => {
    diagnostic = (diagnostic + chunk).slice(-300);
  });
  const ended = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(Error('OpenCode local API request failed. ' + diagnostic)),
    );
  });
  try {
    const [data] = await Promise.all([
      projectJson(child.stdout, historyFields, 16 * 1024 * 1024,
        'The OpenCode ' + (path.includes('/message?') ? 'message history' : 'inbox') + ' reply'),
      ended,
    ]);
    return data || {};
  } finally {
    clearTimeout(timer);
    await stopChild(child, 200, 400);
  }
}

export async function steerOpenCode(conn, cwd, session, message, isOpen) {
  const path = '/api/session/' + encodeURIComponent(session);
  const messages = (cursor) =>
    api(
      cwd,
      'GET',
      path +
        '/message?limit=20&order=desc' +
        (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
    );
  const matches = (row) => row.type === 'user' && row.payload?.text === message;
  // OpenCode can take a moment after session/prompt before persisting the new turn's
  // prompt over empty history or the previous turn's idle marker.
  const deadline = Date.now() + 2000;
  let head, pending;
  for (let wait = 100; ; wait = Math.min(400, wait + 100)) {
    if (!isOpen()) return 'inactive';
    const [before, inbox] = await Promise.all([
      messages(),
      pending ? Promise.resolve(pending) : api(cwd, 'GET', path + '/inbox'),
    ]);
    pending = inbox;
    if (pending.data.some(matches))
      throw Error('OpenCode already has an identical instruction pending.');
    head = before.data[0];
    if (!isOpen()) return 'inactive';
    if (head && head.type !== 'idle') break;
    if (Date.now() >= deadline) return 'inactive';
    await delay(wait);
  }
  // OpenCode checks its running session and enqueues with delivery=steer and
  // resume=false. It will not launch a new execution to consume a late steer.
  // Private OpenCode ACP coupling: relies on `_session/steering` returning `outcome: 'injected'` or `'promptRequired'` (`noRunningTurn`).
  const receipt = await conn.request('_session/steering', {
    sessionId: session,
    prompt: [{ type: 'text', text: message }],
  });
  if (receipt.outcome === 'promptRequired' && receipt.reason === 'noRunningTurn') return 'inactive';
  if (receipt.outcome !== 'injected') throw Error('OpenCode did not confirm inbox admission.');
  let interval = 200;
  for (;;) {
    let page = await messages(),
      seenHead = false;
    const added = [];
    for (;;) {
      for (const row of page.data) {
        if (row.id === head.id) {
          seenHead = true;
          break;
        }
        if (row.type === 'idle' || row.type === 'user') added.push(row);
      }
      if (seenHead || !page.cursor?.next) break;
      page = await messages(page.cursor.next);
    }
    if (!seenHead) throw Error('OpenCode could not identify the original session history.');
    // OpenCode defines the turn boundary as its next idle marker. Only a
    // delivered message, in the saved history before that marker, counts.
    for (const row of added.reverse()) {
      if (row.type === 'idle') break;
      if (row.type === 'user' && row.text === message) return 'accepted';
    }
    if (!isOpen() || added.some((row) => row.type === 'idle')) {
      const { data } = await api(cwd, 'GET', path + '/inbox');
      const remaining = data.filter(matches);
      if (remaining.length > 1)
        throw Error(
          'OpenCode has multiple matching inbox items and could not confirm this instruction.',
        );
      if (remaining.length)
        await api(cwd, 'DELETE', path + '/inbox/' + encodeURIComponent(remaining[0].id));
      return 'inactive';
    }
    await delay(interval);
    interval = Math.min(1500, interval + 200);
  }
}
