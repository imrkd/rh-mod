import { expect, mock, test } from 'claude-code/testing';

test('Harnesses opens by default, Agents is a command away, and no command opens an assignment form', async ($, on) => {
  mock.store(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({ value: 'fixture-host' }));
  const opens = [];
  on('ui.open', (_, e) => { opens.push(e); return { value: { isPlaced: true } }; });
  let available = ['agy'];
  on('process.run', (_, e) => {
    const action = e.argv.at(-1);
    if (action === 'usage') return {value:{stdout:JSON.stringify({turns:0}),stderr:'',exitCode:0}};
    if (action === 'accounts') return {value: {stdout: JSON.stringify({ profiles: [] }), stderr:'', exitCode:0}};
    if (!['list', 'catalog'].includes(action)) throw Error('Opening Harnesses started work: ' + action);
    const value =
      action === 'list'
        ? []
        : {
            harnesses: ['Codex', 'OpenCode', 'agy', 'Claude'].map((name) => ({
              name,
              found: available.includes(name),
            })),
          };
    return { value: { stdout: JSON.stringify(value), stderr: '', exitCode: 0 } };
  });
  const command = (args) => $.command.run({ command: 'rh', args });
  await command('');
  expect(opens.at(-1).focus).toBe(true);
  const pane = await $.ui.mount({
    plugin: 'rh',
    component: 'Pane',
    surface: 'desktop',
    requestId: 'rh-agents',
    viewport: { columns: 140, rows: 44 },
    props: {
      title: 'rh-mod',
      isFocused: true,
      bodyColumns: 62,
      placement: 'dock',
      scroll: { offset: 0, bodyRows: 40 },
      view: {},
    },
  });
  const drawn = async () => JSON.stringify(await pane.drawn());
  const first = await drawn();
  expect(first).toContain('Harnesses');
  expect(first).toContain('Antigravity');
  expect(first).not.toContain('Assign work');
  expect(first).not.toContain('"label":"Loop"');
  expect((await command('agents')).text).toBeUndefined();
  expect(await drawn()).toContain('No agents yet. Ask Claude to start an agent.');
  // Claude assigns the work. The command that opened a form for it is gone.
  expect((await command('assign')).text).toBe('Unknown command "assign". /rh help lists the commands.');
  expect(await drawn()).not.toContain('Start assignment');
  expect(await drawn()).toContain('No agents yet.');
  await command('');
  expect(opens.at(-1).focus).toBe(true);
  expect(await drawn()).toContain('Antigravity');
  await pane.unmount();
});

test('a host without a pane shows the available agent and can explain a missing runtime', async ($, on) => {
  mock.store(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  let nodeMissing = false;
  const calls = [];
  on('ui.open', () => ({ value: { isPlaced: false } }));
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    calls.push(op);
    if (nodeMissing)
      return { value: { exitCode: 1, stdout: '', stderr: 'No such built-in module: node:sqlite' } };
    if (!['catalog', 'list'].includes(op)) throw Error(op);
    const value =
      op === 'list'
        ? []
        : { harnesses: [{ name: 'OpenCode', found: true }] };
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });
  const command = (args) => $.command.run({ command: 'rh', args });
  const first = (await command('')).text;
  expect(first).toBe('No active agents in this chat. Start one with /rh ask <target> <task>.');
  nodeMissing = true;
  expect((await command('')).text).toContain('Node.js 22.13');
  const count = calls.length;
  expect((await command('help')).text).toContain('/rh help');
  expect(calls.length).toBe(count);
});

test('the Agents tab and the conversation describe the same work', async ($, on) => {
  mock.store(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  let placed = false;
  on('ui.open', () => ({ value: { isPlaced: placed } }));
  const agent = {
    id: 'abbcccdd',
    run: 'recorded',
    position: 0,
    brief: 'Review the export contract.',
    label: 'Astra',
    harness: 'Astra',
    adapter: 'Codex',
    state: 'done',
    turnCount: 1,
    usage: { input: 100, cached: 20, output: 5 },
    usageTotal: { tokens:125 },
    effort: 'high',
    model: 'gpt-6.2-astra',
  };
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    if (op === 'usage') return {value:{stdout:JSON.stringify({turns:0}),stderr:'',exitCode:0}};
    if (!['catalog', 'list'].includes(op)) throw Error('A read opened an agent: ' + op);
    const data = op === 'list' ? [agent] : { harnesses: [] };
    return { value: { stdout: JSON.stringify(data), stderr: '', exitCode: 0 } };
  });
  const command = (args) => $.command.run({ command: 'rh', args });
  const chat = JSON.parse((await $.tool.call({tool:'mcp__rh__activity',show:'summary',run:'recorded'})).result).summary;
  expect(chat).toContain('125 tok');
  expect(chat).toContain('Astra 6.2 · Codex · Done');
  const view = await $.tool.call({
    tool: 'mcp__rh__open_view',

    view: 'agents',
  });
  // Without a pane, Claude gets the list as text.
  const listed = JSON.parse(view.result);
  expect(listed.opened).toBe(false);
  expect(listed.summary).toContain('Finished (1)');
  expect(listed.summary).toContain('✓ Review the export contract. · Codex · Astra 6.2');
  expect((await command('agents')).text).toBe(listed.summary);
  placed = true;
  await command('agents');
  const pane = await $.ui.mount({
    plugin: 'rh',
    component: 'Pane',
    surface: 'desktop',
    requestId: 'rh-agents',
    viewport: { columns: 140, rows: 44 },
    props: {
      title: 'rh-mod',
      isFocused: true,
      bodyColumns: 62,
      placement: 'dock',
      scroll: { offset: 0, bodyRows: 40 },
      view: {},
    },
  });
  const tree = JSON.stringify(await pane.drawn());
  expect(tree).toContain('Finished');
  expect(tree).toContain('Review the export contract.');
  await pane.unmount();
});

test('a follow-up stays on its agent', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({value:'delegating-chat'}));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const starts = [];
  const messages = [];
  const agents = [];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1),
      input = JSON.parse(e.init?.stdin || '{}');
    let output;
    if (op === 'catalog')
      output = {
        harnesses: ['Codex', 'OpenCode', 'agy'].map(name => ({ name, found: true })),
      };
    if (op === 'list') output = agents;
    if (op === 'active-loop') output = [];
    if (op === 'activity') output = { agent: agents.find((j) => j.id === input.agentId), events: [], turns: [], total: 0 };
    if (op === 'start') {
      const step = input.route;
      const row = {
        ...step,
        state: 'done',
        canFollowUp: true,
        id: 'abc' + (agents.length + 1),
        run: 'run-' + (agents.length + 1),
        brief: input.message,
        turnCount: 1,
        elapsedMs: 100,
        turns: [{ message: input.message, reply: 'Answer' }],
      };
      starts.push({ ...step, message: input.message });
      agents.push(row);
      output = [row];
    }
    if (op === 'followup') {
      messages.push({ agentId: input.agentId, message: input.message });
      const row = agents.find((j) => j.id === input.agentId);
      row.turns.push({ message: input.message, reply: 'Caller code' });
      row.turnCount++;
      output = [row];
    }
    return {
      value: {
        exitCode: 0,
        stdout: JSON.stringify(output),
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  await $.command.run({ command: 'rh', args: '' });
  const pane = await $.ui.mount({
    plugin: 'rh',
    component: 'Pane',
    requestId: 'rh-agents',
    surface: 'terminal',
    viewport: { columns: 130, rows: 43 },
    props: {
      title: 'rh-mod',
      isFocused: true,
      bodyColumns: 57,
      placement: 'inline',
      scroll: { offset: 0, bodyRows: 38 },
      view: {},
    },
  });
  await $.command.run({ command:'rh', args:'ask codex gpt-6.2-sol :: Review the API' });
  await pane.press({ key: 'agents' });
  await pane.press({ key: 'agent-abc1' });
  await pane.input({ key: 'follow-up', text: 'Show the caller' });
  expect(messages).toEqual([{ agentId: 'abc1', message: 'Show the caller' }]);
  expect(await pane.find({ key: 'back-to-agents' })).toBeDefined();
  expect(starts).toHaveLength(1);
  await pane.unmount();
});

test('Claude can message an agent without opening the pane', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({value:'delegating-chat'}));
  const calls = [];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1),
      body = JSON.parse(e.init?.stdin || '{}');
    calls.push([op, body]);
    let result;
    if (op === 'catalog')
      result = {
        harnesses: ['Codex', 'agy', 'OpenCode'].map((name) => ({ name, found: true })),
      };
    if (op === 'list') result = [];
    if (op === 'start' || op === 'message-agent')
      result = [
        {
          id: '12345678-abcd',
          harness: 'Codex',
          brief: 'Test this',
          turnCount: 1,
          state: 'done',
          elapsedMs: 12,
          turns: [{ reply: 'A result' }],
        },
      ];
    return {
      value: {
        exitCode: 0,
        stdout: JSON.stringify(result),
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  await $.tool.call({ tool: 'mcp__rh__message_agent', agent_id: '12345678', message: 'Which case?' });
  expect(calls.find(([op]) => op === 'message-agent')[1].agentId).toBe('12345678');
  const current = await $.tool.call({ tool:'mcp__rh__activity', show:'agents' });
  expect(JSON.parse(current.result)).toEqual({agents:[]});
  // Unknown views and activity selectors are rejected.
  for (const args of [
    { tool: 'mcp__rh__activity', show: 'unknown' },
    { tool: 'mcp__rh__open_view', view: 'unknown' },
  ]) expect((await $.tool.call(args)).isError).toBe(true);
  const unfiltered = await $.tool.call({ tool:'mcp__rh__activity' });
  expect(JSON.parse(unfiltered.result)).toEqual({agents:[]});
});

test('model, effort and route survive typed assignments, and Claude can open the agent', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({value:'delegating-chat'}));
  let launched,
    paneOpened = false;
  const agents = [
    {
      id: 'abcdef12',
      run: 'sample',
      position: 0,
      label: 'Astra',
      harness: 'Astra',
      adapter: 'Codex',
      model: 'gpt-6.2-astra',
      effort: 'high',
      state: 'done',
      brief: 'Review the API',
      turnCount: 2,
      elapsedMs: 32,
      turns: [
        { message: 'Review the API', reply: 'One finding' },
        { message: 'Explain', reply: 'Details' },
      ],
    },
  ];
  on('ui.open', () => {
    paneOpened = true;
    return { value: { isPlaced: true } };
  });
  on('process.run', (_, e) => {
    const op = e.argv.at(-1),
      input = JSON.parse(e.init.stdin);
    let value =
      op === 'catalog'
        ? {
            harnesses: ['Codex', 'OpenCode', 'agy'].map((name) => ({ name, found: true })),
          }
        : agents;
    if (op === 'start') launched = input;
    if (op === 'list-models') value = { models:[{model:'gemini-4-neon',name:'Gemini 4 Neon',harness:'agy',efforts:['high']}],sources:{agy:'picker'} };
    if (op === 'status') value = agents.find((j) => j.id === input.agentId);
    return { value: { stdout: JSON.stringify(value), stderr: '', exitCode: 0 } };
  });
  await $.command.run({ command: 'rh', args: 'ask astra on high Review it' });
  expect(launched.route).toMatchObject({
    adapter: 'Codex',
    model: 'gpt-6.2-astra',
    effort: 'high',
  });
  await $.command.run({ command: 'rh', args: 'ask neon on high Check the spec' });
  expect(launched.route).toMatchObject({ adapter: 'agy', model: 'gemini-4-neon', effort: 'high' });
  const discovered = await $.tool.call({tool:'mcp__rh__list_models', query:'neon'});
  expect(JSON.parse(discovered.result).models[0]).toMatchObject({harness:'agy',model:'gemini-4-neon',efforts:['high']});
  await $.tool.call({ tool: 'mcp__rh__open_view', view: 'agents' });
  expect(paneOpened).toBe(true);
  const pane = await $.ui.mount({
    plugin: 'rh',
    component: 'Pane',
    requestId: 'rh-agents',
    surface: 'terminal',
    viewport: { columns: 125, rows: 42 },
    props: {
      title: 'rh-mod',
      isFocused: false,
      bodyColumns: 54,
      placement: 'inline',
      scroll: { offset: 0, bodyRows: 38 },
      view: {},
    },
  });
  await pane.press({ key: 'agent-abcdef12' });
  expect(await pane.find({ key: 'back-to-agents' })).toBeDefined();
  await pane.unmount();
});

test('an open Agents tab discovers an agent from another session', async ($, on) => {
  mock.store(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  const clock = mock.clock(on);
  on('ui.open', () => ({ value: { isPlaced: true } }));
  on('session.id', () => ({ value: 'host-view-test' }));
  on('session.info', () => ({ value: { state: { status: 'busy' } } }));
  let contextTokens = 2300, contextPercent = 1;
  on('session.usage', () => ({ value: { cost: { usd: 0.12 }, context: { tokens: contextTokens, window: 200000, percent: contextPercent } } }));
  on('agent.list', () => ({ value: [{ id:'native-1', type:'claude-code-guide', status:'running' }] }));
  on('session.messages', () => ({ value: [{role:'assistant',text:'private prose',toolUses:[
    {tool_use_id:'previous-read',tool:'Read',input:{file_path:'/private/data/CONCEPT.md'},text:'private contents'}
  ]}] }));
  on('tool.run', { tool:'WebSearch' }, () => ({ result: { query:'local', results: [], durationSeconds:0 } }));
  let agent;
  const list = () => agent ? [agent] : [];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    const values = {
      'active-loop':[], list: list(), catalog:{ harnesses:[{ name:'Codex',found:true }] },
      usage:{runs:0,reported:0,turns:0,agents:[],ledger:{harnesses:[],total:{}}}, activity:{run:'other',events:[],total:0},
    };
    if (!(op in values)) throw Error('Unexpected agent operation: ' + op);
    return {value:{exitCode:0,stdin:'',stdout:JSON.stringify(values[op]),stderr:''}};
  });
  await $.command.run({ command:'rh', args:'agents' });
  const pane = await $.ui.mount({plugin:'rh',component:'Pane',requestId:'rh-agents',surface:'terminal',
    viewport:{columns:140,rows:50},props:{title:'rh-mod',isFocused:true,bodyColumns:58,placement:'dock',scroll:{offset:0,bodyRows:42},view:{}}});
  const drawn = async () => JSON.stringify(await pane.drawn());
  expect(await drawn()).toContain('No agents yet. Ask Claude to start an agent.');
  // Claude's own tool calls are not agents, and nothing of them is drawn here.
  expect(await drawn()).not.toContain('CONCEPT.md');
  expect(await pane.find({type:'Raster'})).toBeUndefined();
  await pane.press({key:'agents'});
  expect(await pane.find({key:'earlier-agents'})).toBeUndefined();
  agent = {id:'late-agent',inSession:false,run:'other',brief:'Check the spec',harness:'Astra',adapter:'Codex',model:'gpt-6.2-astra',
    state:'running',turnCount:1,elapsedMs:250,activity:'Reading the spec'};
  await clock.advance(2600);
  // Another chat's agent is not this chat's work. It is listed on request and offers no action.
  expect(await drawn()).toContain('No agents yet.');
  expect(await drawn()).not.toContain('Check the spec');
  await pane.press({key:'earlier-agents'});
  expect(await drawn()).toContain('Check the spec');
  expect(await drawn()).toContain('Reading the spec');
  await pane.press({key:'agent-late-agent'});
  expect(await drawn()).toContain('Assigned from another chat.');
  expect(await pane.find({key:'stop-agent'})).toBeUndefined();
  expect(await pane.find({key:'steer-agent'})).toBeUndefined();
  await pane.unmount();
});

test('pane opening follows attached drawing surfaces, requests the pane first, and keeps pending placement', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  on('session.id', () => ({ value: 'surface-chat' }));
  on('session.root', () => ({ value: '/test/project' }));
  let surfaces: string[] = ['desktop'];
  on('session.surfaces', () => ({ value: surfaces }));
  let openReply: () => { value: { isPlaced: boolean; reason?: string } } | { deny: string } = () => ({ value: { isPlaced: true } });
  const events: string[] = [];
  const opens: any[] = [];
  on('ui.open', (_, e) => {
    events.push('ui.open');
    opens.push(e);
    return openReply();
  });
  const logs: string[] = [];
  on('ui.log', (_, e) => { logs.push(e.text); return { value: undefined }; });
  const asks: string[] = [];
  let askAnswer: string | undefined = 'Allow once';
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const q = e.questions[0];
    asks.push(q.question);
    if (askAnswer === undefined) return { deny: 'dismissed' };
    return { result: { questions: e.questions, answers: { [q.question]: askAnswer } } };
  });
  const now = Date.now();
  const waitingQuestion = {
    id: 'b22f1111', brief: 'Update the changelog', harness: 'Codex', adapter: 'Codex',
    model: 'gpt-6.2-sol', state: 'running', awaitingAnswer: true, asks: 'Under 2.4 or 3.0?',
    question: { id: 'q1', questions: [{ id: 'release', header: 'Release', question: 'Under 2.4 or 3.0?', options: [{ label: '2.4', description: 'Patch' }, { label: '3.0', description: 'Major' }] }] },
    inSession: true, created: now - 60000,
  };
  const waitingPerm = {
    id: 'd44f1111', brief: 'Publish package', harness: 'Codex', adapter: 'Codex',
    model: 'gpt-6.2-sol', state: 'running', awaitingPermission: true, wants: 'npm publish',
    inSession: true, created: now - 50000,
  };
  const runningAgent = {
    id: 'c33f1111', brief: 'Run test suite', harness: 'Codex', adapter: 'Codex',
    model: 'gpt-6.2-sol', state: 'running', activity: 'Running npm test', activityAt: now - 12000, elapsedMs: 42000, inSession: true, created: now - 42000,
  };
  const agent = {
    id: 'a34f1111', brief: 'Review export API', harness: 'Codex', adapter: 'Codex',
    model: 'gpt-6.2-sol', state: 'done', inSession: true, ended: now - 120000, turns: [{ reply: 'Drafted.' }],
  };
  let summaryAgents: any[] = [waitingQuestion, runningAgent, agent];
  let summaryPermissions: any[] = [];
  const gatewayWrites: any[] = [];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    const body = JSON.parse(e.init.stdin || '{}');
    events.push('gateway:' + op);
    if (op === 'permission-answer' || op === 'answer-agent') gatewayWrites.push({ op, body });
    const values = {
      'chat-summary': { agents: summaryAgents.filter(a => a.state === 'running'), permissions: summaryPermissions },
      catalog: { harnesses: [{ name: 'Codex', found: true }] },
      accounts: { profiles: [] },
      list: summaryAgents,
      'active-loop': [],
      'agent-models': { models: [] },
      permissions: {
        pending: summaryPermissions.length ? summaryPermissions
          : [{ id: 'perm-1234abcd', requestId: 'r1', agentId: agent.id, agent: 'Codex', adapter: 'Codex', project: '/test/project', description: 'npm test' }],
        grants: [],
      },
      'permission-answer': { applied: true },
      'answer-agent': { answered: true },
      stop: { ...(summaryAgents.find(a => a.id === body.agentId) || runningAgent), state: 'stopping' },
      usage: { turns: 1, reported: 1, tokens: 100, ledger: { harnesses: [] } },
      activity: { run: agent.id, agent, events: [], turns: agent.turns, total: 0 },
      status: agent,
    };
    return { value: { exitCode: 0, stdout: JSON.stringify(values[op] ?? []), stderr: '' } };
  });
  const run = (args: string, origin?: { kind: 'bridge' | 'composer' | 'sdk' }) =>
    $.command.run({ command: 'rh', args, ...(origin ? { origin } : {}) } as any);

  // Rule 1 + 2 + 3: Desktop + bridge requests pane BEFORE fetching contents AND returns display-only text (no table);
  // /rh settings over bridge is a single line pointing to the host.
  for (const [args, snippet] of [['agents', 'Review export API'], ['settings', 'Open Settings on the host Claude Code']] as const) {
    events.length = 0;
    const result = await run(args, { kind: 'bridge' });
    expect(events[0]).toBe('ui.open');
    expect(opens.at(-1).focus).toBe(true);
    expect(result.isTextDisplayOnly).toBe(true);
    expect(result.text).toContain(snippet);
    expect(result.text).not.toContain('| ---');
  }
  // /rh agents <handle>: opens pane before loading activity/turns, and returns text for bridge.
  events.length = 0;
  const detail = await run('agents a34f', { kind: 'bridge' });
  expect(events.indexOf('ui.open')).toBeLessThan(events.indexOf('gateway:activity'));
  expect(detail.isTextDisplayOnly).toBe(true);
  expect(detail.text).toContain('Drafted.');

  // Bare /rh on Desktop + bridge: requests pane first, reads active work via chat-summary (no finished agents, no allowances),
  // and still offers the chooser and returns display-only text even though the host placed the pane.
  events.length = 0;
  asks.length = 0;
  askAnswer = '2.4';
  const desktopHome = await run('', { kind: 'bridge' });
  expect(events[0]).toBe('ui.open');
  expect(events[1]).toBe('gateway:chat-summary');
  expect(opens.at(-1).focus).toBe(true);
  expect(asks.at(-1)).toBe('Codex · Update the changelog — Under 2.4 or 3.0?');
  expect(desktopHome.isTextDisplayOnly).toBe(true);
  expect(desktopHome.text).toContain('Answered Update the changelog: 2.4');
  expect(desktopHome.text).not.toContain('Review export API'); // finished agents are not repeated in /rh
  expect(desktopHome.text).toContain('**Run test suite** · GPT-6.2-Sol · Running npm test');
  expect(desktopHome.text).toContain('ago · `/rh stop c33f`');

  // VS Code + bridge also honours the pane request and still offers the chooser and text.
  surfaces = ['vscode'];
  const vscodeBefore = opens.length;
  asks.length = 0;
  const vscodeHome = await run('', { kind: 'bridge' });
  expect(vscodeHome.isTextDisplayOnly).toBe(true);
  expect(opens.length).toBe(vscodeBefore + 1);
  expect(asks.at(-1)).toBe('Codex · Update the changelog — Under 2.4 or 3.0?');

  // Over the bridge on terminal-only host: leaves terminal untouched,
  // resurfaces waiting question via $.ui.ask, shows one-line running agents, never repeats finished agents, and /rh settings is one line.
  surfaces = ['terminal'];
  const beforeOpens = opens.length;
  asks.length = 0;
  gatewayWrites.length = 0;
  askAnswer = '3.0';
  const bridgedQuestion = await run('', { kind: 'bridge' });
  expect(opens.length).toBe(beforeOpens);
  expect(asks.at(-1)).toBe('Codex · Update the changelog — Under 2.4 or 3.0?');
  expect(gatewayWrites.at(-1)).toEqual({ op: 'answer-agent', body: { session: 'surface-chat', question: 'q1', answers: [{ id: 'release', answer: '3.0' }] } });
  expect(bridgedQuestion.text).toContain('Answered Update the changelog: 3.0');
  expect(bridgedQuestion.text).toContain('**Run test suite** · GPT-6.2-Sol · Running npm test');
  expect(bridgedQuestion.text).not.toContain('Review export API');

  // Waiting permission resurfaced via $.ui.ask; dismissed leaves pending with /rh permissions <id> allow-once|deny fallback.
  summaryAgents = [waitingPerm, runningAgent];
  summaryPermissions = [{ id: 'perm-1234abcd', requestId: 'r-perm', agentId: waitingPerm.id, agent: 'Codex', adapter: 'Codex', project: '/test/project', description: 'npm publish' }];
  asks.length = 0;
  askAnswer = undefined;
  const dismissedPerm = await run('', { kind: 'bridge' });
  expect(asks.at(-1)).toBe('Codex wants to run `npm publish` in `/test/project`');
  expect(dismissedPerm.text).toContain('/rh permissions perm-123 allow-once');
  expect(dismissedPerm.text).toContain('/rh permissions perm-123 deny');

  // Newer free-text or multipart question is skipped for the chooser so the waiting permission is still offered,
  // while the unchoosable question stays listed in the text reply with how to answer it.
  const freeTextQuestion = {
    id: 'f11f1111', brief: 'Configure server', harness: 'Codex', adapter: 'Codex',
    model: 'gpt-6.2-sol', state: 'running', awaitingAnswer: true, asks: 'Which port?',
    question: { id: 'q-free', questions: [{ id: 'port', question: 'Which port?' }] },
    inSession: true, created: now - 10000,
  };
  summaryAgents = [freeTextQuestion, waitingPerm];
  asks.length = 0;
  gatewayWrites.length = 0;
  askAnswer = 'Allow once';
  const skippedFreeText = await run('', { kind: 'bridge' });
  expect(asks.at(-1)).toBe('Codex wants to run `npm publish` in `/test/project`');
  expect(gatewayWrites.at(-1)).toEqual({ op: 'permission-answer', body: { session: 'surface-chat', id: 'perm-1234abcd', requestId: 'r-perm', decision: 'allow' } });
  expect(skippedFreeText.text).toContain('Allow once · Publish package');
  expect(skippedFreeText.text).toContain('Which port?');
  expect(skippedFreeText.text).toContain('Reply in chat to answer.');

  // Direct text fallback: /rh permissions <request-id> allow-once|deny applies without buttons.
  gatewayWrites.length = 0;
  const directAllow = await run('permissions perm-1234 allow-once', { kind: 'bridge' });
  expect(directAllow.isTextDisplayOnly).toBe(true);
  expect(directAllow.text).toContain('Allow once');
  expect(gatewayWrites.at(-1)).toEqual({ op: 'permission-answer', body: { session: 'surface-chat', id: 'perm-1234abcd', requestId: 'r-perm', decision: 'allow' } });

  // /rh settings over bridge is a single line pointing to the host.
  const bridgedSettings = await run('settings', { kind: 'bridge' });
  expect(bridgedSettings.text.split('\n').length).toBe(1);
  expect(bridgedSettings.text).toContain('host Claude Code');

  // Remote /rh prints a short stop handle from active agents; /rh stop accepts it even when a finished agent shares the prefix.
  const runningSamePrefix = { ...runningAgent, id: 'a34f2222', brief: 'Current task', turnId: 7 };
  summaryAgents = [agent, runningSamePrefix];
  summaryPermissions = [];
  const prefixSummary = await run('', { kind: 'bridge' });
  expect(prefixSummary.text).toContain('`/rh stop a34f`');
  const stopReply = await run('stop a34f', { kind: 'bridge' });
  expect(stopReply.text).toContain('Stopping Current task');

  // Idle: exact one-line message when no active agents exist (even if finished agents exist).
  summaryAgents = [agent];
  summaryPermissions = [];
  const idle = await run('', { kind: 'bridge' });
  expect(idle.text).toBe('No active agents in this chat. Start one with `/rh ask <target> <task>`.');

  // Rule 3: Local composer on terminal opens pane before fetch and returns {} when placed;
  // unattributed (sdk) opens pane AND returns text.
  await new Promise(resolve => setTimeout(resolve, 20));
  surfaces = ['terminal'];
  events.length = 0;
  expect((await run('', { kind: 'composer' })).text).toBeUndefined();
  expect(events[0]).toBe('ui.open');
  await new Promise(resolve => setTimeout(resolve, 20));
  events.length = 0;
  const sdkResult = await run('', { kind: 'sdk' });
  expect(events[0]).toBe('ui.open');
  expect(sdkResult.isTextDisplayOnly).toBe(true);
  expect(sdkResult.text).toBe('No active agents in this chat. Start one with /rh ask <target> <task>.');

  // Rule 1 + 4: open_view requests the pane before fetching, keeps pending placement and preserves reason on failure,
  // and late attach (drawPane) resumes loading the pending screen.
  surfaces = [];
  openReply = () => ({ value: { isPlaced: false, reason: 'no-surface: waiting for attach' } });
  events.length = 0;
  logs.length = 0;
  const unplaced = JSON.parse((await $.tool.call({ tool: 'mcp__rh__open_view', view: 'settings' })).result);
  expect(events.includes('ui.open')).toBe(true);
  expect(events.includes('gateway:permissions')).toBe(false);
  expect(unplaced).toMatchObject({ map: 'Settings', opened: false, reason: 'no-surface: waiting for attach' });
  expect(logs.some(line => line.includes('no-surface: waiting for attach'))).toBe(true);

  // Late attach draws the pending Settings screen and kicks off its data load.
  events.length = 0;
  const pane = await $.ui.mount({
    plugin: 'rh', component: 'Pane', surface: 'desktop', requestId: 'rh-agents',
    viewport: { columns: 140, rows: 44 },
    props: { title: 'rh-mod', isFocused: true, bodyColumns: 62, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  });
  for (let i = 0; i < 20 && !events.includes('gateway:permissions'); i++) await Promise.resolve();
  expect(events.includes('gateway:permissions')).toBe(true);
  await pane.unmount();

  // Denied ui.open preserves the refusal reason.
  openReply = () => ({ deny: 'pane held by another plugin' });
  logs.length = 0;
  const rejected = JSON.parse((await $.tool.call({ tool: 'mcp__rh__open_view', view: 'settings' })).result);
  expect(rejected.opened).toBe(false);
  expect(rejected.reason).toContain('pane held by another plugin');
  expect(logs.some(line => line.includes('pane held by another plugin'))).toBe(true);
});

test('desktop-hosted session with an empty roster requests the pane, stays silent, and loads when desktop renders', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.id', () => ({ value: 'desktop-empty-roster' }));
  on('session.root', () => ({ value: '/test/project' }));
  on('session.surfaces', () => ({ value: [] }));
  const events: string[] = [];
  const opens: any[] = [];
  const logs: Array<{ text: string; to?: string }> = [];
  on('ui.open', (_, e) => {
    events.push('ui.open');
    opens.push(e);
    return { value: { isPlaced: false, reason: 'no-surface: no surface is attached ($.session.surfaces() is empty)' } };
  });
  on('ui.log', (_, e) => { logs.push({ text: e.text, to: e.to }); return { value: undefined }; });
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    events.push('gateway:' + op);
    const values = {
      'chat-summary': { agents: [], permissions: [] },
      catalog: { harnesses: [{ name: 'Codex', found: true }] },
      accounts: { profiles: [] },
      list: [],
      'active-loop': [],
      permissions: { pending: [], grants: [] },
      usage: { turns: 0, reported: 0, tokens: 0, ledger: { harnesses: [] } },
    };
    return { value: { exitCode: 0, stdout: JSON.stringify(values[op] ?? []), stderr: '' } };
  });
  const run = (args: string, origin: { kind: 'composer' | 'sdk' | 'bridge' }) =>
    $.command.run({ command: 'rh', args, origin } as any);

  // Desktop-hosted local composer: requests pane on empty roster, returns {} without text fallback.
  const home = await run('', { kind: 'composer' });
  expect(opens.length).toBe(1);
  expect(home.text).toBeUndefined();
  expect(events).toEqual(['ui.open']);

  // Desktop surface then attaches and renders the pending pane; panePlaced kicks off Home loading and clears the fallback timer.
  const pane = await $.ui.mount({
    plugin: 'rh', component: 'Pane', surface: 'desktop', requestId: 'rh-agents',
    viewport: { columns: 140, rows: 44 },
    props: { title: 'rh-mod', isFocused: true, bodyColumns: 62, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  });
  for (let i = 0; i < 20 && !events.includes('gateway:catalog'); i++) await Promise.resolve();
  expect(events.includes('gateway:catalog')).toBe(true);
  expect(JSON.stringify(await pane.drawn())).toContain('Codex');
  await pane.unmount();
  await clock.advance(5000);
  expect(logs.filter(l => l.text.includes('No active agents'))).toEqual([]);

  // When no surface ever attaches after a local composer no-surface open, the clock fallback delivers the text reply.
  logs.length = 0;
  const unattached = await run('', { kind: 'composer' });
  expect(unattached.text).toBeUndefined();
  expect(logs.filter(l => l.text.includes('No active agents'))).toEqual([]);
  await clock.advance(3000);
  for (let i = 0; i < 20 && !logs.some(l => l.text.includes('No active agents')); i++) await Promise.resolve();
  expect(logs.some(l => l.to === 'transcript' && l.text === 'No active agents in this chat. Start one with /rh ask <target> <task>.')).toBe(true);

  // Headless SDK (-p) and bridged commands on an empty roster still return text (and bridge still requests the pane).
  const beforeOpens = opens.length;
  const sdkReply = await run('', { kind: 'sdk' });
  expect(sdkReply.text).toBe('No active agents in this chat. Start one with /rh ask <target> <task>.');
  const bridgeReply = await run('', { kind: 'bridge' });
  expect(opens.length).toBe(beforeOpens + 2);
  expect(bridgeReply.isTextDisplayOnly).toBe(true);
  expect(bridgeReply.text).toBe('No active agents in this chat. Start one with `/rh ask <target> <task>`.');
});

test('after session.end with reason clear and classic.SessionStart, allowance measuring and agent-type refresh resume for the new session', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  let sessionId = 'session-one';
  const allowanceCalls: Array<{ action: string; session: string }> = [];
  let modelCalls = 0;
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  on('session.end', (_, e) => ({ sessionId: e.sessionId }));
  on('session.measure', (_, e) => ({ changed: e.changed }));
  on('classic.SessionStart', () => ({}));
  on('command.register', (_, e) => ({ value: { command: e.name } }));
  on('tool.register', (_, e) => ({ value: { tool: 'mcp__rh__' + e.name } }));
  on('agent.register', (_, e) => ({ value: { agent: 'rh:' + e.name } }));
  on('agent.list', () => ({ value: [] }));
  const resetsAt = new Date(Date.now() + 3600000).toISOString();
  const wait = async (ready: () => boolean) => {
    for (let i = 0; i < 50 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  };
  on('session.id', () => ({ value: sessionId }));
  on('session.root', () => ({ value: '/test/project' }));
  on('session.identity', () => ({ value: { kind: 'claude.ai', accountId: 'acct-1', organizationId: 'org-1', isVerified: true } }));
  on('session.usage', () => ({ value: { startedAt: Date.now(), context: { window: 200000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 15, resetsAt }] } }));
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    const body = JSON.parse(e.init?.stdin || '{}');
    if (op === 'claude-session-allowance') {
      allowanceCalls.push({ action: body.action, session: body.session });
      return { value: { exitCode: 0, stdout: JSON.stringify({ accepted: true, readings: [], samples: [] }), stderr: '' } };
    }
    if (op === 'agent-models') {
      modelCalls++;
      return { value: { exitCode: 0, stdout: JSON.stringify({ models: [{ harness: 'Codex', model: 'gpt-6.2-sol' }], sources: { Codex: 'picker' } }), stderr: '' } };
    }
    return { value: { exitCode: 0, stdout: JSON.stringify([]), stderr: '' } };
  });

  await $.session.start({ cwd: '/test/project', surface: 'terminal', isInteractive: true });
  await wait(() => allowanceCalls.some(c => c.action === 'bind' && c.session === 'session-one'));
  expect(allowanceCalls).toEqual([{ action: 'bind', session: 'session-one' }]);
  expect(modelCalls).toBeGreaterThan(0);

  // `claude --resume` raises a resume start for the session already set up: no second bind.
  await $.classic.SessionStart({ source: 'resume', session_id: 'session-one' });
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(allowanceCalls).toEqual([{ action: 'bind', session: 'session-one' }]);

  await $.session.end({ reason: 'clear', sessionId: 'session-one', resume: { id: 'session-one' } });
  expect(allowanceCalls).toEqual([
    { action: 'bind', session: 'session-one' },
    { action: 'end', session: 'session-one' },
  ]);

  sessionId = 'session-two';
  await $.classic.SessionStart({ source: 'clear', session_id: 'session-two' });
  await wait(() => allowanceCalls.some(c => c.action === 'bind' && c.session === 'session-two'));
  expect(allowanceCalls).toEqual([
    { action: 'bind', session: 'session-one' },
    { action: 'end', session: 'session-one' },
    { action: 'bind', session: 'session-two' },
  ]);

  await $.session.measure({
    context: { window: 200000 },
    changed: ['rateLimits'],
    rateLimits: [{ kind: 'five_hour', percentUsed: 40, resetsAt }],
  });
  await wait(() => allowanceCalls.some(c => c.action === 'measure' && c.session === 'session-two'));
  expect(allowanceCalls).toEqual([
    { action: 'bind', session: 'session-one' },
    { action: 'end', session: 'session-one' },
    { action: 'bind', session: 'session-two' },
    { action: 'measure', session: 'session-two' },
  ]);

  const modelsBeforeTimer = modelCalls;
  await clock.advance(15 * 60000);
  await wait(() => modelCalls > modelsBeforeTimer);
  expect(modelCalls).toBeGreaterThan(modelsBeforeTimer);
});

test('startup with missing or old Node shows the nodeHelp toast once per session', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  let sessionId = 'node-help-session-1';
  const toasts: Array<{ text: string; timeoutMs?: number }> = [];
  const resetsAt = new Date(Date.now() + 3600000).toISOString();
  const wait = async (ready: () => boolean) => {
    for (let i = 0; i < 50 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  };
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  on('session.end', (_, e) => ({ sessionId: e.sessionId }));
  on('classic.SessionStart', () => ({}));
  on('command.register', (_, e) => ({ value: { command: e.name } }));
  on('tool.register', (_, e) => ({ value: { tool: 'mcp__rh__' + e.name } }));
  on('agent.register', (_, e) => ({ value: { agent: 'rh:' + e.name } }));
  on('agent.list', () => ({ value: [] }));
  on('ui.log', () => ({ value: undefined }));
  on('session.id', () => ({ value: sessionId }));
  on('session.root', () => ({ value: '/test/project' }));
  on('session.identity', () => ({ value: { kind: 'claude.ai', accountId: 'acct-1', organizationId: 'org-1', isVerified: true } }));
  on('session.usage', () => ({ value: { startedAt: Date.now(), context: { window: 200000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 15, resetsAt }] } }));
  on('ui.toast', (_, e) => {
    toasts.push({ text: e.text, timeoutMs: e.timeoutMs });
    return { value: undefined };
  });
  on('process.run', () => ({
    value: { exitCode: 1, stdout: '', stderr: 'No such built-in module: node:sqlite' },
  }));

  await $.session.start({ cwd: '/test/project', surface: 'terminal', isInteractive: true });
  await wait(() => toasts.length >= 1);
  expect(toasts.length).toBe(1);
  expect(toasts[0].text).toContain('Node.js 22.13');
  expect(toasts[0].timeoutMs).toBeGreaterThanOrEqual(8000);

  await $.session.end({ reason: 'clear', sessionId, resume: { id: sessionId } });
  sessionId = 'node-help-session-2';
  await $.classic.SessionStart({ source: 'clear', session_id: sessionId });
  await wait(() => toasts.length >= 2);
  expect(toasts.length).toBe(2);
  expect(toasts[1].text).toContain('Node.js 22.13');
});
