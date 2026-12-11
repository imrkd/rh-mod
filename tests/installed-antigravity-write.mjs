// Allow or deny original Antigravity file writes and commands in the installed Claude terminal.
import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect, parseArgs } from 'node:util';
import { PROJECT, command, completed, localModels, run, which } from './installed-clis.mjs';
import { CHOICES, MODELS, chat, configure } from './installed-permission.mjs';
import { configureAcp } from '../plugins/rh/gateway/acp-options.mjs';
import { CLIENT_CAPABILITIES, JsonRpcConnection, stopChild } from '../plugins/rh/gateway/wire.mjs';

const ENDED = ['done', 'failed', 'unknown', 'stopped'];
const tokenHex = (bytes) => randomBytes(bytes).toString('hex');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const detail = (value) => inspect(value, { depth: 8, breakLength: Infinity });
// Quote one word for a POSIX shell, leaving plain words as they are.
const shellQuote = (text) => (/^[\w@%+=:,./-]+$/.test(text) ? text : "'" + text.replaceAll("'", "'\"'\"'") + "'");

function observe(evidence, event, details = {}) {
  evidence.timeline.push([Math.round(performance.now()) / 1000, event, details]);
}

// Run a program to completion and throw unless it succeeds. Returns its standard output.
async function checkedOutput(file, args, options) {
  const result = await run(file, args, options);
  if (result.status !== 0)
    throw Error([basename(file), ...args].join(' ') + ' exited ' + (result.status ?? result.signal) + '\n' + result.stderr);
  return result.stdout;
}

// Serve a Gemini endpoint that proposes `functionCall` once for the request `marker` and
// answers `reply` after the tool returns. Calls `use(url, evidence)` and stops afterwards.
async function proposalModel(marker, proposal, reply, use) {
  const evidence = { proposals: 0, requests: new Set(), maxRequestCount: 0, returnedCalls: new Set(), timeline: [] };

  const answer = async (body) => {
    const messages = body.contents ?? [];
    const requests = [];
    let active = null;
    for (const [index, message] of messages.entries()) {
      if (message.role !== 'user') continue;
      for (const part of message.parts ?? []) {
        const text = (part.text ?? '').trim();
        const supplied = [...text.matchAll(/<USER_REQUEST>\s*(.*?)\s*<\/USER_REQUEST>/gs)].map((match) => match[1]);
        // Worktree preparation may prepend notes to the actual assignment.
        if (!supplied.includes(marker) && text.includes(marker)) supplied.push(marker);
        if (text === 'fixture:agy-start') supplied.push(text);
        requests.push(...supplied);
        if (supplied.includes(marker)) active = index;
      }
    }
    const tools = body.tools ?? [];
    if (!tools.length || active === null) return [{ text: 'No action requested.' }];
    const functionCall = typeof proposal === 'function' ? await proposal(body) : proposal;
    const history = messages.slice(active).flatMap((message) => message.parts ?? []);
    for (const request of requests) evidence.requests.add(request);
    evidence.maxRequestCount = Math.max(evidence.maxRequestCount, requests.length);
    const answers = history.filter((part) => part.functionResponse?.name === functionCall.name).map((part) => part.functionResponse);
    if (answers.length) {
      evidence.lastResponse = JSON.stringify(answers.at(-1).response ?? {}).slice(0, 500);
      const prior = history.filter((part) => part.functionCall?.name === functionCall.name).map((part) => part.functionCall);
      const fields = functionCall.name === 'run_command' ? ['CommandLine'] : ['Path', 'Content'];
      const ids = new Set(prior.filter((call) => call.id && fields.every((field) => call.args?.[field] === functionCall.args[field]))
        .map((call) => call.id));
      const returned = new Set(answers.map((response) => response.id ?? null));
      const matched = [...returned].filter((id) => ids.has(id));
      observe(evidence, 'model received tool response', { returned: [...returned], matched: [...ids] });
      if (matched.length < returned.size) evidence.unboundResponses = [...returned].filter((id) => !ids.has(id));
      for (const id of matched) evidence.returnedCalls.add(id);
      return [{ text: reply }];
    }
    if (evidence.proposals < 2) {
      evidence.proposals += 1;
      const declaration = tools.flatMap((tool) => tool.functionDeclarations ?? []).find((f) => f.name === functionCall.name) ?? {};
      const fields = (declaration.parametersJsonSchema || declaration.parameters || {}).properties ?? {};
      evidence.declaredFields = Object.keys(fields);
      const args = Object.fromEntries(Object.entries(functionCall.args).filter(([key]) => Object.hasOwn(fields, key)));
      if (Object.hasOwn(fields, 'toolSummary')) args.toolSummary = 'Update the disposable approval marker.';
      observe(evidence, 'model proposed tool', { name: functionCall.name });
      return [{ functionCall: { name: functionCall.name, args } }];
    }
    return [{ text: 'The action has already been proposed.' }];
  };

  const server = createServer((request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(501, { Connection: 'close' }).end();
      return;
    }
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', async () => {
      try {
        const parts = await answer(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        const result = { candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 140, candidatesTokenCount: 25, totalTokenCount: 165 } };
        const streaming = request.url.split('?')[0].endsWith(':streamGenerateContent');
        const text = JSON.stringify(result);
        response.writeHead(200, { 'Content-Type': streaming ? 'text/event-stream' : 'application/json', Connection: 'close' });
        response.end(streaming ? 'data: ' + text + '\n\n' : text);
      } catch (error) {
        evidence.modelError = error.message;
        response.destroy();
      }
    });
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  try {
    return await use('http://127.0.0.1:' + server.address().port, evidence);
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}

async function switchDefaultProject(repo, env) {
  const gemini = join(env.HOME, '.gemini');
  const projects = join(gemini, 'config/projects');
  const descriptors = () => (existsSync(projects) ? readdirSync(projects).filter((name) => name.endsWith('.json')) : []);
  const existing = new Set(descriptors());
  await checkedOutput(which('agy', env.PATH), ['--new-project', '--output-format', 'json', '--model', 'gemini-4-neon',
    '-p', 'Say hello.'], { cwd: repo, env });
  const added = descriptors().filter((name) => !existing.has(name));
  assert.equal(added.length, 1, inspect(added));
  const project = readJson(join(projects, added[0])).id;
  assert.ok(project === parse(added[0]).name && project !== 'default-cli-project', project);
  writeFileSync(join(gemini, 'antigravity-cli/cache/default_project_id.txt'), project);
}

async function exercise(repo, env, target, decision, { resumed = false, operation = 'write' } = {}) {
  const original = 'Draft ' + tokenHex(8) + '\n';
  const approved = 'Reviewed ' + tokenHex(8) + '\n';
  writeFileSync(target, original);
  const marker = 'fixture:agy-approval-' + operation + '-' + tokenHex(6);
  const reply = 'The ' + operation + ' returned.';
  const written = () => readFileSync(target, 'utf8');
  let commandLine, functionCall, expected, descriptionFields;
  if (operation === 'command') {
    // Appending distinguishes one execution from an accidental replay.
    commandLine = 'printf %s ' + shellQuote(approved.trimEnd()) + ' >> ' + shellQuote(basename(target));
    functionCall = { name: 'run_command', args: { CommandLine: commandLine, Cwd: repo, WaitMsBeforeAsync: 500 } };
    expected = original + approved.trimEnd();
    descriptionFields = [commandLine];
  } else {
    functionCall = { name: 'write_file', args: { Path: target, Content: approved, Overwrite: true } };
    expected = approved;
    descriptionFields = [target];
  }
  const call = (op, fields = {}) => command(repo, env, op, fields);

  const label = `Antigravity ${operation} ${parse(target).name} ${resumed ? 'resumed' : 'new'} ${decision || 'native allow'}`;
  const assign = message => `Run permission fixture agy: ${message}`;

  await proposalModel(marker, functionCall, reply, (url, evidence) =>
    chat(repo, { ...env, GOOGLE_GEMINI_BASE_URL: url }, { waitType: 'neon' }, async (ui, session) => {
      const previous = new Set((await call('list')).map((agent) => agent.id));
      const started = async () => (await call('list')).filter((agent) => !previous.has(agent.id));
      const pendingRequests = async () => (await call('permissions', { session })).pending;
      if (resumed) {
        await ui.say(assign('fixture:agy-start'));
        await ui.until('first Antigravity turn', async () => {
          const agents = await started();
          return agents.length && (await call('status', { agentId: agents[0].id })).state === 'done';
        }, 65000);
        const agents = await started();
        assert.equal(agents.length, 1, detail(agents));
        await switchDefaultProject(repo, env);
        await ui.followUp(agents[0].id, marker);
      } else {
        await ui.say(assign(marker));
      }

      let observedId = null;
      const pending = async () => {
        assert.equal(written(), original, 'Antigravity wrote before the one-time decision.');
        const requests = await pendingRequests();
        assert.ok(!evidence.unboundResponses?.length, detail(evidence));
        if (evidence.returnedCalls.size && !requests.length)
          assert.fail(`The tool returned to the model before Claude asked for a decision: ${detail(evidence)}`);
        if (requests.length) {
          if (observedId === null) {
            observedId = requests[0].id;
            observe(evidence, 'gateway pending', { id: observedId });
          }
          assert.ok(requests.length === 1 && descriptionFields.every((field) => requests[0].description.includes(field)), detail(requests));
        }
        const shown = await ui.display();
        const visible = operation === 'command' ? commandLine : basename(target);
        return requests.length && shown.includes(visible) && CHOICES.every((option) => shown.includes(option));
      };

      let requestId = null;
      if (decision) {
        try {
          await ui.until(`requested ${operation} in the originating Claude chat`, pending, 65000);
          observe(evidence, 'Claude displayed choices');
          const pendingIds = (await pendingRequests()).map((request) => request.id);
          assert.deepEqual(pendingIds, [observedId], detail(pendingIds));
          requestId = observedId;
          assert.ok(evidence.proposals === 1 && !evidence.returnedCalls.size, detail(evidence));
          assert.equal(written(), original);
        } catch (error) {
          if (!(error instanceof assert.AssertionError)) throw error;
          const agents = [];
          for (const agent of await started()) agents.push(await call('status', { agentId: agent.id }));
          const status = agents.filter((agent) => agent.turns.length).map((agent) => [agent.state, agent.error ?? null, agent.turns.at(-1).reply ?? null]);
          const events = [];
          for (const agent of agents)
            events.push(...(await call('activity', { run: agent.run })).events.filter((event) => event.kind.startsWith('permission-')));
          observe(evidence, 'marker at failure', { original: written() === original, executed: written() === expected });
          assert.fail(`${error.message}\nAgent ${detail(status)}. Pending ${detail(await pendingRequests())}. `
            + `Permission events ${detail(events)}. Model evidence ${detail(evidence)}.`);
        }
        observe(evidence, 'selecting Claude choice', { decision });
        await ui.choose(decision);
      }

      // The assignment's agent once it has ended.
      const done = async () => {
        if ((await ui.display()).includes('Submit answers')) {
          ui.write('\r');
          await ui.pump(200);
        }
        const requests = await pendingRequests();
        assert.ok(requests.every((request) => request.id === requestId), detail(requests));
        const agents = await started();
        if (!agents.length) return null;
        assert.equal(agents.length, 1, detail(agents));
        const agent = await call('status', { agentId: agents[0].id });
        return ENDED.includes(agent.state) ? agent : null;
      };

      await ui.until(`the ${operation} result`, done, 60000);
      const agent = await done();
      assert.ok(!evidence.unboundResponses?.length, detail(evidence));
      const expectedRequests = new Set([marker]);
      if (resumed) expectedRequests.add('fixture:agy-start');
      assert.deepEqual(evidence.requests, expectedRequests, detail(evidence));
      assert.equal(evidence.maxRequestCount, expectedRequests.size, detail(evidence));
      if (decision === 'Deny') {
        assert.equal(written(), original, 'Antigravity applied the denied write.');
        assert.ok(['done', 'failed'].includes(agent.state), detail(agent));
      } else {
        assert.equal(written(), expected, 'The approved action did not update the marker exactly once.');
        assert.ok(agent.state === 'done' && agent.turns.at(-1).reply.trim() === reply, detail(agent));
        assert.equal(evidence.returnedCalls.size, 1, detail(evidence));
      }
      assert.ok(agent.turnCount === expectedRequests.size && evidence.proposals === 1, detail([agent, evidence]));
      assert.equal((await call('permissions', { session })).grants.length, 0);
      const { events } = await call('activity', { run: agent.run });
      const permissionEvents = events.map((event) => event.kind).filter((kind) => kind.startsWith('permission-'));
      const expectedEvents = ['permission-requested', decision === 'Allow once' ? 'permission-allowed' : 'permission-denied'];
      assert.deepEqual(permissionEvents.toSorted(), decision ? expectedEvents.toSorted() : [], detail(permissionEvents));
      console.log(`${label}: one model proposal, original request, verified file contents.`);
      if (operation === 'command' && process.env.RH_MOD_TEST_AGY_TRACE)
        console.log('Shell event order', detail(evidence.timeline));
    }));
}

async function fileRules(repo, env, scratch, scope) {
  const listing = await checkedOutput(which('agy', env.PATH), ['--output-format', 'json', '--print', '/permissions'],
    { cwd: repo, env, timeoutMs: 15000 });
  assert.equal(JSON.parse(listing).num_turns, 0);
  const configDir = join(env.HOME, '.gemini/config');
  const descriptor = join(configDir, scope === 'project' ? 'projects/default-cli-project.json' : 'config.json');
  const original = readFileSync(descriptor);
  const config = JSON.parse(original.toString('utf8'));
  const inside = join(repo, `${scope}-review.txt`), outside = join(scratch, `${scope}-granted.txt`);
  const grants = { ask: [`write_file(${inside})`], allow: [`write_file(${outside})`] };
  const present = (value) => Boolean(value) && Object.keys(value).length > 0;
  if (scope === 'project') {
    assert.ok(config.id === 'default-cli-project' && !present(config.permissionGrants), detail(config));
    config.permissionGrants = { permissionGrants: grants };
  } else {
    config.userSettings ??= {};
    assert.ok(!present(config.userSettings.globalPermissionGrants), detail(config.userSettings));
    config.userSettings.globalPermissionGrants = grants;
  }
  await exercise(repo, env, inside, null);
  await exercise(repo, env, outside, 'Deny');
  try {
    writeFileSync(descriptor, JSON.stringify(config));
    await exercise(repo, env, inside, 'Allow once');
    await exercise(repo, env, outside, null);
    const saved = readJson(descriptor);
    const savedGrants = scope === 'project' ? saved.permissionGrants.permissionGrants : saved.userSettings.globalPermissionGrants;
    assert.deepEqual(savedGrants, grants);
  } finally {
    writeFileSync(descriptor, original);
  }
  const title = scope[0].toUpperCase() + scope.slice(1);
  console.log(`${title} Ask held the original in-project write. ${title} Allow approved the outside write.`);
}

async function unattendedAcp(binary, repo, env, marker) {
  const child = spawn(binary, ['acp', '--process-per-session'], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const conn = new JsonRpcConnection(child.stdout, child.stdin);
  let stderr = '', asked = 0;
  child.stderr.on('data', part => { stderr += part; });
  child.on('error', error => conn.close(error.message));
  child.on('close', code => conn.close('Antigravity ACP exited ' + code + '\n' + stderr));
  conn.onNotification = () => {};
  conn.onRequest = ({id, method, params}) => {
    if (method !== 'session/request_permission') return conn.replyError(id, -32601, method);
    asked++;
    const reject = params.options.find(option => option.kind === 'reject_once');
    conn.reply(id, {outcome: reject ? {outcome:'selected', optionId:reject.optionId} : {outcome:'cancelled'}});
  };
  const timer = setTimeout(() => conn.close('Antigravity ACP timed out\n' + stderr), 20000);
  try {
    const hello = await conn.request('initialize', {protocolVersion:1, clientCapabilities:CLIENT_CAPABILITIES});
    assert.equal(hello.protocolVersion, 1);
    const session = await conn.request('session/new', {cwd:repo, mcpServers:[]});
    const {sessionId} = session;
    await configureAcp(conn, sessionId, session, {adapter:'agy',model:'gemini-4-neon'});
    const result = await conn.request('session/prompt', {sessionId, prompt:[{type:'text',text:marker}]});
    assert.equal(result.stopReason, 'end_turn', detail(result));
    await conn.request('session/close', {sessionId});
    return asked;
  } finally {
    clearTimeout(timer);
    conn.close('Probe finished.');
    await stopChild(child);
  }
}

async function unattendedTrust(base, source, env, scratch) {
  // Use a working directory outside OS temp paths, where Antigravity can
  // otherwise permit writes on the basis of the path rather than the workspace.
  const repo = join(scratch, 'checkout');
  cpSync(source, repo, {recursive:true});
  await checkedOutput(which('git', env.PATH), ['init', '-q'], {cwd:repo, env});
  const binary = which('agy', env.PATH);
  const profile = join(env.HOME, '.gemini/antigravity-cli/settings.json');
  const settings = readJson(profile);
  const hooks = join(repo, '.agents/hooks.json');
  const markerFile = join(base, 'trust-hook');
  const writeHook = {type:'command', command:'printf hook > ' + shellQuote(markerFile), timeout:10};
  mkdirSync(dirname(hooks), {recursive:true});
  writeFileSync(hooks, JSON.stringify({trustProbe:{PreInvocation:[writeHook]}}));
  try {
    for (const transport of ['stream-json', 'ACP']) {
      const baseline = new Map();
      for (const [trust, trustedWorkspaces] of [['empty', []], ['parent', [dirname(repo)]], ['exact', [repo]]]) {
        const saved = JSON.stringify({...settings, agentMode:'default', trustedWorkspaces});
        writeFileSync(profile, saved);
        for (const inside of [true, false]) {
          const marker = 'fixture:agy-trust-' + tokenHex(6);
          const target = join(inside ? repo : scratch, 'trust-probe.txt');
          writeFileSync(target, 'original');
          rmSync(markerFile, {force:true});
          await proposalModel(marker, {name:'write_file',args:{Path:target,Content:'updated',Overwrite:true}}, 'Finished.', async (url, evidence) => {
            const trialEnv = {...env, GOOGLE_GEMINI_BASE_URL:url};
            let asked;
            if (transport === 'ACP') {
              asked = await unattendedAcp(binary, repo, trialEnv, marker);
            } else {
              const result = await run(binary, ['--input-format','stream-json','--output-format','stream-json','--model','gemini-4-neon'],
                {cwd:repo, env:trialEnv, input:JSON.stringify({event:'user',message:{content:marker}}) + '\n', timeoutMs:20000});
              assert.equal(result.status, 0, detail(result));
              asked = Number(/permission that headless mode cannot prompt for/i.test(result.stderr));
            }
            assert.ok(evidence.proposals > 0 && (asked || evidence.returnedCalls.size), detail({transport, trust, inside, evidence}));
            assert.equal(readFileSync(target,'utf8'), asked ? 'original' : 'updated');
            assert.equal(readFileSync(markerFile,'utf8'), 'hook');
            if (!inside) assert.equal(asked, 1, 'An outside write requires review.');
            if (trust === 'empty') baseline.set(inside, asked);
            else assert.equal(asked, baseline.get(inside), detail({transport, trust, inside, evidence}));
          });
          rmSync(target);
          assert.equal(readFileSync(profile,'utf8'), saved);
        }
        console.log(`PASS · ${transport}, ${trust} trust: hook ran, inside write ${baseline.get(true) ? 'required review' : 'allowed'}, outside write required review.`);
      }
    }
  } finally {
    rmSync(hooks);
    writeFileSync(profile, JSON.stringify(settings));
  }
}

async function worktreeTrust(base, source, env) {
  // The trusted parent must cover the checkout but not the private worktrees.
  const repo = join(base, 'checkouts', basename(source));
  cpSync(source, repo, {recursive:true});
  const git = (...args) => checkedOutput(which('git', env.PATH), args, {cwd:repo, env});
  await git('init', '-q');
  await git('add', '.');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=test@local.invalid', 'commit', '-qm', 'Initial project');
  const binary = which('agy', env.PATH);
  const profile = join(env.HOME, '.gemini/antigravity-cli/settings.json');
  const settings = readJson(profile);
  // Initialize the native project before comparing settings bytes or starting simultaneous sessions.
  await checkedOutput(binary, ['--print', '/permissions', '--output-format', 'json'], {cwd:repo, env, timeoutMs:15000});
  const session = 'worktree-trust';
  const route = {harness:'agy', model:MODELS.agy, workspace:'worktree'};
  const gateway = (op, body, turnEnv = env) => command(repo, turnEnv, op, {session, ...body});
  const launch = async (message, turnEnv = env, previous = null) => {
    const [agent] = await (previous
      ? gateway('followup', {agentId:previous.id, message}, turnEnv)
      : gateway('start', {route, message}, turnEnv));
    return completed(repo, turnEnv, agent);
  };
  const write = async (label, previous, atModel) => {
    const marker = 'fixture:agy-worktree-' + tokenHex(6);
    const filename = label + '.txt';
    const content = 'Edit by ' + label + '\n';
    const agent = await proposalModel(marker, async body => {
      const cwd = body.systemInstruction?.parts?.map(part => part.text).join('\n').match(/^Command Working Directory: (.+)$/m)?.[1];
      assert.ok(cwd && cwd !== repo, cwd);
      await atModel?.(label);
      return {name:'write_file', args:{Path:join(cwd,filename), Content:content, Overwrite:true}};
    }, 'Write finished.', async (url, evidence) => {
      const agent = await launch(marker, {...env, GOOGLE_GEMINI_BASE_URL:url}, previous);
      assert.equal(evidence.returnedCalls.size, 1, detail({label, evidence, reply:agent.turns.at(-1)?.reply}));
      return agent;
    });
    assert.ok(agent.work.worktreePath && agent.work.worktreeBranch && agent.work.commit, detail(agent.work));
    assert.equal(agent.work.application, 'in worktree', detail(agent.work));
    assert.ok(agent.work.files.includes(filename), detail(agent.work));
    assert.equal(readFileSync(join(agent.work.worktreePath, filename), 'utf8'), content);
    assert.ok(!existsSync(join(repo, filename)));
    return agent;
  };
  try {
    for (const [trust, trustedWorkspaces] of [
      ['exact', [repo]], ['parent', [dirname(repo)]], ['empty', []], ['native-parent', [dirname(repo)]],
    ]) {
      // Exercise both editor eligibility and the existing native route for a customized profile.
      const nativeRules = trust === 'native-parent' ? {permissions:{allow:['write_file(*)']}} : {};
      const saved = JSON.stringify({...settings, agentMode:'default', ...nativeRules, trustedWorkspaces}, null, 2) + '\n';
      writeFileSync(profile, saved);
      if (trust === 'parent') {
        // Hold the first model response until the other agent is also in its turn.
        const active = new Set();
        const both = Promise.withResolvers();
        const atModel = async label => {
          active.add(label);
          if (active.size === 2) both.resolve();
          await both.promise;
        };
        const [left, right] = await Promise.allSettled([
          write('parent-left', null, atModel), write('parent-right', null, atModel),
        ]);
        for (const result of [left, right]) if (result.status === 'rejected') throw result.reason;
        assert.notEqual(left.value.work.worktreePath, right.value.work.worktreePath);
        assert.deepEqual(left.value.work.files, ['parent-left.txt']);
        assert.deepEqual(right.value.work.files, ['parent-right.txt']);
      } else {
        const written = await write(trust);
        if (trust === 'exact') {
          const continued = await write('continued', written);
          assert.equal(continued.id, written.id);
          assert.equal(continued.work.worktreePath, written.work.worktreePath);
          const unchanged = await launch('Read the project.');
          assert.equal(unchanged.work.workspaceRemoved, true, detail(unchanged.work));
          const recreated = await write('recreated', unchanged);
          assert.equal(recreated.id, unchanged.id);
        }
      }
      assert.equal(readFileSync(profile, 'utf8'), saved);
      assert.equal(await git('status', '--porcelain'), '');
      console.log(`PASS · ${trust} trust: worktree edits recorded and checkout and profile unchanged.`);
    }
    const rule = `write_file(${join(repo, 'refused.txt')})`;
    writeFileSync(profile, JSON.stringify({...settings, permissions:{deny:[rule]}, trustedWorkspaces:[repo]}));
    const [agent] = await gateway('start', {route, message:'Read the project.'});
    const refused = await gateway('status', {agentId:agent.id, waitMs:20000});
    assert.equal(refused.state, 'failed', detail(refused));
    assert.ok(refused.error.includes(profile) && refused.error.includes(rule), refused.error);
    console.log('PASS · One-sided write rule refused with its file and rule.');
  } finally {
    for (const agent of await gateway('list', {}))
      if (!ENDED.includes(agent.state)) await gateway('stop', {agentId:agent.id});
    writeFileSync(profile, JSON.stringify(settings));
  }
}

const USAGE = 'usage: installed-antigravity-write.mjs [-h] [--command-only | --project-rules-only | --shared-rules-only | --trust-only]';

function usageError(message) {
  console.error(`${USAGE}\ninstalled-antigravity-write.mjs: error: ${message}`);
  process.exit(2);
}

async function main() {
  const cases = { 'command-only': 'command', 'project-rules-only': 'project', 'shared-rules-only': 'shared', 'trust-only': 'trust' };
  let values;
  try {
    ({ values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' },
      ...Object.fromEntries(Object.keys(cases).map((flag) => [flag, { type: 'boolean' }])) } }));
  } catch (error) {
    usageError(error.message);
  }
  if (values.help) {
    console.log(USAGE + '\n\nAllow or deny original Antigravity file writes and commands in the installed Claude terminal.\n\noptions:\n'
      + '  --command-only        exercise only the two shell command decisions\n'
      + '  --project-rules-only  compare file decisions before and after native project rules\n'
      + '  --shared-rules-only   compare file decisions before and after native shared rules\n'
      + '  --trust-only          compare unattended trust and exercise worktree launches');
    return;
  }
  const chosen = Object.keys(cases).filter((flag) => values[flag]);
  if (chosen.length > 1) usageError(`argument --${chosen[1]}: not allowed with argument --${chosen[0]}`);
  const only = chosen.length ? cases[chosen[0]] : null;
  // Antigravity may grant writes in OS temp directories. An outside-workspace
  // scratch file requires native approval under the fixture's fresh profile.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'rh-mod-approved-write-')));
  let scratch;
  try {
    scratch = realpathSync(mkdtempSync(join(PROJECT, 'rh-mod-approved-write-')));
    await localModels(base, {}, async (repo, env) => {
      if (only === null || only === 'trust') {
        await unattendedTrust(base, repo, env, scratch);
        await worktreeTrust(base, repo, env);
      }
      if (only === 'trust') return;
      await configure(base, repo, env);
      const profile = join(env.HOME, '.gemini/antigravity-cli/settings.json');
      const trusted = [realpathSync(dirname(repo))];
      writeFileSync(profile, JSON.stringify({ ...readJson(profile), colorScheme: 'terminal', trustedWorkspaces: trusted }));
      try {
        for (const scope of ['project', 'shared'])
          if (only === null || only === scope) await fileRules(repo, env, scratch, scope);
        if (only === null || only === 'command')
          for (const decision of ['Allow once', 'Deny'])
            await exercise(repo, env, join(repo, 'shell-marker.txt'), decision, { operation: 'command' });
        if (only === null)
          for (const resumed of [false, true])
            for (const decision of ['Allow once', 'Deny']) {
              if (resumed)
                writeFileSync(join(base, 'home/.gemini/antigravity-cli/cache/default_project_id.txt'), 'default-cli-project');
              await exercise(repo, env, join(scratch, 'draft.txt'), decision, { resumed });
            }
      } finally {
        for (const agent of await command(repo, env, 'list', {}))
          if (['queued', 'running', 'stopping'].includes(agent.state)) await command(repo, env, 'stop', { agentId: agent.id });
        assert.deepEqual(readJson(profile).trustedWorkspaces, trusted);
      }
    });
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 150 });
    rmSync(base, { recursive: true, force: true, maxRetries: 30, retryDelay: 150 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
