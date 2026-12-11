import { expect, mock, test } from 'claude-code/testing';
import { renderText, plainElements } from './test-render-text.js';
import { agentsView, agentsPane, agentsSummary, NO_AGENTS } from './hooks/screen-agents.js';
import { agentView, agentPane, agentFields, REPLY_LINES } from './hooks/screen-agent.js';
import { wrapLines } from './hooks/meter.js';
import { commandHelp } from './hooks/command-menu.js';
import { toolDefinitions } from './hooks/tool-definitions.js';

const now = Date.UTC(2026, 11, 5, 14, 2, 0);
const minute = 60000, hour = 60 * minute;
const codex = { harness: 'Codex', adapter: 'Codex', model: 'gpt-6.2-sol', inSession: true, turnCount: 1 };
const question = { id: 'q1', questions: [{ id: 'section', question: 'Should the changelog entry go under 2.4 or 3.0?' }] };
// The gateway's list, newest first. Two agents share run r1; one belongs to another chat.
const list = () => [
  { ...codex, id: 'done', run: 'r5', summary: 'Draft the release note', state: 'done', ended: now - 12 * minute, elapsedMs: 134000,
    outcome: { files: 2, application: 'in worktree' } },
  { ...codex, id: 'asks', run: 'r4', summary: 'Update the changelog', state: 'running', awaitingAnswer: true, asks: question.questions[0].question, elapsedMs: 62000 },
  { ...codex, id: 'second', run: 'r2', summary: 'Check cancellation', state: 'running', activity: 'Reading src/queue.ts', elapsedMs: 48000 },
  { ...codex, id: 'failed', run: 'r3', summary: 'Port the fixtures', state: 'failed', ended: now - hour, error: 'Rate limit reached.',
    outcome: { files: 1, application: 'in worktree' } },
  { ...codex, id: 'wants', run: 'r2', summary: 'Naming plan', state: 'running', awaitingPermission: true, wants: 'Run · npm publish', elapsedMs: 62000 },
  { ...codex, id: 'first', run: 'r1', summary: 'Review export API', state: 'running', activity: 'Running npm test', elapsedMs: 134000 },
  { ...codex, id: 'landed', run: 'r6', summary: 'Tidy the imports', state: 'done', ended: now - 2 * hour, outcome: { files: 1, application: 'applied' } },
  { ...codex, id: 'folder', run: 'r7', summary: 'Review auth middleware', state: 'done', ended: now - 2 * hour, projectEditCount: 3 },
  { ...codex, id: 'gone', run: 'r8', summary: 'Compare the parsers', state: 'done', removalRequestedAt: now - 3 * hour, editDisposition: 'not used', ended: now - 3 * hour, outcome: { files: 2, application: 'in worktree' } },
  { ...codex, id: 'plain', run: 'r9', summary: 'Explain the retry loop', state: 'done', ended: now - 4 * hour },
  { ...codex, id: 'other', run: 'r10', summary: 'Audit the installer', state: 'done', inSession: false, ended: now - 48 * hour },
];
const ui = plainElements();
const nothing = new Proxy({}, { get: () => () => {} });
const lines = (tree, width) => renderText(tree, width).map(line => line.replace(/^ /, ''));
// Every control in a tree, as "Type key".
function controls(node, found = [] as string[]) {
  if (!node || typeof node !== 'object') return found;
  if (['Button', 'Input', 'Select'].includes(node.type) && node.props?.key) found.push(node.type + ' ' + node.props.key);
  for (const child of node.children || []) controls(child, found);
  return found;
}

test('waiting is a state inside Active and its full request and action survive narrow widths', () => {
  const prompt = 'Start here. ' + 'A request with a detail the person needs. '.repeat(8) + 'Final detail.';
  const agents = list().map(agent => agent.id === 'asks' ? {...agent, asks:prompt} :
    agent.id === 'first' ? {...agent, usageTotal:{tokens:20500}} : agent);
  const view = agentsView(agents, now, {turns:5,tokens:35900,partial:true});
  expect(view.active.map(row => row.id)).toEqual(['asks', 'wants', 'second', 'first']);
  expect(view.finished.map(row => row.id)).toEqual(['done', 'failed', 'landed', 'folder', 'gone', 'plain']);
  expect(view.earlier.map(row => row.id)).toEqual(['other']);
  for (const width of [32, 58, 120]) {
    const tree = agentsPane(ui, view, nothing, {width});
    const text = lines(tree, width);
    const joined = text.join(' ').replace(/\s+/g, ' ');
    for (const line of text) expect(Array.from(line).length).toBeLessThanOrEqual(width - 2);
    expect(text[0]).toBe('Active  4');
    expect(joined).toContain('Asks: ' + prompt);
    expect(joined).toContain('Answer ›');
    expect(joined).toContain('Review ›');
    expect(joined).toContain('Done · 2 edited files');
    expect(joined).toContain('Done · 3 edited files');
    expect(joined).not.toMatch(/worktree|not landed|landed|merged|edits not used|project folder/i);
    expect(joined).toContain('This chat · ≥35.9k tok');
    expect(joined.includes('20.5k tok')).toBe(width >= 102);
    expect(joined).not.toMatch(/Needs you|Audit the installer/);
  }
  // On desktop, Agents uses flex rows with tabular figures, full chat totals, and placement-based wide layout.
  const desktopTree = agentsPane(ui, view, nothing, {width: 58, surface: 'desktop', placement: 'dock'});
  expect(desktopTree.props.mono).toBeUndefined();
  const desktopText = JSON.stringify(desktopTree);
  expect(desktopText).not.toMatch(/" {3,}/);
  expect(desktopText).toContain('Answer ›');
  expect(desktopText).toContain('Review ›');
  expect(desktopText).toContain('/rh usage for models');
  expect(desktopText).not.toContain('20.5k tok');
  const fullDesktop = JSON.stringify(agentsPane(ui, view, nothing, {width: 120, surface: 'desktop', placement: 'full', viewport: {columns: 120, rows: 48}}));
  expect(fullDesktop).toContain('20.5k tok');
  expect(fullDesktop).toContain('"tabular":true');
  // T1-15: docked desktop puts route on a dimmed line so long routes never crush the task title,
  // and neither docked nor full desktop uses fixed character-cell widths on text boxes.
  const longRouteView = agentsView([{
    id: 'cl1', run: 'r1', harness: 'Claude', adapter: 'Claude', account: 'Work', model: 'claude-opus-4-6',
    summary: 'Review the export API', state: 'running', activity: 'Running npm test', elapsedMs: 134000,
    inSession: true, usageTotal: { tokens: 20500 },
  }], now);
  const narrowDesktop = agentsPane(ui, longRouteView, nothing, { width: 44, surface: 'desktop', placement: 'dock' });
  const narrowLines = lines(narrowDesktop, 44);
  expect(narrowLines.some(line => line.includes('Review the export API'))).toBe(true);
  expect(narrowLines.some(line => line.includes('Claude · Work'))).toBe(true);
  const fullLongRoute = agentsPane(ui, longRouteView, nothing, { width: 120, surface: 'desktop', placement: 'full', viewport: { columns: 120, rows: 48 } });
  const numericWidths = (node, out = [] as number[]) => {
    if (typeof node?.props?.width === 'number') out.push(node.props.width);
    for (const child of node?.children || []) if (typeof child === 'object') numericWidths(child, out);
    return out;
  };
  expect(numericWidths(narrowDesktop)).toEqual([]);
  expect(numericWidths(fullLongRoute)).toEqual([]);
  expect(agentsSummary(agentsView([]))).toBe(NO_AGENTS);
});

test('the waiting question keeps its line breaks and is not shortened in Agents or text replies', () => {
  const first = 'Which release gets the entry?';
  const context = 'Use the existing release note.';
  const detail = 'A'.repeat(6200);
  const last = 'What heading should I use?';
  const asks = first + '\n' + context + '\n\n' + detail + '\n' + last;
  const view = agentsView([{ ...codex, id:'a1bc0000', state:'running', awaitingAnswer:true, asks }], now);
  for (const width of [58, 120]) {
    const drawn = lines(agentsPane(ui, view, nothing, {width}), width).map(line => line.trim());
    const start = drawn.indexOf('Asks: ' + first);
    expect(start).toBeGreaterThan(-1);
    expect(drawn.slice(start + 1, start + 3)).toEqual([context, '']);
    expect(drawn.filter(line => /^A+$/.test(line)).join('')).toBe(detail);
    expect(drawn.some(line => line.startsWith(last) && line.endsWith('Answer ›'))).toBe(true);
  }
  expect(agentsSummary(view)).toContain(asks + ' · a1bc');
  expect(agentsSummary(view,{markdown:true})).toContain(asks);
});

// One agent in a given state, as the gateway sends it with its latest turn.
function screen(agent, { width = 58, replyOpen = false, events = [] as any[], summary = null as any } = {}) {
  const field = (key, label, placeholder, value, change, submit, extra = {}) => ui.Input({ key, label, placeholder, value, ...extra });
  const view = agentView({ ...codex, id: 'w1', run: 'r1', summary: 'Draft the release note', elapsedMs: 134000, ...agent }, events, events.length, now, summary);
  const tree = agentPane(ui, view, nothing, { width, replyOpen, fields: agentFields(view, field, { answers: {}, steer: '', followUp: '' }, {}) });
  const text = lines(tree, width);
  for (const line of text) expect(Array.from(line).length).toBeLessThanOrEqual(width - 2);
  return { view, text, controls: controls(tree), all: text.join('\n') };
}
const reply = 'Cancellation is handled in the CLI, not the handle. Two callers skip it.';
const done = { state: 'done', canFollowUp: true, turns: [{ turnId: 7, reply, state: 'done' }] };
const step = { kind: 'tool-call', at: now - 5000, body: 'Running npm test', step: { action: 'run' } };

test('the Agent screen offers each state its own action and nothing else', () => {
  // Running: steer where the harness takes a correction, and stop.
  let drawn = screen({ state: 'running', activity: 'Running npm test' }, { events: [step] });
  expect(drawn.controls).toEqual(['Button back-to-agents', 'Button agent-steps', 'Input steer-agent', 'Button stop-agent']);
  expect(drawn.text.some(line => /^Now  Running npm test +5s$/.test(line))).toBe(true);
  expect(drawn.text[2]).toBe('Draft the release note');
  drawn = screen({ state: 'running', harness: 'Claude', adapter: 'Claude', account: 'Work' });
  expect(drawn.controls).toEqual(['Button back-to-agents', 'Button stop-agent']);
  expect(drawn.all).toContain('Wait for the turn to finish, then follow up, or stop it.');
  expect(drawn.all).not.toContain('To steer this agent, tell Claude in this chat.');
  const noFields = lines(agentPane(ui, agentView({ ...codex, id: 'w1', run: 'r1', summary: 'Draft the release note', elapsedMs: 134000, state: 'running' }), nothing, { width: 58 }), 58).join('\n');
  expect(noFields).toContain('To steer this agent, tell Claude in this chat.');

  // Needs an answer: the question is the subject and is answered here.
  drawn = screen({ state: 'running', awaitingAnswer: true, question });
  expect(drawn.controls).toEqual(['Button back-to-agents', 'Input answer-0', 'Button stop-agent']);
  expect(drawn.text.slice(2, 7)).toEqual(['▲ Draft the release note', 'Codex · GPT-6.2-Sol · Needs your answer · 2m 14s', '',
    '“Should the changelog entry go under 2.4 or 3.0?”', 'Answer: ‹Type your answer›']);
  expect(drawn.all).not.toMatch(/^Now /m);
  // Several questions each get a field, and one control sends them together.
  drawn = screen({ state: 'running', awaitingAnswer: true, question: { id: 'q2', questions: [{ id: 'a', question: 'Which section?' }, { id: 'b', question: 'Which date?' }] } });
  expect(drawn.controls).toEqual(['Button back-to-agents', 'Input answer-0', 'Input answer-1', 'Button send-answers', 'Button stop-agent']);

  // Needs permission: what it wants, and the native dialog.
  drawn = screen({ state: 'running', awaitingPermission: true, wants: 'Run · npm publish' });
  expect(drawn.controls).toEqual(['Button back-to-agents', 'Button review-permission', 'Button stop-agent']);
  expect(drawn.text.slice(4, 7)).toEqual(['', 'Wants: Run · npm publish', 'Review ›']);

  // Done: the reply, the work, and a follow-up (uniform across isolated and project-folder agents).
  drawn = screen({ ...done, outcome: { files: 2 } }, { summary: { steps: 3, actions: { edit: 2 }, filesEdited: 2 } });
  expect(drawn.controls).toEqual(['Button back-to-agents', 'Input follow-up']);
  expect(drawn.text[2]).toBe('✓ Draft the release note');
  expect(drawn.text).toContain('Reply');
  expect(drawn.text).toContain('Work  3 steps');
  expect(drawn.text).toContain('  Edited  2 files');
  expect(drawn.text.slice(-1)).toEqual(['Follow up: ‹Message GPT-6.2-Sol›']);
  // Direct project-folder and isolated agents with identical edits render identically on the Agent screen.
  const isolatedScreen = screen({ ...done, outcome: { files: 2 } }, { summary: { steps: 3, actions: { edit: 2 }, filesEdited: 2 } });
  const directScreen = screen({ ...done, projectEdits: { files: ['a.ts', 'b.ts'], fileCount: 2 } }, { summary: { steps: 3, actions: { edit: 2 }, filesEdited: 2 } });
  expect(isolatedScreen.all).toBe(directScreen.all);
  expect(screen({ ...done, outcome: { files: 1 } }).all).not.toMatch(/\b1 files\b/);
  // The screen doesn't expose the diff, worktree, branch, or disposition words. No edit controls without gateway eligibility.
  for (const absent of ['View changes', 'Branch', 'git diff', 'Add reply to Claude draft', 'Discard', 'Land ', 'Apply', 'worktree', 'not landed', 'landed', 'merged', 'not used', 'kept'])
    expect(screen({ ...done, outcome: { files: 2 },
      work: { application: 'in worktree', worktreeBranch: 'rh/agent-1', worktreePath: '/tmp/worktree', inspect: 'git diff a..rh/agent-1', preview: '+ line' } }).all.toLowerCase()).not.toContain(absent.toLowerCase());

  // Failed and stopped: why, and a follow-up that continues from it, with no worktree/kept prose.
  drawn = screen({ state: 'failed', canFollowUp: true, error: 'Rate limit reached.', outcome: { files: 1 }, turns: [{ turnId: 7, reply: '', state: 'failed' }] });
  expect(drawn.controls).toEqual(['Button back-to-agents', 'Input follow-up']);
  expect(drawn.text.slice(2, 7)).toEqual(['× Draft the release note', 'Codex · GPT-6.2-Sol · Failed · 2m 14s', '', 'Failed', '  Rate limit reached.']);
  expect(drawn.all).not.toMatch(/worktree|kept|not landed/i);
  drawn = screen({ state: 'stopped', canFollowUp: true, outcome: { files: 2 }, turns: [{ turnId: 7, reply: '', state: 'stopped' }] });
  expect(drawn.controls).toEqual(['Button back-to-agents', 'Input follow-up']);
  expect(drawn.all).not.toMatch(/worktree|kept|not landed/i);

  // Outcome unconfirmed: what the agent had said, and nothing to send.
  drawn = screen({ state: 'unknown', error: 'The gateway exited.', partialOutput: 'I have moved the check.', returnState: 'saved', turns: [{ turnId: 7, reply: '', state: 'unknown' }] });
  expect(drawn.controls).toEqual(['Button back-to-agents']);
  expect(drawn.text).toContain('Outcome unconfirmed');
  expect(drawn.text.slice(drawn.text.indexOf('Partial output'), drawn.text.indexOf('Partial output') + 2)).toEqual(['Partial output', '  I have moved the check.']);
  expect(drawn.text).toContain('Chat delivery unconfirmed. The result is on this screen.');

  // An interrupted agent with a continuable worktree can receive another turn, a skipped one cannot.
  expect(screen({ state: 'unknown', canFollowUp: true }).controls).toContain('Input follow-up');
  expect(screen({ state: 'stopped', canFollowUp: false }).controls).not.toContain('Input follow-up');

  // Removed: the reply and its outcome remain, with no disposition wording or worktree actions.
  drawn = screen({ ...done, removalRequestedAt: now, canFollowUp: false, outcome: { files: 2 } });
  expect(drawn.controls).toEqual(['Button back-to-agents']);
  expect(drawn.text).toContain('Reply');
  expect(drawn.all).toContain('Codex · GPT-6.2-Sol · Done · 2m 14s');
  expect(drawn.all).not.toMatch(/not landed|edits not used|worktree|merged|landed/i);

  // Another chat's agent: its state, and no action.
  for (const state of [{ state: 'running', activity: 'Thinking' }, { state: 'running', awaitingPermission: true, wants: 'Run · npm publish' }, done]) {
    drawn = screen({ ...state, inSession: false, canFollowUp: false });
    expect(drawn.controls).toEqual(['Button back-to-agents']);
    expect(drawn.text[4]).toBe('Assigned from another chat.');
  }
});

test('Finished rows show uniform run outcomes and edited-file counts for direct and isolated agents', () => {
  const cases = [
    ['Isolated 3', 'done', { outcome: { files: 3 } }, '✓', 'Done · 3 edited files'],
    ['Direct 3', 'done', { projectEditCount: 3 }, '✓', 'Done · 3 edited files'],
    ['Direct 1', 'done', { projectEditCount: 1 }, '✓', 'Done · 1 edited file'],
    ['Answer', 'done', {}, '✓', 'Done'],
    ['Shell-only direct', 'done', { projectEditCount: 0 }, '✓', 'Done'],
    ['Unchanged follow-up', 'done', { outcome: { files: 0 } }, '✓', 'Done'],
    ['Failed with edits', 'failed', { error: 'Timed out.', outcome: { files: 2 } }, '×', 'Failed: Timed out. · 2 edited files'],
    ['Stopped with edits', 'stopped', { outcome: { files: 1 } }, '■', 'Stopped · 1 edited file'],
    ['Removed', 'done', { removalRequestedAt: now - minute, outcome: { files: 2 } }, '✓', 'Done'],
    ['Old record', 'discarded', {}, '?', 'Outcome unconfirmed'],
  ];
  for (const [title, state, extra, glyph, detail] of cases) {
    const agent = { ...codex, id: title, summary: title, state, ended: now - minute, ...extra };
    const rendered = lines(agentsPane(ui, agentsView([agent], now), nothing, { width: 58 }), 58);
    expect(rendered.find(line => line.startsWith(glyph + ' ' + title))).toBeDefined();
    expect(rendered).toContain('  ' + detail);
    expect(rendered.join('\n')).not.toMatch(/worktree|branch|revision|landed|merged|not used|kept|Discarded/i);
  }
  const isoView = agentsView([{ ...codex, id: 'iso', summary: 'Same task', state: 'done', outcome: { files: 3 }, ended: now - minute }], now);
  const dirView = agentsView([{ ...codex, id: 'dir', summary: 'Same task', state: 'done', projectEditCount: 3, ended: now - minute }], now);
  expect(lines(agentsPane(ui, isoView, nothing, { width: 58 }), 58)).toEqual(lines(agentsPane(ui, dirView, nothing, { width: 58 }), 58));
  expect(agentsSummary(isoView).replace(/\biso\b/g, 'ID')).toBe(agentsSummary(dirView).replace(/\bdir\b/g, 'ID'));
  for (const width of [28, 102]) {
    const narrow = lines(agentsPane(ui, agentsView(list(), now), nothing, { width }), width);
    for (const line of narrow) expect(Array.from(line).length).toBeLessThanOrEqual(width - 2);
  }
});

test('a long reply shows forty lines until asked for, and a later turn says how many turns there are', () => {
  const long = Array.from({ length: 45 }, (_, i) => 'Finding ' + (i + 1) + ' is about the export queue.').join('\n');
  const agent = { state: 'done', canFollowUp: true, turnCount: 3, turns: [{ turnId: 9, reply: long, state: 'done', truncated: true }] };
  let drawn = screen(agent);
  const shown = (text) => text.filter(line => /^  Finding \d+/.test(line));
  expect(shown(drawn.text)).toHaveLength(REPLY_LINES);
  expect(drawn.controls).toEqual(['Button back-to-agents', 'Button agent-reply', 'Button copy-reply', 'Input follow-up']);
  expect(drawn.text).toContain('Show all ›   Copy full reply file path');
  expect(drawn.all.replace(/\s+/g, ' ')).toContain('3 turns');
  drawn = screen(agent, { replyOpen: true });
  expect(shown(drawn.text)).toHaveLength(45);
  expect(drawn.text).toContain('Show less ‹   Copy full reply file path');
  // Off the terminal, replies stay as a single surface-wrapped Text node (no pre-wrapped lines or mono mode).
  for (const surface of ['desktop', 'vscode'] as const) {
    const view = agentView({ ...codex, id: 'w1', run: 'r1', summary: 'Draft the release note', elapsedMs: 134000, ...agent }, [], 0, now);
    const folded = agentPane(ui, view, nothing, { width: 58, surface, replyOpen: false });
    const expanded = agentPane(ui, view, nothing, { width: 58, surface, replyOpen: true });
    expect(folded.props.mono).toBeUndefined();
    const replyNodes = (node, out = [] as any[]) => {
      if (node?.type === 'Text' && String(node.children?.join('')).includes('Finding 1 ')) out.push(node);
      for (const child of node?.children || []) if (typeof child === 'object') replyNodes(child, out);
      return out;
    };
    const foldedNodes = replyNodes(folded);
    expect(foldedNodes).toHaveLength(1);
    expect(foldedNodes[0].props).toMatchObject({ wrap: 'wrap', maxLines: REPLY_LINES });
    const expandedNodes = replyNodes(expanded);
    expect(expandedNodes).toHaveLength(1);
    expect(expandedNodes[0].props.maxLines).toBeUndefined();
    expect(expandedNodes[0].children.join('')).toContain('Finding 45 ');
  }
  // A short reply has nothing to unfold.
  expect(screen(done).controls).not.toContain('Button agent-reply');
  expect(wrapLines('one two three four', 9)).toEqual(['one two', 'three', 'four']);
  expect(wrapLines('a\n\n\n\nb', 9)).toEqual(['a', '', '', '', 'b']);
  expect(wrapLines('x'.repeat(200000), 50, 41)).toHaveLength(41);
});

// A chat with one agent asking a question and one asking for permission.
async function chat($, on, placed = true) {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({ value: 'agents-chat' }));
  on('session.info', () => ({ value: {} }));
  const opens = [] as any[];
  on('ui.open', (_, e) => { opens.push(e); return { value: { isPlaced: placed } }; });
  const agents: any[] = list().filter(agent => ['asks', 'wants', 'done'].includes(agent.id));
  const calls = [] as { op: string, body: any }[];
  const asked = [] as string[];
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    asked.push(e.questions[0].question);
    return { result: { questions: e.questions, answers: { [e.questions[0].question]: 'Allow once' } } };
  });
  on('process.run', (_, e) => {
    const op = e.argv.at(-1), body = JSON.parse(e.init.stdin || '{}');
    calls.push({ op, body });
    const find = (id) => agents.find(agent => agent.id === id);
    if (op === 'answer-agent') { Object.assign(find('asks'), { awaitingAnswer: false, asks: undefined, activity: 'Editing CHANGELOG.md' }); }
    if (op === 'followup') Object.assign(find(body.agentId), { state: 'running', activity: 'Thinking' });
    const value = op === 'catalog' ? { harnesses: [{ name: 'Codex', found: true }] }
      : op === 'list' || op === 'active-loop' ? agents
      : op === 'activity' ? { agent: { ...find(body.agentId), canFollowUp: find(body.agentId).state === 'done', ...(find(body.agentId).awaitingAnswer ? { question } : {}),
          turns: [{ turnId: 7, reply: find(body.agentId).state === 'done' ? reply : '', state: find(body.agentId).state }] }, events: [], turns: [], total: 0, summary: { steps: 0, actions: {} } }
      : op === 'answer-agent' ? { answered: true }
      : op === 'followup' ? [find(body.agentId)]
      : op === 'permissions' ? { pending: [{ id: 'p1', requestId: 'request-1', agentId: 'wants', agent: 'Codex', adapter: 'Codex', label: 'Default', project: '/test/project', description: 'Run · npm publish' }], grants: [] }
      : op === 'permission-answer' ? { applied: true }
      : op === 'completion' ? null : [];
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });
  const mount = (width = 58) => $.ui.mount({ plugin: 'rh', component: 'Pane', surface: 'terminal', requestId: 'rh-agents',
    viewport: { columns: width + 60, rows: 50 }, props: { title: 'rh-mod', isFocused: true, bodyColumns: width, placement: 'dock',
      scroll: { offset: 0, bodyRows: 46 }, view: {} } });
  const last = (op) => calls.findLast(call => call.op === op)?.body;
  return { clock, opens, agents, calls, asked, mount, last };
}

test('Agents is one of the two tabs, and an answer typed there reaches the agent through the gateway', async ($, on) => {
  const { mount, last, calls, asked } = await chat($, on);
  expect((await $.command.run({ command: 'rh', args: 'agents' })).text).toBeUndefined();
  const pane = await mount();
  const read = async () => renderText(await pane.drawn(), 58).map(line => line.replace(/^ /, ''));
  let text = await read();
  expect(text[0]).toMatch(/^ ?Harnesses +Agents +Settings$/);
  expect((await pane.find({ type: 'Button', key: 'agents' })).props.autoFocus).toBe(true);
  expect(text.filter(line => /^(Active|Finished)  /.test(line))).toEqual(['Active  2', 'Finished  1']);

  // “Answer ›” opens the agent with the cursor in the answer.
  await pane.press({ key: 'answer-asks' });
  text = await read();
  expect(text).toContain('“Should the changelog entry go under 2.4 or 3.0?”');
  expect((await pane.find({ type: 'Input', key: 'answer-0' })).props.autoFocus).toBe(true);
  expect((await pane.find({ type: 'Button', key: 'agents' })).props.autoFocus).toBeUndefined();
  expect(last('activity')).toMatchObject({ agentId: 'asks', run: 'r4', includeStatus: true });
  // An empty answer is refused before anything is sent.
  await pane.input({ key: 'answer-0', text: '  ', kind: 'submit' });
  expect(calls.some(call => call.op === 'answer-agent')).toBe(false);
  expect((await read()).join('\n')).toContain('Type an answer.');
  await pane.input({ key: 'answer-0', text: 'Under 3.0', kind: 'submit' });
  // The same action, with the same body, that the answer_agent tool sends.
  expect(last('answer-agent')).toEqual({ question: 'q1', answers: [{ id: 'section', answer: 'Under 3.0' }], session: 'agents-chat' });
  await $.tool.call({ tool: 'mcp__rh__answer_agent', question: 'q1', answers: [{ id: 'section', answer: 'Under 3.0' }] });
  expect(calls.filter(call => call.op === 'answer-agent').map(call => call.body)).toEqual([last('answer-agent'), last('answer-agent')]);
  // The person stays on the agent, which is running again.
  text = await read();
  expect(text).toContain('Update the changelog');
  expect(text).toContain('Now  Editing CHANGELOG.md');
  expect(text.join('\n')).toContain('Answer sent to Codex.');
  expect(await pane.find({ key: 'answer-0' })).toBeUndefined();
  expect(await pane.find({ key: 'back-to-agents' })).toBeDefined();

  // Back goes to Agents, where the agent is no longer waiting.
  await pane.press({ key: 'back-to-agents' });
  text = await read();
  expect(text.filter(line => /^(Active|Finished)  /.test(line))).toEqual(['Active  2', 'Finished  1']);
  expect(await pane.find({ key: 'answer-asks' })).toBeUndefined();

  // “Review ›” opens the agent and brings up the native permission dialog.
  await pane.press({ key: 'review-wants' });
  expect(asked.at(-1)).toContain('Run · npm publish');
  expect(last('permission-answer')).toMatchObject({ id: 'p1', requestId: 'request-1', decision: 'allow' });
  expect((await read()).join('\n')).toContain('Wants: Run · npm publish');

  // A row opens the agent, and a follow-up continues it on the same screen.
  await pane.press({ key: 'agents' });
  await pane.press({ key: 'agent-done' });
  expect((await read()).join('\n')).toContain('Edited  2 files');
  expect((await read()).join('\n')).not.toMatch(/worktree|not landed/i);
  expect((await pane.find({ type: 'Input', key: 'follow-up' })).props.autoFocus).toBeUndefined();
  await pane.input({ key: 'follow-up', text: 'Also mention the queue', kind: 'submit' });
  expect(last('followup')).toMatchObject({ agentId: 'done', message: 'Also mention the queue' });
  text = await read();
  expect(text).toContain('Now  Thinking');
  expect(await pane.find({ key: 'follow-up' })).toBeUndefined();
  await pane.unmount();
});

test('Claude opens Agents or one agent, and the screens that left the pane are not reachable', async ($, on) => {
  const { mount, opens, calls } = await chat($, on);
  const view = async (input) => JSON.parse((await $.tool.call({ tool: 'mcp__rh__open_view', ...input })).result);
  expect(await view({ view: 'agents' })).toEqual({ map: 'Agents', opened: true });
  const pane = await mount();
  const drawn = async () => JSON.stringify(await pane.drawn());
  expect(await drawn()).toContain('Active');
  expect(await view({ view: 'agents', agent_id: 'done' })).toEqual({ map: 'Agent', opened: true });
  expect(await pane.find({ key: 'back-to-agents' })).toBeDefined();
  expect(await drawn()).toContain('Draft the release note');

  expect(await pane.find({ key: 'back-to-agents' })).toBeDefined();
  const definition = (name) => toolDefinitions.find(([tool]) => tool === name);
  expect(definition('activity')[2].show.enum).not.toContain('map');
  expect(definition('open_view')[2].view.enum).toContain('agents');

  // The commands that opened removed screens are gone from help and open nothing.
  const help = commandHelp();
  expect(help).toContain('/rh agents [<handle>] · ');
  for (const removed of ['assign', 'activity', 'map', 'loop']) {
    expect(help).not.toContain('/rh ' + removed + ' ');
    const before = opens.length, started = calls.length;
    const said = (await $.command.run({ command: 'rh', args: removed })).text;
    expect(said).toBe('Unknown command ' + JSON.stringify(removed) + '. /rh help lists the commands.');
    expect(opens.length).toBe(before);
    expect(calls.slice(started).map(call => call.op).filter(op => op !== 'catalog')).toEqual([]);
    expect(await pane.find({ key: 'back-to-agents' })).toBeDefined();
  }
  const tree = await drawn();
  for (const gone of ['Assign work', 'Start assignment', 'Show activity log', 'Add a harness setup', 'Agent details', 'Use agent settings', 'Add reply to Claude draft'])
    expect(tree).not.toContain(gone);
  await pane.unmount();
});

test('a host that draws no pane gets the Agents list as text', async ($, on) => {
  const { calls } = await chat($, on, false);
  const said = (await $.command.run({ command: 'rh', args: 'agents' })).text;
  expect(said).toContain('Active (');
  expect(said).toContain('▲ Update the changelog · Codex · GPT-6.2-Sol · Asks: Should the changelog entry go under 2.4 or 3.0?');
  expect(said).toContain('✓ Draft the release note · Codex · GPT-6.2-Sol · Done · 2 edited files');
  expect(said).not.toMatch(/worktree|not landed/i);
  const view = JSON.parse((await $.tool.call({ tool: 'mcp__rh__open_view', view: 'agents' })).result);
  expect(view).toMatchObject({ map: 'Agents', opened: false });
  expect(view.summary).toContain('▲ Update the changelog');
  expect(calls.some(call => call.op === 'list')).toBe(true);
});

test('T2-24: desktop Agent submit buttons, Discard error tone, wide terminal failed tone and earlier chevron', () => {
  const field = (key, label, placeholder, value, change, submit, extra = {}) => ui.Input({ key, label, placeholder, value, ...extra });
  const drawDesktop = (agent, extra = {}) => {
    const view = agentView({ ...codex, id: 'w1', run: 'r1', summary: 'Check desktop', elapsedMs: 60000, ...agent }, [], 0, now);
    return agentPane(ui, view, nothing, { width: 58, surface: 'desktop', fields: agentFields(view, field, { answers: {}, steer: '', followUp: '' }, {}), ...extra });
  };
  const findKey = (node, key) => node?.props?.key === key ? node : (node?.children || []).map(c => typeof c === 'object' ? findKey(c, key) : null).find(Boolean);

  // Explicit desktop submit buttons for single-question Answer, Steer, and Follow up.
  expect(controls(drawDesktop({ state: 'running', awaitingAnswer: true, question }))).toContain('Button send-answers');
  expect(controls(drawDesktop({ state: 'running', activity: 'Running npm test' }))).toContain('Button send-steer');
  expect(controls(drawDesktop({ ...done }))).toContain('Button send-follow-up');
  // Pane edit controls (Land edits / Discard…) are removed from the Agent screen.
  const doneDesktop = drawDesktop({ ...done });
  expect(findKey(doneDesktop, 'land-edits')).toBeUndefined();
  expect(findKey(doneDesktop, 'discard-edits')).toBeUndefined();

  // Wide terminal failed inline row uses error tone and aligns even with empty route; earlier toggle keeps chevron.
  const wideAgents = agentsView([
    { ...codex, id: 'f1', summary: 'Broken', state: 'failed', error: 'Boom', ended: now - minute },
    { id: 'f2', harness: '', model: '', summary: 'No route', state: 'done', inSession: true, ended: now - minute },
    { ...codex, id: 'old', summary: 'Earlier', state: 'done', inSession: false, ended: now - hour },
  ], now);
  const wideTree = agentsPane(ui, wideAgents, nothing, { width: 120, surface: 'terminal', showEarlier: false });
  const failedRow = findKey(wideTree, 'agent-f1');
  const failedOutcomeText = failedRow.children.find(child => child.children?.join('').includes('Failed: Boom'));
  expect(failedOutcomeText?.props?.color).toBe('error');
  const wideLines = lines(wideTree, 120);
  const f1Line = wideLines.find(line => line.includes('Broken'));
  const f2Line = wideLines.find(line => line.includes('No route'));
  expect(f1Line.length).toBe(f2Line.length);
  expect(findKey(wideTree, 'earlier-agents')?.props?.label).toBe('Show earlier project work ›');
  const openEarlier = agentsPane(ui, wideAgents, nothing, { width: 120, surface: 'terminal', showEarlier: true });
  expect(findKey(openEarlier, 'earlier-agents')?.props?.label).toBe('Hide earlier project work ‹');
});

test('secret questions submit via answer-secret, never touch answer-agent, and show Secret answered in agent detail', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  on('session.id', () => ({ value: 'secret-chat' }));
  on('session.root', () => ({ value: '/test/project' }));
  on('session.surfaces', () => ({ value: ['terminal'] }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const secretValue = 'tok_live_secret_987654321';
  const secretQuestion = {
    id: 'q-secret',
    agent: { title: 'Deploy release', harness: 'Codex', model: 'gpt-6.2-sol' },
    questions: [{ id: 'token', header: 'Token', question: 'Enter the deployment token', isSecret: true, options: [], multiSelect: false, acceptsFreeText: true }],
  };
  let answered = false;
  const calls: { op: string; body: any }[] = [];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    const body = JSON.parse(e.init.stdin || '{}');
    calls.push({ op, body });
    const agent = {
      ...codex,
      id: 'sec1',
      run: 'r-sec',
      brief: 'Deploy release',
      summary: 'Deploy release',
      state: 'running',
      inSession: true,
      elapsedMs: 12000,
      ...(answered
        ? { awaitingAnswer: false, awaitingSecretAnswer: false, activity: 'Deploying' }
        : { awaitingAnswer: true, awaitingSecretAnswer: true, asks: secretQuestion.questions[0].question }),
    };
    if (op === 'answer-secret') {
      answered = true;
      return { value: { exitCode: 0, stdout: JSON.stringify({ answered: true }), stderr: '' } };
    }
    if (op === 'answer-agent') {
      return {
        value: {
          exitCode: 1,
          stdout: '',
          stderr: 'This agent is waiting on a secret question. Do not pass secrets through answer_agent; have the person answer it in the rh-mod Agents pane.',
        },
      };
    }
    const value = op === 'catalog' ? { harnesses: [{ name: 'Codex', found: true }] }
      : op === 'list' || op === 'active-loop' ? [agent]
      : op === 'status' ? { ...agent, ...(answered ? {} : { question: secretQuestion }), turns: [{ turnId: 1, reply: '', state: 'running' }] }
      : op === 'activity' ? {
          agent: { ...agent, ...(answered ? {} : { question: secretQuestion }), turns: [{ turnId: 1, reply: '', state: 'running' }] },
          events: answered ? [{ id: '1/secret-answered/q-secret', turnId: 1, kind: 'secret-answered', at: now, body: 'Secret answered in the pane (value not stored).' }] : [],
          turns: [],
          total: answered ? 1 : 0,
          summary: { steps: 0, actions: {} },
        }
      : op === 'completion' ? null : [];
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });

  // Activity tool for Claude must never leak the secret question text.
  const statusRes = JSON.parse((await $.tool.call({ tool: 'mcp__rh__activity', agent_id: 'sec1' })).result);
  expect(statusRes.awaitingSecretAnswer).toBe(true);
  expect(statusRes.question).toBeUndefined();
  expect(JSON.stringify(statusRes)).not.toContain('Enter the deployment token');

  // Claude calling answer_agent for a secret question gets refused.
  const refused = await $.tool.call({
    tool: 'mcp__rh__answer_agent',
    question: 'q-secret',
    answers: [{ id: 'token', answer: 'guess' }],
  });
  expect(refused.isError).toBe(true);
  expect(refused.result).toMatch(/secret.*pane/i);

  // Open the Agents pane and click Answer ›.
  await $.command.run({ command: 'rh', args: 'agents' });
  const pane = await $.ui.mount({
    plugin: 'rh',
    component: 'Pane',
    surface: 'terminal',
    requestId: 'rh-agents',
    viewport: { columns: 118, rows: 50 },
    props: { title: 'rh-mod', isFocused: true, bodyColumns: 58, placement: 'dock', scroll: { offset: 0, bodyRows: 46 }, view: {} },
  });
  const read = async () => renderText(await pane.drawn(), 58).map(line => line.replace(/^ /, ''));
  await pane.press({ key: 'answer-sec1' });
  let text = (await read()).join('\n');
  expect(text).toContain('Enter the deployment token');
  expect(text).toMatch(/never shared\s+with Claude or stored/i);
  const input = await pane.find({ type: 'Input', key: 'answer-0' });
  expect(input.props.label).toBe('Secret');
  expect(input.props.autoFocus).toBe(true);

  // Submit secret answer in pane: must go to answer-secret, never answer-agent.
  const beforeSubmit = calls.length;
  await pane.input({ key: 'answer-0', text: secretValue, kind: 'submit' });
  const submitCalls = calls.slice(beforeSubmit);
  expect(submitCalls.some(c => c.op === 'answer-agent')).toBe(false);
  expect(submitCalls.find(c => c.op === 'answer-secret')?.body).toEqual({
    question: 'q-secret',
    answers: [{ id: 'token', answer: secretValue }],
    session: 'secret-chat',
  });

  // Agent detail screen shows Secret answered and never shows the secret value.
  text = (await read()).join('\n');
  expect(text).toContain('Secret answered');
  expect(text).not.toContain(secretValue);
  await pane.unmount();
});

test('multiple-choice questions show their options with Select, hide free-text when closed, and send the chosen label', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  on('session.id', () => ({ value: 'choice-chat' }));
  on('session.root', () => ({ value: '/test/project' }));
  on('session.surfaces', () => ({ value: ['terminal'] }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const closedQuestion = {
    id: 'q-choice',
    agent: { title: 'Draft release note', harness: 'Codex', model: 'gpt-6.2-sol' },
    questions: [{
      id: 'format',
      header: 'Format',
      question: 'Which format should I use?',
      options: [
        { label: 'Markdown', description: 'Headings and bullet lists' },
        { label: 'HTML', description: 'Static web page markup' },
      ],
      multiSelect: false,
      acceptsFreeText: false,
    }],
  };
  const openQuestion = {
    id: 'q-open-choice',
    agent: { title: 'Draft release note', harness: 'Codex', model: 'gpt-6.2-sol' },
    questions: [{
      id: 'format',
      header: 'Format',
      question: 'Which format should I use?',
      options: [
        { label: 'Markdown', description: 'Headings and bullet lists' },
        { label: 'HTML', description: 'Static web page markup' },
      ],
      multiSelect: false,
      acceptsFreeText: true,
    }],
  };
  let activeQuestion: any = closedQuestion;
  const calls: { op: string; body: any }[] = [];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    const body = JSON.parse(e.init.stdin || '{}');
    calls.push({ op, body });
    const agent = {
      ...codex,
      id: 'ch1',
      run: 'r-ch',
      brief: 'Draft release note',
      summary: 'Draft release note',
      state: 'running',
      inSession: true,
      elapsedMs: 15000,
      ...(activeQuestion
        ? { awaitingAnswer: true, asks: activeQuestion.questions[0].question }
        : { awaitingAnswer: false, activity: 'Formatting output' }),
    };
    if (op === 'answer-agent') {
      activeQuestion = null;
      return { value: { exitCode: 0, stdout: JSON.stringify({ answered: true }), stderr: '' } };
    }
    const value = op === 'catalog' ? { harnesses: [{ name: 'Codex', found: true }] }
      : op === 'list' || op === 'active-loop' ? [agent]
      : op === 'activity' ? {
          agent: { ...agent, ...(activeQuestion ? { question: activeQuestion } : {}), turns: [{ turnId: 1, reply: '', state: 'running' }] },
          events: [],
          turns: [],
          total: 0,
          summary: { steps: 0, actions: {} },
        }
      : op === 'completion' ? null : [];
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });

  await $.command.run({ command: 'rh', args: 'agents' });
  const pane = await $.ui.mount({
    plugin: 'rh',
    component: 'Pane',
    surface: 'terminal',
    requestId: 'rh-agents',
    viewport: { columns: 118, rows: 50 },
    props: { title: 'rh-mod', isFocused: true, bodyColumns: 58, placement: 'dock', scroll: { offset: 0, bodyRows: 46 }, view: {} },
  });
  const read = async () => renderText(await pane.drawn(), 58).map(line => line.replace(/^ /, '')).join('\n');

  await pane.press({ key: 'answer-ch1' });
  const closedText = await read();
  expect(closedText).toContain('Which format should I use?');
  expect(closedText).toContain('Markdown');
  expect(closedText).toContain('Headings and bullet lists');
  expect(closedText).toContain('HTML');
  expect(closedText).toContain('Static web page markup');
  const select = await pane.find({ type: 'Select', key: 'answer-0' });
  expect(select).toBeDefined();
  expect(select.props.options.map((o: any) => o.value)).toContain('Markdown');
  expect(select.props.options.map((o: any) => o.value)).toContain('HTML');
  expect(await pane.find({ type: 'Input', key: 'answer-0' })).toBeUndefined();
  expect(await pane.find({ type: 'Input', key: 'answer-other-0' })).toBeUndefined();

  // Submitting without choosing an option is refused before calling answer-agent.
  await pane.press({ key: 'send-answers' });
  expect(calls.some(c => c.op === 'answer-agent')).toBe(false);
  expect(await read()).toContain('Choose an option.');

  // Selecting an option and pressing Send answer sends the chosen label.
  await pane.select({ key: 'answer-0', value: 'HTML' });
  await pane.press({ key: 'send-answers' });
  expect(calls.findLast(c => c.op === 'answer-agent')?.body).toEqual({
    question: 'q-choice',
    answers: [{ id: 'format', answer: 'HTML' }],
    session: 'choice-chat',
  });

  // When acceptsFreeText is true, both the Select and a free-text Input are available.
  activeQuestion = openQuestion;
  await pane.press({ key: 'back-to-agents' });
  await pane.press({ key: 'answer-ch1' });
  expect(await pane.find({ type: 'Select', key: 'answer-0' })).toBeDefined();
  expect(await pane.find({ type: 'Input', key: 'answer-other-0' })).toBeDefined();
  await pane.input({ key: 'answer-other-0', text: 'AsciiDoc', kind: 'submit' });
  expect(calls.findLast(c => c.op === 'answer-agent')?.body).toEqual({
    question: 'q-open-choice',
    answers: [{ id: 'format', answer: 'AsciiDoc' }],
    session: 'choice-chat',
  });

  await pane.unmount();
});
