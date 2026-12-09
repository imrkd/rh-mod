import { basename, isAbsolute, relative, resolve } from 'node:path';

// Derive a native-style standing permission rule from a harness request, or return null
// when the request must always ask (never eligible for a project-wide standing approval).
//
// Canonical rule forms:
//   - Bash(<prefix>:*)           shell command prefix (e.g. Bash(npm test:*), Bash(git status:*))
//   - Edit                       file edits within the project (excluding protected files/folders)
//   - WebFetch(domain:<host>)    HTTP/HTTPS fetch for a specific host
//   - <ToolName>                 specific tool (e.g. Read, read_file, mcp__server__tool)

const MAX_PREFIX_LEN = 60;
const MAX_RULE_LEN = 120;
const SHELL_NAMES = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'mksh', 'csh', 'tcsh', 'fish', 'hush', 'rbash',
  'busybox', 'toybox', 'cmd', 'powershell', 'pwsh',
]);

// Commands that must never receive a standing Bash(<prefix>:*) rule because a prefix would
// permit arbitrary execution, privilege escalation, destructive removal, or unrestricted egress.
const FORBIDDEN_COMMANDS = new Set([
  ...SHELL_NAMES,
  'eval', 'exec', 'source', '.', 'command', 'builtin',
  'sudo', 'doas', 'su', 'runuser', 'pkexec', 'runas',
  'env', 'xargs', 'parallel', 'nohup', 'setsid', 'nice', 'timeout', 'gtimeout', 'stdbuf',
  'caffeinate', 'time', 'watch',
  'rm', 'rmdir', 'shred', 'dd', 'mkfs', 'fdisk', 'diskutil', 'wipefs',
  'chmod', 'chown', 'chgrp', 'mount', 'umount', 'kill', 'pkill', 'killall',
  'launchctl', 'systemctl', 'service', 'crontab', 'at', 'schtasks', 'osascript', 'open', 'xdg-open',
  'awk', 'gawk', 'mawk', 'nawk', 'sed', 'gsed',
  'cd', 'pushd', 'popd',
  'curl', 'wget', 'wget2', 'ssh', 'scp', 'sftp', 'autossh', 'mosh', 'rsync',
  'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp', 'tftp',
  'tmux', 'screen', 'byobu', 'zellij',
]);

// Tools that represent shell execution, edits, fetches, or never-standing interactions.
const SHELL_TOOLS = new Set(['bash', 'run_command', 'shell', 'exec_command', 'shell_command', 'terminal']);
const EDIT_TOOLS = new Set([
  'edit', 'write', 'multiedit', 'notebookedit', 'patch', 'apply_patch',
  'write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content',
]);
const FETCH_TOOLS = new Set(['webfetch', 'read_url_content', 'fetch']);
const READ_TOOLS = new Set(['read', 'read_file', 'view_file', 'view_file_outline']);
const NEVER_STANDING_TOOLS = new Set([
  'exitplanmode', 'enterplanmode', 'askuserquestion', 'external_directory', 'doom_loop',
]);

// Protected project directories and files that native Claude Code keeps out of standing edit rules.
const PROTECTED_SEGMENTS = new Set([
  '.git', '.claude', '.vscode', '.idea', '.codex', '.opencode', '.gemini', '.agents',
]);
const PROTECTED_FILES = new Set([
  '.mcp.json', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.zshenv', '.profile',
  '.gitconfig', '.npmrc', '.netrc', '.pypirc',
]);
// Credential / sensitive directories that should never get standing Read approvals.
const SENSITIVE_READ_SEGMENTS = new Set([
  '.ssh', '.aws', '.gnupg', '.kube', '.claude', '.codex', '.gemini',
]);

const SAFE_TOKEN = /^[A-Za-z0-9_./:@+-]+$/;
const SAFE_IDENT = /^[A-Za-z0-9_.:-]+$/;
const SAFE_PACKAGE = /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/;
const SAFE_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,120}$/;

const EXEC_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx']);
const JS_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const JS_THREE_WORD = new Set(['run', 'run-script', 'exec', 'x', 'dlx']);
const JS_FORBIDDEN_SUB = new Set([
  'publish', 'unpublish', 'create', 'init', 'login', 'logout', 'token', 'access', 'owner',
  'config', 'set', 'link', 'adduser',
]);
const GIT_FORBIDDEN_SUB = new Set([
  'push', 'reset', 'clean', 'config', 'filter-branch', 'filter-repo', 'hook', 'credential',
  'submodule', 'worktree', 'clone', 'gc', 'prune', 'checkout', 'restore', 'rebase',
]);
const GIT_THREE_WORD = {
  remote: new Set(['show', 'get-url']),
  stash: new Set(['list', 'show']),
};
const SUBCOMMAND_TOOLS = new Set([
  'cargo', 'go', 'pip', 'pip3', 'ruff', 'mix', 'dotnet', 'swift', 'brew', 'composer', 'gem',
  'gradle', 'mvn', 'bazel',
]);
const SUBCOMMAND_FORBIDDEN = new Set(['publish', 'login', 'owner', 'yank', 'uninstall', 'config']);
const RUN_SUBCOMMAND_TOOLS = new Set(['poetry', 'pipenv', 'bundle']);
const CLOUD_SAFE_SUB = {
  docker: new Set(['build', 'ps', 'logs', 'images', 'inspect', 'version', 'info', 'stats']),
  podman: new Set(['build', 'ps', 'logs', 'images', 'inspect', 'version', 'info']),
  kubectl: new Set(['get', 'describe', 'logs', 'explain', 'version', 'api-resources']),
  helm: new Set(['list', 'status', 'show', 'template', 'lint', 'version']),
  terraform: new Set(['plan', 'validate', 'fmt', 'show', 'output', 'version', 'providers']),
};
const GH_THREE_WORD = {
  pr: new Set(['view', 'list', 'status', 'checks', 'diff']),
  issue: new Set(['view', 'list', 'status']),
  run: new Set(['view', 'list', 'watch']),
  repo: new Set(['view', 'list']),
  release: new Set(['view', 'list']),
  workflow: new Set(['view', 'list']),
};
const FIND_DANGEROUS_FLAGS = /^-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)$/;
const NODE_EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-r', '--require', '--import']);
const SCRIPT_INTERPRETERS = new Set(['ruby', 'perl', 'php', 'tsx', 'ts-node']);
const SCRIPT_EVAL_FLAGS = new Set(['-e', '-r', '-c', '-E', '--eval']);

const normalizeBin = (token) => basename(token).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
const isSafeIdent = (s) => typeof s === 'string' && s.length > 0 && !s.startsWith('-') && SAFE_IDENT.test(s);
const isSafeScriptTarget = (s) =>
  typeof s === 'string' && s.length > 0 && !s.startsWith('-') && !s.includes('..') && !s.includes('://') && SAFE_TOKEN.test(s);
const isSafePrefix = (prefix) =>
  Boolean(prefix) && prefix.length <= MAX_PREFIX_LEN && !/[\x00-\x1f\x7f`:*()[\]{};|&<>?$\\]/.test(prefix);

// Tokenize a single simple POSIX shell command. Returns null if the command contains any
// compound operator, pipe, redirection, substitution, expansion, newline, or unclosed quote.
function tokenizeSimpleShell(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  const tokens = [];
  let current = '';
  let inToken = false;
  let quote = null;
  let tokenHasUnquotedGlob = false;
  const firstTokenMeta = { hasUnquotedGlob: false };

  const push = () => {
    if (!inToken) return;
    if (tokens.length === 0) firstTokenMeta.hasUnquotedGlob = tokenHasUnquotedGlob;
    tokens.push(current);
    current = '';
    inToken = false;
    tokenHasUnquotedGlob = false;
  };

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\') {
        if (i + 1 >= trimmed.length) return null;
        current += trimmed[++i];
      } else if (ch === '$' || ch === '`') {
        // Variable expansion or command substitution inside double quotes.
        return null;
      } else {
        current += ch;
      }
      continue;
    }
    // Unquoted context
    if (ch === ' ' || ch === '\t') {
      push();
      continue;
    }
    if (';|&><(){}`$#!'.includes(ch)) return null;
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= trimmed.length) return null;
      current += trimmed[++i];
      inToken = true;
      continue;
    }
    if (ch === '~' && !inToken) {
      const next = trimmed[i + 1];
      // Native refuses tilde expansion variants (~user, ~+, ~-).
      if (next && next !== '/' && next !== ' ' && next !== '\t') return null;
    }
    if (ch === '*' || ch === '?' || ch === '[') tokenHasUnquotedGlob = true;
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  push();
  if (!tokens.length || firstTokenMeta.hasUnquotedGlob) return null;
  return tokens;
}

function unwrapCodexShellTokens(tokens) {
  if (!Array.isArray(tokens)) return null;
  if (tokens.length === 3 && SHELL_NAMES.has(normalizeBin(tokens[0])) && /^-[a-z]*c[a-z]*$/i.test(tokens[1]))
    return tokens[2];
  if (tokens.length === 4 && SHELL_NAMES.has(normalizeBin(tokens[0])) && /^-[a-z]*c[a-z]*$/i.test(tokens[1]) && tokens[2] === '--')
    return tokens[3];
  return null;
}

export function deriveBashRule(rawCommand, { unwrapShellWrapper = false } = {}) {
  let tokens;
  if (Array.isArray(rawCommand)) {
    if (!rawCommand.length || !rawCommand.every((t) => typeof t === 'string' && !/[\x00-\x1f\x7f]/.test(t)))
      return null;
    const unwrapped = unwrapShellWrapper ? unwrapCodexShellTokens(rawCommand) : null;
    tokens = unwrapped !== null ? tokenizeSimpleShell(unwrapped) : rawCommand;
  } else if (typeof rawCommand === 'string') {
    tokens = tokenizeSimpleShell(rawCommand);
    if (tokens && unwrapShellWrapper) {
      const unwrapped = unwrapCodexShellTokens(tokens);
      if (unwrapped !== null) tokens = tokenizeSimpleShell(unwrapped);
    }
  } else {
    return null;
  }
  if (!tokens || !tokens.length) return null;

  const cmd = tokens[0];
  if (!cmd || cmd.includes('=') || cmd.includes('..') || !SAFE_TOKEN.test(cmd)) return null;
  const bin = normalizeBin(cmd);
  if (!bin || FORBIDDEN_COMMANDS.has(bin)) return null;

  let prefix = null;

  if (bin === 'find') {
    if (tokens.slice(1).some((arg) => FIND_DANGEROUS_FLAGS.test(arg))) return null;
    prefix = cmd;
  } else if (bin === 'node') {
    if (tokens.slice(1).some((arg) => NODE_EVAL_FLAGS.has(arg))) return null;
    if (tokens[1] === '--test') prefix = cmd + ' --test';
    else if (isSafeScriptTarget(tokens[1])) prefix = cmd + ' ' + tokens[1];
  } else if (bin === 'python' || bin === 'python3') {
    if (tokens.slice(1).some((arg) => arg === '-c' || arg.startsWith('-c'))) return null;
    if (tokens[1] === '-m' && isSafeIdent(tokens[2]) && !FORBIDDEN_COMMANDS.has(tokens[2].toLowerCase()))
      prefix = cmd + ' -m ' + tokens[2];
    else if (isSafeScriptTarget(tokens[1])) prefix = cmd + ' ' + tokens[1];
  } else if (SCRIPT_INTERPRETERS.has(bin)) {
    if (tokens.slice(1).some((arg) => SCRIPT_EVAL_FLAGS.has(arg))) return null;
    if (isSafeScriptTarget(tokens[1])) prefix = cmd + ' ' + tokens[1];
  } else if (EXEC_RUNNERS.has(bin)) {
    if (tokens[1] && !tokens[1].startsWith('-') && SAFE_PACKAGE.test(tokens[1]) && !FORBIDDEN_COMMANDS.has(tokens[1].toLowerCase()))
      prefix = cmd + ' ' + tokens[1];
  } else if (JS_MANAGERS.has(bin)) {
    const sub = tokens[1];
    if (!isSafeIdent(sub)) return null;
    const subLow = sub.toLowerCase();
    if (JS_FORBIDDEN_SUB.has(subLow)) return null;
    if (JS_THREE_WORD.has(subLow)) {
      const target = tokens[2];
      if (!isSafeScriptTarget(target) || FORBIDDEN_COMMANDS.has(target.toLowerCase())) return null;
      prefix = cmd + ' ' + sub + ' ' + target;
    } else {
      prefix = cmd + ' ' + sub;
    }
  } else if (bin === 'deno') {
    const sub = tokens[1]?.toLowerCase();
    if (sub === 'task' && isSafeIdent(tokens[2])) prefix = cmd + ' task ' + tokens[2];
    else if (['test', 'check', 'lint', 'fmt', 'bench', 'doc', 'info'].includes(sub)) prefix = cmd + ' ' + tokens[1];
  } else if (bin === 'uv') {
    const sub = tokens[1]?.toLowerCase();
    if (sub === 'run' && isSafeIdent(tokens[2]) && !FORBIDDEN_COMMANDS.has(tokens[2].toLowerCase()))
      prefix = cmd + ' run ' + tokens[2];
    else if (sub === 'pip' && isSafeIdent(tokens[2]) && !SUBCOMMAND_FORBIDDEN.has(tokens[2].toLowerCase()))
      prefix = cmd + ' pip ' + tokens[2];
    else if (['sync', 'lock', 'tree', 'venv', 'version'].includes(sub)) prefix = cmd + ' ' + tokens[1];
  } else if (RUN_SUBCOMMAND_TOOLS.has(bin)) {
    const sub = tokens[1]?.toLowerCase();
    if ((sub === 'run' || sub === 'exec') && isSafeIdent(tokens[2]) && !FORBIDDEN_COMMANDS.has(tokens[2].toLowerCase()))
      prefix = cmd + ' ' + tokens[1] + ' ' + tokens[2];
    else if (isSafeIdent(tokens[1]) && !SUBCOMMAND_FORBIDDEN.has(sub)) prefix = cmd + ' ' + tokens[1];
  } else if (bin === 'git') {
    const sub = tokens[1];
    if (!isSafeIdent(sub)) return null;
    const subLow = sub.toLowerCase();
    if (GIT_FORBIDDEN_SUB.has(subLow)) return null;
    if (GIT_THREE_WORD[subLow]) {
      const sub2 = tokens[2]?.toLowerCase();
      if (sub2 && GIT_THREE_WORD[subLow].has(sub2)) prefix = cmd + ' ' + sub + ' ' + tokens[2];
      else return null;
    } else {
      prefix = cmd + ' ' + sub;
    }
  } else if (bin === 'gh') {
    const sub = tokens[1]?.toLowerCase();
    if (sub === 'status') prefix = cmd + ' status';
    else if (sub && GH_THREE_WORD[sub] && tokens[2] && GH_THREE_WORD[sub].has(tokens[2].toLowerCase()))
      prefix = cmd + ' ' + tokens[1] + ' ' + tokens[2];
  } else if (Object.hasOwn(CLOUD_SAFE_SUB, bin)) {
    const sub = tokens[1]?.toLowerCase();
    if (bin === 'docker' && sub === 'compose') {
      const sub2 = tokens[2]?.toLowerCase();
      if (['ps', 'logs', 'build', 'config', 'images'].includes(sub2)) prefix = cmd + ' compose ' + tokens[2];
    } else if (sub && CLOUD_SAFE_SUB[bin].has(sub)) {
      prefix = cmd + ' ' + tokens[1];
    }
  } else if (SUBCOMMAND_TOOLS.has(bin)) {
    const sub = tokens[1];
    if (!isSafeIdent(sub) || SUBCOMMAND_FORBIDDEN.has(sub.toLowerCase())) return null;
    if (bin === 'go' && sub.toLowerCase() === 'tool') {
      if (!isSafeIdent(tokens[2])) return null;
      prefix = cmd + ' tool ' + tokens[2];
    } else {
      prefix = cmd + ' ' + sub;
    }
  } else if (bin === 'make' || bin === 'just') {
    if (tokens.length === 1) prefix = cmd;
    else if (isSafeIdent(tokens[1]) && !tokens[1].includes('=')) prefix = cmd + ' ' + tokens[1];
  } else {
    prefix = cmd;
  }

  return isSafePrefix(prefix) ? 'Bash(' + prefix + ':*)' : null;
}

function isInsideRoot(target, root) {
  if (!target || !root) return false;
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isProtectedEditPath(target, roots) {
  const parts = target.split(/[\\/]+/).filter(Boolean);
  const leaf = parts.at(-1)?.toLowerCase() || '';
  if (PROTECTED_FILES.has(leaf)) return true;
  for (const root of roots) {
    if (!isInsideRoot(target, root)) continue;
    const relParts = relative(root, target).split(/[\\/]+/).filter(Boolean);
    if (relParts.some((seg) => PROTECTED_SEGMENTS.has(seg.toLowerCase()))) return true;
  }
  return false;
}

function isSensitiveReadPath(target) {
  const parts = target.split(/[\\/]+/).filter(Boolean);
  const leaf = parts.at(-1)?.toLowerCase() || '';
  if (PROTECTED_FILES.has(leaf)) return true;
  return parts.some((seg) => SENSITIVE_READ_SEGMENTS.has(seg.toLowerCase()));
}

function resolvePaths(rawPaths, cwd) {
  const paths = [];
  for (const raw of rawPaths) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    if (/[\x00-\x1f\x7f]/.test(raw)) return null;
    if (isAbsolute(raw)) paths.push(resolve(raw));
    else if (cwd) paths.push(resolve(cwd, raw));
    else return null;
  }
  return paths;
}

function deriveEditRule(rawPaths, context) {
  const cwd = context?.cwd || context?.projectRoot || '';
  const roots = [...new Set([context?.projectRoot, context?.cwd].filter(Boolean).map((r) => resolve(r)))];
  if (!roots.length) return null;
  const paths = resolvePaths(rawPaths, cwd);
  if (!paths || !paths.length) return null;
  for (const target of paths) {
    if (!roots.some((root) => isInsideRoot(target, root))) return null;
    if (isProtectedEditPath(target, roots)) return null;
  }
  return 'Edit';
}

function deriveFetchRule(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  try {
    const parsed = new URL(url.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    const host = parsed.hostname.toLowerCase();
    if (!host || host.length > 80 || /[\s()*:]/.test(host)) return null;
    return 'WebFetch(domain:' + host + ')';
  } catch {
    return null;
  }
}

function deriveToolRule(name, rawPaths, context) {
  if (typeof name !== 'string' || !SAFE_TOOL_NAME.test(name) || name.length > MAX_RULE_LEN) return null;
  const low = name.toLowerCase();
  if (NEVER_STANDING_TOOLS.has(low) || SHELL_TOOLS.has(low) || EDIT_TOOLS.has(low) || FETCH_TOOLS.has(low))
    return null;
  if (READ_TOOLS.has(low) && rawPaths.length) {
    const cwd = context?.cwd || context?.projectRoot || '';
    const resolved = resolvePaths(rawPaths, cwd);
    if (!resolved || resolved.some(isSensitiveReadPath)) return null;
  }
  return name;
}

function extractPaths(call, raw) {
  return [
    ...(Array.isArray(call?.locations) ? call.locations.map((l) => l?.path) : []),
    raw?.file_path,
    raw?.filePath,
    raw?.path,
    raw?.Path,
    raw?.TargetFile,
    raw?.AbsolutePath,
    raw?.FilePath,
    raw?.notebook_path,
    raw?.SourcePath,
    raw?.DestinationPath,
  ].filter((v) => typeof v === 'string' && v.trim());
}

const hasNonEmptyObject = (value) =>
  Boolean(value && typeof value === 'object' && Object.keys(value).length > 0);

// Map each harness's permission request shape to a canonical rule string, or null when the
// action must never receive a standing project approval.
export function derivePermissionRule(method, params = {}, context = {}) {
  if (!method || typeof method !== 'string') return null;

  // Never allow standing approvals for sandbox/permission widening or new .mcp.json connections.
  if (method === 'item/permissions/requestApproval' || method === 'Connect project MCP server') return null;
  if (hasNonEmptyObject(params.additionalPermissions) || hasNonEmptyObject(params.networkApprovalContext) ||
      hasNonEmptyObject(params.permissions))
    return null;

  // 1. Codex app-server
  if (method === 'item/commandExecution/requestApproval') {
    const command = params.command;
    return deriveBashRule(command, { unwrapShellWrapper: true });
  }
  if (method === 'item/fileChange/requestApproval') {
    const paths = [
      ...(Array.isArray(params.paths) ? params.paths : []),
      ...(typeof params.grantRoot === 'string' && params.grantRoot.trim() ? [params.grantRoot] : []),
    ];
    return deriveEditRule(paths, {
      projectRoot: context.projectRoot,
      cwd: params.cwd || context.cwd,
    });
  }

  // 2. Antigravity CLI native PreToolUse hook
  if (method === 'antigravity/tool') {
    const name = params.name;
    const args = params.args && typeof params.args === 'object' ? params.args : {};
    if (typeof name !== 'string' || !name) return null;
    const low = name.toLowerCase();
    if (SHELL_TOOLS.has(low)) return deriveBashRule(args.CommandLine ?? args.command);
    if (EDIT_TOOLS.has(low)) return deriveEditRule(extractPaths(null, args), context);
    if (FETCH_TOOLS.has(low)) return deriveFetchRule(args.Url ?? args.URL ?? args.url);
    return deriveToolRule(name, extractPaths(null, args), context);
  }

  // 3. Saved Claude accounts (`can_use_tool`)
  if (method === 'can_use_tool') {
    const call = params.toolCall || {};
    const raw = call.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {};
    const toolName = call.title;
    if (typeof toolName !== 'string' || !toolName) return null;
    if (raw.dangerouslyDisableSandbox === true) return null;
    const low = toolName.toLowerCase();
    if (SHELL_TOOLS.has(low)) return deriveBashRule(raw.command ?? raw.CommandLine);
    if (EDIT_TOOLS.has(low)) return deriveEditRule(extractPaths(call, raw), context);
    if (FETCH_TOOLS.has(low)) return deriveFetchRule(raw.url ?? raw.Url ?? raw.URL);
    return deriveToolRule(toolName, extractPaths(call, raw), context);
  }

  // 4. ACP (OpenCode and Antigravity editor): `session/request_permission`
  if (method === 'session/request_permission') {
    const call = params.toolCall || {};
    const raw = call.rawInput && typeof call.rawInput === 'object' ? call.rawInput : {};
    if (raw.dangerouslyDisableSandbox === true) return null;
    const metaTool = typeof call._meta?.opencode?.tool === 'string' ? call._meta.opencode.tool
      : typeof call.name === 'string' ? call.name : '';
    const lowTool = metaTool.toLowerCase();
    const kind = call.kind;
    if (NEVER_STANDING_TOOLS.has(lowTool)) return null;
    if (kind === 'execute' || SHELL_TOOLS.has(lowTool))
      return deriveBashRule(raw.command ?? raw.CommandLine ?? raw.cmd);
    if (['edit', 'delete', 'move'].includes(kind) || EDIT_TOOLS.has(lowTool))
      return deriveEditRule(extractPaths(call, raw), context);
    if (kind === 'fetch' || FETCH_TOOLS.has(lowTool))
      return deriveFetchRule(raw.url ?? raw.Url ?? raw.URL);
    const paths = extractPaths(call, raw);
    if (kind === 'read' && (!metaTool || lowTool === 'read'))
      return deriveToolRule('Read', paths, context);
    if (metaTool) return deriveToolRule(metaTool, paths, context);
    if (kind === 'search') return deriveToolRule('Search', paths, context);
    if (typeof call.title === 'string' && SAFE_TOOL_NAME.test(call.title))
      return deriveToolRule(call.title, paths, context);
    return null;
  }

  return null;
}
