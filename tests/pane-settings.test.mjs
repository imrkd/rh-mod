import './support/container-only.mjs';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { paneScenarios, renderWidths, settingsRenderFile } from './fixtures/terminal-renders.mjs';
import { plainElements, renderText } from '../plugins/rh/test-render-text.js';
import { harnessesPane } from '../plugins/rh/hooks/screen-harnesses.js';
import { harnessesView } from '../plugins/rh/hooks/harness-view.js';
import { drawPane } from '../plugins/rh/hooks/pane.js';
import * as paneNavigation from '../plugins/rh/hooks/pane-navigation.js';
import { isMonitorActive, resetPaneData, watch } from '../plugins/rh/hooks/pane-data.js';
const { isHomeSamplingActive, resetPaneNavigation, selectSettings, show, showAgent, openPane, scheduleHomeSample, schedulePendingPaneFallback } = paneNavigation;
import { S, PANE } from '../plugins/rh/hooks/state.js';
import { forgetPersonActions, withPersonActions } from '../plugins/rh/hooks/person-actions.js';

const ui = plainElements();
const host = { ui: { resolve: () => ui, invalidate() {} }, clock: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) } };
const reset = () => {
  resetPaneNavigation();
  resetPaneData();
  forgetPersonActions();
};
afterEach(reset);

async function pane(state, width = 58, surface = 'terminal', $ = host) {
  reset();
  Object.assign(S, structuredClone(state), { paneVisible: true });
  return drawPane($, { requestId: PANE, surface, props: { bodyColumns: width } }, () => null);
}

const find = (node, key) => node?.props?.key === key ? node : node?.children?.map(child => find(child, key)).find(Boolean);

test('the frame selects the parent tab on every screen', async () => {
  const screens = [
    ['pane-harnesses', 'home'], ['agents', 'agents'], ['agent', 'agents'],
    ['settings', 'settings'], ['account-current', 'home'],
    ['account', 'home'], ['add-account-step1', 'home'], ['clear-history', 'settings'],
  ];
  for (const surface of ['terminal', 'desktop']) {
    for (const [name, selected] of screens) {
      const tree = await pane(paneScenarios[name], 58, surface);
      const buttons = tree.children[0].children;
      assert.deepEqual(buttons.map(button => button.props.key), ['home', 'agents', 'settings'], `${surface} ${name}`);
      assert.deepEqual(buttons.filter(button => !button.props.dimColor).map(button => button.props.key), [selected], `${surface} ${name}`);
      if (surface === 'terminal') {
        assert.deepEqual(buttons.filter(button => button.children[0]?.props.backgroundColor === 'suggestion')
          .map(button => button.props.key), [selected], `${name} terminal highlight`);
      } else {
        assert.deepEqual(buttons.filter(button => button.props.variant === 'primary')
          .map(button => button.props.key), [selected], `${surface} ${name} primary tab`);
      }
    }
  }
});

test('only the named current account offers to remove its name', async () => {
  for (const [scenario, offered] of [['account-current', true], ['account-current-unnamed', false], ['account', false]]) {
    const state = paneScenarios[scenario];
    const tree = await pane(state);
    assert.equal(Boolean(find(tree, 'claude-remove-name')), offered, scenario);
  }
});

test('saving an empty current account name keeps the stored name', async () => {
  const calls = [];
  const $ = { ...host, plugin: { root: '/fixture' }, session: { root: async () => '/fixture' },
    process: { run: async (argv, request) => {
      calls.push(JSON.parse(request.stdin));
      return { exitCode: 0, stdout: JSON.stringify({ profiles: [], currentAccount: { name: '' } }) };
    } } };
  const state = paneScenarios['account-current'];
  for (const method of ['button', 'enter']) {
    const tree = await pane({ ...state, accountDraft: { ...state.accountDraft, name: '  ' } }, 58, 'terminal', $);
    if (method === 'button') await find(tree, 'claude-save-name').props.onPress({ surface: 'terminal' });
    else await find(tree, 'claude-name').props.onSubmit('');
    assert.equal(S.notice, 'Enter a name.', method);
    assert.equal(S.currentAccountName, 'Personal', method);
    assert.equal(calls.length, 0, method);
  }
});

test('removing the current name preserves a draft on failure and clears it on success', async () => {
  const calls = [];
  let fails = true;
  const $ = { ...host, plugin: { root: '/fixture' }, session: { root: async () => '/fixture' },
    process: { run: async (argv, request) => {
      calls.push(JSON.parse(request.stdin));
      return fails ? { exitCode: 1, stderr: 'Could not remove name.' }
        : { exitCode: 0, stdout: JSON.stringify({ profiles: [], currentAccount: { name: '' } }) };
    } } };
  const state = paneScenarios['account-current'];
  const tree = await pane({ ...state, accountDraft: { ...state.accountDraft, name: 'Unsaved' } }, 58, 'terminal', $);
  const remove = find(tree, 'claude-remove-name');
  await remove.props.onPress({ surface: 'terminal' });
  assert.equal(S.notice, 'Could not remove name.');
  assert.equal(S.currentAccountName, 'Personal');
  assert.equal(S.accountDraft.name, 'Unsaved');
  fails = false;
  await remove.props.onPress({ surface: 'terminal' });
  assert.deepEqual(calls, [{ action: 'name-current', name: '' }, { action: 'name-current', name: '' }]);
  assert.equal(S.notice, 'Name removed.');
  assert.equal(S.currentAccountName, '');
  assert.equal(S.accountDraft.name, '');
});

for (const width of renderWidths) {
  test(`Settings shows route, effort and availability within ${width} columns`, async () => {
    const lines = renderText(await pane(paneScenarios.settings, width), width);
    const line = needle => {
      const found = lines.find(value => value.includes(needle));
      assert.ok(found, `missing ${needle}`);
      return found;
    };
    assert.match(lines[0], /Harnesses\s+Agents\s+Settings/);
    assert.equal(Array.from(line('Revoke ›')).length, width - 1);
    assert.equal(line('reviewer').indexOf('reviewer'), 1);
    assert.ok(line('reviewer').includes('Edit ›'), 'Edit action shares row with reviewer');
    assert.match(lines.join('\n'), /Codex · GPT-6\.2-Sol · high effort/);
    assert.match(lines.join(' ').replace(/\s+/g, ' '), /docs-writer.*medium effort · Unavailable/);
    assert.ok(lines.some(value => value.includes('Project history')));
    for (const rendered of lines) assert.ok(Array.from(rendered).length <= width, rendered);
    assert.equal(lines.join('\n') + '\n', await readFile(settingsRenderFile(width), 'utf8'));
  });
}

test('Settings on desktop uses flex rows without space padding and marks destructive action with error tone', async () => {
  const tree = await pane(paneScenarios.settings, 44, 'desktop');
  assert.equal(find(tree, 'settings-back'), undefined);
  const texts = (node, out = []) => {
    if (typeof node === 'string') out.push(node);
    else if (node) {
      for (const child of node.children || []) texts(child, out);
    }
    return out;
  };
  assert.equal(texts(tree).some(chunk => /^ {2,}/.test(chunk) || / {2,}$/.test(chunk)), false);
  assert.equal(texts(tree).some(chunk => chunk.includes('───')), false);
  const clear = find(tree, 'project-history-settings');
  assert.ok(clear, 'missing clear project history control');
  assert.equal(clear.children[0]?.props.color, 'error');
});

test('Account screen on desktop aligns Name input and Save action with a gap', async () => {
  const tree = await pane(paneScenarios.account, 58, 'desktop');
  const parentOf = (node, key) => {
    for (const child of node?.children || []) {
      if (child?.props?.key === key) return node;
      const found = parentOf(child, key);
      if (found) return found;
    }
  };
  const inputWrapper = parentOf(tree, 'claude-name');
  const saveWrapper = parentOf(tree, 'claude-save-name');
  assert.equal(inputWrapper.props.flexGrow, 1);
  assert.equal(saveWrapper.props.flexShrink, 0);
  const row = (() => {
    const walk = (node) => {
      if (node?.children?.includes(inputWrapper) && node?.children?.includes(saveWrapper)) return node;
      for (const child of node?.children || []) {
        const found = walk(child);
        if (found) return found;
      }
    };
    return walk(tree);
  })();
  assert.equal(row.props.flexDirection, 'row');
  assert.equal(row.props.alignItems, 'center');
  assert.ok(row.props.gap >= 1);
});

test('first draw with reset state loads Harnesses, Agents, and Settings once and skips while a load is in flight', async () => {
  for (const [screen, expectedOp] of [['home', 'catalog'], ['agents', 'list'], ['settings', 'permissions']]) {
    reset();
    S.screen = screen;
    const calls = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const $ = {
      ...host,
      plugin: { root: '/fixture' },
      session: { root: async () => '/fixture', id: async () => 'reload-session' },
      store: { get: async () => undefined },
      process: {
        run: async (argv) => {
          const op = argv.at(-1);
          calls.push(op);
          if (op === expectedOp) await gate;
          const payload = op === 'catalog' ? { harnesses: [{ name: 'Codex', found: true }] }
            : op === 'accounts' ? { profiles: [], currentAccount: { name: '' } }
            : op === 'permissions' ? { project: '/fixture', pending: [], grants: [] }
            : op === 'agent-models' || op === 'list-models' ? { models: [] }
            : op === 'usage' ? { ledger: { harnesses: [] }, sessionCosts: [] }
            : [];
          return { exitCode: 0, stdout: JSON.stringify(payload) };
        },
      },
    };
    await drawPane($, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
    for (let i = 0; i < 10 && !calls.includes(expectedOp); i++) await Promise.resolve();
    assert.equal(calls.filter(op => op === expectedOp).length, 1, `${screen} starts one load on first draw`);
    // Even if visibility resets while the load is still in flight, another draw does not double-load.
    S.paneVisible = false;
    await drawPane($, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.equal(calls.filter(op => op === expectedOp).length, 1, `${screen} skips overlapping load while in flight`);
    release();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    // Normal subsequent draw while visible does not reload.
    await drawPane($, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.equal(calls.filter(op => op === expectedOp).length, 1, `${screen} does not reload on subsequent draws`);
  }
});

test('T1-8: permission review dialog and slow refresh do not freeze tab switches or other controls', async () => {
  reset();
  let releaseAsk, releaseQuota;
  const askGate = new Promise(resolve => { releaseAsk = resolve; });
  const quotaGate = new Promise(resolve => { releaseQuota = resolve; });
  const $ = {
    plugin: { root: '/fixture' },
    session: { root: async () => '/fixture', id: async () => 'freeze-session' },
    store: { get: async () => undefined },
    clock: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) },
    ui: {
      resolve: () => ui,
      invalidate() {},
      toast() {},
      ask: async () => askGate,
    },
    process: {
      run: async (argv) => {
        const op = argv.at(-1);
        if (op === 'quota-reading') await quotaGate;
        const payload = op === 'permissions'
          ? { project: '/fixture', pending: [{ id: 'p1', requestId: 'r1', agentId: 'a1', adapter: 'Codex', description: 'Run tests' }], grants: [] }
          : op === 'permission-answer' ? { applied: true }
          : op === 'catalog' ? { harnesses: [{ name: 'Codex', found: true }] }
          : op === 'accounts' ? { profiles: [], currentAccount: { name: '' } }
          : op === 'quota-reading' ? { readings: [], samples: [] }
          : op === 'agent-models' || op === 'list-models' ? { models: [] }
          : op === 'usage' ? { ledger: { harnesses: [] }, sessionCosts: [] }
          : [];
        return { exitCode: 0, stdout: JSON.stringify(payload) };
      },
    },
  };
  // 1. Open Agent screen with pending permission, click Review ›, and verify tabs still switch while dialog is open.
  Object.assign(S, {
    paneVisible: true,
    screen: 'agent',
    agentView: {
      agent: { id: 'a1', run: 'r1', harness: 'Codex', state: 'running', awaitingPermission: true, wants: 'Run tests', inSession: true },
      events: [], turns: [], total: 0, summary: null, follow: true, scrollPending: false, expanded: new Set(), messages: new Map(), reads: Promise.resolve(),
    },
  });
  let tree = await drawPane($, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  const reviewBtn = find(tree, 'review-permission');
  assert.ok(reviewBtn, 'Review › button present');
  const reviewPending = reviewBtn.props.onPress({ surface: 'desktop' });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(S.busy, false, 'permission dialog does not hold S.busy');
  // Switch to Settings while the permission dialog is still open.
  await find(tree, 'settings').props.onPress({ surface: 'desktop' });
  assert.equal(S.screen, 'settings', 'tab switch succeeds while permission dialog is open');
  releaseAsk('Allow once');
  await reviewPending;

  // 2. Switch to Harnesses, start a slow Refresh, and verify tab switch succeeds while Refresh is in flight.
  await find(tree, 'home').props.onPress({ surface: 'desktop' });
  tree = await drawPane($, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  const refreshPending = find(tree, 'refresh-allowances').props.onPress({ surface: 'desktop' });
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(S.busy, false, 'allowance refresh does not hold S.busy');
  await find(tree, 'agents').props.onPress({ surface: 'desktop' });
  assert.equal(S.screen, 'agents', 'tab switch succeeds while Refresh is in flight');
  releaseQuota();
  await refreshPending;
});

test('T1-17: selectSettings shows Loading instead of errors, unavailable edit has labelled route, narrow Project history stacks', async () => {
  reset();
  selectSettings(host);
  S.paneVisible = true;
  const initialTree = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  const initialText = renderText(initialTree, 58).join('\n');
  assert.doesNotMatch(initialText, /Could not read named agents/);
  assert.doesNotMatch(initialText, /Could not read standing permissions/);
  assert.match(initialText, /Loading…/);

  // Editing an unavailable named agent does not leak raw harness:/account: keys in Select.
  const unavailableState = {
    screen: 'settings',
    namedAgents: {
      rows: [
        { name: 'docs-writer', harness: 'Codex', account: 'Codex', model: 'gpt-6.2-sol', effort: 'high', available: false, disabled: true },
      ],
      models: [
        { harness: 'OpenCode', model: 'zai/glm-5.3', name: 'GLM 5.3' },
      ],
      version: 1,
    },
    permissionSettings: { project: '/fixture', session: 's', grants: [] },
  };
  let tree = await pane(unavailableState, 58, 'desktop');
  find(tree, 'named-agent-docs-writer').props.onPress({ surface: 'desktop' });
  tree = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  const harnessSelect = find(tree, 'named-harness');
  assert.ok(harnessSelect, 'named-harness select rendered');
  const chosen = harnessSelect.props.options.find(opt => opt.value === harnessSelect.props.value);
  assert.ok(chosen, 'selected route matches a labelled option');
  assert.equal(chosen.label, 'Codex (disabled)');
  assert.doesNotMatch(renderText(tree, 58).join('\n'), /\b(?:harness|account):\S/);

  // At 58 columns, Project history stacks Clear project history… below its caption rather than chopping prose beside it.
  const narrowLines = renderText(await pane(paneScenarios.settings, 58, 'terminal'), 58);
  const captionLine = narrowLines.find(line => line.includes('Saved assignments'));
  assert.ok(captionLine, 'Project history caption present');
  assert.equal(captionLine.includes('Clear project history'), false, 'button stacks below caption on narrow panes');
});

test('T1-18: autoFocus is one-shot per navigation/editor open and never emitted on two controls at once', async () => {
  const autoFocused = (node, out = []) => {
    if (node?.props?.autoFocus) out.push(node.props.key || node.type);
    for (const child of node?.children || []) if (typeof child === 'object') autoFocused(child, out);
    return out;
  };
  // 1. Tab switch focuses active tab on the next draw only, not on subsequent redraws.
  reset();
  S.paneVisible = true;
  show(host, 'home');
  const firstHome = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.deepEqual(autoFocused(firstHome), ['home']);
  const secondHome = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.deepEqual(autoFocused(secondHome), [], 'poll redraw does not re-emit autoFocus on active tab');

  // 2. Opening a named-agent editor focuses only named-name once (not Settings tab too), and drops it on redraw.
  let tree = await pane(paneScenarios.settings, 58, 'desktop');
  find(tree, 'named-agent-reviewer').props.onPress({ surface: 'desktop' });
  const editorFirst = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.deepEqual(autoFocused(editorFirst), ['named-name'], 'only named-name gets autoFocus on editor open');
  const editorSecond = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.deepEqual(autoFocused(editorSecond), [], 'subsequent editor redraws do not re-emit autoFocus');

  // 3. Opening an Agent with intent "answer" waits until answer-0 renders, focuses it once, then clears.
  reset();
  S.paneVisible = true;
  showAgent(host, { id: 'a1', harness: 'Codex', state: 'running', awaitingAnswer: true, inSession: true }, 'answer');
  const beforeQuestion = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.deepEqual(autoFocused(beforeQuestion), [], 'tab does not steal focus while answer-0 is still loading');
  S.agentView.agent = { ...S.agentView.agent, question: { id: 'q1', questions: [{ id: 'x', question: 'Which one?' }] } };
  const answerFirst = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.deepEqual(autoFocused(answerFirst), ['answer-0'], 'answer-0 gets autoFocus when it first appears');
  const answerSecond = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.deepEqual(autoFocused(answerSecond), [], 'answer-0 drops autoFocus on next redraw');
});

test('T2-21: pane resets cancel all pane timers, monitor backs off on gateway errors, openPane catches ui.log rejections', async () => {
  reset();
  const cancelled = [];
  let monitorTick;
  const $ = {
    plugin: { root: '/fixture' },
    session: { root: async () => '/fixture', id: async () => 'timer-session' },
    ui: {
      resolve: () => ui,
      invalidate() {},
      open: async () => ({ isPlaced: false, reason: 'no pane surface' }),
      log: () => Promise.reject(new Error('ui log unavailable')),
    },
    clock: {
      every: (_ms, cb) => { monitorTick = cb; return { cancel() { cancelled.push('monitor'); } }; },
      after: (_ms, _cb) => {
        const name = cancelled.length === 0 && !isHomeSamplingActive() ? 'home' : 'fallback';
        return { cancel() { cancelled.push(name); } };
      },
    },
    process: { run: async () => ({ exitCode: 1, stderr: 'gateway unavailable' }) },
  };
  // 1. openPane awaits/catches rejecting ui.log without emitting an unhandled rejection.
  let unhandled = null;
  const onUnhandled = (err) => { unhandled = err; };
  process.once('unhandledRejection', onUnhandled);
  try {
    await openPane($, false);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(unhandled, null, 'openPane catches rejecting ui.log');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }

  // 2. resetPaneNavigation + resetPaneData cancel monitor, home sample timer, and pending-pane fallback timer.
  S.paneVisible = true;
  S.panePending = true;
  S.screen = 'home';
  watch($, [{ id: 'a1', state: 'running' }]);
  scheduleHomeSample($, 60000);
  schedulePendingPaneFallback($, async () => 'fallback');
  paneNavigation.resetPaneNavigation();
  resetPaneData();
  assert.equal(isMonitorActive(), false, 'monitor cleared');
  assert.equal(isHomeSamplingActive(), false, 'home sample timer cleared');
  assert.equal(S.paneVisible, false, 'paneVisible cleared');
  assert.equal(S.panePending, false, 'panePending cleared');
  assert.equal(cancelled.length, 3, 'all three timers cancelled');

  // 3. Monitor backs off on persistent gateway errors instead of running on every tick,
  // and stops polling in the background after repeated failures when the pane is closed.
  reset();
  let gatewayCalls = 0;
  let monitorCancelled = false;
  $.clock.every = (_ms, cb) => { monitorTick = cb; return { cancel() { monitorCancelled = true; } }; };
  $.process.run = async () => { gatewayCalls++; return { exitCode: 1, stderr: 'gateway unavailable' }; };
  S.paneVisible = true;
  S.screen = 'agents';
  watch($, [{ id: 'a1', state: 'running' }]);
  await monitorTick(); // fail 1 -> calls = 1, schedules skip
  assert.equal(gatewayCalls, 1);
  await monitorTick(); // skipped due to backoff
  assert.equal(gatewayCalls, 1, 'monitor backs off after failure instead of polling every tick');
  // When the pane is closed and failures persist, background watching stops instead of spinning forever.
  S.paneVisible = false;
  for (let i = 0; i < 60 && !monitorCancelled; i++) await monitorTick();
  assert.equal(monitorCancelled, true, 'background monitor stops after repeated gateway failures');
});

test('T2-24: inactive steer refreshes, follow-up re-enables follow, Remove account uses error tone + notice, Harnesses wraps sep and keeps Name it chevron', async () => {
  // 1. Account Remove uses dangerLink (error tone) and sets S.notice on forget.
  reset();
  const work = { id: 'work', name: 'Work', state: 'ready' };
  const $acc = {
    ...host,
    plugin: { root: '/fixture' },
    session: { root: async () => '/fixture', id: async () => 'acc-session' },
    store: { get: async () => undefined },
    process: {
      run: async (argv) => {
        const op = argv.at(-1);
        const payload = op === 'claude-account' ? { profiles: [], currentAccount: { name: '' } }
          : op === 'catalog' ? { harnesses: [{ name: 'Claude', found: true }] }
          : op === 'accounts' ? { profiles: [], currentAccount: { name: '' } }
          : op === 'usage' ? { ledger: { harnesses: [] }, sessionCosts: [] }
          : [];
        return { exitCode: 0, stdout: JSON.stringify(payload) };
      },
    },
  };
  let tree = await pane({ screen: 'account', claudeAccounts: [work], accountDraft: { account: work, name: 'Work' } }, 58, 'desktop', $acc);
  assert.equal(find(tree, 'claude-remove')?.children?.[0]?.props?.color, 'error', 'Remove account… uses error tone');
  find(tree, 'claude-remove').props.onPress({ surface: 'desktop' });
  tree = await drawPane($acc, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.equal(find(tree, 'claude-confirm-remove')?.children?.[0]?.props?.color, 'error', 'Remove account uses error tone');
  await find(tree, 'claude-confirm-remove').props.onPress({ surface: 'desktop' });
  assert.equal(S.notice, 'Work removed.', 'forgetting an account sets S.notice');

  // 2. Harnesses desktop keeps › on Name it and never passes raw string children directly to Box or Button.
  const harnessTree = await pane({
    screen: 'home',
    installed: [{ name: 'Codex', found: true, disabled: true }],
    claudeAccounts: [{ id: 'work', name: 'Work', state: 'needs sign-in' }],
  }, 58, 'desktop');
  const nameCurrent = find(harnessTree, 'name-current');
  assert.ok(renderText(nameCurrent, 58).join('').includes('›'), 'Name it keeps › on desktop');
  const rawStringParents = [];
  const checkRaw = (node) => {
    if (!node || typeof node !== 'object') return;
    for (const child of node.children || []) {
      if (typeof child === 'string' && (node.type === 'Box' || node.type === 'Button')) rawStringParents.push(`${node.type}:${JSON.stringify(child)}`);
      else if (typeof child === 'object') checkRaw(child);
    }
  };
  checkRaw(harnessTree);
  assert.deepEqual(rawStringParents, [], 'no raw string children directly inside Box or Button');

  // 3. sendSteer on inactive calls refresh($), and sendFollowUp re-enables follow + scrollPending.
  reset();
  const ops = [];
  let state = 'running';
  const $agent = {
    ...host,
    plugin: { root: '/fixture' },
    session: { root: async () => '/fixture', id: async () => 'agent-session' },
    store: { get: async () => undefined },
    process: {
      run: async (argv) => {
        const op = argv.at(-1);
        ops.push(op);
        if (op === 'steer') { state = 'done'; return { exitCode: 0, stdout: JSON.stringify({ state: 'inactive' }) }; }
        if (op === 'followup') { state = 'running'; return { exitCode: 0, stdout: JSON.stringify([{ id: 'a1', run: 'r1', harness: 'Codex', adapter: 'Codex', model: 'gpt-6.2-sol', state: 'running', inSession: true }]) }; }
        const agent = { id: 'a1', run: 'r1', harness: 'Codex', adapter: 'Codex', model: 'gpt-6.2-sol', state, inSession: true, canFollowUp: state === 'done' };
        const payload = op === 'activity' ? { agent, events: [], turns: [], total: 0, summary: null }
          : op === 'list' || op === 'active-loop' ? [agent]
          : op === 'usage' ? { ledger: { harnesses: [] }, sessionCosts: [] }
          : [];
        return { exitCode: 0, stdout: JSON.stringify(payload) };
      },
    },
  };
  S.paneVisible = true;
  showAgent($agent, { id: 'a1', run: 'r1', harness: 'Codex', adapter: 'Codex', model: 'gpt-6.2-sol', state: 'running', inSession: true });
  S.agentDraft.steer = 'Change approach';
  let agentTree = await drawPane($agent, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  await find(agentTree, 'steer-agent').props.onSubmit('Change approach');
  assert.ok(ops.includes('activity'), 'inactive steer triggers refresh($)');
  assert.equal(S.agentView.agent.state, 'done', 'agent view updates to finished state after inactive steer');
  assert.equal(S.agentDraft.followUp, 'Change approach', 'inactive steer preserves text in followUp draft');
  assert.equal(S.agentDraft.steer, '', 'moved steer text is cleared from steer draft');

  // Scroll away (follow = false), then send a follow-up and verify follow + scrollPending re-enable.
  S.agentView.follow = false;
  S.agentView.scrollPending = false;
  S.agentDraft.followUp = 'Try again';
  agentTree = await drawPane($agent, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  await find(agentTree, 'follow-up').props.onSubmit('Try again');
  assert.equal(S.agentView.follow, true, 'follow-up re-enables follow');
  assert.equal(S.agentView.scrollPending, true, 'follow-up requests scroll to end');
});

test('pane steer reports Steered to Claude and clears draft only when accepted', async () => {
  reset();
  let steerReceipt = { state: 'pending' };
  let agentState = 'running';
  const $agent = {
    ...host,
    plugin: { root: '/fixture' },
    session: { root: async () => '/fixture', id: async () => 'steer-session' },
    store: { get: async () => undefined },
    process: {
      run: async (argv) => {
        const op = argv.at(-1);
        if (op === 'steer') {
          if (steerReceipt.error) return { exitCode: 1, stdout: '', stderr: steerReceipt.error };
          if (steerReceipt.state === 'inactive') agentState = 'done';
          return { exitCode: 0, stdout: JSON.stringify(steerReceipt) };
        }
        const agent = { id: 'a1', run: 'r1', harness: 'Codex', adapter: 'Codex', model: 'gpt-6.2-sol', state: agentState, inSession: true, canFollowUp: agentState === 'done' };
        const payload = op === 'activity' ? { agent, events: [], turns: [], total: 0, summary: null }
          : op === 'list' || op === 'active-loop' ? [agent]
          : op === 'usage' ? { ledger: { harnesses: [] }, sessionCosts: [] }
          : [];
        return { exitCode: 0, stdout: JSON.stringify(payload) };
      },
    },
  };
  const drainNotes = async () => {
    let seen;
    await withPersonActions($agent, { context: [] }, async (e) => { seen = e.context; return {}; });
    return seen;
  };
  S.paneVisible = true;
  showAgent($agent, { id: 'a1', run: 'r1', harness: 'Codex', adapter: 'Codex', model: 'gpt-6.2-sol', state: 'running', inSession: true });

  for (const outcome of [{ state: 'pending' }, { state: 'sending' }, { state: 'unconfirmed' }, { error: 'This agent is waiting for an answer. Answer its question first.' }]) {
    steerReceipt = outcome;
    S.agentDraft.steer = 'Keep the error path';
    const tree = await drawPane($agent, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
    await find(tree, 'steer-agent').props.onSubmit('Keep the error path');
    assert.equal(S.agentDraft.steer, 'Keep the error path', `draft kept on ${JSON.stringify(outcome)}`);
    assert.deepEqual(await drainNotes(), [], `must not report Steered on ${JSON.stringify(outcome)}`);
  }

  steerReceipt = { state: 'accepted' };
  S.agentDraft.steer = 'Keep the error path';
  let tree = await drawPane($agent, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  await find(tree, 'steer-agent').props.onSubmit('Keep the error path');
  assert.equal(S.agentDraft.steer, '', 'accepted steer clears draft');
  assert.match((await drainNotes()).join('\n'), /Steered.*Keep the error path/);

  steerReceipt = { state: 'inactive' };
  S.agentDraft.steer = 'Send as follow-up';
  S.agentDraft.followUp = '';
  tree = await drawPane($agent, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  await find(tree, 'steer-agent').props.onSubmit('Send as follow-up');
  assert.equal(S.agentDraft.followUp, 'Send as follow-up', 'inactive steer preserves text for follow-up');
  assert.deepEqual(await drainNotes(), [], 'inactive steer must not report Steered');
});

test('desktop Harnesses shares one column grid across sections, keeps long labels on one line, and preserves terminal layout', () => {
  const now = Date.UTC(2026, 11, 8, 18, 36, 0);
  const minute = 60000, hour = 60 * minute, day = 24 * hour;
  const view = harnessesView({
    installed: ['Claude', 'Codex', 'OpenCode', 'agy'].map(name => ({ name, found: true })),
    accounts: [{ id: 'personal', name: 'Personal', state: 'ready' }],
    currentName: 'Work',
    readings: [
      { harness: 'Claude Code', window: 'weekly', windowMinutes: 10080, usedPercent: 52, resetAt: now + 3 * day, observedAt: now },
      { harness: 'Claude Code', window: 'weekly', windowMinutes: 10080, model: { name: 'Fable' }, usedPercent: 99, resetAt: now + 3 * day, observedAt: now },
      { harness: 'Claude Code', profileId: 'personal', window: 'weekly', windowMinutes: 10080, usedPercent: 0, resetAt: now + 5 * day, observedAt: now },
      { harness: 'Claude Code', profileId: 'personal', window: 'weekly', windowMinutes: 10080, model: { name: 'Fable' }, usedPercent: 85, observedAt: now },
      { harness: 'Codex', window: 'weekly', windowMinutes: 10080, usedPercent: 59, resetAt: now + 41 * hour, observedAt: now },
      { harness: 'Codex', window: 'resets', limitResets: 1, observedAt: now },
      { harness: 'OpenCode', window: 'monthly', windowMinutes: 43200, usedPercent: 44, resetAt: now + 25 * day, observedAt: now },
      { harness: 'agy', window: 'session', windowMinutes: 300, model: { name: 'Gemini Models' }, usedPercent: 8.3, resetAt: now + 4 * hour + 42 * minute, observedAt: now },
      { harness: 'agy', window: 'session', windowMinutes: 300, model: { name: 'Claude and GPT models' }, usedPercent: 0, observedAt: now },
      { harness: 'agy', window: 'weekly', windowMinutes: 10080, model: { name: 'Gemini Models' }, usedPercent: 36.9, resetAt: now + 4 * day, observedAt: now },
    ],
    samples: [],
    sampled: true,
    now,
  });
  const actions = { add() {}, account() {}, nameCurrent() {}, toggle() {}, refresh() {} };
  const textOf = (node) => typeof node === 'string' ? node : (node?.children || []).map(textOf).join('');

  for (const [paneWidth, placement, expectedBar] of [[58, 'dock', 10], [52, 'dock', 9], [120, 'full', 10]]) {
    const tree = harnessesPane(ui, view, actions, { width: paneWidth, surface: 'desktop', placement });
    const rows = [];
    const toggleAncestors = [];
    const walk = (node, ancestors) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'Box' && node.props?.flexDirection === 'row' && node.props?.paddingLeft === 2 && node.props?.alignItems === 'center')
        rows.push(node);
      if (node.type === 'Button' && /^toggle-/.test(node.props?.key || '')) toggleAncestors.push(ancestors);
      for (const child of node.children || []) walk(child, [...ancestors, node]);
    };
    walk(tree, []);

    assert.equal(rows.length, 10, `expected 10 allowance rows at ${paneWidth}`);
    for (const row of rows) {
      assert.equal(row.children[0].props.width, 23, `shared label width at ${paneWidth}`);
      assert.equal(row.children[0].props.flexShrink, 0);
    }
    const percentRows = rows.filter(row => row.children[1]?.props?.backgroundColor === 'subtle');
    assert.equal(percentRows.length, 9);
    for (const row of percentRows) {
      const [, bar, pct, reset, extra] = row.children;
      assert.equal(bar.props.width, expectedBar, `shared bar width at ${paneWidth}`);
      assert.equal(pct.props.width, 6, `shared percent width at ${paneWidth}`);
      assert.equal(pct.props.justifyContent, 'flex-end');
      if (reset) assert.equal(reset.props.width, 7, `shared reset width at ${paneWidth}`);
      assert.equal(extra, undefined, `no trailing high note at ${paneWidth}`);
    }
    const noReset = percentRows.find(row => textOf(row.children[2]) === '85%');
    assert.equal(noReset.children.length, 3);

    // Every Disable link's identity container sits inside a column box (never an implicit row wrapper).
    assert.equal(toggleAncestors.length, 4);
    for (const ancestors of toggleAncestors) {
      const identityBox = ancestors.at(-3);
      const listItemBox = ancestors.at(-4);
      assert.equal(identityBox.props.flexDirection, 'column');
      assert.equal(listItemBox.props.flexDirection, 'column');
    }

    const lines = renderText(tree, paneWidth);
    assert.ok(lines.some(line => line.includes('· Claude and GPT models') && line.includes('0%')), `long label stays on one line at ${paneWidth}`);
    assert.ok(!lines.some(line => /\bhigh\b/.test(line)), `no high text at ${paneWidth}`);
    if (placement === 'dock') {
      const disableXs = new Set(lines.filter(line => line.includes('Disable')).map(line => line.indexOf('Disable')));
      assert.equal(disableXs.size, 1, `Disable links share one x at ${paneWidth}`);
    }
  }

  // Terminal rendering keeps its character-cell meter and gap=2 layout unchanged.
  const termTree = harnessesPane(ui, view, actions, { width: 58, surface: 'terminal' });
  const termLines = renderText(termTree, 58);
  assert.ok(termLines.some(line => /Week\s+━+╌+\s+52%\s+3 days/.test(line)));
  assert.ok(termLines.some(line => /· Claude and …\s+╌+\s+0%/.test(line)));
});

test('named-agent editor clears stale disabled/signedOut state when switching harness and reflects the new harness state', async () => {
  const baseState = {
    screen: 'settings',
    namedAgents: {
      rows: [
        { name: 'docs-writer', harness: 'Codex', account: 'Codex', model: 'gpt-6.2-sol', effort: 'high', available: false, disabled: true },
        { name: 'agy-reviewer', harness: 'agy', account: 'agy', model: 'gemini-4-neon', effort: 'medium', available: false, signedOut: 'Antigravity is signed out.' },
      ],
      models: [
        { harness: 'OpenCode', model: 'zai/glm-5.3', name: 'GLM 5.3' },
      ],
      disabled: ['harness:Codex'],
      disabledNames: { 'harness:Codex': 'Codex' },
      signedOutTargets: { 'harness:agy': 'Antigravity is signed out.' },
      version: 1,
    },
    permissionSettings: { project: '/fixture', session: 's', grants: [] },
  };

  const editorText = (tree) => {
    const full = renderText(tree, 58).join('\n');
    const start = full.indexOf('Name:');
    const end = full.indexOf('Standing permissions');
    return full.slice(start, end);
  };

  // 1. Editing a disabled agent and switching to an available harness clears Disabled and shows no stale unavailable line.
  let tree = await pane(baseState, 58, 'desktop');
  find(tree, 'named-agent-docs-writer').props.onPress({ surface: 'desktop' });
  tree = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.match(editorText(tree), /gpt-6\.2-sol · high effort · Disabled/);

  await find(tree, 'named-harness').props.onSelect('harness:OpenCode');
  tree = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  const afterAvailable = editorText(tree);
  assert.equal(S.namedDraft.disabled, false);
  assert.equal(S.namedDraft.signedOut, '');
  assert.doesNotMatch(afterAvailable, /Disabled|Signed out|Unavailable|· default effort/);
  assert.ok(find(tree, 'named-model'), 'Model select is shown for the new available harness');

  // 2. Switching to a signed-out harness reflects the new harness's real Signed out state without a leading dot.
  await find(tree, 'named-harness').props.onSelect('harness:agy');
  tree = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  const afterSignedOut = editorText(tree);
  assert.equal(S.namedDraft.disabled, false);
  assert.ok(S.namedDraft.signedOut);
  assert.match(afterSignedOut, /Signed out/);
  assert.doesNotMatch(afterSignedOut, /Disabled|· default effort/);

  // 3. Editing a signed-out agent and switching to an available harness clears Signed out.
  tree = await pane(baseState, 58, 'desktop');
  find(tree, 'named-agent-agy-reviewer').props.onPress({ surface: 'desktop' });
  tree = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.match(editorText(tree), /gemini-4-neon · medium effort · Signed out/);

  await find(tree, 'named-harness').props.onSelect('harness:OpenCode');
  tree = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  const afterClearSignedOut = editorText(tree);
  assert.equal(S.namedDraft.disabled, false);
  assert.equal(S.namedDraft.signedOut, '');
  assert.doesNotMatch(afterClearSignedOut, /Disabled|Signed out|Unavailable|· default effort/);

  // 4. Clearing Harness back to '' shows no stale Unavailable line.
  await find(tree, 'named-harness').props.onSelect('');
  tree = await drawPane(host, { requestId: PANE, surface: 'desktop', props: { bodyColumns: 58 } }, () => null);
  assert.doesNotMatch(editorText(tree), /Disabled|Signed out|Unavailable|· default effort/);
});
