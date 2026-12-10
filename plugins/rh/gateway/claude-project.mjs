import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { profileEnv } from './claude-accounts.mjs';
import { hasWorkspaceRule, workspaceBoundRule } from './native-workspace.mjs';
import { describePermission, resolvePermissionResult } from './agent-permissions.mjs';
import { readClaudeControl, readClaudeSetup } from './claude-setup-output.mjs';

const hooksOff = JSON.stringify({ disableAllHooks: true, enabledPlugins: { 'rh@rh-mod': false } });

// Use Claude's own resolver: the local settings for a linked worktree can live
// in the main checkout. Never promote repository settings to command-line flags.
async function projectSettingsAt(cwd, dir, signal) {
  const args = [
    '--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--no-session-persistence', '--bare', '--strict-mcp-config', '--settings', hooksOff,
  ];
  try {
    const settings = await readClaudeControl(args, {
      cwd, env:profileEnv(dir), signal, timeout:12000, maxLineBytes:4 * 1024 * 1024,
    }, 'rh-mod-project', 'get_settings');
    if (!Array.isArray(settings.sources) || !settings.effective) throw Error();
    return settings;
  } catch (error) {
    if (error.code === 'OUTPUT_TOO_LARGE') throw error;
    signal.throwIfAborted();
    throw Error('Claude could not confirm the selected account’s project settings.');
  }
}

function checkoutBound(settings, dir, project, agent) {
  const bound = rule => workspaceBoundRule(rule, project, agent);
  for (const { source, settings: values } of settings.sources) {
    const permissions = values.permissions || {};
    const rules = ['allow', 'ask', 'deny'].flatMap(key => permissions[key] || []);
    for (const rule of rules) {
      const file = /^(?:Read|Edit)\((.*)\)$/.exec(rule);
      if (!file) {
        if (bound(rule)) return true;
        continue;
      }
      const path = file[1];
      if (path.startsWith('//') || path.startsWith('~/')) {
        if (bound(path)) return true;
      } else if (path.startsWith('/') && source === 'userSettings' && bound(join(dir, path.slice(1)))) return true;
      // A single slash in project/local settings is anchored at the current checkout.
    }
    if (hasWorkspaceRule(permissions.additionalDirectories, project, agent) ||
        hasWorkspaceRule(values.sandbox, project, agent)) return true;
  }
  return false;
}

async function projectServers(cwd) {
  const servers = new Map();
  for (let directory = cwd; ; directory = dirname(directory)) {
    const path = join(directory, '.mcp.json');
    try {
      const file = JSON.parse(await readFile(path, 'utf8'));
      for (const [name, config] of Object.entries(file.mcpServers || {}))
        if (!servers.has(name)) servers.set(name, { config, path });
    } catch (error) {
      if (error.code !== 'ENOENT') throw Error('Claude could not confirm the project MCP servers in ' + path);
    }
    if (dirname(directory) === directory) break;
  }
  return servers;
}

async function serverStatus(cwd, dir, name, signal) {
  try {
    // Unlike -p, this native command does not connect to an unapproved server.
    let status = '';
    await readClaudeSetup(['--settings', hooksOff, 'mcp', 'get', '--', name],
      { cwd, env: profileEnv(dir), signal, timeout: 20000, maxLineBytes:128 * 1024 },
      frame => { status ||= (frame.line ?? frame.prefix).match(/^  Status: \S+\s+(.+)$/)?.[1] || ''; });
    if (status.startsWith('Pending approval')) return 'ask';
    if (/^(Connected|Failed to connect|Connection error|Needs authentication)\b/.test(status)) return 'approved';
    return 'disabled';
  } catch {
    signal.throwIfAborted();
    return 'disabled';
  }
}

const projectScopes = settings => settings.sources.filter(s => ['projectSettings', 'localSettings'].includes(s.source));

function projectChangesProvider({ settings }) {
  if (settings.apiKeyHelper) return true;
  return Object.entries(settings.env || {}).some(([key, value]) => {
    if (!value) return false;
    if (/^CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY|AWS)$/i.test(key))
      return !/^(false|0|off|no)$/i.test(String(value));
    if (key === 'ANTHROPIC_CUSTOM_HEADERS')
      return /^(authorization|x-api-key|x-amz-|x-goog-)/im.test(value);
    return /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN)(?:_FILE_DESCRIPTOR)?$/i.test(key);
  });
}

export async function claudeLaunchSettings(request, dir, events, signal) {
  const cwd = request.root;
  const origin = request.projectRoot || cwd;
  const [agentServers, agentSettings] = await Promise.all([projectServers(cwd), projectSettingsAt(cwd, dir, signal)]);
  let servers = agentServers;
  const projectSources = projectScopes(agentSettings);
  // Auth status verifies a subscription in the account's own profile. Project
  // settings could otherwise replace that identity or redirect its API traffic.
  if (projectSources.some(projectChangesProvider))
    throw Error('This project overrides Claude authentication or its API provider. The selected subscription cannot be confirmed.');
  if (origin !== cwd) {
    const [original, sourceSettings] = await Promise.all([
      projectServers(origin), projectSettingsAt(origin, dir, signal),
    ]);
    // A server approval by name must not authorise a changed command in an agent's revision.
    const definitions = map => Object.fromEntries(Array.from(map, ([name, server]) => [name, server.config]));
    if (!isDeepStrictEqual(projectScopes(sourceSettings), projectSources) ||
        !isDeepStrictEqual(definitions(original), definitions(agentServers)))
      throw Error('Claude loaded different project settings in the worktree. Run this assignment in the project checkout.');
    if (checkoutBound(sourceSettings, dir, request.repoRoot || origin, request.worktreeRoot || cwd))
      throw Error('A Claude permission rule is bound to a checkout path. Run this assignment in the project checkout.');
    servers = original;
  }
  const disabled = [];
  for (const [name, server] of servers) {
    if (!/^[\w.-]+$/.test(name)) {
      disabled.push(name);
      continue;
    }
    const ask = async () => {
      events.activity('Waiting for your permission');
      return resolvePermissionResult(await events.permission(describePermission('Connect project MCP server', {
        reason: 'Connect project MCP server ' + name, toolCall: { locations: [{path:server.path}] },
      }), signal)).allowed;
    };
    const status = await serverStatus(origin, dir, name, signal);
    if (status === 'disabled') {
      disabled.push(name);
      continue;
    }
    // A second location can carry an additional rejection. Check it only
    // after the originating profile has authorised connecting this server.
    if (status === 'ask' && !await ask()) {
      disabled.push(name);
      continue;
    }
    if (origin !== cwd) {
      const destination = await serverStatus(cwd, dir, name, signal);
      if (destination === 'disabled' || (destination === 'ask' && status === 'approved' && !await ask()))
        disabled.push(name);
    }
  }
  return {
    enabledPlugins: { 'rh@rh-mod': false },
    ...(disabled.length ? { disabledMcpjsonServers: disabled } : {}),
  };
}
