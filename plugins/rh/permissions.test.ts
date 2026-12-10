import { expect, test } from 'claude-code/testing';

test('the permissions command routes a choice to its waiting agent', async ($, on) => {
  let session = 'owner';
  on('session.id', () => ({ value: session }));
  on('session.root', () => ({ value: '/test/project' }));
  on("session.surfaces", () => ({value:["terminal"]}));
  const request = (id, agent, adapter, description) => ({
    id, requestId:'assignment-' + id, agentId:'agent-' + id, project:'/test/project',
    agent, adapter, label:'Default profile', description,
  });
  const pending = [
    request('initial','Neon','agy','Read guide.md'),
    request('first','Astra','Codex','Edit east.md'),
    request('second','Astra','Codex','Edit west.md'),
    request('third','Astra','Codex','Edit west.md'),
  ];
  const grants = [{id:'grant', adapter:'Codex', label:'Default profile', project:'/test/project'}];
  const writes = [];
  on('process.run', (_, e) => {
    const action = e.argv.at(-1);
    const body = JSON.parse(e.init.stdin);
    if (action === 'permission-answer') {
      writes.push(body);
      const index = pending.findIndex(request => request.id === body.id);
      if (index >= 0) pending.splice(index,1);
    }
    if (body.revoke) {
      writes.push(body);
      grants.splice(grants.findIndex(grant => grant.id === body.revoke), 1);
    }
    const value = action === 'permissions' ? { pending, grants } : { applied:true };
    return { value:{ exitCode:0, stdout:JSON.stringify(value), stderr:'' } };
  });
  const dialogs = [];
  const answers = [];
  let switchChat = false;
  on('tool.call', { tool:'AskUserQuestion' }, (_, e) => {
    const q = e.questions[0];
    const labels = q.options.map(option => option.label);
    dialogs.push({ title:q.question, labels });
    expect(labels.length).toBeLessThanOrEqual(4);
    const match = answers.shift();
    const answer = labels.find(option => option.includes(match)) ?? match;
    if (switchChat) session = 'another-chat';
    return { result:{ questions:e.questions, answers:{ [q.question]:answer } } };
  });
  const command = (args = 'permissions') => $.command.run({command:'rh', args});
  answers.push('More permissions','agent-th','Allow once');
  await command();
  expect(dialogs[0].labels.join('\n')).toContain('Neon');
  expect(dialogs[2].title).toContain('Edit west.md');
  expect(writes).toEqual([{session:'owner', requestId:'assignment-third', id:'third', decision:'allow'}]);

  dialogs.length = 0;
  answers.push('agent-se','Deny');
  await command('permissions codex');
  expect(dialogs[0].labels.join('\n')).not.toContain('Neon');
  expect(dialogs[0].labels.join('\n')).toContain('Edit east.md');
  expect(dialogs[1].title).toContain('Edit west.md');
  expect(writes.at(-1)).toEqual({session:'owner', requestId:'assignment-second', id:'second', decision:'deny'});

  dialogs.length = 0;
  answers.push('Deny');
  await command('permissions Antigravity');
  expect(dialogs.length).toBe(1);
  expect(dialogs[0].title).toContain('Neon · Antigravity');
  expect(writes.at(-1).id).toBe('initial');

  switchChat = true;
  dialogs.length = 0;
  answers.push('Edit east.md');
  await command();
  expect(dialogs.length).toBe(1);
  expect(writes.length).toBe(3);

  switchChat = false;
  session = 'owner';
  answers.push('Approval 1','Revoke standing approval');
  await command('permissions Codex');
  expect(writes.at(-1)).toEqual({session:'owner', revoke:'grant'});
  expect(grants).toEqual([]);
});

test('Claude can reopen a specific permission in chat and receives the human decision', async ($, on) => {
  let session = 'owner', choice = 'yes', applied = true;
  const pending = ['east','west'].map((dir, i) => ({
    id:'p-' + dir, requestId:'assignment-' + dir, agentId:'1234567' + i + '-agent',
    agent:'Codex', adapter:'Codex', label:'Default', project:'/project', description:'Read ' + dir + '/guide.md',
  }));
  const writes = [], questions = [];
  on('session.id', () => ({value:session}));
  on('session.root', () => ({value:'/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('process.run', (_, e) => {
    const op = e.argv.at(-1), body = JSON.parse(e.init.stdin);
    if (op === 'permission-answer') writes.push(body);
    const value = op === 'permissions' ? {pending:body.session === 'owner' ? pending : [], grants:[]} : {applied};
    return {value:{exitCode:0, stdout:JSON.stringify(value), stderr:''}};
  });
  on('tool.call', {tool:'AskUserQuestion'}, (_, e) => {
    const q = e.questions[0];
    questions.push(q.question);
    return {result:{questions:e.questions, answers:{[q.question]:choice}}};
  });
  const review = async (agent_id?) => JSON.parse((await $.tool.call({tool:'mcp__rh__review_agent_permission', ...(agent_id ? {agent_id} : {})})).result);
  expect((await review()).status).toBe('unanswered');
  expect(questions.at(-1)).toContain('Which agent permission');
  expect((await review('12345671')).status).toBe('unanswered');
  expect(questions.at(-1)).toContain('west/guide.md');
  expect(writes).toEqual([]);
  choice = 'Allow once';
  expect(await review('12345671')).toEqual({agent_id:pending[1].agentId,status:'applied',choice:'Allow once'});
  expect(writes).toEqual([{session:'owner', id:'p-west', requestId:'assignment-west', decision:'allow'}]);
  applied = false;
  choice = 'Deny';
  expect((await review('12345670')).status).toBe('closed');
  expect(writes.at(-1).decision).toBe('deny');
  session = 'elsewhere';
  expect((await review('12345671')).status).toBe('no_pending_request');
  expect(writes.length).toBe(2);
});

test('a permission description over 6,000 characters hides part of the action and offers only Deny and Allow once', async ($, on) => {
  const pending = [{
    id: 'p-long', requestId: 'assignment-long', agentId: '99999999-agent',
    agent: 'Codex', adapter: 'Codex', label: 'Default', project: '/project',
    description: 'sh -c "' + 'a'.repeat(6500) + '"',
  }];
  const writes: any[] = [], dialogs: any[] = [];
  on('session.id', () => ({ value: 'owner' }));
  on('session.root', () => ({ value: '/project' }));
  on('session.surfaces', () => ({ value: ['terminal'] }));
  on('process.run', (_, e) => {
    const op = e.argv.at(-1), body = JSON.parse(e.init.stdin);
    if (op === 'permission-answer') writes.push(body);
    const value = op === 'permissions' ? { pending, grants: [] } : { applied: true };
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const q = e.questions[0];
    dialogs.push({ title: q.question, options: q.options.map((o) => o.label) });
    return { result: { questions: e.questions, answers: { [q.question]: 'Allow once' } } };
  });
  const res = JSON.parse((await $.tool.call({ tool: 'mcp__rh__review_agent_permission', agent_id: '99999999' })).result);
  expect(res).toEqual({ agent_id: '99999999-agent', status: 'applied', choice: 'Allow once' });
  expect(dialogs[0].options).toEqual(['Deny', 'Allow once']);
  expect(dialogs[0].title).toContain('Part of this action is hidden');
  expect(writes).toEqual([{ session: 'owner', id: 'p-long', requestId: 'assignment-long', decision: 'allow' }]);
});

test('native harness choices pass through with paging under the 4-option limit and truncated short-rule handling', async ($, on) => {
  const pending: any[] = [
    {
      id: 'p-codex', requestId: 'req-codex', agentId: 'codex111-agent',
      agent: 'Codex', adapter: 'Codex', label: 'Default Codex profile', project: '/project',
      description: 'npm test -- --watch=false',
      choices: [
        { id: 'native:0', label: 'Codex: always allow commands starting with `npm test`', shortRule: true },
        { id: 'native:1', label: 'Allow for this Codex session', replacesAssignment: true },
      ],
    },
    {
      id: 'p-opencode', requestId: 'req-oc', agentId: 'oc111111-agent',
      agent: 'OpenCode', adapter: 'OpenCode', label: 'Default OpenCode profile', project: '/project',
      description: 'Read · .env',
      choices: [
        { id: 'native:0', label: 'OpenCode: always allow this' },
      ],
    },
    {
      id: 'p-claude', requestId: 'req-claude', agentId: 'cl111111-agent',
      agent: 'Work Claude', adapter: 'Claude', label: 'Work Claude', project: '/project',
      description: 'Write · /project/notes.md',
      choices: [
        { id: 'native:0', label: 'Claude: allow edits for this Claude session' },
      ],
    },
    {
      id: 'p-long-rule', requestId: 'req-long-rule', agentId: 'long1111-agent',
      agent: 'Codex', adapter: 'Codex', label: 'Default Codex profile', project: '/project',
      description: 'node scripts/test-in-container.mjs ' + 'x'.repeat(6500),
      choices: [
        { id: 'native:0', label: 'Codex: always allow commands starting with `node scripts/test-in-container.mjs`', shortRule: true },
        { id: 'native:1', label: 'Allow for this Codex session', replacesAssignment: true },
      ],
    },
  ];
  const writes: any[] = [], dialogs: any[] = [];
  const answers: string[] = [];
  on('session.id', () => ({ value: 'owner' }));
  on('session.root', () => ({ value: '/project' }));
  on('session.surfaces', () => ({ value: ['terminal'] }));
  on('process.run', (_, e) => {
    const op = e.argv.at(-1), body = JSON.parse(e.init.stdin);
    if (op === 'permission-answer') writes.push(body);
    const value = op === 'permissions' ? { pending, grants: [] } : { applied: true };
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const q = e.questions[0];
    const options = q.options.map((o: any) => o.label);
    expect(options.length).toBeLessThanOrEqual(4);
    dialogs.push({ title: q.question, options });
    return { result: { questions: e.questions, answers: { [q.question]: answers.shift() } } };
  });
  const review = async (agent_id: string) =>
    JSON.parse((await $.tool.call({ tool: 'mcp__rh__review_agent_permission', agent_id })).result);

  // Codex: page 1 has Allow once + execpolicy amendment + More choices + Deny; page 2 has Codex session + project (no assignment).
  answers.push('More choices', 'Allow for this Codex session');
  expect(await review('codex111')).toEqual({
    agent_id: 'codex111-agent', status: 'applied', choice: 'Allow for this Codex session',
  });
  expect(dialogs[0].options).toEqual([
    'Allow once',
    'Codex: always allow commands starting with `npm test`',
    'More choices',
    'Deny',
  ]);
  expect(dialogs[1].options).toEqual([
    'Allow for this Codex session',
    'Always allow for this project',
    'Back',
  ]);
  expect(writes.at(-1)).toEqual({ session: 'owner', id: 'p-codex', requestId: 'req-codex', decision: 'native:1' });

  // OpenCode: keeps Allow for this assignment alongside OpenCode's native allow_always.
  dialogs.length = 0;
  answers.push('More choices', 'Back', 'OpenCode: always allow this');
  expect(await review('oc111111')).toEqual({
    agent_id: 'oc111111-agent', status: 'applied', choice: 'OpenCode: always allow this',
  });
  expect(dialogs[0].options).toEqual(['Allow once', 'OpenCode: always allow this', 'More choices', 'Deny']);
  expect(dialogs[1].options).toEqual(['Allow for this assignment', 'Always allow for this project', 'Back']);
  expect(writes.at(-1)).toEqual({ session: 'owner', id: 'p-opencode', requestId: 'req-oc', decision: 'native:0' });

  // Saved Claude: shows native suggestion on page 1, keeps Allow for this assignment on page 2.
  dialogs.length = 0;
  answers.push('Claude: allow edits for this Claude session');
  expect(await review('cl111111')).toEqual({
    agent_id: 'cl111111-agent', status: 'applied', choice: 'Claude: allow edits for this Claude session',
  });
  expect(dialogs[0].options).toEqual(['Allow once', 'Claude: allow edits for this Claude session', 'More choices', 'Deny']);
  expect(writes.at(-1)).toEqual({ session: 'owner', id: 'p-claude', requestId: 'req-claude', decision: 'native:0' });

  // Truncated (> 6,000 chars): keeps Deny, Allow once, and short-rule native amendment; withholds session/project grants.
  dialogs.length = 0;
  answers.push('Codex: always allow commands starting with `node scripts/test-in-container.mjs`');
  expect(await review('long1111')).toEqual({
    agent_id: 'long1111-agent',
    status: 'applied',
    choice: 'Codex: always allow commands starting with `node scripts/test-in-container.mjs`',
  });
  expect(dialogs[0].options).toEqual([
    'Deny',
    'Allow once',
    'Codex: always allow commands starting with `node scripts/test-in-container.mjs`',
  ]);
  expect(dialogs[0].title).toContain('Part of this action is hidden');
  expect(writes.at(-1)).toEqual({ session: 'owner', id: 'p-long-rule', requestId: 'req-long-rule', decision: 'native:0' });
});
