import { isDeepStrictEqual } from 'node:util';
import { canVerifyAntigravityWorkspaceTrust, antigravityProjectSettings } from './native-workspace.mjs';
import { beforePrompt, HarnessSetupTimeout } from './harness-deadline.mjs';

// Only raised before sending user work. After dispatch, a transport error
// cannot safely start a second agent.
export class UnverifiedAntigravityEditor extends Error {}

const only = (object, keys) => object != null && typeof object === 'object' && !Array.isArray(object) &&
  Object.keys(object).every(key => keys.includes(key));

function editorGrants(grants = {}) {
  return only(grants, ['allow','ask','deny']) && Object.entries(grants).every(([decision, rules]) =>
    Array.isArray(rules) && (decision === 'deny' ? rules.length === 0 : rules.every(rule => typeof rule === 'string')));
}

function hasNoCliRules(rules = {}) {
  return only(rules, ['allow','ask','deny']) && Object.values(rules).every(values => Array.isArray(values) && !values.length);
}

export async function antigravityEditorSettings(thread, projectRoot) {
  if (Object.entries(process.env).some(([key, value]) => value && /^(AGY_|ANTIGRAVITY_)/.test(key))) return null;
  try {
    const settings = await antigravityProjectSettings(thread);
    const {profile, project, shared} = settings;
    // The editor honors project grants, but 1.5.24 did not honor the same
    // positive file grant in CLI settings.json. Leave customized profiles
    // with the native CLI.
    const compatibleProfile = only(profile, ['colorScheme','modelProvider','model','agentMode','permissions','toolPermission','trustedWorkspaces']) &&
      (!profile.modelProvider || profile.modelProvider === 'gemini') && hasNoCliRules(profile.permissions) &&
      (!profile.agentMode || ['default','auto','plan','accept-edits'].includes(profile.agentMode)) &&
      (!profile.toolPermission || profile.toolPermission === 'request-review');
    const compatibleProject = only(project, ['id','name','projectResources','permissionGrants']) &&
      only(project.projectResources ?? {}, []) && only(project.permissionGrants ?? {}, ['permissionGrants']) &&
      editorGrants(project.permissionGrants?.permissionGrants);
    const compatibleShared = only(shared, ['plugins','userSettings']) &&
      only(shared.userSettings ?? {}, ['globalPermissionGrants']) && editorGrants(shared.userSettings?.globalPermissionGrants);
    if (!compatibleProfile || !compatibleProject || !compatibleShared) return null;
    return await canVerifyAntigravityWorkspaceTrust(profile, projectRoot) ? settings : null;
  } catch { return null; }
}

function availableEditorModes(opened) {
  const list = opened?.modes?.availableModes;
  if (!Array.isArray(list)) return [];
  return list
    .map((mode) => (typeof mode === 'string' ? mode : mode?.id ?? mode?.modeId))
    .filter((id) => typeof id === 'string' && id);
}

export async function closeAntigravityEditorSession(conn, sessionId) {
  if (conn.closed) return false;
  try {
    await beforePrompt('Antigravity', 'session/close', () => conn.request('session/close', {sessionId}), undefined, 2000);
    return true;
  } catch { return false; } // The caller still shuts down the child.
}

class UnsafeAntigravityFallback extends Error {}
const unconfirmedClose = () => new UnsafeAntigravityFallback('Antigravity did not confirm session/close. The assignment was not sent.');

export async function openAntigravityEditorSession(conn, hello, request, settings, signal) {
  const unsupported = reason => new UnverifiedAntigravityEditor(reason);
  const caps = hello.agentCapabilities?.sessionCapabilities;
  if (!caps?.close || !caps.resume || hello.agentInfo?.name !== 'Antigravity ACP Server')
    throw unsupported('Antigravity cannot verify this editor session.');
  const params = {cwd:request.root, mcpServers:[]};
  // The private worktree has already passed the native policy comparison.
  // Use the checkout's eligibility checks without changing the session cwd.
  const projectRoot = request.projectRoot || request.root;
  const openedIds = new Set();
  let closingFailed = false;
  const verify = (thread) => beforePrompt('Antigravity', 'editor project verification',
    () => antigravityEditorSettings(thread, projectRoot), signal);
  try {
    signal.throwIfAborted();
    if (!settings.project.id) throw unsupported('No native project.');
    let sessionId = request.thread;
    if (!sessionId) {
      // Wait at most the setup deadline for the new ID even on stop. Without
      // it there is no way to address a close to the editor.
      const created = await beforePrompt('Antigravity', 'session/new', () => conn.request('session/new', params));
      sessionId = created?.sessionId;
      if (!sessionId)
        throw new UnsafeAntigravityFallback('Antigravity did not return a session ID for session/new. The assignment was not sent.');
      openedIds.add(sessionId);
      signal.throwIfAborted();
      // Per-session agents flush the native project binding on close. No
      // prompt has been sent. Resume this same empty conversation to use it.
      closingFailed = !await closeAntigravityEditorSession(conn, sessionId);
      openedIds.delete(sessionId);
      if (closingFailed) throw unconfirmedClose();
    }
    signal.throwIfAborted();
    // A resume can bind the conversation before acknowledging it. Its ID
    // is known, so attempt the close even after a timeout or interruption.
    openedIds.add(sessionId);
    const opened = await beforePrompt('Antigravity', 'session/resume',
      () => conn.request('session/resume', {...params, sessionId}, {
        onReply: ({result}) => { if (result?.sessionId) openedIds.add(result.sessionId); },
      }), signal);
    if (opened?.sessionId) openedIds.add(opened.sessionId);
    signal.throwIfAborted();
    const bound = await verify(sessionId);
    if (opened?.sessionId !== sessionId || !isDeepStrictEqual(bound, settings))
      throw unsupported('The editor did not confirm the native project.');
    const available = availableEditorModes(opened);
    const currentMode = opened.modes?.currentModeId;
    const explicitMode = settings.profile.agentMode === '' ? 'default' : settings.profile.agentMode;
    const setMode = async (modeId) => {
      await beforePrompt('Antigravity', 'session/set_mode',
        () => conn.request('session/set_mode', { sessionId, modeId }), signal);
      signal.throwIfAborted();
    };
    if (!explicitMode) {
      if (currentMode !== 'auto' && available.includes('auto')) await setMode('auto');
    } else if (currentMode !== explicitMode) {
      if (available.includes(explicitMode)) await setMode(explicitMode);
      else if (explicitMode !== 'auto')
        throw unsupported('The editor did not confirm the native project and mode.');
    }
    return opened;
  } catch (error) {
    const closed = await Promise.all([...openedIds].map(id => closeAntigravityEditorSession(conn, id)));
    signal.throwIfAborted();
    if (error instanceof HarnessSetupTimeout || error instanceof UnsafeAntigravityFallback) throw error;
    if (closingFailed || closed.includes(false)) throw unconfirmedClose();
    throw unsupported(error.message);
  }
}
