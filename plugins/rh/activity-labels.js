// One vocabulary for what an agent is doing, whichever harness runs it. The gateway turns each
// harness's own tool call into a step here, and records the step's label. The pane wraps the
// label in the log and clips its compact status. A step is { action, target?, paths? }.
const letters = (value) => Array.from(String(value));

// What an agent is doing between its tool calls.
export const status = {
  thinking: 'Thinking',
  permission: 'Waiting for your permission',
  answer: 'Waiting for your answer',
};

// Each action's label before a target, and its label when the harness names no target.
const forms = {
  read: ['Reading ', 'Reading a file'],
  list: ['Listing ', 'Listing files'],
  search: ['Searching for ', 'Searching the project'],
  run: ['Running ', 'Running a command'],
  install: ['', 'Installing dependencies'],
  edit: ['Editing ', 'Editing a file'],
  write: ['Writing ', 'Writing a file'],
  delete: ['Deleting ', 'Deleting a file'],
  move: ['Moving ', 'Moving a file'],
  fetch: ['Fetching ', 'Fetching a page'],
  web: ['Searching the web for ', 'Searching the web'],
  delegate: ['Briefing a subagent: ', 'Briefing a subagent'],
  skill: ['Using skill ', 'Using a skill'],
  plan: ['', 'Updating its plan'],
  wait: ['', 'Waiting on a timer'],
  think: ['', status.thinking],
  tool: ['Using ', 'Using a tool'],
};
// Actions whose target is a path, clipped from the middle so the file name survives.
const pathActions = new Set(['read', 'list', 'edit', 'write', 'delete', 'move']);

const oneLine = (value, limit = Infinity) => {
  const text = letters(String(value ?? '').replace(/[\s\u0000-\u001f\u007f‪-‮⁦-⁩]+/g, ' ').trim());
  return text.length <= limit ? text.join('') : text.slice(0, limit - 1).join('').trimEnd() + '…';
};

// A tool's own identifier as words: "write_file" is "write file", "NotebookEdit" is "notebook edit".
export function humanize(name) {
  return oneLine(String(name ?? '').replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_\-.:/]+/g, ' ').toLowerCase(), 60);
}

// A path as the developer would write it from the project: relative when it is inside.
// `root` is the project directory, or the several spellings a harness may use for it.
export function relativePath(path, root) {
  const file = String(path ?? '').replaceAll('\\', '/');
  for (const spelling of [root].flat()) {
    const base = String(spelling ?? '').replaceAll('\\', '/').replace(/\/+$/, '');
    if (base && file === base) return '.';
    if (base && file.startsWith(base + '/')) return file.slice(base.length + 1);
  }
  return file;
}

export function stepLabel(step) {
  const form = forms[step?.action] || forms.tool;
  const paths = Array.isArray(step?.paths) ? step.paths.filter(Boolean) : [];
  const target = oneLine(paths.length ? paths[0] + (paths.length > 1 ? ' and ' + (paths.length - 1) + ' more' : '') : step?.target);
  return form[0] && target ? form[0] + target : form[1];
}

// The action and target a label was written from, or null for text outside the vocabulary.
export function readLabel(label) {
  const text = String(label ?? '');
  let found = null;
  for (const [action, [before, bare]] of Object.entries(forms)) {
    if (text === bare) return { action };
    if (before && text.startsWith(before) && (!found || before.length > forms[found][0].length)) found = action;
  }
  return found ? { action: found, target: text.slice(forms[found][0].length) } : null;
}

const clipEnd = (value, width) => {
  const all = letters(value);
  if (all.length <= width) return all.join('');
  return width <= 0 ? '' : all.slice(0, width - 1).join('').trimEnd() + '…';
};
function clipPath(path, width) {
  const all = letters(path);
  if (all.length <= width) return path;
  const cut = path.lastIndexOf('/');
  const name = letters(path.slice(cut + 1));
  // The name alone does not fit: keep its end, where the extension is.
  if (cut < 0 || name.length + 2 > width) return '…' + name.slice(Math.max(0, name.length - (width - 1))).join('');
  // Keep the leading directories that fit whole, so the path still says where it starts.
  let head = '';
  for (const part of path.slice(0, cut).split('/')) {
    if (letters(head + part).length + 1 + 2 + name.length > width) break;
    head += part + '/';
  }
  return head + '…/' + name.join('');
}

// A label cut to `width` cells. A path loses its middle, anything else its end.
export function clipActivity(label, width) {
  const text = String(label ?? '');
  if (letters(text).length <= width) return text;
  const read = readLabel(text);
  const before = read?.target && pathActions.has(read.action) ? forms[read.action][0] : '';
  const room = width - letters(before).length;
  return before && room >= 6 ? before + clipPath(read.target, room) : clipEnd(text, width);
}

// Every harness's tool names, in one table. Names are matched without regard to case.
const tools = {
  // Claude Code
  read: 'read', edit: 'edit', multiedit: 'edit', notebookedit: 'edit', write: 'write', bash: 'run',
  grep: 'search', glob: 'search', ls: 'list', webfetch: 'fetch', websearch: 'web', task: 'delegate',
  agent: 'delegate', todowrite: 'plan', skill: 'skill',
  // OpenCode, where it differs
  patch: 'edit', apply_patch: 'edit', list: 'list', todoread: 'plan',
  // Antigravity
  read_file: 'read', view_file: 'read', view_file_outline: 'read', write_file: 'write', write_to_file: 'write',
  replace_file_content: 'edit', multi_replace_file_content: 'edit', run_command: 'run', grep_search: 'search',
  find_by_name: 'search', list_dir: 'list', read_url_content: 'fetch', search_web: 'web',
  edit_file: 'edit', invoke_subagent: 'delegate', update_steps: 'plan', schedule: 'wait',
};
const pathKeys = ['file_path', 'filePath', 'path', 'Path', 'AbsolutePath', 'TargetFile', 'FilePath', 'notebook_path', 'DirectoryPath', 'SearchDirectory'];
const targetKeys = {
  run: ['command', 'cmd', 'CommandLine'], search: ['pattern', 'query', 'Query', 'Pattern'], fetch: ['url', 'Url', 'URL'],
  web: ['query', 'Query'], delegate: ['description', 'Role'], skill: ['skill', 'name'],
};
const firstText = (source, keys) => {
  for (const key of keys || []) if (typeof source?.[key] === 'string' && source[key].trim()) return source[key];
  return '';
};
const installs = /^(?:yarn$|(?:(?:npm|pnpm|bun)\s+(?:install|i|ci|add)|yarn\s+(?:install|add)|pip3?\s+install|uv\s+(?:sync|pip\s+install|add)|poetry\s+install|bundle\s+install|cargo\s+fetch|go\s+mod\s+download|composer\s+install)(?:\s|$))/;

// A command, URL or query is stored and shown, so a secret written on it is covered first.
// This catches the usual ways one is passed, not every way.
const HIDDEN = '•••';
const secretWord = '(?:token|secret|password|passwd|pwd|api[-_]?key|access[-_]?key|private[-_]?key|credentials?)';
const secrets = [
  // --token abc, --api-key=abc, -p abc for a password flag
  [new RegExp('(?<![\\w.-])(--?[\\w-]*' + secretWord + '[\\w-]*(?:=|\\s+))(?:"[^"]*"|\'[^\']*\'|\\S+)', 'gi'), '$1' + HIDDEN],
  // API_TOKEN=abc, password: abc, "api_key":"abc"
  [new RegExp('\\b([\\w.-]*' + secretWord + '[\\w.-]*["\']?\\s*[=:]\\s*)(?:"(?:\\\\.|[^"\\\\])*"|\'[^\']*\'|[^\\s&"\'}\\]]+)', 'gi'), '$1' + HIDDEN],
  // Authorization: Bearer abc, "authorization":"Bearer abc"
  [/\b((?:authorization|x-api-key)["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s"']+/gi, '$1' + HIDDEN],
  [/\b((?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1' + HIDDEN],
  // https://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1' + HIDDEN + '@'],
  // Signed URL query parameters: ?X-Amz-Signature=abc, &X-Goog-Signature=abc, &Signature=abc, &sig=abc
  [/([?&](?:(?:x-(?:amz|goog)-)?signature|sig)=)[^\s&"'#]+/gi, '$1' + HIDDEN],
  // Keys recognisable by their shape.
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/g, HIDDEN],
];
export function maskSecrets(value) {
  let text = String(value ?? '');
  for (const [pattern, replacement] of secrets) text = text.replace(pattern, replacement);
  return text;
}

function commandStep(command) {
  const text = oneLine(maskSecrets(command));
  return installs.test(text) ? { action: 'install' } : { action: 'run', ...(text ? { target: text } : {}) };
}
function actionStep(action, args, root) {
  if (action === 'run') return commandStep(firstText(args, targetKeys.run));
  if (pathActions.has(action)) {
    const path = relativePath(firstText(args, pathKeys), root);
    return { action, ...(path ? { paths: [path] } : {}) };
  }
  const target = oneLine(maskSecrets(firstText(args, targetKeys[action])));
  return { action, ...(target ? { target } : {}) };
}

// A step from a tool's own name and arguments. A tool no harness table names is still readable.
export function toolStep(name, args, root) {
  const action = tools[String(name ?? '').toLowerCase()];
  if (action) return actionStep(action, args, root);
  const mcp = /^mcp__(.+?)__(.+)$/.exec(String(name ?? ''));
  const words = mcp ? humanize(mcp[2]) + ' from ' + humanize(mcp[1]) : humanize(name);
  return { action: 'tool', ...(words ? { target: words } : {}) };
}

export const claudeStep = (block, root) => toolStep(block.name, block.input, root);

// Antigravity's own stream names the tool and its arguments.
export const antigravityStep = (item, root) =>
  toolStep(item.tool_name, item.tool_info?.name === item.tool_name ? item.tool_info.parameters : {}, root);

// The editor protocol OpenCode and Antigravity speak. `call` is the tool call with its updates
// merged. The tool's name decides when a table names it, otherwise the protocol's kind does.
const acpKinds = { read: 'read', edit: 'edit', delete: 'delete', move: 'move', search: 'search', execute: 'run', think: 'think', fetch: 'fetch' };
export function acpStep(call, root) {
  const located = typeof call.locations?.[0]?.path === 'string' ? call.locations[0].path : '';
  const args = { ...(call.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {}) };
  const name = call._meta?.opencode?.tool || call.name;
  const action = tools[String(name ?? '').toLowerCase()] || acpKinds[call.kind];
  if (!action) return toolStep(name || call.title, args, root);
  if (pathActions.has(action) && located) return { action, paths: [relativePath(located, root)] };
  return actionStep(action, args, root);
}

const unwrapShell = (command) => /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(String(command ?? '').trim())?.[2] ?? command;

// An item Codex's app server reports as started. Null for items that are not a step, such as a message.
export function codexStep(item, root) {
  if (item?.type === 'commandExecution') {
    const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
    const kinds = new Set(actions.map((action) => action.type));
    if (actions.length && kinds.size === 1) {
      if (kinds.has('read')) return { action: 'read', paths: actions.map((action) => relativePath(action.path, root)).filter(Boolean) };
      if (kinds.has('search') && actions.length === 1) return actionStep('search', actions[0], root);
      if (kinds.has('listFiles') && actions.length === 1) return actionStep('list', actions[0], root);
    }
    return commandStep(actions.length === 1 ? actions[0].command : unwrapShell(item.command));
  }
  if (item?.type === 'fileChange') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const kinds = new Set(changes.map((change) => change.kind?.type));
    const action = kinds.size === 1 && kinds.has('add') ? 'write' : kinds.size === 1 && kinds.has('delete') ? 'delete' : 'edit';
    return { action, paths: changes.map((change) => relativePath(change.path, root)).filter(Boolean) };
  }
  if (item?.type === 'webSearch') return actionStep('web', { query: item.query || item.action?.query }, root);
  if (item?.type === 'mcpToolCall') return toolStep('mcp__' + item.server + '__' + item.tool, {}, root);
  if (item?.type === 'dynamicToolCall') return toolStep(item.tool, {}, root);
  if (item?.type === 'collabAgentToolCall') return { action: 'delegate' };
  if (item?.type === 'imageView') return actionStep('read', { path: item.path }, root);
  return null;
}
