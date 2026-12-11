// An agent's steps as the activity screen shows them: what each one was, how long it took and
// the lines it changed. `stepLog` records a turn's steps as its harness reports them, and
// `workSummary` adds them up for one agent. A figure is kept only when the harness reported
// it. Nothing here estimates one.
import { stepLabel, status } from '../activity-labels.js';
import { setTurnActivity } from './turn-store.mjs';

const count = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined);
const linesOf = (text) => {
  const lines = String(text ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
};

// Lines added and removed by a unified diff, or null when the text has no numbered hunk.
// Each hunk's header says how many lines follow, so a changed line that itself begins
// with "---" or "+++" is still counted and a file header is not.
export function unifiedCounts(diff) {
  let added = 0, removed = 0, before = 0, after = 0, hunks = 0;
  for (const line of String(diff ?? '').split('\n')) {
    const head = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (head) {
      before = Number(head[1] ?? 1);
      after = Number(head[2] ?? 1);
      hunks++;
    } else if (before <= 0 && after <= 0) continue;
    else if (line.startsWith('+')) { added++; after--; }
    else if (line.startsWith('-')) { removed++; before--; }
    else if (!line.startsWith('\\')) { before--; after--; }
  }
  return hunks ? { added, removed } : null;
}

// Lines added and removed between two versions of a file, as a minimal line diff counts them.
// Null when the changed region is too large to compare here.
export function changedLines(before, after) {
  const a = linesOf(before), b = linesOf(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const m = endA - start, n = endB - start;
  if (!m || !n) return { added: n, removed: m };
  if (m * n > 4_000_000) return null;
  // The longest common subsequence of the two changed regions, one row at a time.
  let row = new Uint32Array(n + 1);
  for (let i = 0; i < m; i++) {
    const next = new Uint32Array(n + 1);
    for (let j = 0; j < n; j++)
      next[j + 1] = a[start + i] === b[start + j] ? row[j] + 1 : Math.max(row[j + 1], next[j]);
    row = next;
  }
  return { added: n - row[n], removed: m - row[n] };
}

const sum = (parts) => parts.some((part) => !part) ? {}
  : parts.reduce((all, part) => ({ added: all.added + part.added, removed: all.removed + part.removed }), { added: 0, removed: 0 });

// Codex reports an added or deleted file as its content and an updated file as a diff.
export function codexResult(item) {
  const ms = count(item.durationMs) ?? (Number.isFinite(item.startedAtMs) && Number.isFinite(item.completedAtMs) ? count(item.completedAtMs - item.startedAtMs) : undefined);
  const failed = ['failed', 'declined'].includes(item.status);
  const changes = item.type === 'fileChange' && item.status === 'completed' && Array.isArray(item.changes) ? item.changes : [];
  const lines = changes.length ? sum(changes.map((change) => {
    if (typeof change.diff !== 'string') return null;
    if (change.kind?.type === 'add') return { added: linesOf(change.diff).length, removed: 0 };
    if (change.kind?.type === 'delete') return { added: 0, removed: linesOf(change.diff).length };
    return unifiedCounts(change.diff);
  })) : {};
  return { ms, failed, ...lines };
}

// OpenCode counts the lines itself. Antigravity sends the file before and after.
export function acpResult(update) {
  if (update.status === 'failed') return { failed: true };
  const files = update.rawOutput?.metadata?.files;
  if (Array.isArray(files) && files.length && files.every((file) => count(file.additions) !== undefined && count(file.deletions) !== undefined))
    return sum(files.map((file) => ({ added: file.additions, removed: file.deletions })));
  const diffs = (Array.isArray(update.content) ? update.content : []).filter((part) => part?.type === 'diff' && typeof part.newText === 'string');
  return diffs.length ? sum(diffs.map((part) => changedLines(part.oldText ?? '', part.newText))) : {};
}

// Claude Code attaches the patch it applied to each edit's result, and the content of a file it created.
export function claudeResult(result, failed) {
  if (failed || !result || typeof result !== 'object') return { failed: Boolean(failed) };
  const hunks = Array.isArray(result.structuredPatch) ? result.structuredPatch : [];
  if (hunks.length) {
    const lines = hunks.flatMap((hunk) => (Array.isArray(hunk.lines) ? hunk.lines : []));
    return { added: lines.filter((line) => line.startsWith('+')).length, removed: lines.filter((line) => line.startsWith('-')).length };
  }
  if (result.type === 'create' && typeof result.content === 'string') return { added: linesOf(result.content).length, removed: 0 };
  return {};
}

// Antigravity's own stream times each step and reports no line counts.
export const antigravityResult = (item) => ({
  failed: item.state === 'ERROR',
  ms: Number.isFinite(item.duration_seconds) ? count(item.duration_seconds * 1000) : undefined,
});

const facts = (step) => ({
  action: step.action,
  ...(Array.isArray(step.paths) && step.paths.length ? { paths: step.paths } : {}),
});

// Records one turn's steps. A step keeps the time it started. Its label can be refined while
// it runs, because some harnesses name a call before they name its target.
export function stepLog(db, turn) {
  const write = db.prepare(`INSERT INTO observations(turn_id,kind,event_key,body,at) VALUES(?,?,?,?,?)
    ON CONFLICT(turn_id,kind,event_key) DO UPDATE SET body=excluded.body`);
  // Advance rowid atomically when refining a tool-call label so wait-native-progress
  // (which polls by `rowid > after`) still delivers the refined label to the native transcript.
  const refineCall = db.prepare(`UPDATE observations SET rowid=(SELECT max(rowid)+1 FROM observations), body=?
    WHERE turn_id=? AND kind='tool-call' AND event_key=?`);
  const show = (label) => setTurnActivity(db, turn, label);
  const open = new Map(), closed = new Set(), omitted = new Map();
  const annotate = db.prepare(`UPDATE observations SET body=json_set(body,'$.outputOmittedBytes',?)
    WHERE turn_id=? AND kind='tool-step' AND event_key=?`);
  const omission = key => omitted.has(key) ? { outputOmittedBytes: omitted.get(key) } : {};
  return {
    started(id, step, { ifMissing = false } = {}) {
      const key = String(id);
      if (!step || closed.has(key)) return;
      const label = stepLabel(step), prior = open.get(key);
      if ((ifMissing && prior) || prior?.label === label) return;
      const at = prior?.at ?? Date.now();
      open.set(key, { step, label, at });
      if (!prior || !refineCall.run(label, turn, key).changes) write.run(turn, 'tool-call', key, label, at);
      write.run(turn, 'tool-step', key, JSON.stringify({ ...facts(step), ...omission(key) }), at);
      show(label.slice(0, 240));
    },
    // `result.ms` is the harness's own timing. Without it the step is timed from its two reports.
    finished(id, result = {}) {
      const key = String(id), prior = open.get(key);
      if (!prior) return;
      open.delete(key);
      closed.add(key);
      const body = {
        ...facts(prior.step),
        ms: count(result.ms) ?? Math.max(0, Date.now() - prior.at),
        ...(count(result.added) !== undefined && count(result.removed) !== undefined ? { added: count(result.added), removed: count(result.removed) } : {}),
        ...(result.failed ? { failed: true } : {}),
        ...omission(key),
      };
      write.run(turn, 'tool-step', key, JSON.stringify(body), prior.at);
      // Between calls the agent's latest step stays as what it is doing, as Claude's own
      // agent rows do. A call lasts milliseconds and the model's turn seconds, so resetting
      // here would show "Thinking" nearly all the time.
      const running = [...open.values()].at(-1);
      if (running) show(running.label.slice(0, 240));
    },
    outputOmitted(id, bytes) {
      const key = String(id), largest = Math.max(omitted.get(key) || 0, bytes);
      omitted.set(key, largest);
      annotate.run(largest, turn, key);
    },
    // The harness's own total for the turn so far, which replaces the sum of its steps.
    edits(lines) {
      if (lines !== undefined) write.run(turn, 'edit-total', 'turn', JSON.stringify(lines), Date.now());
    },
    // Only before the first step: after it, the latest step is the better account.
    thinking() {
      if (!open.size && !closed.size) show(status.thinking);
    },
  };
}

// Rows one at a time. In Node 22 a statement's iterator does not keep the statement alive, so a
// collection between rows ends the loop with "statement has been finalized" unless it is held here.
function* rowsOf(statement, ...values) {
  for (const row of statement.iterate(...values)) yield row;
  statement.sourceSQL;
}

const parsed = (body) => {
  try { return JSON.parse(body) || {}; } catch { return {}; }
};

// What the activity feed says about a recorded step.
export function stepFacts(body) {
  const { action, ms, added, removed, failed, outputOmittedBytes } = parsed(body);
  return {
    ...(action ? { action } : {}),
    ...(count(ms) !== undefined ? { ms } : {}),
    ...(count(added) !== undefined && count(removed) !== undefined ? { added, removed } : {}),
    ...(failed ? { failed: true } : {}),
    ...(count(outputOmittedBytes) !== undefined ? { outputOmittedBytes } : {}),
  };
}

const editing = new Set(['edit', 'write', 'delete', 'move']);

// One agent's steps added up across its turns. `filesRead`, `filesEdited`, `added` and `removed`
// are present only when every step they would count reported what they need.
export function workSummary(db, agentId) {
  // Tool-call bodies can be long; the tally only needs to count them.
  const rows = rowsOf(db.prepare(`SELECT o.turn_id turn,o.kind,CASE WHEN o.kind='tool-call' THEN '' ELSE o.body END body FROM observations o JOIN turns t ON t.id=o.turn_id
    WHERE t.agent=? AND o.kind IN ('tool-call','tool-step','edit-total') ORDER BY o.at,o.rowid`), agentId);
  const actions = {}, read = new Set(), edited = new Set(), turns = new Map();
  let steps = 0, unnamedRead = false, unnamedEdit = false;
  const turn = (id) => turns.get(id) || turns.set(id, { added: 0, removed: 0, counted: false, uncounted: false, total: undefined }).get(id);
  for (const row of rows) {
    if (row.kind === 'tool-call') { steps++; continue; }
    const body = parsed(row.body);
    if (row.kind === 'edit-total') { turn(row.turn).total = row.body === 'null' ? null : body; continue; }
    if (!body.action) continue;
    actions[body.action] = (actions[body.action] || 0) + 1;
    const paths = Array.isArray(body.paths) ? body.paths : [];
    if (body.action === 'read') paths.length ? paths.forEach((path) => read.add(path)) : (unnamedRead = true);
    if (!editing.has(body.action) || body.failed) continue;
    paths.length ? paths.forEach((path) => edited.add(path)) : (unnamedEdit = true);
    // A step that is still running has reported no lines yet.
    if (body.ms === undefined || body.action === 'move') continue;
    const lines = turn(row.turn);
    if (count(body.added) === undefined) lines.uncounted = true;
    else { lines.counted = true; lines.added += body.added; lines.removed += body.removed; }
  }
  const totals = [...turns.values()].map((lines) => lines.total !== undefined ? lines.total :
    lines.uncounted ? null : lines.counted ? lines : undefined).filter((lines) => lines !== undefined);
  return {
    steps,
    actions,
    ...(read.size && !unnamedRead ? { filesRead: read.size } : {}),
    ...(edited.size && !unnamedEdit ? { filesEdited: edited.size } : {}),
    ...(totals.length ? sum(totals) : {}),
  };
}

// The files a turn's steps edited, wrote, moved or deleted, as the harness named them. An edit
// made through a shell command is a "run" step and is not here.
export function editedPaths(db, turn) {
  const paths = new Set();
  for (const row of rowsOf(db.prepare("SELECT body FROM observations WHERE turn_id=? AND kind='tool-step' ORDER BY at,rowid"), turn)) {
    const step = parsed(row.body);
    if (!editing.has(step.action) || step.failed) continue;
    for (const path of Array.isArray(step.paths) ? step.paths : []) paths.add(path);
  }
  return [...paths];
}
