// A literal path rule can cover the originating checkout and miss its linked worktree.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { openCodeWorkspace } from './opencode-workspace.mjs';
import { HarnessSetupTimeout } from './harness-deadline.mjs';

function canonical(path) {
  const resolved = resolve(path);
  try { return realpathSync(resolved); }
  catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return join(canonical(dirname(resolved)), relative(dirname(resolved), resolved));
  }
}

const contains = (a,b) => a === b || b.startsWith(a.endsWith(sep) ? a : a + sep);

// Pass individual native policy values. Preserve spaces inside file paths and
// reject a rooted glob when static comparison cannot establish equivalent scope.
export function workspaceBoundRule(rule, project, agent) {
  if (typeof rule !== 'string') return false;
  const text = rule.replace(/^[\w.-]+\((.*)\)$/s, '$1').replace(/^~\//, homedir() + '/');
  const candidates = isAbsolute(text) ? [text] : [...text.matchAll(/(?:^|[\s="'(])((?:~\/|\/)[^"'()]+)/g)].map(m => m[1]);
  const origin = canonical(project), destination = canonical(agent);
  return candidates.some(candidate => {
    const path = candidate.replace(/^~\//, homedir() + '/');
    const glob = path.search(/[?*\[{]/);
    const prefix = canonical(glob < 0 ? path : dirname(path.slice(0,glob) + 'pattern'));
    if (contains(origin, prefix) || contains(destination, prefix)) return true;
    if (glob >= 0) return contains(prefix, origin) || contains(prefix, destination);
    return contains(prefix, origin) !== contains(prefix, destination);
  });
}

function findWorkspaceRule(policy, project, agent) {
  if (typeof policy === 'string') return workspaceBoundRule(policy, project, agent) ? policy : undefined;
  if (policy && typeof policy === 'object') {
    for (const [key, value] of Object.entries(policy)) {
      if (workspaceBoundRule(key, project, agent)) return key;
      const found = findWorkspaceRule(value, project, agent);
      if (found !== undefined) return found;
    }
  }
}

export function hasWorkspaceRule(policy, project, agent) {
  return findWorkspaceRule(policy, project, agent) !== undefined;
}

const optionalStat = path => lstat(path).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

const antigravityCustomizations = ['.agents/hooks.json','.agents/mcp_config.json','.agents/plugins','.agents/agents'];

export function antigravityWorkspaceTrust(profile, cwd) {
  const trusted = profile.trustedWorkspaces ?? [];
  if (!Array.isArray(trusted) || !trusted.every(path => typeof path === 'string' && isAbsolute(path))) return null;
  return trusted.includes(cwd);
}

export async function canVerifyAntigravityWorkspaceTrust(profile, cwd) {
  const trusted = antigravityWorkspaceTrust(profile, cwd);
  if (trusted !== false) return trusted === true;
  // Preserve the checkout's conservative routing for executable customizations.
  // This is not a launch-time trust requirement. The installed 1.5.25 ACP
  // and stream-json agents load hooks and make file decisions without it.
  for (let dir = cwd; ; dir = dirname(dir)) {
    if ((await Promise.all(antigravityCustomizations.map(path => optionalStat(join(dir,path))))).some(Boolean)) return false;
    if (dir === dirname(dir)) return true;
  }
}

async function sameEntry(left, right, skipInstall = false) {
  const [a,b] = await Promise.all([optionalStat(left), optionalStat(right)]);
  if (!a || !b) return a === b;
  if (a.isSymbolicLink() || b.isSymbolicLink())
    return a.isSymbolicLink() && b.isSymbolicLink() && await realpath(left) === await realpath(right);
  if (a.isDirectory() && b.isDirectory()) {
    const [x,y] = await Promise.all([readdir(left),readdir(right)]);
    if (skipInstall) {
      for (const names of [x,y]) {
        const index = names.indexOf('node_modules');
        if (index >= 0) names.splice(index,1);
      }
    }
    if (!isDeepStrictEqual(x.sort(),y.sort())) return false;
    for (const name of x) if (!await sameEntry(join(left,name),join(right,name))) return false;
    return true;
  }
  if (!a.isFile() || !b.isFile() || a.size !== b.size || (a.mode & 0o111) !== (b.mode & 0o111)) return false;
  const [x,y] = await Promise.all([readFile(left),readFile(right)]);
  return x.equals(y);
}

async function checkOpenCodeWorkspace(request, repo, worktree, signal) {
  let origin, assigned;
  try {
    origin = await openCodeWorkspace(request.projectRoot, signal, true);
    assigned = await openCodeWorkspace(request.root, signal, false);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof HarnessSetupTimeout) throw error;
    throw Error('OpenCode could not verify its native settings in the private worktree. Use the project workspace.', {cause:error});
  }
  const {saved, ...original} = origin;
  const {saved: _ignored, ...delegated} = assigned;
  if (!isDeepStrictEqual(original,delegated))
    throw Error('OpenCode resolved different project identities or permissions in this worktree. Use the project workspace.');
  if (hasWorkspaceRule([original.agents, original.rules, saved], repo, worktree))
    throw Error('An OpenCode permission rule is bound to this checkout. Use the project workspace.');
}

async function optionalText(path) {
  return readFile(path, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
}

const isAntigravityProjectId = id => id === 'default-cli-project' ||
  typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

function antigravityConversationProject(gemini, conversation) {
  // A resumed conversation retains its original project, including when the
  // selected default changes. Read only its identity from the CLI's own index.
  let db;
  try {
    db = new DatabaseSync(join(gemini, 'antigravity-cli/conversation_summaries.db'), {readOnly:true});
    const row = db.prepare(`SELECT project_id FROM conversation_summaries
      WHERE conversation_id=? AND app_data_dir='antigravity-cli'`).get(conversation);
    const id = row?.project_id;
    if (!isAntigravityProjectId(id))
      throw Error('Missing or unrecognized CLI project ID.');
    return id;
  } catch (cause) {
    throw Error('Antigravity could not confirm the original conversation project. Use the project workspace.', {cause});
  } finally {
    db?.close();
  }
}

export async function antigravityProjectSettings(conversation) {
  // The 1.5.24 /permissions printout omits saved Project grants.
  const selectors = ['ANTIGRAVITY_APP_DATA_DIR','ANTIGRAVITY_CONFIG_REL_DIR',
    'ANTIGRAVITY_GEMINI_DIR','GEMINI_HOME','ANTIGRAVITY_EXECUTABLE_DATA_DIR',
    'ANTIGRAVITY_SIDECAR_APP_DATA_DIR'];
  const selector = selectors.find(key => process.env[key]);
  if (selector)
    throw Error(`Antigravity uses a custom profile location (${selector}). Use the project workspace to preserve its native rules.`);
  if (process.env.ANTIGRAVITY_PROJECT_ID)
    throw Error('Antigravity uses an explicit project selection (ANTIGRAVITY_PROJECT_ID). Use the project workspace to preserve its native rules.');
  const gemini = join(homedir(), '.gemini');
  const projectId = conversation ? antigravityConversationProject(gemini, conversation) :
    (await optionalText(join(gemini, 'antigravity-cli/cache/default_project_id.txt'))).trim() || 'default-cli-project';
  if (!isAntigravityProjectId(projectId))
    throw Error('Antigravity could not identify the selected project. Use the project workspace.');
  const files = ['antigravity-cli/settings.json', 'config/config.json', 'config/projects/' + projectId + '.json']
    .map(file => join(gemini,file));
  const [globalJSON, sharedJSON, projectJSON] = await Promise.all(files.map(optionalText));
  const parse = data => JSON.parse(data || '{}');
  const profile = parse(globalJSON), shared = parse(sharedJSON), project = parse(projectJSON);
  if ((conversation || projectJSON || projectId !== 'default-cli-project') && project.id !== projectId)
    throw Error('Antigravity could not confirm its native project settings. Use the project workspace.');
  return {profile, shared, project, files};
}

async function checkAntigravityWorkspace(repo, worktree, conversation) {
  const {profile, shared, project, files:[profileFile, sharedFile, projectFile]} = await antigravityProjectSettings(conversation);
  if (project.id && project.id !== 'default-cli-project' && Object.keys(project.projectResources ?? {}).length)
    throw Error(`Antigravity project ${project.id} has its own workspace resources in ${projectFile}. Use the project workspace.`);
  // Workspace trust is not a file permission rule or a requirement for the
  // verified unattended transports. Do not copy it to the new working directory.
  for (const [kind, file, policy] of [
    ['profile permission', profileFile, profile.permissions],
    ['shared grant', sharedFile, shared.userSettings?.globalPermissionGrants],
    ['project grant', projectFile, project.permissionGrants],
    ['project resource', projectFile, project.projectResources],
  ]) {
    const rule = findWorkspaceRule(policy, repo, worktree);
    if (rule !== undefined)
      throw Error(`Antigravity ${kind} rule ${JSON.stringify(rule)} in ${file} may apply differently in the private worktree. Use the project workspace.`);
  }
}

export async function checkNativeWorkspace(adapter, request, signal) {
  if (!request.projectRoot || request.projectRoot === request.root) return;
  const repo = request.repoRoot || request.projectRoot;
  const worktree = request.worktreeRoot || request.root;
  const dirs = {
    Codex:['.codex/config.toml','.codex/rules','.codex/hooks.json','.codex/hooks','.codex/agents'],
    agy:antigravityCustomizations,
    OpenCode:['opencode.json','opencode.jsonc','.opencode'],
  }[adapter] || [];
  let origin = request.projectRoot;
  for (;;) {
    const counterpart = join(worktree, relative(repo, origin));
    for (const path of dirs) {
      if (!await sameEntry(join(origin,path),join(counterpart,path), path === '.opencode'))
        throw Error((adapter === 'agy' ? 'Antigravity customizations' : adapter + ' settings') +
          ' differ in the private worktree (' + join(origin,path) +
          '). Use the project workspace to run with the originating settings.');
    }
    if (origin === repo) break;
    const parent = dirname(origin);
    if (parent === origin || relative(repo,parent).startsWith('..' + sep))
      throw Error('Could not locate the originating project settings for this worktree.');
    origin = parent;
  }
  if (adapter === 'agy') await checkAntigravityWorkspace(repo,worktree,request.thread);
  if (adapter === 'OpenCode') await checkOpenCodeWorkspace(request, repo, worktree, signal);
}

export async function checkCodexConfig(conn, request) {
  if (!request.projectRoot || request.projectRoot === request.root) return null;
  const read = cwd => conn.request('config/read', {cwd, includeLayers:true});
  const [origin, agent] = await Promise.all([read(request.projectRoot),read(request.root)]);
  const layers = r => r.layers?.map(l => [l.name.type, !!l.disabledReason]);
  if (!origin.config || !Array.isArray(origin.layers) || !Array.isArray(agent.layers) ||
      !isDeepStrictEqual(layers(origin), layers(agent)) || !isDeepStrictEqual(origin.config, agent.config))
    throw Error('Codex resolved different project settings or trust in this worktree. Use the project workspace.');
  const policies = [origin.config.permissions, origin.config.sandbox_workspace_write];
  for (const layer of origin.layers) {
    if (layer.disabledReason) continue;
    const directory = layer.name.dotCodexFolder || (layer.name.file && dirname(layer.name.file));
    if (!directory) continue;
    const rules = join(directory, 'rules');
    const files = await readdir(rules).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    for (const file of files.filter(name => name.endsWith('.rules')))
      policies.push(await readFile(join(rules,file), 'utf8'));
  }
  for (const policy of policies) {
    if (policy && hasWorkspaceRule(policy, request.repoRoot || request.projectRoot, request.worktreeRoot || request.root))
      throw Error('The Codex profile contains a path rule bound to this checkout. Use the project workspace.');
  }
  return origin;
}
