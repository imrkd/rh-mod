import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { antigravityWorkspaceTrust, canVerifyAntigravityWorkspaceTrust } from '../plugins/rh/gateway/native-workspace.mjs';
import { gatewayProject } from './support/gateway-project.mjs';

const agents = fileURLToPath(new URL('../plugins/rh/gateway/agents.mjs', import.meta.url));
const nativeFixture = fileURLToPath(new URL('./stdio-fixture.mjs', import.meta.url));
const defaultProject = 'default-cli-project';
const otherProject = '9debed8f-8e80-4c8c-bde9-1a3609c2a3da';
const session = 'editor-session';

test('Antigravity terminal trust requires an exact saved working directory', () => {
  const parent = '/checkout';
  const cwd = '/checkout/repo';
  assert.equal(antigravityWorkspaceTrust({trustedWorkspaces:[parent,cwd]}, cwd), true);
  assert.equal(antigravityWorkspaceTrust({trustedWorkspaces:[parent]}, cwd), false);
  assert.equal(antigravityWorkspaceTrust({trustedWorkspaces:[cwd]}, cwd + '-other'), false);
  assert.equal(antigravityWorkspaceTrust({trustedWorkspaces:[cwd]}, '/worktrees/repo'), false);
  assert.equal(antigravityWorkspaceTrust({}, cwd), false);
  assert.equal(antigravityWorkspaceTrust({trustedWorkspaces:cwd}, cwd), null);
  assert.equal(antigravityWorkspaceTrust({trustedWorkspaces:[cwd,'relative']}, cwd), null);
});

test('saved workspace trust is preserved for ordinary projects and checked for executable customizations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rh-mod-agy-trust-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const project = join(root, 'project');
  await mkdir(join(project,'.agents/skills'), {recursive:true});
  const profile = {colorScheme:'terminal',trustedWorkspaces:[root]};
  assert.equal(await canVerifyAntigravityWorkspaceTrust(profile, project), true);
  await writeFile(join(project,'.agents/hooks.json'), '{}');
  assert.equal(await canVerifyAntigravityWorkspaceTrust(profile, project), false);
  assert.equal(await canVerifyAntigravityWorkspaceTrust({trustedWorkspaces:[project]}, project), true);
  assert.deepEqual(profile.trustedWorkspaces, [root]);
});

// The external journal records both work delivery and editor session lifecycle.
const editorPeer = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const offeredModes = process.env.FIXTURE_EDITOR_MODES
  ? JSON.parse(process.env.FIXTURE_EDITOR_MODES)
  : undefined;
let currentModeId = process.env.FIXTURE_EDITOR_CURRENT_MODE || 'default';
for await (const line of createInterface({input:process.stdin})) {
  const {id, method, params} = JSON.parse(line);
  appendFileSync(process.env.RH_MOD_TEST_LOG, JSON.stringify({method,params}) + '\\n');
  let result = {};
  if (method === 'session/set_mode') currentModeId = params.modeId;
  if (method === 'session/prompt') {
    if (process.env.FIXTURE_EDITOR_COMPLETES !== '1') process.exit(0);
    console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{
      sessionId:params.sessionId, update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Editor answer.'}}
    }}));
    result = {stopReason:'end_turn',usage:{inputTokens:140,outputTokens:25,cachedReadTokens:40}};
  }
  if (method === 'initialize') result = {
    protocolVersion:1, agentInfo:{name:'Antigravity ACP Server',version:'1.5.24'},
    agentCapabilities:{sessionCapabilities:{close:{},resume:{}}}
  };
  if (['session/new','session/resume'].includes(method)) result = {
    sessionId:${JSON.stringify(session)},
    modes:{currentModeId, ...(offeredModes ? {availableModes:offeredModes} : {})},
    configOptions:[{id:'model',currentValue:'gemini-4-neon',options:[{value:'gemini-4-neon'}]}]
  };
  console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
}
`;

async function runAssignment(t, recordedProject, mode = 'default', workspace = 'project', complete = false, extraEnv = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rh-mod-agy-editor-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const profile = join(dir, '.gemini/antigravity-cli');
  const projects = join(dir, '.gemini/config/projects');
  const bin = join(dir, 'bin');
  const project = join(dir, 'project');
  await Promise.all([mkdir(profile,{recursive:true}), mkdir(projects,{recursive:true}), mkdir(bin), mkdir(project)]);
  for (const id of [defaultProject, otherProject])
    await writeFile(join(projects, id + '.json'), JSON.stringify({id}));
  const settings = {modelProvider:'gemini', ...(mode !== null ? {agentMode:mode} : {})};
  if (workspace === 'worktree') {
    settings.trustedWorkspaces = [project];
    await mkdir(join(project,'.agents'));
    await writeFile(join(project,'.agents','hooks.json'), '{}');
  }
  await writeFile(join(profile,'settings.json'), JSON.stringify(settings));
  const db = new DatabaseSync(join(profile,'conversation_summaries.db'));
  try {
    db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT, project_id TEXT, app_data_dir TEXT)');
    if (recordedProject)
      db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)').run(session, recordedProject, 'antigravity-cli');
  } finally { db.close(); }
  const peer = join(dir,'editor.mjs');
  await writeFile(peer, editorPeer);
  await writeFile(join(bin,'agy'), [
    '#!/bin/sh',
    'if [ "$1" = "acp" ]; then exec "$FIXTURE_NODE" "$FIXTURE_EDITOR"; fi',
    'exec "$FIXTURE_NODE" "$FIXTURE_NATIVE" agy "$@"',
  ].join('\n'), {mode:0o700});
  const log = join(dir, 'events');
  const env = {
    HOME:dir, TMPDIR:dir, CLAUDE_CONFIG_DIR:join(dir,'.claude'), RH_MOD_HOME:join(dir,'rh-mod'), PATH:bin+':/usr/bin:/bin',
    FIXTURE_NODE:process.execPath, FIXTURE_EDITOR:peer, FIXTURE_NATIVE:nativeFixture, RH_MOD_TEST_LOG:log,
    FIXTURE_EDITOR_COMPLETES: complete ? '1' : '0',
    ...extraEnv,
  };
  if (workspace === 'worktree') {
    execFileSync('git', ['init', '-q'], {cwd:project, env});
    execFileSync('git', ['add', '.'], {cwd:project, env});
    execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@local.invalid','commit','-qm','Initial'], {cwd:project, env});
  }
  const message = 'Return a second opinion.';
  const [agent] = JSON.parse(execFileSync(process.execPath, [agents,'start'], {
    cwd:project, env, encoding:'utf8', timeout:15000,
    input:JSON.stringify({message, route:{harness:'agy',model:'gemini-4-neon',workspace}, waitMs:10000}),
  }));
  const events = (await readFile(log,'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some(e => e.method === 'session/resume'), 'the editor verification was attempted');
  const deliveries = events.filter(e => e.method === 'session/prompt' || e.method === 'antigravity-prompt');
  assert.equal(deliveries.length, 1, JSON.stringify(deliveries));
  const [delivery] = deliveries;
  const delivered = delivery.params.prompt?.[0].text ?? delivery.params.message;
  if (workspace === 'worktree') {
    assert.equal(delivered.split('\n').at(-1), message);
    assert.notEqual(events.find(e => e.method === 'session/resume')?.params.cwd, project);
  } else assert.equal(delivered, message);
  return {agent, method:delivery.method, events, project, env};
}

test('Antigravity editor switches to auto mode via ACP when agentMode is unset and auto is offered', async t => {
  const offered = [{id:'default',name:'Default'}, {id:'auto',name:'Auto'}, {id:'plan',name:'Plan'}];
  const {agent, method, events, project, env} = await runAssignment(t, defaultProject, null, 'project', true, {
    FIXTURE_EDITOR_MODES: JSON.stringify(offered),
  });
  assert.equal(agent.state, 'done', agent.error);
  assert.equal(method, 'session/prompt');
  assert(!events.some(e => e.method === 'native-permissions'), 'must not run /permissions probe');
  const setModes = events.filter(e => e.method === 'session/set_mode');
  assert.deepEqual(setModes.map(e => e.params), [{sessionId:session, modeId:'auto'}]);

  // Follow-up resume also requests auto mode when the resumed session reports default.
  const [follow] = JSON.parse(execFileSync(process.execPath, [agents, 'followup'], {
    cwd:project, env, encoding:'utf8', timeout:15000,
    input:JSON.stringify({agentId:agent.id, message:'Follow up.', waitMs:10000}),
  }));
  assert.equal(follow.state, 'done', follow.error);
  const allEvents = (await readFile(env.RH_MOD_TEST_LOG, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(allEvents.filter(e => e.method === 'session/set_mode' && e.params.modeId === 'auto').length, 2);
});

test('Antigravity editor respects explicit agentMode and stays in reported mode when auto is not offered', async t => {
  const offered = [{id:'default',name:'Default'}, {id:'auto',name:'Auto'}, {id:'plan',name:'Plan'}];
  const noAuto = [{id:'default',name:'Default'}, {id:'accept-edits',name:'Accept edits'}, {id:'plan',name:'Plan'}];
  const [stay, explicitDefault, planned] = await Promise.all([
    runAssignment(t, defaultProject, null, 'project', true, { FIXTURE_EDITOR_MODES: JSON.stringify(noAuto) }),
    runAssignment(t, defaultProject, 'default', 'project', true, { FIXTURE_EDITOR_MODES: JSON.stringify(offered) }),
    runAssignment(t, defaultProject, 'plan', 'project', true, { FIXTURE_EDITOR_MODES: JSON.stringify(offered) }),
  ]);
  for (const r of [stay, explicitDefault]) {
    assert.equal(r.agent.state, 'done', r.agent.error);
    assert.equal(r.method, 'session/prompt');
    assert.deepEqual(r.events.filter(e => e.method === 'session/set_mode'), []);
  }
  assert.equal(planned.agent.state, 'done', planned.agent.error);
  assert.deepEqual(planned.events.filter(e => e.method === 'session/set_mode').map(e => e.params), [
    {sessionId:session, modeId:'plan'},
  ]);
});

test('missing or mismatched Antigravity project binding closes the editor session and falls back to native CLI', async t => {
  for (const recorded of [null, otherProject]) {
    const {agent, method, events} = await runAssignment(t, recorded);
    assert.equal(method, 'antigravity-prompt');
    assert.equal(agent.state, 'done');
    assertClosedBeforeFallback(events);
  }
});

test('losing the verified editor after dispatch leaves the outcome unknown without a replay', async t => {
  const {agent, method} = await runAssignment(t, defaultProject);
  assert.equal(method, 'session/prompt');
  assert.equal(agent.state, 'unknown');
});

test('a completed Antigravity editor turn closes the session it prompted', async t => {
  const {agent, events} = await runAssignment(t, defaultProject, 'default', 'project', true);
  assert.equal(agent.state, 'done');
  assert.equal(agent.turns.at(-1).reply, 'Editor answer.');
  assert.deepEqual(agent.usage, {input:140,cached:40,output:25});
  assert.equal(agent.usageTotal.tokens, 165);
  const promptIndex = events.findIndex(event => event.method === 'session/prompt');
  assert.deepEqual(events.slice(promptIndex).map(event => [event.method, event.params.sessionId]), [
    ['session/prompt', session], ['session/close', session],
  ]);
});

test('matching hooks in a worktree keep the trusted checkout eligible for ACP', async t => {
  const {agent, method} = await runAssignment(t, defaultProject, 'default', 'worktree');
  assert.equal(method, 'session/prompt');
  assert.equal(agent.state, 'unknown');
});

test('a matching project with a different editor mode sends user work only to the native CLI', async t => {
  const {agent, method, events} = await runAssignment(t, defaultProject, 'plan');
  assert.equal(method, 'antigravity-prompt');
  assert.equal(agent.state, 'done');
  assertClosedBeforeFallback(events);
});

function assertClosedBeforeFallback(events) {
  const resumed = events.findIndex(e => e.method === 'session/resume');
  const fallback = events.findIndex(e => e.method === 'antigravity-prompt');
  assert.deepEqual(events.slice(resumed + 1, fallback).map(e => [e.method, e.params.sessionId]), [
    ['session/close', session],
  ]);
}

test('Antigravity refuses unverifiable worktree settings before dispatch with the cause', async t => {
  const project = await gatewayProject(t);
  const refused = async (expected, env = {}) => {
    const [agent] = await project.call('start', {
      message:'Review this project.', route:{harness:'agy',model:'gemini-4-neon',workspace:'worktree'}, waitMs:8000,
    }, env);
    assert.equal(agent.state, 'failed');
    assert.equal(agent.error, expected);
  };
  await refused('Antigravity uses a custom profile location (GEMINI_HOME). Use the project workspace to preserve its native rules.',
    {GEMINI_HOME:join(project.dir,'other-profile')});
  await refused('Antigravity uses an explicit project selection (ANTIGRAVITY_PROJECT_ID). Use the project workspace to preserve its native rules.',
    {ANTIGRAVITY_PROJECT_ID:otherProject});
  const selected = '.gemini/antigravity-cli/cache/default_project_id.txt';
  const descriptor = '.gemini/config/projects/' + otherProject + '.json';
  await project.write(selected, otherProject, project.dir);
  await project.write(descriptor, JSON.stringify({id:otherProject,projectResources:{workspaces:[project.root]}}), project.dir);
  await refused(`Antigravity project ${otherProject} has its own workspace resources in ${join(project.dir,descriptor)}. Use the project workspace.`);
  await project.write(selected, defaultProject, project.dir);
  await project.write('.git/info/exclude', '.agents/hooks.json\n');
  await project.write('.agents/hooks.json', '{}');
  await refused(`Antigravity customizations differ in the private worktree (${join(project.root,'.agents/hooks.json')}). Use the project workspace to run with the originating settings.`);
  assert.deepEqual(await project.events(), [], 'No harness received an assignment.');
});
