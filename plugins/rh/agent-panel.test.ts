import { expect, mock, test } from 'claude-code/testing';

async function startAgents($, on) {
  mock.store(on);
  mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on('session.surfaces', () => ({value:['terminal']}));
  on('session.id', () => ({ value: 'agent-panel-chat' }));
  on('session.info', () => ({ value: {} }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const agents = ['Check paths', 'Review docs'].map((summary, i) => ({
    id: 'agent-' + i, run: 'run-' + i, harness: 'Codex', model: 'gpt-6.2-astra',
    summary, brief: summary + ' in this checkout.', state: 'running', inSession: true,
  }));
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    const input = JSON.parse(e.init.stdin);
    let value;
    if (op === 'catalog') value = { harnesses: [{ name: 'Codex', found: true }] };
    else if (op === 'list' || op === 'active-loop') value = agents;
    else if (op === 'activity') value = { agent: agents.find(j => j.id === input.agentId), events: [], turns: [], total: 0 };
    else value = op === 'completion' ? null : [];
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });
  await $.tool.call({tool:'mcp__rh__open_view', view:'agents'});
  return agents;
}

test('the project activity tool sees a sibling finish while an agent panel stays open', async ($, on) => {
  const agents = await startAgents($, on);
  const readAgents = async () => JSON.parse((await $.tool.call({
    tool: 'mcp__rh__activity', show: 'agents',
  })).result).agents;
  const siblingState = async () => (await readAgents()).find(j => j.agent_id === agents[1].id)?.state;
  expect(await siblingState()).toBe('running');
  const pane = await $.ui.mount({
    plugin: 'rh', component: 'Pane', requestId: 'rh-agents', surface: 'terminal',
    viewport: { columns: 100, rows: 30 }, props: { isFocused: true, bodyColumns: 52, view: {} },
  });
  await pane.press({ key: 'agent-' + agents[0].id });
  expect(await pane.find({ type: 'Text', text: agents[0].summary })).toBeDefined();
  agents[1].state = 'done';
  expect(await siblingState()).toBe('done');
  await pane.unmount();
});
