import '../support/container-only.mjs';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { drawPane } from '../../plugins/rh/hooks/pane.js';
import { PANE, S } from '../../plugins/rh/hooks/state.js';
import { plainElements, renderText } from '../../plugins/rh/test-render-text.js';

const project = '/Users/dev/code/export-service';
const work = { id: 'work', name: 'Work', state: 'ready' };

export const paneScenarios = {
  'pane-harnesses': { screen: 'home' },
  agents: { screen: 'agents' },
  agent: { screen: 'agent', agentView: { agent: { id: 'w1', state: 'running' }, events: [], total: 0, summary: {} } },
  settings: {
    screen: 'settings',
    namedAgents: {
      rows: [
        { name: 'reviewer', account: 'Codex', model: 'gpt-6.2-sol', effort: 'high', available: true },
        { name: 'docs-writer', account: 'Antigravity', model: 'gemini-3-pro', effort: 'medium', available: false },
      ],
      models: [
        { harness: 'Codex', model: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' },
        { harness: 'agy', model: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      ],
      version: 2,
    },
    permissionSettings: { project, session: 'sess-1', grants: [{ id: 'g1', project, adapter: 'Codex', label: 'Default Codex profile', rule: 'Bash(npm test:*)' }] },
  },
  account: { screen: 'account', claudeAccounts: [work], accountDraft: { account: work, name: 'Work' } },
  'account-current': { screen: 'account', currentAccountName: 'Personal', accountDraft: { current: true, name: 'Personal' } },
  'account-current-unnamed': { screen: 'account', accountDraft: { current: true, name: '' } },
  'add-account-step1': { screen: 'add-account', accountDraft: { name: '', directory: '', linking: false } },
  'clear-history': {
    screen: 'clear-history',
    historyPreview: { project, agents: 14, turns: 31, busy: false, token: 't' },
  },
};

export const renderWidths = [58, 120];
const fixtures = new URL('./renders/', import.meta.url);
export const settingsRenderFile = (width, directory = fixtures) => new URL('settings-' + width + '.txt', directory);

// Regenerate the checked Settings renders. See tests/README.md for the container command.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = existsSync('/out') ? new URL('file:///out/') : fixtures;
  const ui = plainElements();
  const host = { ui: { resolve: () => ui, invalidate() {} }, clock: { every: () => ({ cancel() {} }), after: () => ({ cancel() {} }) } };
  Object.assign(S, structuredClone(paneScenarios.settings), { paneVisible: true });
  await mkdir(out, { recursive: true });
  for (const width of renderWidths) {
    const tree = await drawPane(host, { requestId: PANE, surface: 'terminal', props: { bodyColumns: width } }, () => null);
    await writeFile(settingsRenderFile(width, out), renderText(tree, width).join('\n') + '\n');
  }
}
