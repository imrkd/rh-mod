import { expect, mock, test } from 'claude-code/testing';
import { renderText, drawnColors } from './test-render-text.js';
import { harnessesView, harnessesSummary } from './hooks/harness-view.js';

const themeKeys = ['text', 'inverseText', 'inactive', 'subtle', 'suggestion', 'success', 'error', 'warning', 'permission', 'claude'];
const minute = 60000, hour = 60 * minute, day = 24 * hour;
const session = { window: 'session', windowMinutes: 300 }, week = { window: 'weekly', windowMinutes: 10080 };

// A gateway with two Claude accounts and three harnesses, each answering in a different way.
function gatewayFixture(on, gate?: (op: string) => Promise<void> | void) {
  // Half a minute of slack keeps "2h 38m" and "3 days" stable while the test runs.
  const now = Date.now() + 30000;
  const claude = { harness: 'Claude Code', observedAt: now };
  const work = { ...claude, profileId: 'work', account: 'Work', observedAt: now - 22 * minute, lastKnown: true };
  const state = {
    calls: [] as { op: string, body: any }[],
    profiles: [{ id: 'work', name: 'Work', state: 'ready' }, { id: 'spare', name: 'Spare', state: 'needs sign-in' }],
    currentName: '',
    readings: [
      { ...claude, ...session, usedPercent: 18, resetAt: now + 2 * hour + 38 * minute },
      { ...claude, ...week, usedPercent: 27, resetAt: now + 3 * day },
      { ...claude, ...week, model: { name: 'Fable' }, usedPercent: 86, resetAt: now + 3 * day },
      { ...claude, ...week, scope: 'Other', usedPercent: 12 },
      { ...work, ...session, usedPercent: 0 },
      { ...work, ...week, usedPercent: 4, resetAt: now + 2 * day },
      { harness: 'Codex', ...session, usedPercent: 44, resetAt: now + hour + 8 * minute, observedAt: now },
      { harness: 'Codex', ...week, usedPercent: 19, resetAt: now + 2 * day, observedAt: now },
      { harness: 'Codex', window: 'resets', limitResets: 1, observedAt: now },
      { harness: 'agy', ...session, model: { name: 'Gemini Pro' }, usedPercent: 10, remainingPercent: 90, resetAt: now + 4 * hour, observedAt: now },
      { harness: 'agy', ...session, model: { name: 'Gemini Flash' }, usedPercent: 85, remainingPercent: 15, resetAt: now + 4 * hour, observedAt: now },
    ] as any[],
    samples: [
      { harness: 'Claude Code', source: 'plan', status: 'ok' },
      { harness: 'Claude Code', source: 'plan', profileId: 'work', status: 'last-known' },
      { harness: 'Codex', source: 'app-server', status: 'ok' }, { harness: 'agy', source: 'usage-command', status: 'ok' },
      { harness: 'OpenCode', source: 'usage-limits', status: 'none' },
    ],
  };
  const agents = [
    { id: 'w1', run: 'r1', brief: 'Review the export API', state: 'running', inSession: true, created: now - 2 * minute },
    { id: 'w2', run: 'r1', brief: 'Review the export API', state: 'running', inSession: true, created: now - 2 * minute },
    { id: 'w3', run: 'r2', brief: 'Check cancellation in the background', state: 'done', inSession: true, created: Date.now() - 12 * minute },
  ];
  on('process.run', async (_, e) => {
    const op = e.argv.at(-1), body = JSON.parse(e.init.stdin || '{}');
    state.calls.push({ op, body });
    if (gate) await gate(op);
    const reading = {readings:state.readings, samples:state.samples};
    if (op === 'claude-account') {
      if (body.action === 'forget') state.profiles = state.profiles.filter(p => p.id !== body.id);
      if (body.action === 'name-current') state.currentName = body.name.trim();
    }
    // As in the gateway, an allowance reading carries the accounts but not the current account's name.
    const accounts = { profiles: state.profiles, currentAccount: { name: state.currentName } };
    const value = op === 'catalog' ? { harnesses: ['Claude', 'Codex', 'agy', 'OpenCode'].map(name => ({ name, found: true })) }
      : op === 'accounts' || op === 'claude-account' ? accounts
      : op === 'quota-reading' ? { ...reading, profiles: state.profiles }
      : op === 'agent-models' || op === 'list-models' ? {models:[{harness:'Codex',model:'gpt-6.2-sol',efforts:['high']}]}
      : op === 'usage' ? {ledger:{harnesses:[{harness:'OpenCode',total:{turns:1,tokens:8600,partial:true}}]},
          sessionCosts:[{harness:'OpenCode',amount:0.04,currency:'USD'}, {harness:'Codex',amount:1,currency:'USD'}]}
      : op === 'permissions' ? { project: '/test/project', pending: [], grants: [] }
      : op === 'list' ? agents : op === 'activity' ? { events: [], turns: [], total: 0 } : [];
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });
  return state;
}

const mountPane = ($, surface, width, placement = 'dock') => $.ui.mount({ plugin: 'rh', component: 'Pane', requestId: 'rh-agents', surface,
  viewport: { columns: width + 60, rows: 60 }, props: { title: 'rh-mod', isFocused: true, bodyColumns: width, placement,
    scroll: { offset: 0, bodyRows: 56 }, view: {} } });

test('Harnesses draws percent used across surfaces without a high indicator', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({value:'/test/project'}));
  on('session.surfaces', () => ({value:['terminal']}));
  on('session.id', () => ({value:'ledger-chat'}));
  on('ui.open', () => ({value:{isPlaced:true}}));
  gatewayFixture(on);
  await $.command.run({command:'rh',args:''});
  await clock.advance(20);
  const walk = (node, visit) => {
    if (!node || typeof node !== 'object') return;
    visit(node);
    for (const child of node.children || []) walk(child, visit);
  };
  for (const [surface, width, placement] of [
    ['terminal', 40, 'dock'], ['terminal', 58, 'dock'], ['terminal', 120, 'dock'],
    ['desktop', 58, 'dock'], ['vscode', 58, 'dock'], ['desktop', 120, 'dock'], ['desktop', 120, 'full'],
  ] as const) {
    const pane = await mountPane($, surface, width, placement);
    const drawn = await pane.drawn();
    const lines = renderText(drawn, width);
    const words = lines.join(' ');
    for (const line of lines) expect(Array.from(line).length).toBeLessThanOrEqual(width - 1);
    for (const need of ['Claude  3 accounts','Needs sign-in','Other harnesses','86%','$0.04 reported','Resets','1 available','Disable'])
      expect(words).toContain(need);
    expect(words).not.toContain('high');
    expect(words).not.toContain('tok this chat');
    expect(words).not.toContain('this chat');
    expect(words).not.toContain('8.6k');
    expect(words).not.toContain('$1.00 reported');
    expect(words).not.toContain('───');
    expect(words.includes('% used')).toBe(width >= 44);
    if (surface === 'terminal') {
      expect(words).toMatch(/Session +━+╌+ +18%/);
      if (width === 120) expect(lines.find(line => line.includes('3 accounts'))).toContain('Other harnesses');
    } else {
      const monoNodes = [] as any[];
      const bars = [] as any[];
      const texts = [] as string[];
      const allowanceRows = [] as any[];
      walk(drawn, node => {
        if (node.props?.mono) monoNodes.push(node);
        if (node.type === 'Box' && node.props?.backgroundColor === 'subtle' && node.props?.height === 1) bars.push(node);
        if (node.type === 'Box' && node.props?.flexDirection === 'row' && node.props?.paddingLeft === 2 && node.props?.alignItems === 'center')
          allowanceRows.push(node);
        for (const child of node.children || []) if (typeof child === 'string') texts.push(child);
      });
      expect(monoNodes).toHaveLength(0);
      expect(words).not.toMatch(/[━╌]/);
      expect(bars.length).toBeGreaterThanOrEqual(8);
      // Every bar and column across the tab shares one set of fixed cell widths on desktop/vscode.
      expect(new Set(bars.map(bar => bar.props.width)).size).toBe(1);
      expect(bars[0].props.width).toBeGreaterThanOrEqual(6);
      const labelWidths = new Set(allowanceRows.map(row => row.children[0]?.props?.width));
      expect(labelWidths.size).toBe(1);
      const percentRows = allowanceRows.filter(row => row.children.some((c: any) => c.props?.justifyContent === 'flex-end'));
      expect(percentRows.length).toBeGreaterThanOrEqual(8);
      expect(new Set(percentRows.map(row => row.children.find((c: any) => c.props?.justifyContent === 'flex-end')?.props?.width)).size).toBe(1);
      // Partial reading draws a percentage-width fill Box inside the subtle track; 0% draws track only.
      expect(bars.some(bar => bar.children?.[0]?.props?.width === '18%' && bar.children[0].props.backgroundColor === 'suggestion')).toBe(true);
      expect(bars.some(bar => bar.children?.[0]?.props?.width === '86%' && bar.children[0].props.backgroundColor === 'suggestion')).toBe(true);
      expect(bars.some(bar => bar.children?.[0]?.props?.backgroundColor === 'warning')).toBe(false);
      expect(bars.some(bar => (bar.children || []).length === 0)).toBe(true);
      expect(texts.some(chunk => /^ {2,}/.test(chunk) || / {2,}$/.test(chunk))).toBe(false);
      // Docked desktop stays single-column even when wide; full-window splits into two flexible columns only when paneWidth >= 120.
      const sideBySide = Boolean(lines.find(line => line.includes('3 accounts') && line.includes('Other harnesses')));
      expect(sideBySide).toBe(placement === 'full' && width >= 120);
    }
    for (const paint of drawnColors(drawn)) expect(themeKeys).toContain(paint);
    await pane.unmount();
  }
  // T1-16: a narrow full-placement desktop pane stays single-column (uses paneWidth, not viewport.columns),
  // and drops meter bars so labels keep room.
  const narrowFull = await $.ui.mount({ plugin: 'rh', component: 'Pane', requestId: 'rh-agents', surface: 'desktop',
    viewport: { columns: 140, rows: 60 }, props: { title: 'rh-mod', isFocused: true, bodyColumns: 44, placement: 'full',
      scroll: { offset: 0, bodyRows: 56 }, view: {} } });
  const narrowDrawn = await narrowFull.drawn();
  const narrowLines = renderText(narrowDrawn, 44);
  expect(narrowLines.some(line => line.includes('3 accounts') && line.includes('Other harnesses'))).toBe(false);
  const narrowBars = [] as any[];
  walk(narrowDrawn, node => {
    if (node.type === 'Box' && node.props?.backgroundColor === 'subtle' && node.props?.height === 1) narrowBars.push(node);
  });
  expect(narrowBars).toHaveLength(0);
  await narrowFull.unmount();
});


test('Harnesses shows a failed direct read and opens Settings and Account', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({ value: 'ledger-actions' }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const state = gatewayFixture(on);
  const last = (op) => state.calls.findLast(call => call.op === op)?.body;
  await $.command.run({ command: 'rh', args: '' });
  const pane = await mountPane($, 'terminal', 58);
  await clock.advance(20);
  const text = async () => renderText(await pane.drawn(), 58).map(line => line.replace(/^ /, '')).join('\n');

  // Refresh asks the sources again. A source that cannot be read is named as such.
  state.readings = state.readings.filter(r => r.harness !== 'Codex' && (r.harness !== 'Claude Code' || r.profileId));
  state.samples.find(s => s.harness === 'Codex').status = 'failed';
  state.samples.find(s => s.harness === 'Claude Code' && !('profileId' in s)).status = 'failed';
  await pane.press({ key: 'refresh-allowances' });
  expect(last('quota-reading').refresh).toBe(true);
  expect(await text()).toMatch(/Codex +Disable\n  Could not read its allowance\./);

  expect(await text()).toMatch(/Current account  Name it ›\n  Could not read its allowance\./);
  expect(await pane.find({ key: 'connect-quota' })).toBeUndefined();
  expect(await pane.find({ key: 'refresh-allowances' })).toBeDefined();
  await pane.press({ key: 'settings' });
  expect(await text()).not.toContain('Status line');
  expect(state.calls.some(call => call.op === 'quota')).toBe(false);
  expect(await pane.find({ key: 'project-history-settings' })).toBeDefined();
  expect(await pane.find({ key: 'settings-back' })).toBeUndefined();
  await pane.press({ key: 'home' });
  expect(await pane.find({ key: 'refresh-allowances' })).toBeDefined();

  // Each account opens its own details, where it is renamed, checked or removed.
  await pane.press({ key: 'profile-work' });
  for (const key of ['claude-check-work', 'claude-save-name', 'claude-remove', 'claude-back']) expect(await pane.find({ key })).toBeDefined();
  await pane.press({ key: 'claude-remove' });
  expect(await text()).toContain('Running agents keep going');
  expect(last('claude-account')).toBeUndefined();
  await pane.press({ key: 'claude-cancel-edit' });
  expect(await pane.find({ key: 'claude-check-work' })).toBeDefined();
  await pane.press({ key: 'claude-remove' });
  await pane.press({ key: 'claude-confirm-remove' });
  expect(last('claude-account')).toMatchObject({ action: 'forget', id: 'work' });
  expect(await pane.find({ key: 'profile-work' })).toBeUndefined();
  expect(await text()).toContain('Claude  2 accounts');
  await pane.press({ key: 'add-account' });
  expect(await pane.find({ type: 'Input', key: 'claude-name' })).toBeDefined();
  await pane.unmount();
});

test('Harnesses distinguishes a quiet no-reading note from a failed-read caution for either Claude account', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({ value: 'no-reading-chat' }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const state = gatewayFixture(on);
  state.readings = [];
  state.profiles = [{ id: 'work', name: 'Work', state: 'ready' }];
  state.samples = [
    { harness:'Claude Code', source:'plan', status:'none' },
    { harness:'Claude Code', source:'plan', profileId:'work', status:'failed' },
  ];
  await $.command.run({ command:'rh', args:'' });
  const note = "No reading yet. Claude Code reports one after this account's next request.";
  const findText = (node, content) => {
    if (node?.type === 'Text' && node.children?.join('') === content) return node;
    for (const child of node?.children || []) {
      const found = typeof child === 'object' && findText(child, content);
      if (found) return found;
    }
  };
  for (const width of [40, 58, 120]) {
    const pane = await mountPane($, 'terminal', width);
    await clock.advance(20);
    const check = async (first, second) => {
      const drawn = await pane.drawn();
      const text = renderText(drawn, width).join(' ').replace(/\s+/g, ' ');
      if (width < 120) {
        expect(text).toContain('Current account Name it › ' + first);
        expect(text).toContain('Work › Disable ' + second);
      } else {
        expect(text).toContain('Current account Name it ›');
        expect(text).toContain('Work › Disable');
      }
      expect(findText(drawn, note)).toMatchObject({ props:{ color:'inactive' }, children:[note] });
      expect(findText(drawn, 'Could not read its allowance.'))
        .toMatchObject({ props:{ color:'warning' }, children:['Could not read its allowance.'] });
    };
    await check(note, 'Could not read its allowance.');
    state.samples[0].status = 'failed';
    state.samples[1].status = 'none';
    await pane.press({ key:'refresh-allowances' });
    await check('Could not read its allowance.', note);
    state.samples[0].status = 'none';
    state.samples[1].status = 'failed';
    await pane.press({ key:'refresh-allowances' });
    await pane.unmount();
  }
});

test('the current account is named, renamed and cleared from its own row, and the name is only a label', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({ value: 'ledger-naming' }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const state = gatewayFixture(on);
  const named = () => state.calls.filter(call => call.op === 'claude-account' && call.body.action === 'name-current').map(call => call.body.name);
  await $.tool.call({ tool: 'mcp__rh__create_named_agent', name: 'Night shift', harness: 'Codex', model: 'gpt-6.2-sol', effort:'high' });
  await $.command.run({ command: 'rh', args: '' });
  for (const width of [40, 58]) {
    const pane = await mountPane($, 'terminal', width);
    await clock.advance(20);
    const lines = async () => {
      const drawn = renderText(await pane.drawn(), width).map(line => line.replace(/^ /, ''));
      for (const line of drawn) expect(Array.from(line).length).toBeLessThanOrEqual(width - 2);
      return drawn;
    };
    const onHarnesses = async () => expect(await pane.find({ key: 'refresh-allowances' })).toBeDefined();
    const sent = named().length;

    // Unnamed, the row is called Current account and offers to name it.
    let drawn = await lines();
    expect(drawn).toContain('Current account  Name it ›');
    expect(drawn[drawn.indexOf('Current account  Name it ›') + 1]).toMatch(/^  Session +━+╌+  +18%  2h 38m$/);
    expect((await pane.find({ type: 'Button', key: 'name-current' })).props.label).toBe('Name it');

    // The form is one name field with Save and Cancel. Sign-in, check and remove belong to added accounts.
    await pane.press({ key: 'name-current' });
    expect((await pane.find({ type: 'Input', key: 'claude-name' })).props.value).toBe('');
    for (const key of ['claude-save-name', 'claude-back']) expect(await pane.find({ type: 'Button', key })).toBeDefined();
    expect(await pane.find({ key: 'claude-remove-name' })).toBeUndefined();
    const form = (await lines()).join('\n');
    for (const absent of ['Sign in', 'Check sign-in', 'Remove', 'Rename account']) expect(form).not.toContain(absent);
    await pane.press({ key: 'claude-save-name' });
    expect(await pane.find({ type: 'Text', text: 'Enter a name.' })).toBeDefined();
    expect(named().length).toBe(sent);
    await pane.input({ key: 'claude-name', text: 'Abandoned', kind: 'change' });
    await pane.press({ key: 'claude-back' });
    await onHarnesses();
    expect(named().length).toBe(sent);
    expect(await lines()).toContain('Current account  Name it ›');

    // A named agent's name is refused and the typed name stays in the form.
    await pane.press({ key: 'name-current' });
    await pane.input({ key: 'claude-name', text: 'night shift', kind: 'change' });
    await pane.press({ key: 'claude-save-name' });
    expect(await pane.find({ type: 'Text', text: 'A named agent already has this name. Choose a different account name.' })).toBeDefined();
    expect(named().length).toBe(sent);
    expect((await pane.find({ type: 'Input', key: 'claude-name' })).props.value).toBe('night shift');

    // Save stores the name in place. Back returns to Harnesses, where the row carries it.
    await pane.input({ key: 'claude-name', text: 'Personal', kind: 'change' });
    await pane.press({ key: 'claude-save-name' });
    expect(named().at(-1)).toBe('Personal');
    expect((await pane.find({ key: 'claude-name' })).props.value).toBe('Personal');
    await pane.press({ key: 'claude-back' });
    await onHarnesses();
    drawn = await lines();
    expect(drawn).toContain('Personal  current account ›');
    expect(drawn[drawn.indexOf('Personal  current account ›') + 1]).toMatch(/^  Session +━+╌+  +18%  2h 38m$/);
    expect(drawn.join('\n')).not.toMatch(/Name it|Current account/);
    expect(drawn.join('\n')).toContain('Claude  3 accounts');
    expect((await pane.find({ type: 'Button', key: 'name-current' })).props.label).toBe('Personal · current account');

    // The named row reopens the form with the name filled in. A long name is cut and keeps its tag.
    await pane.press({ key: 'name-current' });
    expect((await pane.find({ type: 'Input', key: 'claude-name' })).props.value).toBe('Personal');
    expect(await pane.find({ key: 'claude-remove-name' })).toBeDefined();
    for (const key of ['claude-rename', 'claude-remove', 'claude-check-current']) expect(await pane.find({ key })).toBeUndefined();
    const long = 'Personal subscription kept for weekend experiments';
    await pane.input({ key: 'claude-name', text: long, kind: 'submit' });
    expect(named().at(-1)).toBe(long);
    await pane.press({ key: 'claude-back' });
    drawn = await lines();
    expect(drawn.find(line => line.endsWith('  current account ›'))).toMatch(width >= 120 ? new RegExp('^' + long + '  ') : /^Personal sub.*…  current account ›$/);

    // Saving an empty name is refused, including an Enter submission, without changing the stored name.
    await pane.press({ key: 'name-current' });
    const beforeEmpty = named().length;
    await pane.input({ key: 'claude-name', text: '  ', kind: 'change' });
    await pane.press({ key: 'claude-save-name' });
    expect(await pane.find({ type: 'Text', text: 'Enter a name.' })).toBeDefined();
    expect(named().length).toBe(beforeEmpty);
    expect(state.currentName).toBe(long);
    await pane.input({ key: 'claude-name', text: '', kind: 'submit' });
    expect(await pane.find({ type: 'Text', text: 'Enter a name.' })).toBeDefined();
    expect(named().length).toBe(beforeEmpty);
    expect(await pane.find({ key: 'claude-remove-name' })).toBeDefined();

    // Remove acts on the stored name even when a different name is in the form.
    await pane.input({ key: 'claude-name', text: 'Unsaved name', kind: 'change' });
    await pane.press({ key: 'claude-remove-name' });
    expect(named().at(-1)).toBe('');
    expect((await pane.find({ key: 'claude-name' })).props.value).toBe('');
    expect(await pane.find({ key: 'claude-remove-name' })).toBeUndefined();
    await pane.press({ key: 'claude-back' });
    await onHarnesses();
    expect(await lines()).toContain('Current account  Name it ›');
    await pane.unmount();
  }
});

test('a name saved for another login leaves the row once an allowance reading has asked who is signed in', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({ value: 'ledger-switch' }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const state = gatewayFixture(on);
  state.currentName = 'Personal';
  await $.command.run({ command: 'rh', args: '' });
  const pane = await mountPane($, 'terminal', 58);
  await clock.advance(20);
  const text = async () => renderText(await pane.drawn(), 58).map(line => line.replace(/^ /, '')).join('\n');
  expect(await text()).toContain('Personal  current account ›');
  // The gateway learns of the other login while it reads allowances, and the pane asks for the name after that.
  state.currentName = '';
  await pane.press({ key: 'refresh-allowances' });
  expect(await text()).toContain('Current account  Name it ›');
  expect(state.calls.map(call => call.op).slice(-2)).toEqual(['quota-reading', 'accounts']);
  await pane.unmount();
});

test('a harness that needs a sign-in to report its allowance says so', async () => {
  const view = (status: string) => harnessesView({
    installed: [{ name: 'OpenCode', found: true }], samples: [{ harness: 'OpenCode', source: 'usage-limits', status }], sampled: true,
  } as any);
  expect(harnessesSummary(view('console-signed-out'))).toContain('OpenCode\nSign in to OpenCode Console to see Go.');
  expect(harnessesSummary(view('signed out'))).toContain('OpenCode\nSigned out · run opencode auth login');
  expect(harnessesSummary(view('none'))).toContain('OpenCode\nNo allowance window.');
});

test('Harnesses renders one plain signed-out line on desktop and terminal without login buttons', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on('session.surfaces', () => ({ value: ['terminal'] }));
  on('session.id', () => ({ value: 'signed-out-chat' }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const profiles = [{ id: 'work', name: 'Work', state: 'needs sign-in' }];
  const samples = [
    { harness: 'Claude Code', source: 'plan', status: 'signed out', error: 'Claude is signed out; sign in with claude auth login and try again.' },
    { harness: 'Claude Code', source: 'plan', profileId: 'work', status: 'signed out', error: 'Work is signed out; sign in on the Harnesses tab and try again.' },
    { harness: 'Codex', source: 'app-server', status: 'signed out', error: 'Codex is signed out; sign in with codex login and try again.' },
    { harness: 'agy', source: 'usage-command', status: 'signed out', error: 'Antigravity is signed out; sign in with agy acp --login and try again.' },
    { harness: 'OpenCode', source: 'usage-limits', status: 'failed' },
  ];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    const value = op === 'catalog'
      ? { harnesses: ['Claude', 'Codex', 'agy', 'OpenCode'].map(name => ({ name, found: true })) }
      : op === 'accounts' ? { profiles, currentAccount: { name: '' } }
      : op === 'quota-reading' ? { readings: [], samples, profiles }
      : op === 'agent-models' || op === 'list-models' ? { models: [], total: 0, sources: { Codex: 'signed out', agy: 'signed out', OpenCode: 'unavailable' } }
      : [];
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });
  await $.command.run({ command: 'rh', args: '' });
  await clock.advance(20);
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await mountPane($, surface, 58);
    const drawn = await pane.drawn();
    const text = renderText(drawn, 58).join('\n');
    expect(text).toContain('Signed out · run claude auth login');
    expect(text).toContain('Signed out · open account to sign in');
    expect(text).toContain('Signed out · run codex login');
    expect(text).toContain('Signed out · run agy acp --login');
    // Network/transient failure on OpenCode stays "Could not read its allowance.", not signed out.
    expect(text).toContain('Could not read its allowance.');
    expect(text).not.toContain('Signed out · run opencode auth login');
    expect(text).not.toContain('%');
    for (const paint of drawnColors(drawn)) expect(themeKeys).toContain(paint);
    await pane.unmount();
  }
});

test('old figures say when they were read, in the replies, without a warning', async () => {
  const view = harnessesView({
    readings: [{harness:'Claude Code', window:'weekly', usedPercent:35, lastKnown:true}],
    samples: [{harness:'Claude Code', source:'plan', status:'last-known'}], sampled:true,
  });
  expect(harnessesSummary(view)).toContain('Week: 35% used\nLast read earlier.');
  expect(harnessesSummary(view, [], {markdown:true})).toContain('|  | Last read earlier. |  |  |');
});

test('a Remote Control client is sent the allowances as one Markdown table', async () => {
  const now = Date.now(), day = 86400000;
  const view = harnessesView({
    installed: [{ name: 'Codex', found: true }, { name: 'OpenCode', found: true }],
    readings: [
      { harness: 'Codex', window: 'weekly', remainingPercent: 52, resetAt: now + 4 * day },
      { harness: 'Codex', window: 'resets', limitResets: 2 },
    ],
    samples: [{ harness: 'OpenCode', source: 'usage-limits', status: 'none' }], sampled: true, now,
  } as any);
  const agents = [{ id: 'w1', state: 'running' }] as any;
  expect(harnessesSummary(view, agents, { markdown: true })).toBe([
    '**Harnesses**',
    '',
    '| Harness | Allowance | Reading | Resets in |',
    '| --- | --- | --- | --- |',
    '| **Claude · Current account** | No allowance window. |  |  |',
    '| **Codex** | Week | 48% used | 4 days |',
    '|  | Resets | 2 available |  |',
    '| **OpenCode** | No allowance window. |  |  |',
    '',
    '**Agents** · 1 active. `/rh agents` lists them.',
  ].join('\n'));
});

test('Harnesses disables and enables harnesses and saved Claude accounts without touching the current session', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on('session.surfaces', () => ({ value: ['terminal'] }));
  on('session.id', () => ({ value: 'disable-chat' }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const now = Date.now() + 30000;
  const claude = { harness: 'Claude Code', observedAt: now };
  const workReading = { ...claude, profileId: 'work', account: 'Work', observedAt: now };
  const state = {
    calls: [] as { op: string, body: any }[],
    profiles: [{ id: 'work', name: 'Work', state: 'ready' }, { id: 'spare', name: 'Spare', state: 'needs sign-in' }],
    currentName: '',
    readings: [
      { ...claude, ...session, usedPercent: 18, resetAt: now + 2 * hour },
      { ...workReading, ...week, usedPercent: 4, resetAt: now + 2 * day },
      { harness: 'Codex', ...session, usedPercent: 44, resetAt: now + hour, observedAt: now },
    ],
    samples: [
      { harness: 'Claude Code', source: 'plan', status: 'ok' },
      { harness: 'Claude Code', source: 'plan', profileId: 'work', status: 'ok' },
      { harness: 'Codex', source: 'app-server', status: 'ok' },
      { harness: 'agy', source: 'usage-command', status: 'none' },
      { harness: 'OpenCode', source: 'usage-limits', status: 'none' },
    ],
  };
  const disabled = new Set<string>();
  const allModels = [
    { harness: 'Codex', model: 'gpt-6.2-sol', alias: 'Sol', efforts: ['high'] },
    { harness: 'OpenCode', model: 'zai/glm-5.3', alias: 'GLM 5.3', price: { input: 1, output: 2 }, score: { value: 40, source: 'Index' } },
    { harness: 'Work', profileId: 'work', model: 'sonnet', efforts: ['high'] },
  ];
  const disabledNames = () => Object.fromEntries([...disabled].map(key => [
    key,
    key.startsWith('account:') ? (state.profiles.find(p => 'account:' + p.id === key)?.name || key)
      : key === 'harness:agy' ? 'Antigravity' : key.slice('harness:'.length),
  ]));
  on('process.run', (_, e) => {
    const op = e.argv.at(-1), body = JSON.parse(e.init.stdin || '{}');
    state.calls.push({ op, body });
    if (op === 'set-harness-disabled') {
      const target = body.profileId ? 'account:' + body.profileId : 'harness:' + body.harness;
      if (body.disabled) disabled.add(target);
      else disabled.delete(target);
      const profiles = state.profiles.map(p => disabled.has('account:' + p.id) ? { ...p, disabled: true } : p);
      return { value: { exitCode: 0, stdout: JSON.stringify({ disabled: [...disabled], disabledNames: disabledNames(), profiles }), stderr: '' } };
    }
    const profiles = state.profiles.map(p => disabled.has('account:' + p.id) ? { ...p, disabled: true } : p);
    const enabledModels = allModels.filter(m => !disabled.has(m.profileId ? 'account:' + m.profileId : 'harness:' + m.harness));
    if (op === 'list-models') {
      const want = String(body.harness || '').toLowerCase();
      if (body.requireEnabled && want) {
        const hit = [...disabled].find(key => disabledNames()[key].toLowerCase() === want || key.slice('harness:'.length).toLowerCase() === want);
        if (hit) return { value: { exitCode: 1, stdout: '', stderr: disabledNames()[hit] + ' is disabled; enable it on the Harnesses tab.' } };
      }
      const models = want ? enabledModels.filter(m => m.harness.toLowerCase() === want) : enabledModels;
      return { value: { exitCode: 0, stdout: JSON.stringify({ models, total: models.length, sources: {} }), stderr: '' } };
    }
    if (op === 'agent-models') {
      return { value: { exitCode: 0, stdout: JSON.stringify({
        models: enabledModels, total: enabledModels.length,
        sources: Object.fromEntries(enabledModels.map(m => [m.harness, 'picker'])),
        disabled: [...disabled], disabledNames: disabledNames(),
      }), stderr: '' } };
    }
    if (op === 'catalog') {
      return { value: { exitCode: 0, stdout: JSON.stringify({
        harnesses: [
          { name: 'Claude', found: true },
          ...['Codex', 'agy', 'OpenCode'].map(name => ({ name, found: true, ...(disabled.has('harness:' + name) ? { disabled: true } : {}) })),
          ...profiles.map(p => ({ name: p.name, adapter: 'Claude', profileId: p.id, found: p.state === 'ready', ...(p.disabled ? { disabled: true } : {}) })),
        ],
        models: [],
      }), stderr: '' } };
    }
    if (op === 'accounts') return { value: { exitCode: 0, stdout: JSON.stringify({ profiles, currentAccount: { name: state.currentName } }), stderr: '' } };
    if (op === 'quota-reading') {
      const keep = (r: any) => !disabled.has(r.profileId ? 'account:' + r.profileId : 'harness:' + r.harness);
      return { value: { exitCode: 0, stdout: JSON.stringify({
        readings: state.readings.filter(keep), samples: state.samples.filter(keep), profiles,
      }), stderr: '' } };
    }
    if (op === 'start') {
      const target = body.route?.profileId ? 'account:' + body.route.profileId : 'harness:' + (body.route?.adapter || body.route?.harness);
      if (disabled.has(target))
        return { value: { exitCode: 1, stdout: '', stderr: disabledNames()[target] + ' is disabled; enable it on the Harnesses tab.' } };
      return { value: { exitCode: 0, stdout: JSON.stringify([{ id: 'a1', state: 'running', harness: body.route.harness }]), stderr: '' } };
    }
    if (op === 'permissions') return { value: { exitCode: 0, stdout: JSON.stringify({ project: '/test/project', pending: [], grants: [] }), stderr: '' } };
    return { value: { exitCode: 0, stdout: '[]', stderr: '' } };
  });

  await $.command.run({ command: 'rh', args: '' });
  await clock.advance(20);
  // Save a named agent routing to Codex so we can check its refusal and Settings display.
  expect(JSON.parse((await $.tool.call({
    tool: 'mcp__rh__create_named_agent', name: 'reviewer', harness: 'Codex', model: 'gpt-6.2-sol', effort: 'high',
  })).result).agent_type).toBe('rh:reviewer');
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await mountPane($, surface, 58);
    await clock.advance(20);
    // Every harness and every saved Claude account gets a Disable action; the current Claude session gets none.
    for (const key of ['toggle-harness-Codex', 'toggle-harness-OpenCode', 'toggle-harness-agy', 'toggle-account-work', 'toggle-account-spare']) {
      expect((await pane.find({ type: 'Button', key })).props.label).toBe('Disable');
    }
    expect(await pane.find({ key: 'toggle-harness-Claude' })).toBeUndefined();
    expect(await pane.find({ key: 'toggle-account-current' })).toBeUndefined();

    // Disable Codex: dimmed, labelled Disabled, Enable action, no allowance rows, and agent types retired immediately.
    const callsBeforeDisable = state.calls.length;
    await pane.press({ key: 'toggle-harness-Codex' });
    expect((await pane.find({ type: 'Button', key: 'toggle-harness-Codex' })).props.label).toBe('Enable');
    const drawnDisabled = await pane.drawn();
    const lines = renderText(drawnDisabled, 58);
    for (const line of lines) expect(Array.from(line).length).toBeLessThanOrEqual(57);
    const codexLine = lines.find(line => line.includes('Codex'));
    expect(codexLine).toContain('Disabled');
    expect(codexLine).toContain('Enable');
    expect(lines.join('\n')).not.toContain('44%');
    // Verify Codex name and Disabled label are dimmed (inactive).
    const findNode = (node: any, text: string): any => {
      if (node?.type === 'Text' && node.children?.join('') === text) return node;
      for (const child of node?.children || []) {
        const hit = typeof child === 'object' && findNode(child, text);
        if (hit) return hit;
      }
    };
    expect(findNode(drawnDisabled, 'Codex')?.props.color).toBe('inactive');
    expect(findNode(drawnDisabled, 'Disabled')?.props.color).toBe('inactive');
    // Disabling did not probe quota or list-models.
    expect(state.calls.slice(callsBeforeDisable).map(c => c.op)).toEqual(['set-harness-disabled']);

    // /rh ask, named agent, and launch_unlisted_agent refuse Codex with one plain sentence.
    const expectedRefusal = 'Codex is disabled; enable it on the Harnesses tab.';
    expect((await $.command.run({ command: 'rh', args: 'ask reviewer Review this' })).text).toBe(expectedRefusal);
    expect((await $.command.run({ command: 'rh', args: 'ask Codex gpt-6.2-sol :: Review this' })).text).toBe(expectedRefusal);
    expect((await $.command.run({ command: 'rh', args: 'ask Sol Review this' })).text).toBe(expectedRefusal);
    const unlisted = JSON.parse((await $.tool.call({
      tool: 'mcp__rh__launch_unlisted_agent', harness: 'Codex', model: 'gpt-6.2-sol', description: 'Check API', prompt: 'Review it',
    })).result);
    expect(unlisted.error).toBe(expectedRefusal);

    // Settings named-agent picker omits Codex and marks the saved Codex named agent as Disabled.
    await pane.press({ key: 'settings' });
    expect(renderText(await pane.drawn(), 58).join(' ')).toContain('Disabled');
    await pane.press({ key: 'named-add' });
    const harnessSelect = await pane.find({ type: 'Select', key: 'named-harness' });
    expect(harnessSelect.props.options.map((o: any) => o.value)).not.toContain('harness:Codex');
    await pane.press({ key: 'named-cancel' });
    await pane.press({ key: 'home' });
    await clock.advance(20);

    // Disable saved Claude account Work: dimmed, labelled Disabled, Enable action, and its account link stays openable.
    await pane.press({ key: 'toggle-account-work' });
    expect((await pane.find({ type: 'Button', key: 'toggle-account-work' })).props.label).toBe('Enable');
    expect((await pane.find({ type: 'Button', key: 'profile-work' })).props.label).toBe('Work · Disabled');
    expect((await $.command.run({ command: 'rh', args: 'ask Work sonnet :: Review this' })).text)
      .toBe('Work is disabled; enable it on the Harnesses tab.');

    // Disable Spare (which needs sign-in) and open its account screen: offers Enable and Remove, never Check again or Sign in.
    await pane.press({ key: 'toggle-account-spare' });
    await pane.press({ key: 'profile-spare' });
    expect(await pane.find({ type: 'Text', text: 'Disabled' })).toBeDefined();
    expect(await pane.find({ type: 'Button', key: 'claude-enable-spare' })).toBeDefined();
    expect(await pane.find({ type: 'Button', key: 'claude-remove' })).toBeDefined();
    expect(await pane.find({ key: 'claude-check-spare' })).toBeUndefined();
    expect(await pane.find({ key: 'claude-login-spare' })).toBeUndefined();
    // Enabling from the account screen restores its enabled controls without leaving the screen.
    await pane.press({ key: 'claude-enable-spare' });
    expect(await pane.find({ key: 'claude-enable-spare' })).toBeUndefined();
    expect(await pane.find({ key: 'claude-check-spare' })).toBeDefined();
    expect(await pane.find({ key: 'claude-login-spare' })).toBeDefined();
    await pane.press({ key: 'claude-back' });
    await clock.advance(20);

    // Re-enable Codex and Work: Disable actions return immediately.
    await pane.press({ key: 'toggle-harness-Codex' });
    await pane.press({ key: 'toggle-account-work' });
    expect((await pane.find({ type: 'Button', key: 'toggle-harness-Codex' })).props.label).toBe('Disable');
    expect((await pane.find({ type: 'Button', key: 'toggle-account-work' })).props.label).toBe('Disable');
    await pane.unmount();
  }

  // Plain-text and Markdown summaries label disabled harnesses and accounts clearly.
  const disabledView = harnessesView({
    installed: [{ name: 'Codex', found: true, disabled: true }, { name: 'OpenCode', found: true }],
    accounts: [{ id: 'work', name: 'Work', state: 'ready', disabled: true }],
    samples: [{ harness: 'OpenCode', source: 'usage-limits', status: 'none' }],
    sampled: true,
  } as any);
  expect(harnessesSummary(disabledView)).toContain('Claude · Work\nDisabled');
  expect(harnessesSummary(disabledView)).toContain('Codex\nDisabled');
  expect(harnessesSummary(disabledView, [], { markdown: true })).toContain('| **Codex** | Disabled |  |  |');
});

test('a pane already open after start or reload loads the Harnesses tab once and lists the other harnesses', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on('session.surfaces', () => ({ value: ['desktop'] }));
  on('session.id', () => ({ value: 'reload-open-pane' }));
  const state = gatewayFixture(on);
  const ops = (op: string) => state.calls.filter(call => call.op === op).length;

  // Fresh plugin state as after /reload-plugins (paneVisible=false, panePending=false, installed=[]),
  // while the host keeps the pane open and performs its first draw without any /rh command.
  const pane = await mountPane($, 'desktop', 58);
  for (let i = 0; i < 30 && ops('catalog') === 0; i++) await Promise.resolve();
  await clock.advance(20);
  expect(ops('catalog')).toBe(1);
  const words = renderText(await pane.drawn(), 58).join(' ');
  for (const need of ['Claude  3 accounts', 'Other harnesses', 'Codex', 'Antigravity', 'OpenCode'])
    expect(words).toContain(need);
  // Subsequent redraws do not trigger another load.
  await clock.advance(20);
  expect(ops('catalog')).toBe(1);
  await pane.unmount();
});

test('a normal /rh open loads Harnesses once even when the host draws during ui.open, and shares an in-flight load', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on('session.surfaces', () => ({ value: ['desktop'] }));
  on('session.id', () => ({ value: 'normal-open-pane' }));
  let pane: any;
  let opened!: () => void;
  const openSeen = new Promise<void>(resolve => { opened = resolve; });
  on('ui.open', async () => {
    if (!pane) pane = await mountPane($, 'desktop', 58);
    else opened();
    return { value: { isPlaced: true } };
  });
  let holdCatalog: Promise<void> | undefined;
  let catalogStarted!: () => void;
  const catalogSeen = new Promise<void>(resolve => { catalogStarted = resolve; });
  const state = gatewayFixture(on, op => {
    if (op !== 'catalog') return;
    catalogStarted();
    return holdCatalog;
  });
  const ops = (op: string) => state.calls.filter(call => call.op === op).length;

  // Normal /rh open where the host draws during ui.open before it resolves: one catalog call, not two.
  let releaseCatalog!: () => void;
  holdCatalog = new Promise<void>(resolve => { releaseCatalog = resolve; });
  const firstOpen = $.command.run({ command: 'rh', args: '' });
  await catalogSeen;
  expect(ops('catalog')).toBe(1);

  // While that loadHome is still in flight, a second /rh shares it instead of starting another catalog call.
  const secondOpen = $.command.run({ command: 'rh', args: '' });
  await openSeen;
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(ops('catalog')).toBe(1);

  releaseCatalog();
  holdCatalog = undefined;
  await Promise.all([firstOpen, secondOpen]);
  await clock.advance(20);
  expect(ops('catalog')).toBe(1);
  const words = renderText(await pane.drawn(), 58).join(' ');
  for (const need of ['Claude  3 accounts', 'Other harnesses', 'Codex', 'Antigravity', 'OpenCode'])
    expect(words).toContain(need);
  await pane.unmount();
});

test('T2-23: superseded allowance checks clear Checking allowances and failed refreshes preserve prior readings', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on('session.surfaces', () => ({ value: ['desktop'] }));
  on('session.id', () => ({ value: 'allowance-errors-chat' }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  let quotaMode: 'hold' | 'fail' | 'malformed' | 'ok' = 'hold';
  let releaseQuota!: () => void;
  let quotaHold = new Promise<void>(resolve => { releaseQuota = resolve; });
  const disabled = new Set<string>();
  const now = Date.now() + 30000;
  const profiles = [{ id: 'work', name: 'Work', state: 'ready' }];
  const readings = [
    { harness: 'Claude Code', ...session, usedPercent: 18, resetAt: now + 2 * hour, observedAt: now },
    { harness: 'Claude Code', profileId: 'work', account: 'Work', ...week, usedPercent: 4, resetAt: now + 2 * day, observedAt: now },
    { harness: 'Codex', ...session, usedPercent: 44, resetAt: now + hour, observedAt: now },
  ];
  const samples = [
    { harness: 'Claude Code', source: 'plan', status: 'ok' },
    { harness: 'Claude Code', source: 'plan', profileId: 'work', status: 'ok' },
    { harness: 'Codex', source: 'app-server', status: 'ok' },
    { harness: 'OpenCode', source: 'usage-limits', status: 'none' },
  ];
  on('process.run', async (_, e) => {
    const op = e.argv.at(-1), body = JSON.parse(e.init.stdin || '{}');
    if (op === 'set-harness-disabled') {
      const target = body.profileId ? 'account:' + body.profileId : 'harness:' + body.harness;
      if (body.disabled) disabled.add(target);
      else disabled.delete(target);
      return { value: { exitCode: 0, stdout: JSON.stringify({ disabled: [...disabled], disabledNames: {}, profiles }), stderr: '' } };
    }
    if (op === 'quota-reading') {
      if (quotaMode === 'hold') await quotaHold;
      if (quotaMode === 'fail') return { value: { exitCode: 1, stdout: '', stderr: 'gateway error' } };
      if (quotaMode === 'malformed') return { value: { exitCode: 0, stdout: JSON.stringify({}), stderr: '' } };
      return { value: { exitCode: 0, stdout: JSON.stringify({ readings, samples, profiles }), stderr: '' } };
    }
    const value = op === 'catalog'
      ? { harnesses: ['Claude', 'Codex', 'OpenCode'].map(name => ({ name, found: true, ...(disabled.has('harness:' + name) ? { disabled: true } : {}) })) }
      : op === 'accounts' ? { profiles, currentAccount: { name: '' } }
      : op === 'agent-models' || op === 'list-models' ? { models: [] }
      : [];
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });

  await $.command.run({ command: 'rh', args: '' });
  const pane = await mountPane($, 'desktop', 58);
  await clock.advance(5);
  const text = async () => renderText(await pane.drawn(), 58).join('\n');
  // Initial fetch is in flight -> Checking allowances… is shown.
  expect(await text()).toContain('Checking allowances…');
  // Disabling Codex supersedes the in-flight fetch; Checking allowances… must clear immediately and stay cleared.
  await pane.press({ key: 'toggle-harness-Codex' });
  expect(await text()).not.toContain('Checking allowances…');
  quotaMode = 'ok';
  releaseQuota();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(await text()).not.toContain('Checking allowances…');

  // Re-enable Codex, then test a malformed response clears Checking allowances….
  quotaMode = 'malformed';
  await pane.press({ key: 'toggle-harness-Codex' });
  await clock.advance(5);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  expect(await text()).not.toContain('Checking allowances…');

  // First load failure marks every enabled harness/account unreadable rather than "No allowance window."
  quotaMode = 'fail';
  await pane.press({ key: 'refresh-allowances' });
  const afterInitialFail = await text();
  expect(afterInitialFail).not.toContain('No allowance window.');
  expect((afterInitialFail.match(/Could not read its allowance\./g) || []).length).toBeGreaterThanOrEqual(4);

  // After a successful load, a failed manual Refresh preserves prior readings and sets a notice.
  quotaMode = 'ok';
  await pane.press({ key: 'refresh-allowances' });
  expect(await text()).toContain('44%');
  expect(await text()).toContain('4%');
  quotaMode = 'fail';
  await pane.press({ key: 'refresh-allowances' });
  const afterRefreshFail = await text();
  expect(afterRefreshFail).toContain('44%');
  expect(afterRefreshFail).toContain('4%');
  expect(afterRefreshFail).toContain('Could not refresh allowances.');
  expect(afterRefreshFail).not.toContain('Checking allowances…');
  await pane.unmount();
});

test('desktop Harnesses aligns bars, percents, resets, notes, amounts and Disable links on one column grid', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on('session.surfaces', () => ({ value: ['desktop'] }));
  on('session.id', () => ({ value: 'desktop-columns-chat' }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const now = Date.now() + 30000;
  const claude = { harness: 'Claude Code', observedAt: now };
  const personal = { ...claude, profileId: 'personal', account: 'Personal', observedAt: now };
  const month = { window: 'monthly', windowMinutes: 43200 };
  const profiles = [{ id: 'personal', name: 'Personal', state: 'ready' }];
  const readings = [
    { ...claude, ...week, usedPercent: 52, resetAt: now + 3 * day },
    { ...claude, ...week, model: { name: 'Fable' }, usedPercent: 99, resetAt: now + 3 * day },
    { ...personal, ...week, usedPercent: 0, resetAt: now + 5 * day },
    { ...personal, ...week, model: { name: 'Fable' }, usedPercent: 0, resetAt: now + 5 * day },
    { harness: 'Codex', ...week, usedPercent: 59, resetAt: now + 41 * hour, observedAt: now },
    { harness: 'Codex', window: 'resets', limitResets: 1, observedAt: now },
    { harness: 'OpenCode', ...session, usedPercent: 0, resetAt: now + 4 * hour + 59 * minute, observedAt: now },
    { harness: 'OpenCode', ...week, usedPercent: 29, resetAt: now + 5 * day, observedAt: now },
    { harness: 'OpenCode', ...month, usedPercent: 44, resetAt: now + 25 * day, observedAt: now },
    { harness: 'OpenCode', ...month, balance: 12.35, currency: 'USD', resetAt: now + 5 * day, observedAt: now },
    { harness: 'agy', ...session, model: { name: 'Gemini Models' }, usedPercent: 8.3, resetAt: now + 4 * hour + 42 * minute, observedAt: now },
    { harness: 'agy', ...session, model: { name: 'Claude and GPT models' }, usedPercent: 0, observedAt: now },
    { harness: 'agy', ...week, model: { name: 'Gemini Models' }, usedPercent: 36.9, resetAt: now + 4 * day, observedAt: now },
    { harness: 'agy', ...week, model: { name: 'Claude and GPT models' }, usedPercent: 0, observedAt: now },
  ];
  const samples = [
    { harness: 'Claude Code', source: 'plan', status: 'ok' },
    { harness: 'Claude Code', source: 'plan', profileId: 'personal', status: 'ok' },
    { harness: 'Codex', source: 'app-server', status: 'ok' },
    { harness: 'OpenCode', source: 'usage-limits', status: 'ok' },
    { harness: 'agy', source: 'usage-command', status: 'ok' },
  ];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    const value = op === 'catalog' ? { harnesses: ['Claude', 'Codex', 'OpenCode', 'agy'].map(name => ({ name, found: true })) }
      : op === 'accounts' ? { profiles, currentAccount: { name: 'Work' } }
      : op === 'quota-reading' ? { readings, samples, profiles }
      : op === 'agent-models' || op === 'list-models' ? { models: [] }
      : op === 'usage' ? { ledger: { harnesses: [] }, sessionCosts: [] }
      : [];
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });

  await $.command.run({ command: 'rh', args: '' });
  await clock.advance(20);
  const pane = await mountPane($, 'desktop', 58, 'dock');
  const drawn = await pane.drawn();
  const textOf = (node: any): string => typeof node === 'string' ? node : (node?.children || []).map(textOf).join('');
  const allowanceRows: any[] = [];
  const toggleChains: any[][] = [];
  const visit = (node: any, chain: any[]) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Box' && node.props?.flexDirection === 'row' && node.props?.paddingLeft === 2 && node.props?.alignItems === 'center')
      allowanceRows.push(node);
    if (node.type === 'Button' && /^toggle-/.test(node.props?.key || '')) toggleChains.push(chain);
    for (const child of node.children || []) visit(child, [...chain, node]);
  };
  visit(drawn, []);

  // Every allowance row across all accounts and harnesses shares one label width wide enough for "· Claude and GPT models".
  expect(allowanceRows.length).toBe(14);
  for (const row of allowanceRows) {
    expect(row.props.gap).toBe(1);
    expect(row.children[0].props.width).toBe(23);
    expect(row.children[0].props.flexShrink).toBe(0);
  }
  const percentRows = allowanceRows.filter(row => row.children[1]?.props?.backgroundColor === 'subtle');
  expect(percentRows.length).toBe(12);
  for (const row of percentRows) {
    const [, bar, pct, reset, extra] = row.children;
    expect(bar.props.width).toBe(10);
    expect(bar.props.flexShrink).toBe(0);
    expect(pct.props.width).toBe(6);
    expect(pct.props.flexShrink).toBe(0);
    expect(pct.props.justifyContent).toBe('flex-end');
    if (reset) {
      expect(reset.props.width).toBe(7);
      expect(reset.props.flexShrink).toBe(0);
      expect(reset.props.justifyContent).toBeUndefined();
    }
    expect(extra).toBeUndefined();
  }
  // Amount rows ("Resets 1 available" and "Budget USD 12.35 left 5 days") align on the same grid.
  const resetsRow = allowanceRows.find(row => textOf(row.children[0]) === 'Resets');
  expect(textOf(resetsRow.children[1])).toBe('1 available');
  const budgetRow = allowanceRows.find(row => textOf(row.children[0]) === 'Budget');
  expect(budgetRow.children[1].props.width).toBe(10 + 1 + 6);
  expect(budgetRow.children[2].props.width).toBe(7);
  expect(textOf(budgetRow.children[2])).toBe('5 days');

  // Every Disable button sits under column-stretched ancestors (no implicit row wrapper shrinking an item to content width).
  expect(toggleChains.length).toBe(4);
  for (const chain of toggleChains) {
    // Immediate parent is aside's right wrapper Box, parent before that is aside's row Box; every ancestor above aside is column.
    const aboveAside = chain.slice(0, -2);
    expect(aboveAside.length).toBeGreaterThanOrEqual(4);
    for (const ancestor of aboveAside) expect(ancestor.props?.flexDirection).toBe('column');
  }

  // Rendered text keeps "· Claude and GPT models" on a single line and aligns percents, resets and Disable links.
  const lines = renderText(drawn, 58);
  expect(lines.filter(line => line.includes('· Claude and GPT models') && line.includes('0%'))).toHaveLength(2);
  const disableXs = new Set(lines.filter(line => line.includes('Disable')).map(line => line.indexOf('Disable')));
  expect(disableXs.size).toBe(1);
  const resetXs = new Set(['3 days', '5 days', '1d 17h', '4h 59m', '25 days', '4h 42m', '4 days'].map(token =>
    lines.find(line => line.includes(token))!.indexOf(token)));
  expect(resetXs.size).toBe(1);
  const availableLine = lines.find(line => line.includes('1 available'))!;
  expect(availableLine.indexOf('1 available')).toBe(1 + 2 + 23 + 1);
  await pane.unmount();
});
