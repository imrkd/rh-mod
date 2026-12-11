import { expect, mock, test } from 'claude-code/testing';
import { renderText } from './test-render-text.js';
import { S } from './hooks/state.js';
import { trackAgentScroll } from './hooks/register.js';
import { earlierAgentActivity, updateAgentView } from './hooks/pane-data.js';

const headings = [
  { turnId: 1, turn: 1, kind: 'assignment', body: 'Inspect the first caller.' },
  { turnId: 2, turn: 2, kind: 'follow-up', body: 'Inspect the other caller.' },
];
const event = (turnId, id, kind, body) => ({ id, turnId, turn: turnId, kind, body, at: turnId * 1000 });

async function openLog($, on, initial, parts = {}) {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({ value: '/test/project' }));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({ value: 'log-chat' }));
  on('session.info', () => ({ value: {} }));
  on('ui.open', () => ({ value: { isPlaced: true } }));
  const agent = { id: 'feed', run: 'run', summary: 'Inspect callers', harness: 'Codex', adapter: 'Codex',
    model: 'gpt-6.2-sol', state: 'running', inSession: true, turnCount: 2 };
  const events = [...initial], calls = [] as any[];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1), body = JSON.parse(e.init.stdin || '{}');
    calls.push({ op, body });
    const end = Math.max(0, events.length - (body.offset || 0));
    const page = events.slice(Math.max(0, end - 16), end);
    const value = op === 'catalog' ? { harnesses: [{ name: 'Codex', found: true }] }
      : op === 'list' || op === 'active-loop' ? [agent]
      : op === 'activity' ? { agent: agent, total: events.length, events: page,
          turns: headings.filter(turn => page.some(item => item.turnId === turn.turnId)),
          ...(end > 16 ? { next_offset: (body.offset || 0) + page.length } : {}), summary: { steps: 0, actions: {} } }
      : op === 'activity-message' ? parts[body.offset]
      : op === 'completion' ? null : [];
    return { value: { exitCode: 0, stdout: JSON.stringify(value), stderr: '' } };
  });
  await $.tool.call({ tool: 'mcp__rh__open_view', view: 'agents' });
  const pane = await $.ui.mount({ plugin: 'rh', component: 'Pane', requestId: 'rh-agents', surface: 'terminal',
    viewport: { columns: 120, rows: 48 }, props: { isFocused: true, bodyColumns: 58, placement: 'dock',
      scroll: { offset: 0, bodyRows: 38 }, view: {} } });
  await pane.press({ key: 'agent-feed' });
  const text = async () => renderText(await pane.drawn(), 58).map(line => line.replace(/^ /, '')).join('\n');
  return { pane, text, events, calls, clock, agent };
}

test('the Agent log opens with both turn messages and their steps in order', async ($, on) => {
  const { pane, text } = await openLog($, on, [
    event(1, 'a1', 'assignment', headings[0].body), event(1, 's1', 'tool-call', 'Reading first.ts'),
    event(1, 'r1', 'reply', 'First answer.'), event(2, 'a2', 'follow-up', headings[1].body),
    event(2, 's2', 'tool-call', 'Reading second.ts'), event(2, 'r2', 'reply', 'Second answer.'),
  ]);
  const screen = await text();
  const positions = ['Assignment', 'Inspect the first caller.', 'Reading first.ts', 'First answer.',
    'Follow-up', 'Inspect the other caller.', 'Reading second.ts', 'Second answer.'].map(value => screen.indexOf(value));
  expect(positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1]))).toBe(true);
  await pane.unmount();
});

test('the latest page offers earlier pages and retains a complete long message', async ($, on) => {
  const long = Array.from({ length: 43 }, (_, index) => 'Observation line ' + (index + 1) + ' with complete details.').join('\n');
  const initial = [event(1, 'a1', 'assignment', headings[0].body),
    ...Array.from({ length: 25 }, (_, index) => event(1, 's' + index, 'tool-call', 'Reading file-' + index)),
    event(2, 'a2', 'follow-up', headings[1].body), event(2, 'long', 'commentary', long)];
  const { pane, text, calls } = await openLog($, on, initial);
  let screen = await text();
  expect(screen).toContain('Show earlier ›');
  expect(screen).toContain('Reading file-24');
  expect(screen).not.toContain('Reading file-0');
  expect(screen).toContain('Inspect the other caller.');
  expect(screen).toContain('Observation line 40 with complete details.');
  expect(screen).not.toContain('Observation line 41 with complete details.');
  expect(screen).toContain('Show all ›');
  await pane.press({ key: 'message-long' });
  expect(await text()).toContain('Observation line 43 with complete details.');
  await pane.press({ key: 'earlier-activity' });
  screen = await text();
  expect(screen).toContain('Reading file-0');
  expect(screen).toContain('Inspect the first caller.');
  expect(screen).toContain('Reading file-24');
  expect(calls.filter(call => call.op === 'activity').some(call => call.body.offset === 16)).toBe(true);
  await pane.unmount();
});

test('Show all fetches the rest of an exceptionally large message', async ($, on) => {
  const message = { turnId: 2, kind: 'reply', eventKey: 'reply' };
  const initial = [{ ...event(2, 'huge', 'reply', 'The beginning. '), more: 10, message }];
  const { pane, text, calls } = await openLog($, on, initial, {
    10: { body: 'The middle. ', next_offset: 20 }, 20: { body: 'The end.' },
  });
  expect(await text()).toContain('Show all ›');
  await pane.press({ key: 'message-huge' });
  expect((await text()).replace(/\s+/g, ' ')).toContain('The beginning. The middle. The end.');
  expect(calls.filter(call => call.op === 'activity-message').map(call => call.body.offset)).toEqual([10, 20]);
  await pane.press({ key: 'message-huge' });
  expect(await text()).not.toContain('The end.');
  await pane.press({ key: 'message-huge' });
  expect(calls.filter(call => call.op === 'activity-message')).toHaveLength(2);
  await pane.unmount();
});

test('new activity follows at the end and does not move the view after a person scrolls away', async () => {
  const events = [event(2, 'a2', 'follow-up', headings[1].body)];
  const agent = { id: 'feed', run: 'run', state: 'running' };
  const host = { session: { id: async () => 'log-chat', root: async () => '/test/project' }, plugin: { root: '/plugin' },
    process: { run: async () => ({ exitCode: 0, stdout: JSON.stringify({ agent: agent, events: [...events], turns: [headings[1]], total: events.length }) }) } };
  // The test runner and mounted mod have separate module instances, so exercise the
  // registered scroll handler and the real refresh path with the test's own state.
  S.screen = 'agent';
  S.agentView = { agent, events: [], turns: [], total: 0, follow: true, scrollPending: false, reads: Promise.resolve() };
  await updateAgentView(host);
  const selected = S.agentView;
  selected.scrollPending = false;
  events.push(event(2, 's1', 'tool-call', 'Reading first.ts'));
  await updateAgentView(host);
  expect(selected.scrollPending).toBe(true);
  selected.scrollPending = false;
  await trackAgentScroll(null, { origin: { kind: 'person' }, offset: 3, contentRows: 80, bodyRows: 20 }, async () => ({}));
  events.push(event(2, 's2', 'tool-call', 'Reading second.ts'));
  await updateAgentView(host);
  expect(selected.follow).toBe(false);
  expect(selected.scrollPending).toBe(false);
  await trackAgentScroll(null, { origin: { kind: 'person' }, offset: 60, contentRows: 80, bodyRows: 20 }, async () => ({}));
  events.push(event(2, 's3', 'tool-call', 'Reading third.ts'));
  await updateAgentView(host);
  expect(selected.follow).toBe(true);
  expect(selected.scrollPending).toBe(true);
  S.agentView = undefined;
});

test('a burst inserted before an existing reply does not leave a gap between pages', async () => {
  const agent = { id: 'feed', run: 'run', state: 'done' };
  const events = [event(2, 'a2', 'follow-up', headings[1].body), event(2, 'reply', 'reply', 'Done.')];
  const offsets = [] as number[];
  const host = { session: { id: async () => 'log-chat', root: async () => '/test/project' }, plugin: { root: '/plugin' },
    process: { run: async (_, options) => {
      const offset = JSON.parse(options.stdin).offset || 0;
      offsets.push(offset);
      const end = Math.max(0, events.length - offset);
      const page = events.slice(Math.max(0, end - 16), end);
      return { exitCode: 0, stdout: JSON.stringify({ agent: agent, events: page, turns: [headings[1]], total: events.length,
        ...(end > 16 ? { next_offset: offset + page.length } : {}) }) };
    } } };
  S.screen = 'agent';
  S.agentView = { agent, events: [], turns: [], total: 0, follow: true, scrollPending: false, reads: Promise.resolve() };
  await updateAgentView(host);
  events.splice(1, 0, ...Array.from({ length: 30 }, (_, i) => event(2, 'step-' + i, 'tool-call', 'Step ' + i)));
  await updateAgentView(host);
  expect(S.agentView.events.map(item => item.id)).toEqual(events.map(item => item.id));
  expect(offsets).toEqual([0, 0, 16]);
  S.agentView = undefined;
});

test('loading earlier activity retries when new events shift the page offset', async () => {
  const agent = { id: 'feed', run: 'run', state: 'running' };
  const events = Array.from({ length: 30 }, (_, i) => event(2, 'old-' + i, 'tool-call', 'Old step ' + i));
  let added = false;
  const host = { session: { id: async () => 'log-chat', root: async () => '/test/project' }, plugin: { root: '/plugin' },
    process: { run: async (_, options) => {
      const offset = JSON.parse(options.stdin).offset || 0;
      if (offset === 16 && !added) {
        added = true;
        events.push(...Array.from({ length: 20 }, (_, i) => event(2, 'new-' + i, 'tool-call', 'New step ' + i)));
      }
      const end = Math.max(0, events.length - offset), page = events.slice(Math.max(0, end - 16), end);
      return { exitCode: 0, stdout: JSON.stringify({ agent: agent, events: page, turns: [headings[1]], total: events.length,
        ...(end > 16 ? { next_offset: offset + page.length } : {}) }) };
    } } };
  S.screen = 'agent';
  S.agentView = { agent, events: [], turns: [], total: 0, follow: false, scrollPending: false, reads: Promise.resolve() };
  await updateAgentView(host);
  await earlierAgentActivity(host);
  expect(added).toBe(true);
  expect(S.agentView.events.map(item => item.id)).toEqual(events.map(item => item.id));
  S.agentView = undefined;
});
