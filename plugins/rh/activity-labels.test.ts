import { expect, test } from 'claude-code/testing';
import { acpStep, antigravityStep, claudeStep, clipActivity, codexStep, readLabel, stepLabel, toolStep } from './activity-labels.js';
import { maskSecrets, toolStep as stepFor, stepLabel as labelFor } from './activity-labels.js';

// The tool calls below have the shapes each installed harness sent when it was run against a scripted model.
const root = '/work/reporting-api';
const said = (step) => stepLabel(step);

test('the same work reads the same on every harness', async () => {
  const reading = 'Reading src/agents.ts';
  expect(said(claudeStep({ name: 'Read', input: { file_path: root + '/src/agents.ts' } }, root))).toBe(reading);
  expect(said(acpStep({ name: 'read', kind: 'read', title: 'read', locations: [{ path: root + '/src/agents.ts' }], rawInput: { path: root + '/src/agents.ts' } }, root))).toBe(reading);
  expect(said(acpStep({ name: 'read_file', kind: 'read', title: 'File agents.ts', locations: [{ path: root + '/src/agents.ts' }] }, root))).toBe(reading);
  expect(said(antigravityStep({ tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: root + '/src/agents.ts' } } }, root))).toBe(reading);
  expect(said(codexStep({ type: 'commandExecution', command: '/bin/bash -lc "cat src/agents.ts"',
    commandActions: [{ type: 'read', command: 'cat src/agents.ts', name: 'agents.ts', path: root + '/src/agents.ts' }] }, root))).toBe(reading);

  const editing = 'Editing src/agents.ts';
  expect(said(claudeStep({ name: 'Edit', input: { file_path: root + '/src/agents.ts', old_string: 'a', new_string: 'b' } }, root))).toBe(editing);
  expect(said(acpStep({ name: 'edit', kind: 'edit', title: 'edit', locations: [{ path: root + '/src/agents.ts' }] }, root))).toBe(editing);
  expect(said(codexStep({ type: 'fileChange', changes: [{ path: root + '/src/agents.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-a\n+b\n' }] }, root))).toBe(editing);

  const running = 'Running npm test -- export';
  expect(said(claudeStep({ name: 'Bash', input: { command: 'npm test -- export', description: 'Run the export tests' } }, root))).toBe(running);
  expect(said(acpStep({ name: 'bash', kind: 'execute', title: 'bash', rawInput: { command: 'npm test -- export' } }, root))).toBe(running);
  expect(said(antigravityStep({ tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test -- export' } } }, root))).toBe(running);
  expect(said(codexStep({ type: 'commandExecution', command: '/bin/bash -lc "npm test -- export"',
    commandActions: [{ type: 'unknown', command: 'npm test -- export' }] }, root))).toBe(running);

  const searching = 'Searching for cancel(';
  expect(said(claudeStep({ name: 'Grep', input: { pattern: 'cancel(' } }, root))).toBe(searching);
  expect(said(acpStep({ name: 'grep', kind: 'search', rawInput: { pattern: 'cancel(' } }, root))).toBe(searching);
  expect(said(antigravityStep({ tool_name: 'grep_search', tool_info: { name: 'grep_search', parameters: { Query: 'cancel(' } } }, root))).toBe(searching);
  expect(said(codexStep({ type: 'commandExecution', command: 'rg "cancel(" src',
    commandActions: [{ type: 'search', command: 'rg "cancel(" src', query: 'cancel(', path: 'src' }] }, root))).toBe(searching);
});

test('Claude Code tools', async () => {
  const step = (name, input = {}) => said(claudeStep({ name, input }, root));
  expect(step('Write', { file_path: root + '/notes/new.md', content: 'x' })).toBe('Writing notes/new.md');
  expect(step('Glob', { pattern: '**/*.test.ts' })).toBe('Searching for **/*.test.ts');
  expect(step('WebFetch', { url: 'https://example.com/api' })).toBe('Fetching https://example.com/api');
  expect(step('WebSearch', { query: 'node sqlite upsert' })).toBe('Searching the web for node sqlite upsert');
  expect(step('Task', { description: 'Find the callers', prompt: 'Long prompt' })).toBe('Briefing a subagent: Find the callers');
  expect(step('TodoWrite', { todos: [] })).toBe('Updating its plan');
  expect(step('Skill', { skill: 'api-review' })).toBe('Using skill api-review');
  expect(step('Bash', { command: 'npm install' })).toBe('Installing dependencies');
  expect(step('Bash', { command: 'yarn test' })).toBe('Running yarn test');
  expect(step('Read', {})).toBe('Reading a file');
  // A file outside the project keeps its whole path.
  expect(step('Read', { file_path: '/etc/hosts' })).toBe('Reading /etc/hosts');
  // A long or many-line command is one line in the record.
  expect(step('Bash', { command: 'git status\n  && git diff' })).toBe('Running git status && git diff');
});

test('Codex app-server items', async () => {
  const step = (item) => said(codexStep(item, root));
  expect(step({ type: 'commandExecution', command: "/bin/bash -lc \"printf 'Agent note\\\\n' > agent-note.txt\"",
    commandActions: [{ type: 'unknown', command: "printf 'Agent note\\n' > agent-note.txt" }] })).toBe("Running printf 'Agent note\\n' > agent-note.txt");
  expect(step({ type: 'commandExecution', command: '/bin/bash -lc "cat a.ts b.ts c.ts"', commandActions: ['a.ts', 'b.ts', 'c.ts']
    .map((name) => ({ type: 'read', command: 'cat ' + name, name, path: root + '/src/' + name })) })).toBe('Reading src/a.ts and 2 more');
  expect(step({ type: 'commandExecution', command: 'ls src', commandActions: [{ type: 'listFiles', command: 'ls src', path: 'src' }] })).toBe('Listing src');
  expect(step({ type: 'commandExecution', command: '/bin/bash -lc "pnpm install --frozen-lockfile"', commandActions: [] })).toBe('Installing dependencies');
  expect(step({ type: 'fileChange', changes: [{ path: root + '/notes/new.txt', kind: { type: 'add' }, diff: 'hello\n' }] })).toBe('Writing notes/new.txt');
  expect(step({ type: 'fileChange', changes: [{ path: root + '/notes/new.txt', kind: { type: 'delete' }, diff: 'hello\n' }] })).toBe('Deleting notes/new.txt');
  expect(step({ type: 'fileChange', changes: [{ path: root + '/a.ts', kind: { type: 'add' }, diff: '' }, { path: root + '/b.ts', kind: { type: 'update' }, diff: '' }] }))
    .toBe('Editing a.ts and 1 more');
  expect(step({ type: 'webSearch', query: 'sqlite upsert', action: { type: 'search', query: 'sqlite upsert' } })).toBe('Searching the web for sqlite upsert');
  expect(step({ type: 'mcpToolCall', server: 'linear', tool: 'create_issue' })).toBe('Using create issue from linear');
  // A message or a plan is not a step.
  expect(codexStep({ type: 'agentMessage', text: 'Done' }, root)).toBeNull();
});

test('OpenCode and Antigravity over the editor protocol', async () => {
  // OpenCode names the call before it names the target.
  expect(said(acpStep({ name: 'read', title: 'read', kind: 'read', status: 'pending', locations: [], rawInput: {} }, root))).toBe('Reading a file');
  expect(said(acpStep({ name: 'write', kind: 'edit', rawInput: { filePath: root + '/notes/new.md' } }, root))).toBe('Writing notes/new.md');
  expect(said(acpStep({ name: 'todowrite', kind: 'other', rawInput: {} }, root))).toBe('Updating its plan');
  expect(said(acpStep({ name: 'webfetch', kind: 'fetch', rawInput: { url: 'https://example.com' } }, root))).toBe('Fetching https://example.com');
  // Antigravity titles a read and a write alike. The tool's name tells them apart.
  expect(said(acpStep({ name: 'write_file', kind: 'edit', title: 'File check.txt', locations: [{ path: root + '/check.txt' }] }, root))).toBe('Writing check.txt');
  // A call with no known name falls back to the protocol's kind, then to its title.
  expect(said(acpStep({ kind: 'execute', title: 'Run tests', rawInput: { command: 'make test' } }, root))).toBe('Running make test');
  expect(said(acpStep({ kind: 'delete', title: 'Remove', locations: [{ path: root + '/old.ts' }] }, root))).toBe('Deleting old.ts');
  expect(said(acpStep({ kind: 'think', title: 'Plan the change' }, root))).toBe('Thinking');
  expect(said(acpStep({ kind: 'other', title: 'codebase_investigator' }, root))).toBe('Using codebase investigator');
});

test('Antigravity’s own stream', async () => {
  const step = (tool_name, parameters) => said(antigravityStep({ tool_name, tool_info: { name: tool_name, parameters } }, root));
  expect(step('write_file', { Path: root + '/check.txt' })).toBe('Writing check.txt');
  expect(step('view_file', { AbsolutePath: root + '/src/agents.ts' })).toBe('Reading src/agents.ts');
  expect(step('list_dir', { DirectoryPath: root + '/src' })).toBe('Listing src');
  expect(step('find_by_name', { Pattern: '*.test.ts' })).toBe('Searching for *.test.ts');
  // Names Antigravity 1.5 reported for itself on 2026-12-06.
  expect(step('edit_file', { Path: root + '/src/agents.ts' })).toBe('Editing src/agents.ts');
  expect(antigravityStep({ tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: root + '/src/agents.ts' } } }, root).action).toBe('edit');
  expect(antigravityStep({ tool_name: 'invoke_subagent', tool_info: { name: 'invoke_subagent', parameters: { Role: 'Reviewer' } } }, root).action).toBe('delegate');
  expect(antigravityStep({ tool_name: 'update_steps', tool_info: { name: 'update_steps', parameters: {} } }, root).action).toBe('plan');
  expect(step('schedule', { DurationSeconds: 30, Prompt: 'check status' })).toBe('Waiting on a timer');
  expect(antigravityStep({ tool_name: 'schedule', tool_info: { name: 'schedule', parameters: { CronExpression: '*/5 * * * *' } } }, root).action).toBe('wait');
  expect(readLabel('Waiting on a timer')).toEqual({ action: 'wait' });
  // Arguments the stream does not vouch for are left out.
  expect(said(antigravityStep({ tool_name: 'read_file', tool_info: { name: 'other', parameters: { Path: '/x' } } }, root))).toBe('Reading a file');
});

test('a tool no harness table names is still words, never an identifier', async () => {
  for (const name of ['write_notebook_cell', 'mcp__linear__create_issue', 'NotebookRead', 'browser-screenshot', 'x.y:z']) {
    const label = said(toolStep(name, {}, root));
    expect(label).toMatch(/^Using [a-z ]+$/);
    expect(label).not.toMatch(/_/);
  }
  expect(said(toolStep('mcp__linear__create_issue', {}, root))).toBe('Using create issue from linear');
  expect(said(toolStep('', {}, root))).toBe('Using a tool');
});

test('a long path loses its middle and keeps its file name, and other labels lose their end', async () => {
  const label = 'Reading src/export/formats/spreadsheet/column-widths.ts';
  expect(clipActivity(label, 80)).toBe(label);
  expect(clipActivity(label, 40)).toBe('Reading src/export/…/column-widths.ts');
  expect(clipActivity(label, 30)).toBe('Reading src/…/column-widths.ts');
  expect(clipActivity(label, 27)).toBe('Reading …/column-widths.ts');
  // Too narrow for the name: its end, with the extension, survives.
  expect(clipActivity(label, 20)).toBe('Reading …n-widths.ts');
  for (const width of [8, 12, 20, 27, 30, 40]) expect(Array.from(clipActivity(label, width)).length).toBeLessThanOrEqual(width);
  expect(clipActivity('Running npm test -- export --watch=false', 24)).toBe('Running npm test -- exp…');
  expect(clipActivity('Preparing worktree', 12)).toBe('Preparing w…');
  expect(readLabel('Searching the web for sqlite')).toEqual({ action: 'web', target: 'sqlite' });
  expect(readLabel('Installing dependencies')).toEqual({ action: 'install' });
  expect(readLabel('Opening session')).toBeNull();
});

test('a secret written on a command, URL or query is covered before the label is stored or shown', () => {
  const cases: [string, string][] = [
    ['curl -H "Authorization: Bearer abc123def456ghi" https://api.example.com/v1', 'curl -H "Authorization: Bearer •••" https://api.example.com/v1'],
    ['deploy --token s3cr3t-value --region eu', 'deploy --token ••• --region eu'],
    ['deploy --api-key=s3cr3t-value', 'deploy --api-key=•••'],
    ['API_TOKEN=s3cr3t-value npm run release', 'API_TOKEN=••• npm run release'],
    ['psql postgres://admin:hunter2@db.internal/app', 'psql postgres://•••@db.internal/app'],
    ['echo ghp_abcdefghijklmnopqrstuvwxyz0123', 'echo •••'],
    ['mysql --password "two words" app', 'mysql --password ••• app'],
  ];
  for (const [command, shown] of cases) {
    expect(maskSecrets(command)).toBe(shown);
    const label = labelFor(stepFor('Bash', { command }, '/project'));
    expect(label).toBe('Running ' + shown);
  }
  expect(labelFor(stepFor('WebFetch', { url: 'https://example.com/hook?token=s3cr3t-value&page=2' }, '/project')))
    .toBe('Fetching https://example.com/hook?token=•••&page=2');
  expect(maskSecrets('https://bucket.s3.amazonaws.com/k?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA1234&page=1'))
    .toBe('https://bucket.s3.amazonaws.com/k?X-Amz-Signature=•••&X-Amz-Credential=•••&page=1');
  expect(maskSecrets('https://acct.blob.core.windows.net/c/f?sv=2020-08-04&sig=abc%3D123&se=2026'))
    .toBe('https://acct.blob.core.windows.net/c/f?sv=2020-08-04&sig=•••&se=2026');
  expect(maskSecrets('https://storage.googleapis.com/b/k?X-Goog-Signature=cafebabe'))
    .toBe('https://storage.googleapis.com/b/k?X-Goog-Signature=•••');
  // Ordinary commands are left as they are.
  for (const plain of ['npm test -- export', 'git log --author=sam', 'grep -rn "keyboard" src', 'ls -la tokens/'])
    expect(maskSecrets(plain)).toBe(plain);
});
