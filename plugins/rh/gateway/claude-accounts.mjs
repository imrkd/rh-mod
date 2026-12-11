import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { claudeCodeLogin, stopChild } from './wire.mjs';
import { projectJson } from './json-projection.mjs';
import { findModel } from '../models.js';
import { dataFolder } from './data-folder.mjs';
import { hasAlternateClaudeAuth } from './claude-auth-env.mjs';
import { CLAUDE_LAST_KNOWN_MS } from '../allowance-pace.js';
import { claudePlanReadings, claudeSessionReadings, mergeClaudeWindows, unexpired } from './claude-quota.mjs';
import { signedOutMessage } from '../signed-out.js';

const exec = promisify(execFile);
// A stored sample with figures is served without asking Claude for this long. A weekly allowance does not
// move meaningfully in minutes, and every read starts a Claude process that may itself add to the load.
const sampleLifetime = 5 * 60000;
// Back off after an empty or unavailable reply. A person can retry an unavailable
// read, but does not bypass a hold after an answered, empty set of windows.
const emptyHold = 2 * 60000;
const currentAccount = 'Current Claude subscription';
const mainDir = () => resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
// Claude Code keys the system keychain login by this exact directory, so moving a profile signs it out.
const managedProfileDir = (id) => join(dataFolder(), 'claude-accounts', id);
export const accountSchema = [
  "CREATE TABLE IF NOT EXISTS claude_profiles (id TEXT PRIMARY KEY,name TEXT COLLATE NOCASE NOT NULL UNIQUE,dir TEXT NOT NULL UNIQUE,identity TEXT,state TEXT NOT NULL)",
  'CREATE TABLE IF NOT EXISTS claude_plan_samples (identity TEXT PRIMARY KEY, sampled INTEGER NOT NULL, readings TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS claude_allowance_bindings (publisher TEXT PRIMARY KEY, session TEXT NOT NULL, dir TEXT NOT NULL, identity TEXT, revoked INTEGER)',
  // Until when Claude is not asked about an identity again, after an answer without figures. Gateway calls are
  // separate processes, so the hold is stored. `status` is how that answer is shown when nothing is stored.
  "CREATE TABLE IF NOT EXISTS claude_plan_holds (identity TEXT PRIMARY KEY, until INTEGER NOT NULL, status TEXT NOT NULL)",
  // A label for the account the Claude Code session is signed in to, kept by that account's identity hash.
  'CREATE TABLE IF NOT EXISTS claude_current_names (identity TEXT PRIMARY KEY, name TEXT COLLATE NOCASE NOT NULL)',
  // Each Claude configuration folder can have a different current payer in the shared store.
  'CREATE TABLE IF NOT EXISTS claude_current_identities (dir TEXT PRIMARY KEY, identity TEXT NOT NULL)',
].join(';');

// Preserve the OS home and credential store. Only the native profile chooses the payer.
const osVariables = new Set([
  'PATH',
  'HOME',
  'USER',
  'USERNAME',
  'LOGNAME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'SHELL',
  'TMP',
  'TEMP',
  'TMPDIR',
  'LANG',
  'TZ',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_CACHE_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'DEVELOPER_DIR',
  'SDKROOT',
  'JAVA_HOME',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'VIRTUAL_ENV',
  'GOPATH',
]);
export function profileEnv(dir) {
  const env = {};
  for (const [key, value] of Object.entries(process.env))
    if (osVariables.has(key.toUpperCase()) || /^LC_[A-Z_]+$/i.test(key)) env[key] = value;
  // Claude Code keeps the default profile's login under another name once CLAUDE_CONFIG_DIR is
  // set, even to the default folder, and then reports it as signed out. The session's own
  // profile is named only when the session named it.
  const own = !process.env.CLAUDE_CONFIG_DIR && resolve(dir) === join(homedir(), '.claude');
  return {
    ...env,
    ...(own ? {} : { CLAUDE_CONFIG_DIR: dir }),
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

// With nonessential traffic disabled the CLI answers a usage request from the figures it last
// saved, however old, and never fetches new ones.
function planEnv(dir) {
  const {CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: _, ...env} = profileEnv(dir);
  return env;
}

async function inspectAuth(dir, signal) {
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(8000);
  const child = spawn('claude', ['auth', 'status', '--json'], {
    cwd:homedir(), env:profileEnv(dir), signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
    killSignal:'SIGKILL', stdio:['ignore','pipe','ignore'],
  });
  const exited = new Promise((ok, fail) => { child.once('error', fail); child.once('close', ok); });
  let data;
  try {
    // A structured signed-out response is useful even when the command exits nonzero.
    [data] = await Promise.all([projectJson(child.stdout, {
      authMethod:true, loggedIn:true, apiProvider:true, email:true, accountId:true, orgId:true,
      orgName:true, storedLoginOrganizationUuid:true, storedClaudeAiLogin:true,
    }, 16384, 'The Claude sign-in reply'), exited]);
  } catch (e) {
    if (signal?.aborted) throw signal.reason;
    if (e.code === 'ENOENT') throw Error('Install Claude Code to use this account.');
    if (e.code === 'OUTPUT_TOO_LARGE') throw e;
  } finally {
    await stopChild(child, 200, 400);
  }
  const login = claudeCodeLogin(JSON.stringify(data));
  if (!login) throw Error('Claude Code could not confirm the sign-in. Check the account again.');
  if (login.kind === 'none' || data.loggedIn === false) return { status: 'signed-out', login: null };
  if (login.kind !== 'subscription') return { status: 'other', login: null };
  if (
    data.apiProvider &&
    !['firstparty', 'anthropic'].includes(String(data.apiProvider).toLowerCase())
  )
    return { status: 'other', login: null };
  const email = typeof data.email === 'string' ? data.email.toLowerCase() : '';
  const accountId = typeof data.accountId === 'string' ? data.accountId : '';
  const account = accountId || email;
  if (!account) throw Error('Claude Code did not identify the signed-in account.');
  const identity = createHash('sha256')
    .update(JSON.stringify([account, data.orgId || null]))
    .digest('hex');
  return {
    status: 'signed-in',
    login: {
      identity,
      accountId, email, orgId:data.orgId || null, credentialOrg:data.storedLoginOrganizationUuid,
      storedLogin:data.storedClaudeAiLogin === true,
      display: [data.email || account, data.orgName || data.orgId].filter(Boolean).join(' · '),
    },
  };
}

async function signedIn(dir, signal) {
  return (await inspectAuth(dir, signal)).login;
}

// In the regular local terminal the privacy mod withholds session.identity.
// The terminal can still identify its native profile without obtaining the
// withheld fields: a first-party bearer, the profile's own transcript tree,
// and a verified stored login with no alternate credential selection.
function matchesNativeSession(proof, login) {
  if (!login?.storedLogin || typeof proof.transcriptPath !== 'string' || !isAbsolute(proof.transcriptPath) ||
      (login.credentialOrg != null && login.credentialOrg !== login.orgId)) return false;
  if (hasAlternateClaudeAuth(process.env)) return false;
  const path = relative(join(mainDir(), 'projects'), proof.transcriptPath);
  return path.endsWith('.jsonl') && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}

async function matchesSessionIdentity(proof, login, signal) {
  if (proof?.kind === 'native-profile') return matchesNativeSession(proof, login);
  if (!login || proof?.kind !== 'claude.ai' || typeof proof.accountId !== 'string' || !proof.accountId ||
      (proof.organizationId != null && proof.organizationId !== login.orgId) ||
      (login.credentialOrg != null && login.credentialOrg !== login.orgId)) return false;
  if (login.accountId) return login.accountId === proof.accountId;
  // auth status in 2.1.337 reports email and organization, not the account UUID.
  // Bridge the engine UUID to those same verified fields using the login record,
  // never the token file or the email supplied to the model in its context.
  const file = join(process.env.CLAUDE_CONFIG_DIR ? mainDir() : homedir(), '.claude.json');
  try {
    const record = JSON.parse(await readFile(file, {encoding:'utf8', signal})).oauthAccount;
    return record?.accountUuid === proof.accountId && Boolean(login.email) &&
      record.emailAddress?.toLowerCase() === login.email && (record.organizationUuid || null) === login.orgId;
  } catch { return false; }
}

// Claude Code checks for an unused limit reset itself and reports it nowhere but its own
// state file. Read its saved answer under the same conditions it applies before offering one.
const RESET_ANSWER_LIFETIME = 3 * 86400000;
async function holdsUnusedReset(dir, signal) {
  try {
    const own = !process.env.CLAUDE_CONFIG_DIR && resolve(dir) === join(homedir(), '.claude');
    const state = JSON.parse(await readFile(join(own ? homedir() : dir, '.claude.json'), {encoding:'utf8', signal}));
    const saved = state.unusedLimitResetStatusCache, now = Date.now();
    return Boolean(saved?.holdsUnusedReset === true && saved.accountUuid && saved.accountUuid === state.oauthAccount?.accountUuid &&
      saved.checkedAt <= now && now - saved.checkedAt < RESET_ANSWER_LIFETIME && now < saved.validUntil);
  } catch { return false; }
}

const knownEmptyPlanKeys = new Set([
  'five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet',
  'seven_day_oauth_apps', 'model_scoped', 'extra_usage', 'limits', 'subscription_type',
]);
function isEmptyPlan(limits) {
  if (limits == null) return true;
  return Object.entries(limits).every(([key, value]) =>
    knownEmptyPlanKeys.has(key) && (
      key === 'subscription_type'
        ? value == null || typeof value === 'string'
        : key === 'extra_usage'
          ? value == null || value.is_enabled === false
          : value == null || (Array.isArray(value) && value.length === 0)
    ));
}

// Query the CLI's native subscription meter without starting a model turn,
// loading tools or scanning the account's session history.
// An answer without figures is asked again once after a second, only when `retry` is set: the caller has nothing stored to show.
async function readPlan(dir, signal, retry) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
    deadline.throwIfAborted();
    const result = exec('claude', ['--print', '--verbose', '--input-format', 'stream-json',
      '--output-format', 'stream-json', '--no-session-persistence', '--strict-mcp-config',
      '--setting-sources', '', '--settings', '{"disableAllHooks":true}', '--tools', ''],
    {cwd:homedir(), env:planEnv(dir), timeout:10000, maxBuffer:512 * 1024, signal:deadline, killSignal:'SIGKILL'});
    result.child.stdin.on('error', () => {});
    result.child.stdin.end(JSON.stringify({type:'control_request', request_id:'rh-mod-quota',
      request:{subtype:'get_usage', skip_behaviors:true}}) + '\n');
    // Some CLI versions exit nonzero on unsupported requests but still return
    // the structured rejection. A timeout or launch error has no usable reply.
    const {stdout} = await result.catch(error => {
      if (!error.killed && typeof error.code === 'number' && error.stdout) return error;
      throw error;
    });
    let reply;
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (frame?.type === 'control_response' && frame.response?.request_id === 'rh-mod-quota') {
        reply = frame.response;
        break;
      }
    }
    const usage = reply?.subtype === 'success' && reply.response;
    if (usage?.rate_limits_available !== true) return null;
    const subscription = typeof usage.subscription_type === 'string' && usage.subscription_type.trim();
    const limits = usage.rate_limits;
    // A subscription can have no figures until the account makes a request.
    if (limits == null && !subscription) return null;
    if (limits != null && (typeof limits !== 'object' || Array.isArray(limits))) return null;
    const parsed = limits == null ? [] : claudePlanReadings(limits, Date.now());
    const rows = parsed ?? (isEmptyPlan(limits) && (attempt || subscription) ? [] : null);
    if (rows === null) return null;
    if (!rows.length && retry && !attempt && subscription) {
      await delay(1000, undefined, {signal:deadline});
      continue;
    }
    return {rows, status:rows.length ? 'ok' : 'none'};
  }
}

export function accountRegistry(db, disabled, auth) {
  const q = (sql) => db.prepare(sql);
  const isDisabled = (id) => Boolean(disabled?.isAccountDisabled(id));
  const write = fn => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
  const profiles = () => q('SELECT id,name,state FROM claude_profiles ORDER BY name').all()
    .map(p => (isDisabled(p.id) ? { ...p, disabled: true } : p));
  const lookup = (target) =>
    typeof target === 'string' &&
    q('SELECT * FROM claude_profiles WHERE id=? OR name=?').get(target, target);
  // The name shown is the one saved for the remembered identity. Reading it never starts the Claude CLI,
  // so it can lag a login change until `currentLogin` next runs.
  const currentName = () =>
    q('SELECT n.name FROM claude_current_identities c JOIN claude_current_names n ON n.identity=c.identity WHERE c.dir=?')
      .get(mainDir())?.name || '';
  const view = () => ({ profiles: profiles(), currentAccount: { name: currentName() } });
  // Ask the CLI who the session's own profile is signed in as, and remember the answer for `view`.
  // A check that fails leaves the remembered identity alone.
  async function inspectPrimary(signal) {
    const dir = mainDir(), result = await inspectAuth(dir, signal);
    if (result.login) {
      q('INSERT INTO claude_current_identities VALUES(?,?) ON CONFLICT(dir) DO UPDATE SET identity=excluded.identity').run(dir, result.login.identity);
      auth?.set('Claude', 'ready');
    } else {
      q('DELETE FROM claude_current_identities WHERE dir=?').run(dir);
      auth?.set('Claude', result.status === 'signed-out' ? 'signed out' : 'ready');
    }
    return result;
  }
  async function currentLogin(signal) {
    return (await inspectPrimary(signal)).login;
  }
  function requireId(id) {
    const p = typeof id === 'string' && q('SELECT * FROM claude_profiles WHERE id=?').get(id);
    if (!p)
      throw Error('This Claude account was disconnected. Choose an account in Harnesses.');
    return p;
  }
  async function verify(profile, signal) {
    const result = await inspectAuth(profile.dir, signal);
    const login = result.login;
    const who = login?.identity;
    // Match the stored identity when updating the sign-in state.
    const current = requireId(profile.id);
    const state = !who ? 'needs sign-in' : current.identity === who ? 'ready' : 'login changed';
    const changed = q(
      'UPDATE claude_profiles SET state=? WHERE id=? AND identity IS ?',
    ).run(state, profile.id, current.identity);
    if (!changed.changes) throw Error('This account changed. Check sign-in again.');
    return { state, display: login?.display, signedOut: result.status === 'signed-out' };
  }
  // `label` is set when the name is for the current account, which may keep the name it has.
  function accountName(value, id, label = false) {
    const name = String(value || '').trim();
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,63}$/u.test(name) ||
        /^(Claude|This Claude|Codex|OpenCode|agy|Antigravity|ACP|sonnet|opus|haiku|fable)$/i.test(name) || findModel(name))
      throw Error('Choose a distinct account name, such as Work Claude.');
    const existing = lookup(name);
    if ((existing && existing.id !== id) || (!label && name.toLowerCase() === currentName().toLowerCase()))
      throw Error('An account already uses that name.');
    return name;
  }
  async function launchLogin(dir) {
    const child = spawn('claude', ['auth', 'login', '--claudeai'], {
      cwd: homedir(), env: profileEnv(dir), stdio: 'ignore', detached: true,
    });
    await new Promise((ok, fail) => {
      child.once('error', fail);
      child.once('spawn', ok);
    });
    child.unref();
    const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
    // Each screen adds which of its own controls to choose next.
    return { message: 'Finish sign-in in your browser.',
      manual: 'CLAUDE_CONFIG_DIR=' + quote(dir) + ' claude auth login --claudeai' };
  }
  async function manage(input) {
    if (input.action === 'begin-login') {
      accountName(input.name);
      const attempt = randomUUID();
      const dir = managedProfileDir(attempt);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      // The draft belongs to the open form. Starting native sign-in does not register it.
      return { ...view(), attempt, ...await launchLogin(dir) };
    }
    if (input.action === 'add') {
      const attempt = input.attempt;
      if (attempt !== undefined && (typeof attempt !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(attempt) || input.directory))
        throw Error('Start sign-in again.');
      const id = attempt || randomUUID();
      const name = accountName(input.name, id);
      const path = attempt ? managedProfileDir(attempt) : String(input.directory || '').trim();
      if (!isAbsolute(path) && !path.startsWith('~/'))
        throw Error('Choose an absolute Claude profile folder or one under ~/.');
      const dir = await realpath(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path)
        .catch(() => { throw Error('That profile folder does not exist.'); });
      if (!(await stat(dir)).isDirectory()) throw Error('Choose a profile folder.');
      if (dir === await realpath(mainDir()).catch(() => mainDir())) throw Error('This login is already available as Claude.');
      const login = await signedIn(dir);
      if (!login) throw Error(attempt ? 'Finish sign-in in your browser, then choose Check sign-in.' :
        'This folder needs a Claude subscription sign-in before you can link it.');
      // Recheck name and directory after native auth. The insert atomically binds both to the verified identity.
      const saved = q("INSERT OR IGNORE INTO claude_profiles(id,name,dir,identity,state) VALUES(?,?,?,?,'ready')")
        .run(id, name, dir, login.identity);
      if (!saved.changes) {
        const existing = q('SELECT id,name,identity FROM claude_profiles WHERE dir=?').get(dir);
        if (!existing) throw Error('An account already uses that name.');
        if (existing.name !== name || existing.identity !== login.identity)
          throw Error('That profile folder is already connected.');
        return { ...view(), added: existing.id };
      }
      return { ...view(), added: id };
    }
    if (input.action === 'name-current') {
      // An empty name clears the label. The label is never a harness name: `lookup` and `route` do not read it.
      const name = String(input.name ?? '').trim() && accountName(input.name, undefined, true);
      const login = await currentLogin();
      if (!login) throw Error('Sign in to Claude Code with a Claude subscription to name this account.');
      if (name) q('INSERT INTO claude_current_names VALUES(?,?) ON CONFLICT(identity) DO UPDATE SET name=excluded.name').run(login.identity, name);
      else q('DELETE FROM claude_current_names WHERE identity=?').run(login.identity);
      return view();
    }
    const p = requireId(input.id);
    if (input.action === 'rename') {
      const name = accountName(input.name, p.id);
      if (!q('UPDATE OR IGNORE claude_profiles SET name=? WHERE id=?').run(name, p.id).changes)
        throw Error('An account already uses that name.');
    } else if (input.action === 'forget') {
      db.exec('BEGIN IMMEDIATE');
      try {
        q('DELETE FROM claude_profiles WHERE id=?').run(p.id);
        disabled?.forgetAccount(p.id);
        if (p.identity) q(`DELETE FROM claude_plan_samples WHERE identity=? AND NOT EXISTS
          (SELECT 1 FROM claude_profiles WHERE identity=?) AND NOT EXISTS
          (SELECT 1 FROM claude_current_identities WHERE identity=?)`).run(p.identity, p.identity, p.identity);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } else if (input.action === 'check' || input.action === 'login') {
      disabled?.requireEnabled({ profileId: p.id, account: p.name });
      if (input.action === 'check') {
        const checked = await verify(p);
        return {
          ...view(),
          message: checked.display
            ? p.name + ' · ' + ({ ready: 'Sign-in verified', 'login changed': 'Sign-in changed' }[checked.state] || 'Needs sign-in') +
              ' · ' + checked.display
            : 'Sign in to ' + p.name + ' with a Claude subscription.',
        };
      } else {
        return { ...view(), ...await launchLogin(p.dir) };
      }
    } else throw Error('Unknown account action.');
    return view();
  }
  function route(step) {
    const p = step.profileId ? requireId(step.profileId) : lookup(step.harness);
    if (p) {
      const current = requireId(p.id);
      if (current.state !== 'ready' && current.state !== 'needs sign-in')
        throw Error('Check sign-in for ' + p.name + ' in Harnesses.');
    }
    return {
      profileId: p?.id || '',
      account: p?.name || 'This Claude',
    };
  }
  async function recheckSignedOut(id, budget = 2500) {
    const profile = lookup(id);
    if (!profile || profile.state !== 'needs sign-in') return null;
    try {
      const checked = await verify(profile, AbortSignal.timeout(budget));
      if (checked.state === 'needs sign-in' && checked.signedOut)
        return signedOutMessage(profile.name, { savedClaude: true });
      if (checked.state === 'login changed')
        return 'Check sign-in for ' + profile.name + ' in Harnesses.';
      return null;
    } catch {
      return null;
    }
  }
  async function agent(route, signal) {
    if (route.profileId) {
      disabled?.requireEnabled(route);
      const p = requireId(route.profileId);
      const checked = await verify(p, signal);
      if (checked.state === 'needs sign-in' && checked.signedOut)
        throw Error(signedOutMessage(p.name, { savedClaude: true }));
      if (checked.state !== 'ready')
        throw Error(
          p.name + ' needs its original sign-in. Check Harnesses before continuing.',
        );
      return { dir: p.dir, identity: p.identity };
    }
    const dir = mainDir();
    const result = await inspectPrimary(signal);
    if (result.status === 'signed-out')
      throw Error(signedOutMessage('Claude'));
    const identity = result.login?.identity;
    if (!identity || (route.accountIdentity && route.accountIdentity !== identity))
      throw Error('The original primary Claude subscription login is required for this agent.');
    return { dir, identity };
  }
  async function checkVerification(p, signal) {
    if (p.id && isDisabled(p.id)) return { verified: false, signedOut: false };
    if (p.id) {
      const checked = await verify(p, signal);
      return {
        verified: checked.state === 'ready' && lookup(p.id)?.identity === p.identity && !isDisabled(p.id),
        signedOut: checked.state === 'needs sign-in' && checked.signedOut,
      };
    }
    const result = await inspectAuth(p.dir, signal);
    return {
      verified: result.login?.identity === p.identity,
      signedOut: result.status === 'signed-out',
    };
  }
  async function isVerified(p, signal) {
    return (await checkVerification(p, signal)).verified;
  }
  function sample(identity) {
    const row = q('SELECT sampled,readings FROM claude_plan_samples WHERE identity=?').get(identity);
    const data = row && JSON.parse(row.readings);
    return Array.isArray(data?.rows) && Array.isArray(data.sessionRows)
      ? {...data, sampled:row.sampled}
      : {rows:[], sessionRows:[], sampled:0};
  }
  const saveSample = (identity, {sampled, rows, sessionRows, sessionReset}) =>
    q(`INSERT INTO claude_plan_samples VALUES(?,?,?) ON CONFLICT(identity) DO UPDATE
      SET sampled=excluded.sampled,readings=excluded.readings`)
      .run(identity, sampled, JSON.stringify({rows, sessionRows, ...(sessionReset ? {sessionReset:true} : {})}));
  const profileFields = p => ({harness:'Claude Code', account:p.name, ...(p.id ? {profileId:p.id} : {})});
  const sampleFields = (p, status) => ({...profileFields(p), source:'plan', status});
  const visibleWindows = (stored, currentPayer) => currentPayer
    ? mergeClaudeWindows(stored.rows, stored.sessionRows) : stored.rows;
  const unread = {rows:[], status:'failed', verified:false};

  function present(rows, emptyStatus = 'failed') {
    const now = Date.now();
    rows = rows.filter(r => unexpired(r, now)).map(reading => ({
      ...reading, ...(now - reading.observedAt >= CLAUDE_LAST_KNOWN_MS ? {lastKnown:true} : {}),
    }));
    return {rows, status:!rows.length ? emptyStatus : rows.every(r => r.lastKnown) ? 'last-known' : 'ok', verified:true, checkedAt:now};
  }

  async function sessionAllowance(input) {
    const {action, session, publisher, identity: proof, limits, observedAt} = input;
    const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 128;
    if (!validId(session) || !validId(publisher)) return {accepted:false};
    const dir = mainDir();
    const binding = () => q('SELECT session,dir,identity FROM claude_allowance_bindings WHERE publisher=?').get(publisher);
    const pruneRevocations = () => q('DELETE FROM claude_allowance_bindings WHERE revoked<?').run(Date.now() - 30000);
    if (action === 'end') {
      // End does not wait for startup. Keep a short revocation marker so even
      // a still-running startup request cannot bind this publisher afterwards.
      write(() => {
        pruneRevocations();
        q(`INSERT INTO claude_allowance_bindings VALUES(?,?,?,NULL,?) ON CONFLICT(publisher)
          DO UPDATE SET identity=NULL,revoked=excluded.revoked WHERE session=excluded.session AND dir=excluded.dir`)
          .run(publisher, session, dir, Date.now());
      });
      return {accepted:true};
    }
    const owns = prior => prior?.session === session && prior.dir === dir && Boolean(prior.identity);
    if ((action !== 'bind' && action !== 'measure') || (action === 'measure' && !owns(binding())) ||
        !Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > Date.now()) return {accepted:false};
    const signal = AbortSignal.timeout(5500);
    const login = ['claude.ai', 'native-profile'].includes(proof?.kind)
      ? await currentLogin(signal).catch(() => null) : null;
    if (!await matchesSessionIdentity(proof, login, signal)) return {accepted:false};
    const incoming = claudeSessionReadings(limits, observedAt);
    const accepted = write(() => {
      const prior = binding();
      if (action === 'bind') {
        if (prior) return false;
        pruneRevocations();
        q('INSERT INTO claude_allowance_bindings VALUES(?,?,?,?,NULL)').run(publisher, session, dir, login.identity);
      } else if (!owns(prior)) {
        return false;
      } else if (prior.identity !== login.identity) {
        // The chat bound one account and the CLI is now signed in as another.
        // This binding can never accept again, so tell the chat to stop measuring.
        return 'account changed';
      }
      if (incoming.length) {
        const stored = sample(login.identity), now = Date.now();
        const merged = mergeClaudeWindows(stored.sessionRows, incoming);
        const sessionRows = merged.filter(r => unexpired(r, now));
        // A session can notice the reset before the CLI does. Prune the row,
        // but still let the next direct read look for its replacement.
        const sessionReset = stored.sessionReset || (merged.length !== sessionRows.length &&
          mergeClaudeWindows(stored.rows, merged).some(r => !unexpired(r, now)));
        saveSample(login.identity, {...stored, sessionRows, sessionReset});
      }
      return true;
    });
    if (accepted !== true) return {accepted:false, ...(accepted ? {accountChanged:true} : {})};
    const primary = {name:currentAccount};
    const siblings = q("SELECT * FROM claude_profiles WHERE identity=? AND state='ready'").all(login.identity)
      .filter(profile => !isDisabled(profile.id));
    const checked = (await Promise.all(siblings.map(async profile =>
      [profile, await isVerified(profile, signal).catch(() => false)])))
      .filter(([profile]) => !isDisabled(profile.id));
    const {rows, status, checkedAt} = present(visibleWindows(sample(login.identity), true));
    return {
      accepted, checkedAt, currentName:q('SELECT name FROM claude_current_names WHERE identity=?').get(login.identity)?.name || '',
      profiles:profiles(),
      readings:[[primary,true], ...checked].flatMap(([p, verified]) =>
        verified ? rows.map(r => ({...r, ...profileFields(p), allowance:p.name})) : []),
      samples:[[primary,true], ...checked].map(([p, verified]) => sampleFields(p, verified ? status : 'failed')),
    };
  }

  async function profileReadings(p, refresh, signal, currentPayer, alreadyVerified, probeBy) {
    if (p.id && isDisabled(p.id)) return unread;
    if (!alreadyVerified) {
      const check = await checkVerification(p, signal);
      if (!check.verified) return { ...unread, signedOut: check.signedOut };
    }
    const started = Date.now();
    let stored = sample(p.identity);
    const windows = visibleWindows(stored, currentPayer);
    const hold = q('SELECT until,status FROM claude_plan_holds WHERE identity=?').get(p.identity);
    const held = hold && hold.until > started && !(refresh && hold.status === 'failed');
    const fresh = stored.rows.length && !(currentPayer && stored.sessionReset) &&
      windows.every(r => unexpired(r, started)) && started - stored.sampled < sampleLifetime;
    let emptyStatus = held ? hold.status : 'failed';
    if (!held && (refresh || !fresh) && started < probeBy) {
      if (p.id && isDisabled(p.id)) return unread;
      const probing = AbortSignal.any([signal, AbortSignal.timeout(probeBy - started)]);
      const result = await readPlan(p.dir, probing, !windows.some(r => unexpired(r, started))).catch(() => undefined);
      if (result === undefined && probing.aborted) {
        // Cut off by the budget; keep the already-verified payer's rows without rechecking.
        stored = sample(p.identity);
      } else {
        // Holds are keyed by the same payer as figures, and an unbudgeted probe failure
        // may mean sign-out. Recheck before writing or returning stored rows.
        let recheck;
        try {
          recheck = await checkVerification(p, signal);
        } catch {
          // A budget timeout during recheck skips writing the probe reply without hiding verified rows.
          recheck = signal.aborted ? null : { verified: false, signedOut: false };
        }
        if (recheck && !recheck.verified) return { ...unread, signedOut: recheck.signedOut };
        stored = recheck && result !== undefined ? write(() => {
          const latest = sample(p.identity);
          if (result?.rows.length) {
            const sampled = Math.max(latest.sampled, result.rows[0].observedAt);
            const rows = mergeClaudeWindows(latest.rows, result.rows).filter(r => unexpired(r, sampled));
            const sessionRows = latest.sessionRows.filter(r => unexpired(r, sampled));
            const updated = {rows, sessionRows, sampled};
            saveSample(p.identity, updated);
            q('DELETE FROM claude_plan_holds WHERE identity=?').run(p.identity);
            return updated;
          }
          emptyStatus = result ? 'none' : 'failed';
          // Do not put a payer back on hold if another call succeeded while this one was running.
          if (latest.sampled <= started)
            q('INSERT INTO claude_plan_holds VALUES(?,?,?) ON CONFLICT(identity) DO UPDATE SET until=excluded.until,status=excluded.status')
              .run(p.identity, Date.now() + emptyHold, emptyStatus);
          return latest;
        }) : sample(p.identity);
      }
    }
    if (p.id && isDisabled(p.id)) return unread;
    const current = p.id ? lookup(p.id) : p;
    if (current?.state !== 'ready' || current.identity !== p.identity) return unread;
    return present(visibleWindows(stored, currentPayer), emptyStatus);
  }
  async function primaryProfile(signal) {
    // Resolve the login in the native profile with the same isolated
    // environment used by the allowance read and by Claude agents.
    const result = await inspectPrimary(signal).catch(() => null);
    if (!result) return { profile: null, signedOut: false };
    return {
      profile: result.login ? {dir:mainDir(), state:'ready', identity:result.login.identity, name:currentAccount} : null,
      signedOut: result.status === 'signed-out',
    };
  }
  // Resolves to {readings, samples}, with one sample per profile that was asked.
  async function planReadings(refresh, budget = 28000) {
    // Leave room to verify the payer and return its cached rows even if the
    // allowance request itself consumed its whole budget.
    const probeBy = Date.now() + budget - Math.min(1000, Math.floor(budget / 3));
    const signal = AbortSignal.timeout(budget);
    const { profile: primary, signedOut: primarySignedOut } = await primaryProfile(signal);
    const ready = q("SELECT * FROM claude_profiles WHERE state='ready' ORDER BY name").all()
      .filter(profile => !isDisabled(profile.id));
    const signedOutProfiles = q("SELECT * FROM claude_profiles WHERE state='needs sign-in' ORDER BY name").all()
      .filter(profile => !isDisabled(profile.id));
    const rows = [], samples = [];
    let checkedAt = Date.now();
    if (primary) ready.unshift(primary);
    else if (primarySignedOut) samples.push({ ...sampleFields({name:currentAccount}, 'signed out'), error: signedOutMessage('Claude') });
    else samples.push(sampleFields({name:currentAccount}, 'failed'));
    for (const p of signedOutProfiles) {
      samples.push({ ...sampleFields(p, 'signed out'), error: signedOutMessage(p.name, { savedClaude: true }) });
    }
    const payers = new Map();
    for (const p of ready) {
      if (!payers.has(p.identity)) payers.set(p.identity, []);
      payers.get(p.identity).push(p);
    }
    // Several verified profiles can share a payer. Sample it once, trying an
    // alternate only when the first profile cannot supply a reading.
    const groups = [...payers.values()];
    for (let i = 0; i < groups.length; i += 3) {
      const results = await Promise.all(groups.slice(i,i+3).map(async group => {
        let best = unread;
        const checked = new Map();
        for (const p of group) {
          if (p.id && isDisabled(p.id)) continue;
          const reading = await profileReadings(p, refresh, signal, p.identity === primary?.identity, p === primary, probeBy)
            .catch(() => unread);
          checked.set(p, { verified: reading.verified, signedOut: Boolean(reading.signedOut) });
          if (reading.rows.length) { best = reading; break; }
          if (reading.status === 'none') best = reading;
          else if (!best.verified && reading.verified) best = reading;
        }
        await Promise.all(group.filter(p => !checked.has(p) && !(p.id && isDisabled(p.id))).map(async p =>
          checked.set(p, await checkVerification(p, signal).catch(() => ({ verified: false, signedOut: false })))));
        return {best, checked};
      }));
      for (const [j, {best, checked}] of results.entries()) {
        for (const profile of groups[i+j]) {
          if (profile.id && isDisabled(profile.id)) continue;
          if (profile === primary) checkedAt = best.checkedAt ?? Date.now();
          const status = checked.get(profile) || { verified: false, signedOut: false };
          if (status.verified) {
            samples.push(sampleFields(profile, best.status));
          } else if (status.signedOut) {
            samples.push({
              ...sampleFields(profile, 'signed out'),
              error: signedOutMessage(profile.id ? profile.name : 'Claude', { savedClaude: Boolean(profile.id) }),
            });
            continue;
          } else {
            samples.push(sampleFields(profile, 'failed'));
            continue;
          }
          for (const reading of best.rows)
            rows.push({...reading, ...profileFields(profile), allowance:profile.name});
          if (await holdsUnusedReset(profile.dir, signal)) rows.push({window:'resets', limitResets:1, observedAt:Date.now(), ...profileFields(profile), allowance:profile.name});
        }
      }
    }
    return {readings:rows, samples, checkedAt};
  }
  return { view, lookup, manage, route, recheckSignedOut, agent, planReadings, sessionAllowance, inspectPrimary };
}
