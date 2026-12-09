import { expect, mock, test } from 'claude-code/testing';
import { drawnColors } from './test-render-text.js';

const themeKeys = ['text', 'inverseText', 'inactive', 'subtle', 'suggestion', 'success', 'error', 'warning', 'permission', 'claude'];

test('connect an account from Harnesses and reuse its named agent after renaming the account', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const session = 'b76991e5-19ff-4026-aade-2dbcbc464cf0';
  on('session.id', () => ({ value: session }));
  const profiles = [];
  let checks = 0;
  const launches = [];
  const agent = {
    id: 'bada55ca-1234',
    harness: 'Work Claude',
    account: 'Work Claude',
    adapter: 'Claude',
    state: 'done',
    brief: 'Review this',
    turnCount: 1,
    turns: [{ reply: 'Reviewed' }],
  };
  on('process.run', (_, e) => {
    const op = e.argv.at(-1),
      body = JSON.parse(e.init.stdin);
    let out;
    if (op === 'accounts') out = { profiles };
    if (op === 'agent-models' || op === 'list-models')
      out = {models:profiles.map(p => ({harness:p.name,profileId:p.id,model:'opus',efforts:['high']}))};
    if (op === 'catalog')
      out = {
        harnesses: [
          { name: 'Claude', found: true },
          ...profiles
            .filter((p) => p.state === 'ready')
            .map((p) => ({ name: p.name, adapter: 'Claude', profileId: p.id, found: true })),
        ],
      };
    if (op === 'claude-account') {
      if (body.action === 'add') {
        expect(body.directory).toBe('~/.claude-work');
        if (++checks === 1)
          return { value: { exitCode: 1, stdout: '', stderr: 'Could not check folder sign-in.' } };
        profiles.push({ name: body.name, id: 'work-id', state: 'ready' });
      }
      if (body.action === 'rename') profiles.find(p => p.id === body.id).name = body.name;
      if (body.action === 'check') {
        profiles[0].state = 'ready';
      }
      out = { profiles, added: 'work-id' };
    }
    if (op === 'start') {
      launches.push(body);
      out = [agent];
    }
    if (op === 'list' || op === 'active-loop') out = [];
    return { value: { stdout: JSON.stringify(out), exitCode: 0, stderr: '' } };
  });
  await $.command.run({ command: 'rh', args: '' });
  const pane = await $.ui.mount({
    plugin: 'rh',
    component: 'Pane',
    requestId: 'rh-agents',
    surface: 'terminal',
    viewport: { columns: 120, rows: 44 },
    props: {
      title: 'rh-mod',
      isFocused: true,
      bodyColumns: 54,
      placement: 'dock',
      scroll: { offset: 0, bodyRows: 38 },
      view: {},
    },
  });
  // /rh opens Harnesses, where accounts are listed, added and managed.
  await pane.press({ key: 'add-account' });
  expect(await pane.find({ type: 'Button', key: 'refresh-allowances' })).toBeUndefined();
  expect(await pane.find({ key: 'claude-back' })).toBeDefined();
  await pane.press({ key: 'claude-cancel' });
  expect(await pane.find({ type: 'Button', key: 'refresh-allowances' })).toBeDefined();
  await pane.press({ key: 'add-account' });
  await pane.input({ key: 'claude-name', text: 'Work Claude', kind: 'change' });
  await pane.press({ key: 'claude-existing' });
  await pane.press({ key: 'claude-connect' });
  expect(profiles).toHaveLength(0);
  expect(await pane.find({ type: 'Text', text: 'Enter the existing Claude profile folder.' })).toBeDefined();
  await pane.input({ key: 'claude-directory', text: '~/.claude-work', kind: 'change' });
  await pane.press({ key: 'claude-connect' });
  expect(await pane.find({ type: 'Text', text: 'Could not check folder sign-in.' })).toBeDefined();
  expect(profiles).toHaveLength(0);
  expect(await pane.find({ type: 'Button', label: 'Link folder' })).toBeDefined();
  await pane.press({ key: 'claude-connect' });
  expect(profiles).toHaveLength(1);
  expect(profiles[0].state).toBe('ready');
  // The typed command names the account as one word.
  await $.command.run({ command: 'rh', args: 'ask work-claude opus :: on high Review this' });
  await $.tool.call({
    tool: 'mcp__rh__create_named_agent',
    name: 'Opus reviewer',
    harness: 'Work Claude',
    model: 'opus',
    effort: 'high',
  });
  await $.command.run({ command: 'rh', args: '' });
  await pane.press({ key: 'profile-work-id' });
  await pane.input({ key: 'claude-name', text: 'Studio', kind: 'submit' });
  expect(profiles[0].name).toBe('Studio');
  await $.command.run({ command: 'rh', args: 'ask opus-reviewer Review this' });
  expect(launches).toHaveLength(2);
  for (const launch of launches) {
    expect(launch.session).toBe(session);
    expect(launch.route).toMatchObject({
      profileId: 'work-id',
      adapter: 'Claude',
      model: 'opus',
      effort: 'high',
    });
  }
  await pane.unmount();
});

test('Add account keeps incomplete sign-ins out of registered accounts and allows reusing a cancelled name', async ($, on) => {
  mock.store(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  mock.clock(on);
  on('session.id', () => ({ value: 'account-form-chat' }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const profiles = [{ id: 'present', name: 'Existing team account', state: 'ready' }];
  const ops = [];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1), input = JSON.parse(e.init.stdin || '{}');
    let value = [];
    if (op === 'catalog') value = { harnesses: [{ name: 'Claude', found: true }] };
    if (op === 'accounts') value = { profiles };
    if (op === 'claude-account') {
      ops.push(input.action);
      if (input.action === 'begin-login') {
        if (input.name === 'Taken')
          return { value: { exitCode: 1, stdout: '', stderr: 'An account already uses that name.' } };
        if (ops.length === 2)
          return { value: { exitCode: 1, stdout: '', stderr: 'Could not start Claude sign-in.' } };
        value = { profiles, attempt: 'pending' + ops.length, manual: 'example manual sign-in command' };
      } else {
        expect(input.action).toBe('add');
        expect(input.attempt).toBe('pending4');
        profiles.push({ id:'added', name:input.name, state:'ready' });
        value = { profiles, added:'added' };
      }
    }
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });
  await $.command.run({ command: 'rh', args: '' });
  const pane = await $.ui.mount({ plugin: 'rh', component: 'Pane', requestId: 'rh-agents', surface: 'terminal',
    viewport: { columns: 32, rows: 28 }, props: { title: 'rh-mod', isFocused: true, bodyColumns: 26,
      placement: 'dock', scroll: { offset: 0, bodyRows: 25 }, view: {} } });
  await pane.press({ key: 'add-account' });
  const first = JSON.stringify(await pane.drawn());
  expect(first).toContain('Sign in with Claude');
  for (const other of ['Existing team account', 'claude-directory', 'refresh-allowances'])
    expect(first).not.toContain(other);
  await pane.press({ key: 'claude-back' });
  expect(await pane.find({ type: 'Button', key: 'add-account' })).toBeDefined();
  await pane.press({ key: 'add-account' });
  await pane.input({ key: 'claude-name', text: 'Taken', kind: 'submit' });
  expect(await pane.find({ type: 'Text', text: 'An account already uses that name.' })).toBeDefined();
  expect((await pane.find({ type: 'Input', key: 'claude-name' })).props.value).toBe('Taken');
  await pane.input({ key: 'claude-name', text: 'Work', kind: 'submit' });
  expect(await pane.find({ type: 'Text', text: 'Could not start Claude sign-in.' })).toBeDefined();
  await pane.press({ key: 'claude-connect' });
  expect(await pane.find({ type: 'Button', label: 'Check sign-in ›' })).toBeDefined();
  // Each screen names its own control. Add account's is Check sign-in, and Account's is Check again.
  expect(await pane.find({ type: 'Text', text: 'Finish sign-in in your browser, then choose Check sign-in.' })).toBeDefined();
  expect(JSON.stringify(await pane.drawn())).not.toContain('Check again');
  expect(await pane.find({ type: 'Text', text: 'Add account' })).toBeDefined();
  expect(await pane.find({ type: 'Text', text: 'Step 2 of 2' })).toBeDefined();
  expect(profiles).toHaveLength(1);
  await pane.press({ key: 'claude-back' });
  expect(await pane.find({ type: 'Button', key: 'add-account' })).toBeDefined();
  await pane.press({ key: 'add-account' });
  await pane.input({ key:'claude-name',text:'Work',kind:'submit' });
  await pane.press({ key: 'claude-login-help' });
  expect(await pane.find({ type: 'Text', text: 'example manual sign-in command' })).toBeDefined();
  await pane.press({ key: 'claude-connect' });
  expect(ops).toEqual(['begin-login', 'begin-login', 'begin-login', 'begin-login', 'add']);
  expect(await pane.find({ type: 'Button', key: 'add-account' })).toBeDefined();
  expect(await pane.find({ type: 'Text', text: 'Work is connected.' })).toBeDefined();
  await pane.unmount();
});

test('Harnesses opens from chat with connected accounts, their own readings and direct account sign-in', async ($, on) => {
  mock.store(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  const clock = mock.clock(on);
  on('ui.open', () => ({ value: { isPlaced: true } }));
  on('session.id', () => ({ value: 'c7b46a74-e326-4373-bdc8-1136084ce61d' }));
  const account = 'Documentation team account with a long name';
  const profiles = [
    { id: 'docs', name: account, state: 'ready' },
    { id: 'work', name: 'Work', state: 'needs sign-in' },
    { id: 'spare', name: 'Spare', state: 'login changed' },
  ];
  const operations = [];
  const agents = [
    { run: 'newest', id: 'first', brief: '  Check the installer\nfor Linux  ', label:'Clarity', inSession:true, state: 'running' },
    { run: 'other', id: 'second', brief: '  Check the installer\nfor Linux  ', label:'Compatibility', state: 'queued' },
    { run: 'two', id: 'agent2', brief: 'Update guide', inSession:true, state: 'done' },
    { run: 'three', id: 'agent3', brief: 'Check installation', inSession:true, state: 'done' },
    { run: 'old', id: 'agent4', brief: 'Older run', inSession:false, created:Date.UTC(2026,11,3,12), state: 'done' },
  ];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    operations.push(op);
    if (op === 'claude-account') {
      const input = JSON.parse(e.init.stdin);
      expect(input.id).toBe('work');
      if (input.action === 'rename') profiles[1].name = input.name;
      if (input.action === 'check') profiles[1].state = 'ready';
      return {value:{stdout:JSON.stringify({profiles, ...(input.action === 'login' ? { manual: 'claude auth login (fixture)' } : {})}),stderr:'',exitCode:0}};
    }
    const values = {
      catalog: { harnesses: [
        { name: 'Claude', found: true }, { name: 'Codex', found: true }, { name: 'OpenCode', found: true }, { name: 'agy', found: false },
        { name: account, adapter: 'Claude', profileId: 'docs', found: true },
      ] },
      list: agents, 'active-loop': [], activity: { events: [], total: 0 },
      accounts: { profiles },
      'quota-reading': { profiles, projectUsage:[{harness:'OpenCode', tokens:3210, reportedTurns:1, partial:true}], readings: [
        { harness: 'Claude Code', allowance: 'Claude subscription', period: '5 hours', window:'session', windowMinutes:300, usedPercent: 21, remainingPercent: 79, observedAt: Date.now() },
        { harness: 'Claude Code', profileId:'docs', allowance:account, period:'Weekly', window:'weekly', windowMinutes:10080, usedPercent:48, observedAt: Date.now() },
      ] },
      permissions: { pending: [], modes: [{ harness: 'Codex', mode: 'ask' }], project: '/tmp/fixture' },
    };
    return { value: { stdout: JSON.stringify(values[op] || []), stderr: '', exitCode: 0 } };
  });

  await $.command.run({ command: 'rh', args: '' });
  expect(operations.includes('quota-reading')).toBe(false);
  const hasDescendant = (node, kind, value) => Boolean(node && typeof node === 'object' && (
    (node.type === kind && (node.props?.key === value || node.children?.includes(value))) ||
    (node.children || []).some((child) => hasDescendant(child, kind, value))
  ));
  const containing = (node, kind, value) => {
    for (const child of node?.children || []) {
      const match = containing(child, kind, value);
      if (match) return match;
    }
    if (node?.type === 'Box' && node.props?.flexDirection === 'column' && hasDescendant(node, kind, value)) return node;
  };
  for (const [surface, width] of [['terminal', 26], ['desktop', 64]] as const) {
    const pane = await $.ui.mount({ plugin: 'rh', requestId: 'rh-agents', component: 'Pane', surface,
      viewport: { columns: width + 4, rows: 48 },
      props: { title: 'rh-mod', isFocused: true, bodyColumns: width, placement: 'dock',
        scroll: { offset: 0, bodyRows: 44 }, view: {} } });
    await clock.advance(20);
    for (const text of ['Claude', '4 accounts', 'Other harnesses', '2 installed', 'Codex', 'Current account',
      'Work', 'Needs sign-in', 'Spare', 'Sign-in changed']) {
      expect(await pane.find({ type: 'Text', text })).toBeDefined();
    }
    // A long account name is cut to the pane's width. The button still names the whole account.
    expect((await pane.find({ type: 'Button', key: 'profile-docs' })).props.label).toBe(account);
    if (width >= 64) expect(await pane.find({ type: 'Text', text: account })).toBeDefined();
    const drawn = await pane.drawn();
    const section = (node, heading) => {
      if (node?.type === 'Box' && (node.children || []).some((child) => child.type === 'Box' &&
        (child.children || []).some((text) => text.type === 'Text' && text.children?.includes(heading)))) return node;
      for (const child of node?.children || []) {
        const match = section(child, heading);
        if (match) return match;
      }
    };
    const harnesses = section(drawn, 'Other harnesses');
    const accounts = section(drawn, 'Claude');
    for (const group of [harnesses, accounts]) {
      expect(group).toBeDefined();
      expect(JSON.stringify(group)).not.toContain('───');
      expect(group.children[0].children[0].props.size).toBe('heading');
    }
    for (const paint of drawnColors(drawn)) expect(themeKeys).toContain(paint);
    expect(JSON.stringify(drawn)).not.toMatch(/#[0-9a-f]{6}/i);
    const named = containing(accounts, 'Button', 'profile-docs');
    expect(JSON.stringify(named)).toContain('48%');
    expect(JSON.stringify(named)).not.toContain('21%');
    expect(JSON.stringify(accounts)).toContain('21%');
    expect(JSON.stringify(harnesses)).toContain('No allowance window');
    expect(JSON.stringify(harnesses)).not.toContain('21%');
    expect(await pane.find({ type: 'Button', key: 'profile-docs' })).toBeDefined();
    expect(await pane.find({ type: 'Button', key: 'add-account' })).toBeDefined();
    expect(await pane.find({ type: 'Button', key: 'name-current' })).toBeDefined();
    expect(await pane.find({ type: 'Text', text: 'this chat' })).toBeUndefined();
    expect(await pane.find({ key: 'recent-newest' })).toBeUndefined();
    expect(await pane.find({ key: 'project-history' })).toBeUndefined();
    if (surface === 'terminal') {
      await pane.press({ key: 'profile-spare' });
      expect(await pane.find({ type: 'Text', text: 'Sign-in changed' })).toBeDefined();
      expect(await pane.find({ key: 'claude-login-spare' })).toBeDefined();
      await pane.press({ key: 'claude-back' });
      await pane.press({ key: 'profile-work' });
      await pane.input({ key: 'claude-name', text:'Studio', kind:'submit' });
      expect(await pane.find({ type:'Text', text:'Studio' })).toBeDefined();
      expect(await pane.find({ type:'Text', text:'Needs sign-in' })).toBeDefined();
      await pane.press({ key: 'claude-login-work' });
      expect(await pane.find({ type: 'Text', text: 'Finish sign-in in your browser, then choose Check again.' })).toBeDefined();
      expect(JSON.stringify(await pane.drawn())).not.toContain('Check sign-in');
      await pane.press({ key: 'claude-login-help' });
      expect(await pane.find({ key: 'claude-copy-login' })).toBeDefined();
      expect(await pane.find({ type: 'Text', text: 'claude auth login (fixture)' })).toBeDefined();
      await pane.press({ key: 'claude-check-work' });
      expect(await pane.find({ type:'Text', text:'Sign-in verified' })).toBeDefined();
      expect(JSON.stringify(await pane.drawn())).not.toMatch(/verified at/);
      await pane.press({ key: 'claude-back' });
      expect(await pane.find({ key: 'profile-work' })).toBeDefined();
      profiles[1].state = 'ready';
      profiles.pop();
      await pane.press({ key: 'home' });
      expect(await pane.find({ type: 'Text', text: 'Spare' })).toBeUndefined();
      expect(await pane.find({ type: 'Text', text: 'Needs sign-in' })).toBeUndefined();
      profiles[1].state = 'needs sign-in';
      profiles[1].name = 'Work';
      profiles.push({ id: 'spare', name: 'Spare', state: 'login changed' });
      await pane.press({ key: 'home' });
    } else {
      profiles.length = 0;
      await pane.press({ key: 'home' });
      expect(await pane.find({ type: 'Text', text: 'Current account' })).toBeDefined();
      expect(await pane.find({ type: 'Button', key: 'profile-docs' })).toBeUndefined();
      await pane.press({ key: 'add-account' });
      expect(await pane.find({ type: 'Input', key: 'claude-name' })).toBeDefined();
      await clock.advance(100);
      expect(await pane.find({ type: 'Input', key: 'claude-name' })).toBeDefined();
    }
    await pane.unmount();
  }
});
