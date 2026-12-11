import { expect, mock, test } from 'claude-code/testing';
import { renderText, drawnColors, plainElements } from './test-render-text.js';
import { agentView, agentPane, agentFields } from './hooks/screen-agent.js';

const themeKeys = ['text', 'inverseText', 'inactive', 'subtle', 'suggestion', 'success', 'error', 'warning', 'permission', 'claude'];

// Two agents in one chat, including one waiting on the developer.
function agentsFixture(on) {
  const now = Date.now();
  const base = { run: 'r1', inSession: true, turnCount: 1 };
  const agents: any[] = [
    { ...base, id: 'w1', summary: 'Review export API', brief: 'Review the export API', harness: 'Codex', adapter: 'Codex', model: 'gpt-6.2-sol',
      state: 'running', activity: 'Running npm test -- export', elapsedMs: 134000,
      usageTotal: {input:16000, cached:2400, output:2100, tokens:18100} },
    { ...base, id: 'w4', run: 'r3', summary: 'Naming plan', brief: 'Naming plan', harness: 'OpenCode', model: 'zai/glm-5.3',
      state: 'running', awaitingPermission: true, activity: 'Waiting for your permission', elapsedMs: 62000 },
  ];
  const at = (seconds) => now - seconds * 1000;
  const events = [
    { kind: 'assignment', at: at(134), body: 'Review the export API' },
    ...[120, 117, 110, 104, 98, 93].map((s, i) => ({ kind: 'tool-call', at: at(s), body: 'Reading src/export/part-' + i + '.ts', step: { action: 'read', ms: 300 + 400 * i } })),
    { kind: 'commentary', at: at(89), body: 'The handle should own cancellation, not the CLI.' },
    { kind: 'tool-call', at: at(80), body: 'Editing src/export/handle.ts', step: { action: 'edit', ms: 7000, added: 31, removed: 4 } },
    { kind: 'tool-call', at: at(73), body: 'Editing src/cli/export.ts', step: { action: 'edit', ms: 4000, added: 17, removed: 8 } },
    { kind: 'tool-call', at: at(22), body: 'Running npm test -- export', step: { action: 'run' } },
  ].map((event, index) => ({ ...event, id: '1/' + index, turnId: 1, turn: 1 }));
  const turns = [{ turnId: 1, turn: 1, kind: 'assignment', body: 'Review the export API' }];
  const summary = { steps: 9, actions: { read: 6, edit: 2, run: 1 }, filesRead: 6, filesEdited: 2, added: 48, removed: 12 };
  const calls = [] as { op: string, body: any }[];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1), body = JSON.parse(e.init.stdin || '{}');
    calls.push({ op, body });
    const find = (id) => agents.find(w => w.id === id);
    const value = op === 'catalog' ? { harnesses: [{ name: 'Codex', found: true }] }
      : op === 'list' || op === 'active-loop' ? agents
      : op === 'activity' ? (body.agentId === 'w1' ? { agent: find('w1'), events, turns, total: 46, summary }
        : { agent: find(body.agentId), events: [], turns: [], total: 0, summary: { steps: 0, actions: {} } })
      : op === 'status' || op === 'stop' ? { ...find(body.agentId), turns: [{ message: 'Review', reply: '' }] }
      : op === 'steer' ? { state: 'accepted' }
      : op === 'permissions' ? { pending: [] }
      : op === 'completion' ? null : [];
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });
  return calls;
}

async function begin($, on) {
  mock.store(on);
  mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({ value: 'rows-chat' }));
  on('session.info', () => ({ value: {} }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const calls = agentsFixture(on);
  await $.tool.call({ tool:'mcp__rh__open_view', view:'agents' });
  return calls;
}

test('a running agent leads with what is happening now, sums up the rest and shows its latest steps', async ($, on) => {
  const calls = await begin($, on);
  const last = (op) => calls.findLast(call => call.op === op)?.body;
  for (const [surface, width] of [['terminal', 58], ['terminal', 120], ['desktop', 58], ['mobile', 40], ['vscode', 58]] as const) {
    const pane = await $.ui.mount({ plugin: 'rh', component: 'Pane', surface, requestId: 'rh-agents',
      viewport: { columns: width + 60, rows: 50 }, props: { title: 'rh-mod', isFocused: true, bodyColumns: width, placement: 'dock',
        scroll: { offset: 0, bodyRows: 46 }, view: {} } });
    await pane.press({ key: 'agent-w1' });
    const read = async () => renderText(await pane.drawn(), width).map(line => line.replace(/^ /, ''));
    let lines = await read();
    for (const line of lines) expect(Array.from(line).length).toBeLessThanOrEqual(width - 2);
    const at = (pattern) => lines.findIndex(line => pattern.test(line));
    expect(at(/^Review export API$/)).toBeGreaterThan(-1);
    expect(lines.join(' ').replace(/\s+/g, ' ')).toContain('Codex · GPT-6.2-Sol · Running · 2m 14s 18.1k tok · 16.0k in · 2.1k out · 2.4k cached');
    // The step that is running, and how long it has run.
    expect(at(/^Now  Running npm test -- export +2\ds$/)).toBeGreaterThan(at(/^Review export API$/));
    const soFar = at(/^So far  9 steps$/);
    expect(soFar).toBeGreaterThan(at(/^Now /));
    if (surface === 'terminal') {
      expect(lines[soFar + 1]).toBe('  Read    6 files');
      expect(lines[soFar + 2]).toBe('  Edited  2 files  +48 −12');
      expect(lines[soFar + 3]).toBe('  Ran     1 command');
    } else {
      expect(lines[soFar + 1]).toBe('  Read  6 files');
      expect(lines[soFar + 2]).toBe('  Edited  2 files  +48 −12');
      expect(lines[soFar + 3]).toBe('  Ran  1 command');
    }
    expect(lines.slice(soFar + 4).join(' ').replace(/\s+/g, ' ')).toContain('“The handle should own cancellation, not the CLI.”');
    expect(lines.join(' ').replace(/\s+/g, ' ')).toContain('Show earlier ›');
    // Each step says what it did, the lines it changed and how long it took. A narrow pane drops the clock first.
    const clock = width >= 50 ? '\\d\\d:\\d\\d:\\d\\d  ' : '';
    const row = (pattern) => lines.filter(line => new RegExp('^' + clock + pattern + '$').test(line));
    if (width >= 50) {
      expect(row('Reading \\S+ +(<1s|\\ds)')).toHaveLength(6);
      expect(row('Reading \\S*part-0\\S* +<1s')).toHaveLength(1);
      expect(row('Reading \\S*part-5\\S* +2s')).toHaveLength(1);
      expect(row('Editing \\S*handle\\S* +\\+31 −4 +7s')).toHaveLength(1);
      expect(row('Editing \\S*export\\.ts +\\+17 −8 +4s')).toHaveLength(1);
      expect(row('Running npm test --.* +2\\ds')).toHaveLength(1);
    } else {
      // Narrow surfaces wrap long step paths natively at word boundaries instead of splitting ".ts" mid-word.
      const joined = lines.join(' ').replace(/\s+/g, ' ');
      for (const piece of ['src/export/part-0.ts', 'src/export/part-5.ts', 'src/export/handle.ts', 'src/cli/export.ts', '+31 −4', '+17 −8'])
        expect(joined).toContain(piece);
      expect(lines.some(line => line === '.ts')).toBe(false);
    }
    expect(lines.join('\n')).not.toMatch(/Tool ·|Using Bash/);
    expect(await pane.find({ type: 'Text', text: '+31' })).toMatchObject({ props: { color: 'success' } });
    expect(await pane.find({ type: 'Text', text: '−4' })).toMatchObject({ props: { color: 'error' } });
    const drawn = await pane.drawn();
    // Agent detail never uses mono mode, space-padded columns, or numeric character-cell widths off the terminal.
    const checkFlex = (node) => {
      if (!node || typeof node !== 'object') return;
      expect(node.props?.mono).toBeUndefined();
      expect(typeof node.props?.width).not.toBe('number');
      for (const child of node.children || []) {
        if (typeof child === 'string') expect(child).not.toMatch(/^ {2,}| {2,}$/);
        else checkFlex(child);
      }
    };
    if (surface !== 'terminal') checkFlex(drawn);
    for (const paint of drawnColors(drawn)) expect(themeKeys).toContain(paint);
    expect(JSON.stringify(drawn)).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    if (surface === 'terminal' && width === 58) {
      // A correction typed here goes to the running turn, and the hint to ask Claude is gone.
      expect(lines.join(' ')).not.toContain('tell Claude in this chat');
      await pane.input({ key: 'steer-agent', text: 'Keep the public signature', kind: 'submit' });
      expect(last('steer')).toMatchObject({ agentId: 'w1', message: 'Keep the public signature' });
      expect(last('steer').turn).toBeUndefined();
      expect(renderText(await pane.drawn(), width).join(' ')).toContain('Sent to Codex.');
      await pane.press({ key: 'stop-agent' });
      expect(last('stop')).toMatchObject({ agentId: 'w1' });
      // There is one screen for an agent, and back goes to the Agents tab.
      expect(await pane.find({ key: 'open-agent' })).toBeUndefined();
    }
    await pane.press({ key: 'back-to-agents' });
    expect(await pane.find({ key: 'agent-w1' })).toBeDefined();
    expect(await pane.find({ type: 'Text', text: 'Active' })).toBeDefined();
    await pane.unmount();
  }
  // An agent that needs the developer is marked in its title, and its request is the subject.
  const pane = await $.ui.mount({ plugin: 'rh', component: 'Pane', surface: 'terminal', requestId: 'rh-agents',
    viewport: { columns: 120, rows: 50 }, props: { title: 'rh-mod', isFocused: true, bodyColumns: 58, placement: 'dock',
      scroll: { offset: 0, bodyRows: 46 }, view: {} } });
  await pane.press({ key: 'agent-w4' });
  const lines = renderText(await pane.drawn(), 58).map(line => line.replace(/^ /, ''));
  expect(lines).toContain('▲ Naming plan');
  expect(await pane.find({ type: 'Text', text: '▲ ' })).toMatchObject({ props: { color: 'warning' } });
  expect(lines).toContain('OpenCode · GLM 5.3 · Needs your permission · 1m 02s');
  expect(lines.some(line => line.startsWith('Now '))).toBe(false);
  expect(lines).toContain('Waiting for your permission.');
  expect(lines).toContain('  Waiting for the first step…');
  await pane.press({ key: 'review-permission' });
  expect(calls.some(call => call.op === 'permissions')).toBe(true);
  await pane.unmount();
});

// The screen drawn from one gateway answer, as text.
function activityText(agent, events, summary, { width = 58, stepsOpen = true, now = 200000 } = {}) {
  const ui = plainElements();
  const field = (key, label, placeholder, value) => ui.Input({ key, label, placeholder, value });
  const view = agentView(agent, events, events.length, now, summary);
  const tree = agentPane(ui, view, new Proxy({}, { get: () => () => {} }), { width, stepsOpen,
    fields: agentFields(view, field, { answers: {}, steer: '', followUp: '' }, {}) });
  const lines = renderText(tree, width).map(line => line.replace(/^ /, ''));
  for (const line of lines) expect(Array.from(line).length).toBeLessThanOrEqual(width - 2);
  return lines;
}

test('the Agent screen draws a figure only when the harness reported it', async () => {
  const agent = { id: 'w1', run: 'r1', summary: 'Tighten the retry test', brief: 'Tighten', harness: 'Codex', adapter: 'Codex',
    model: 'gpt-6.2-sol', state: 'done', inSession: true, elapsedMs: 41000 };
  const step = (at, body, facts) => ({ kind: 'tool-call', at, body, step: facts });
  const events = [
    step(100000, 'Reading tests/retry.test.ts', { action: 'read', ms: 300 }),
    step(110000, 'Editing tests/retry.test.ts', { action: 'edit', ms: 2100, added: 12, removed: 3 }),
    step(120000, 'Running npm test', { action: 'run', ms: 65000 }),
  ];
  const full = { steps: 3, actions: { read: 1, edit: 1, run: 1 }, filesRead: 1, filesEdited: 1, added: 12, removed: 3 };

  let lines = activityText(agent, events, full);
  expect(lines).toContain('Work  3 steps');
  expect(lines).toContain('  Read    1 file');
  expect(lines).toContain('  Edited  1 file  +12 −3');
  expect(lines).toContain('  Ran     1 command');
  expect(lines.some(line => /Reading tests\/retry\.test\.ts +<1s$/.test(line))).toBe(true);
  expect(lines.some(line => /Editing tests\/retry\.test\.ts +\+12 −3 +2s$/.test(line))).toBe(true);
  expect(lines.some(line => /Running npm test +1m 05s$/.test(line))).toBe(true);

  // No line counts, as from Antigravity's own stream: the edit is listed and no figure stands in for the lines.
  const uncounted = events.map(e => e.step.action === 'edit' ? { ...e, step: { action: 'edit', ms: 2100 } } : e);
  lines = activityText(agent, uncounted, { steps: 3, actions: full.actions, filesRead: 1, filesEdited: 1 });
  expect(lines).toContain('  Edited  1 file');
  expect(lines.some(line => /Editing tests\/retry\.test\.ts +2s$/.test(line))).toBe(true);
  expect(lines.join('\n')).not.toMatch(/[+−]\d/);

  // Reads whose files were not named are counted as reads, not as files. An edit with no named file likewise.
  lines = activityText(agent, events, { steps: 3, actions: full.actions });
  expect(lines).toContain('  Read    1 time');
  expect(lines).toContain('  Edited  1 time');
  expect(lines.join('\n')).not.toMatch(/\d files?\b/);
  // After the turn, the files the worktree shows as changed are the count.
  expect(activityText({ ...agent, outcome: { files: 4 } }, events, { steps: 3, actions: full.actions, added: 12, removed: 3 }))
    .toContain('  Edited  4 files  +12 −3');

  // No durations: the column is gone and nothing reads as zero.
  const untimed = events.map(e => ({ ...e, step: { action: e.step.action } }));
  lines = activityText(agent, untimed, full);
  expect(lines.some(line => /^\d\d:\d\d:\d\d  Running npm test$/.test(line))).toBe(true);
  expect(lines.join('\n')).not.toMatch(/\b0s\b|<1s/);

  // A step recorded with no facts at all, and no totals from the gateway.
  lines = activityText(agent, events.map(({ step: _, ...e }) => e), null);
  expect(lines).toContain('Work  3 steps');
  expect(lines.some(line => /^  (Read|Edited|Ran) /.test(line))).toBe(false);
  expect(lines.some(line => /^\d\d:\d\d:\d\d  Editing tests\/retry\.test\.ts$/.test(line))).toBe(true);

  // A step its harness reported as failed says so where the line counts would be.
  lines = activityText(agent, events.map(e => e.step.action === 'run' ? { ...e, step: { action: 'run', ms: 65000, failed: true } } : e), full);
  expect(lines.some(line => /Running npm test +failed +1m 05s$/.test(line))).toBe(true);

  // Every kind of step is counted in one row or another, and a row with nothing to count is not drawn.
  lines = activityText(agent, [], { steps: 8, actions: { search: 1, list: 1, web: 1, fetch: 2, install: 1, plan: 1, tool: 1 } });
  const soFar = lines.indexOf('Work  8 steps');
  expect(lines.slice(soFar + 1, soFar + 5)).toEqual(['  Ran       1 command', '  Searched  3 times', '  Fetched   2 pages', '  Other     2 steps']);

  // No steps yet.
  expect(activityText({ ...agent, state: 'running' }, [], { steps: 0, actions: {} })).toContain('  Waiting for the first step…');
  expect(activityText(agent, [], { steps: 0, actions: {} })).toContain('  No steps were recorded.');
});

test('the Agent screen names the Claude account, says what the agent waits for, and offers to steer only a turn that can take it', async () => {
  const base = { id: 'w1', run: 'r1', summary: 'Tighten the retry test', brief: 'Tighten', state: 'running', inSession: true, elapsedMs: 41000 };
  const claude = { ...base, harness: 'Claude', adapter: 'Claude', model: 'opus', activity: 'Thinking' };
  let lines = activityText({ ...claude, account: 'Work' }, [], null);
  expect(lines).toContain('Claude · Work · opus · Running · 41s');
  expect(lines).toContain('Now  Thinking');
  expect(lines.slice(-2)).toEqual(['Wait for the turn to finish, then follow up, or stop it.', 'Stop']);
  lines = activityText({ ...base, harness: 'Codex', adapter: 'Codex', model: 'gpt-6.2-sol', activity: 'Thinking' }, [], null);
  expect(lines).toContain('Codex · GPT-6.2-Sol · Running · 41s');
  expect(lines.join('\n')).not.toContain(' · Work');
  expect(lines.slice(-2)).toEqual(['Steer: ‹Tell GPT-6.2-Sol what to change›', 'Stop']);

  // The running step is timed from its start. A label that is not that step carries no time.
  const codex = { ...base, harness: 'Codex', adapter: 'Codex', model: 'gpt-6.2-sol' };
  const events = [{ kind: 'tool-call', at: 150000, body: 'Reading src/export/formats/spreadsheet/column-widths.ts', step: { action: 'read' } }];
  expect(activityText({ ...codex, activity: events[0].body }, events, null).some(line =>
    /^Now  Reading src\/export\/formats\/…\/column-widths\.ts +50s$/.test(line))).toBe(true);
  expect(activityText({ ...codex, activity: 'Thinking' }, events, null)).toContain('Now  Thinking');
  const longStep = 'Running ' + 'argument '.repeat(70) + 'the end';
  expect(agentView({ ...codex, activity: longStep.slice(0, 240) },
    [{ kind: 'tool-call', at: 150000, body: longStep, step: { action: 'run' } }], 1, 200000).now.since).toBe('50s');
  // An agent waiting on the developer has no Now line: what it waits for is the subject.
  lines = activityText({ ...codex, activity: events[0].body, awaitingAnswer: true }, events, null);
  expect(lines).toContain('Waiting for your answer.');
  expect(lines.some(line => line.startsWith('Now '))).toBe(false);
  expect(activityText({ ...codex, activity: events[0].body, awaitingPermission: true, wants: 'Run · npm publish' }, events, null)).toContain('Wants: Run · npm publish');
  // A narrow pane drops the clock from the step list and still fits.
  lines = activityText({ ...codex, activity: events[0].body }, events, null, { width: 40 });
  expect(lines.join('\n')).toContain('column-widths.ts');
});
