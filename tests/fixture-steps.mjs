// The tool calls each harness reports while it works, in the shapes the installed harnesses
// sent when run against a scripted model: Codex 0.172, OpenCode 2.3, Antigravity 1.5.25 and
// Claude Code 2.1.337. Only the protocol fixtures import this file. Nothing here runs a tool.
const cwd = process.cwd();
const file = cwd + '/src/agents.ts';
const note = cwd + '/notes/new.txt';

// Codex app-server items. `hold` leaves the last command running.
export function codexSteps(notify, threadId, turnId, hold) {
  const send = (method, params) => notify(method, { threadId, turnId, ...params });
  const item = (started, completed) => {
    send('item/started', { item: { ...started, status: 'inProgress' } });
    if (completed) send('item/completed', { item: { ...started, ...completed } });
  };
  send('item/started', { item: { type: 'reasoning', id: 'reasoning-1', summary: [], content: [] } });
  item({ type: 'commandExecution', id: 'exec-read', command: '/bin/bash -lc "cat src/agents.ts src/queue.ts"', cwd,
    commandActions: ['agents.ts', 'queue.ts'].map((name) => ({ type: 'read', command: 'cat src/' + name, name, path: cwd + '/src/' + name })) },
    { status: 'completed', exitCode: 0, durationMs: 40 });
  const update = { path: file, kind: { type: 'update', move_path: null }, diff: '@@ -1 +1,2 @@\n-old\n+changed\n+again\n' };
  item({ type: 'fileChange', id: 'patch-1', changes: [{ path: note, kind: { type: 'add' }, diff: 'hello\nworld\n' }, update], startedAtMs: 1000, completedAtMs: null },
    { status: 'completed', completedAtMs: 1070 });
  const agentsDiff = 'diff --git a/src/agents.ts b/src/agents.ts\nindex a08d28..1807f8\n--- a/src/agents.ts\n+++ b/src/agents.ts\n@@ -1 +1,2 @@\n-old\n+changed\n+again\n';
  send('turn/diff/updated', { diff: 'diff --git a/notes/new.txt b/notes/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/notes/new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n' + agentsDiff });
  item({ type: 'fileChange', id: 'patch-2', changes: [{ path: note, kind: { type: 'delete' }, diff: 'hello\nworld\n' }], startedAtMs: 2000, completedAtMs: null },
    { status: 'completed', completedAtMs: 2017 });
  // The turn's own diff nets out the file that was added and then deleted.
  send('turn/diff/updated', { diff: agentsDiff });
  item({ type: 'commandExecution', id: 'exec-test', command: '/bin/bash -lc "npm test -- export"', cwd, commandActions: [{ type: 'unknown', command: 'npm test -- export' }] },
    hold ? null : { status: 'completed', exitCode: 0, durationMs: 1500 });
}

// Editor-protocol updates as OpenCode sends them: the call is named first, its target follows.
export function editorSteps(update) {
  const call = (toolCallId, name, kind, rawInput, completed, locations = []) => {
    update({ sessionUpdate: 'tool_call', toolCallId, name, title: name, kind, status: 'pending', locations: [], rawInput: {} });
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', kind, title: name, locations, rawInput });
    update({ sessionUpdate: 'tool_call_update', toolCallId, locations, ...completed });
  };
  const text = (value) => ({ type: 'content', content: { type: 'text', text: value } });
  call('call_read', 'read', 'read', { path: file }, { status: 'completed', content: [text('1: old')], rawOutput: { metadata: { truncated: false } } }, [{ path: file }]);
  call('call_edit', 'edit', 'edit', { path: file, oldString: 'b', newString: 'B\nc' }, { status: 'completed',
    content: [text('Edited src/agents.ts (1 replacement)'), { type: 'diff', path: file, oldText: 'a\nb\n', newText: 'a\nB\nc\n' }],
    rawOutput: { metadata: { files: [{ file: 'src/agents.ts', patch: '@@ -1,2 +1,3 @@\n a\n-b\n+B\n+c\n', status: 'modified', additions: 2, deletions: 1 }], truncated: false } } }, [{ path: file }]);
  call('call_bash', 'bash', 'execute', { command: 'npm test -- export', description: 'Run the export tests' }, { status: 'completed', content: [text('ok')] });
  call('call_grep', 'grep', 'search', { pattern: 'cancel(' }, { status: 'failed', content: [text('No such directory')] });
  call('call_other', 'codebase_investigator', 'other', { objective: 'PRIVATE_TOOL_ARGUMENT' }, { status: 'completed', content: [text('done')] });
}

// Antigravity's own stream: each step names its tool, and a finished step says how long it took.
export function antigravitySteps(print, conversation) {
  const step = (step_index, state, tool_name, parameters, extra = {}) => print({ event: 'step_update', step_update: {
    conversation_id: conversation, step_index, state, step_type: 'tool', tool_name, tool_info: { name: tool_name, parameters }, ...extra } });
  step(2, 'ACTIVE', 'read_file', { Path: file });
  step(2, 'DONE', 'read_file', { Path: file }, { duration_seconds: 0.25 });
  step(4, 'ACTIVE', 'write_file', { Path: note });
  step(4, 'DONE', 'write_file', { Path: note }, { duration_seconds: 0.05 });
  step(6, 'ACTIVE', 'run_command', { CommandLine: 'npm test -- export' });
  step(6, 'ERROR', 'run_command', { CommandLine: 'npm test -- export' }, { duration_seconds: 1.5 });
}

// Claude Code's stream: a tool call, then its result with what the tool did beside it.
export function claudeSteps(emit) {
  const call = (id, name, input, tool_use_result, failed = false) => {
    emit({ type: 'assistant', message: { id: 'asst-' + id, content: [{ type: 'tool_use', id, name, input }] } });
    emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'PRIVATE_TOOL_PAYLOAD', ...(failed ? { is_error: true } : {}) }] }, tool_use_result });
  };
  call('toolu_read', 'Read', { file_path: file }, { type: 'text', file: { filePath: file, content: 'one\ntwo\nthree\n', numLines: 4, startLine: 1, totalLines: 4 } });
  call('toolu_edit', 'Edit', { replace_all: false, file_path: file, old_string: 'two', new_string: 'TWO\n2b' }, { filePath: file, oldString: 'two', newString: 'TWO\n2b',
    originalFile: 'one\ntwo\nthree\n', structuredPatch: [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 4, lines: [' one', '-two', '+TWO', '+2b', ' three'] }], userModified: false, replaceAll: false });
  call('toolu_write', 'Write', { file_path: note, content: 'x\ny\nz\n' }, { type: 'create', filePath: note, content: 'x\ny\nz\n', structuredPatch: [], originalFile: null, userModified: false });
  call('toolu_bash', 'Bash', { command: 'npm test -- export', description: 'Run the export tests' }, 'Error: Exit code 1', true);
  call('toolu_mcp', 'mcp__linear__create_issue', { title: 'PRIVATE_TOOL_ARGUMENT' }, [{ type: 'text', text: 'ok' }]);
}
