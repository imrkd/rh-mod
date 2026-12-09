import { expect, mock, test } from 'claude-code/testing';
import { renderText } from './test-render-text.js';

test('Settings manages named agents and only revokes the selected standing permission', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  on('session.id', () => ({value:'settings-chat'}));
  on('session.root', () => ({value:'/test/project'}));
  on('session.surfaces', () => ({value:['terminal']}));
  let placed = true, online = true;
  on('ui.open', () => ({value:{isPlaced:placed}}));
  let grants = [
    {id:'one', adapter:'Codex', label:'Default Codex profile', project:'/test/project', rule:'Bash(npm test:*)'},
    {id:'two', adapter:'Claude', label:'Work', project:'/test/project/sub', rule:'Read'},
  ];
  const model = {harness:'Codex',model:'gpt-6.2-sol',alias:'Sol',efforts:['medium','high']};
  let lastRevoke, route;
  on('process.run', (_, e) => {
    const cmd = e.argv.at(-1), body = JSON.parse(e.init.stdin || '{}');
    let value;
    if (cmd === 'permissions') {
      if (body.revoke) {
        lastRevoke = body;
        grants = grants.filter(g => g.id !== body.revoke);
      }
      value = {project:'/test/project', pending:[{id:'pending'}], grants};
    }
    if (cmd === 'catalog') value = {harnesses:[{name:'Codex',found:true}]};
    if (cmd === 'agent-models' || cmd === 'list-models') value = {models:online ? [model] : [], sources:{Codex:'picker'}};
    if (cmd === 'start') {
      route = body.route;
      value = [{id:'a41c1111',harness:'Codex',model:model.model,state:'done',brief:body.message}];
    }
    return {value:{exitCode:0,stdout:JSON.stringify(value ?? []),stderr:''}};
  });
  const command = args => $.command.run({command:'rh',args});
  const create = async name => JSON.parse((await $.tool.call({tool:'mcp__rh__create_named_agent',name,
    harness:model.harness,model:model.model,effort:'high'})).result);
  expect((await create('Stop')).error).toContain('/rh command');
  expect((await create('Sol')).error).toContain('model type');
  expect((await create('Reviewer')).agent_type).toBe('rh:reviewer');
  expect(route).toBeUndefined();
  expect((await command('ask reviewer Read the API')).text).toContain('GPT-6.2-Sol');
  expect(route).toEqual({harness:'Codex',model:'gpt-6.2-sol',adapter:'Codex',exactModel:true,effort:'high'});

  await command('settings');
  const pane = await $.ui.mount({plugin:'rh', component:'Pane', requestId:'rh-agents', surface:'terminal',
    viewport:{columns:120,rows:48}, props:{title:'rh-mod',isFocused:true,bodyColumns:58,placement:'dock',scroll:{offset:0,bodyRows:38},view:{}}});
  const text = async () => renderText(await pane.drawn(), 58).join('\n');
  expect(await text()).toContain('Codex · GPT-6.2-Sol · high effort');
  expect(await text()).toMatch(/^ Claude · Work · Read · sub +Revoke ›$/m);
  expect(await pane.find({key:'revoke-pending'})).toBeUndefined();
  await pane.press({key:'revoke-one'});
  expect(lastRevoke).toEqual({session:'settings-chat',revoke:'one'});
  expect(await pane.find({key:'revoke-one'})).toBeUndefined();

  await pane.press({key:'named-agent-reviewer'});
  await pane.select({key:'named-effort',value:'medium'});
  await pane.press({key:'named-save'});
  expect(await text()).toContain('GPT-6.2-Sol · medium effort');

  await pane.press({key:'named-add'});
  await pane.input({key:'named-name',kind:'change',text:'Docs writer'});
  await pane.select({key:'named-harness',value:'harness:Codex'});
  await pane.select({key:'named-model',value:model.model});
  await pane.press({key:'named-save'});
  expect(await pane.find({key:'named-agent-docs-writer'})).toBeDefined();

  await pane.press({key:'named-agent-reviewer'});
  await pane.press({key:'named-delete'});
  await pane.press({key:'named-confirm-delete'});
  expect(await pane.find({key:'named-agent-reviewer'})).toBeUndefined();
  expect(await pane.find({key:'revoke-two'})).toBeDefined();

  online = false;
  await command('settings');
  expect(await text()).toContain('Unavailable');
  expect((await command('ask docs-writer Read the guide')).text).toContain('unavailable');
  await pane.unmount();
  placed = false;
  const settings = await command('settings');
  expect(settings.isTextDisplayOnly).toBe(true);
  expect(settings.text).toContain('docs-writer · Codex · GPT-6.2-Sol · default effort · Unavailable');
});

test('Settings uses OpenCode model variants for effort choices, refuses unsupported efforts, and flags saved ones to fix', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  on('session.id', () => ({value:'oc-settings-chat'}));
  on('session.root', () => ({value:'/test/project'}));
  on('session.surfaces', () => ({value:['desktop']}));
  on('ui.open', () => ({value:{isPlaced:true}}));
  const glm: { harness: string; model: string; name: string; efforts?: string[] } = {harness:'OpenCode', model:'opencode-go/glm-5.4', name:'GLM 5.4'};
  const step = {harness:'OpenCode', model:'opencode-go/step-5', name:'Step 5', efforts:[]};
  on('process.run', (_, e) => {
    const cmd = e.argv.at(-1);
    const value = cmd === 'permissions' ? {project:'/test/project', pending:[], grants:[]}
      : cmd === 'catalog' ? {harnesses:[{name:'OpenCode', found:true}]}
      : cmd === 'agent-models' || cmd === 'list-models' ? {models:[glm, step], sources:{OpenCode:'picker'}}
      : [];
    return {value:{exitCode:0, stdout:JSON.stringify(value), stderr:''}};
  });
  // Save a named agent with "xhigh" before OpenCode reports GLM 5.4's actual variants.
  expect(JSON.parse((await $.tool.call({
    tool:'mcp__rh__create_named_agent', name:'test', harness:'OpenCode', model:'opencode-go/glm-5.4', effort:'xhigh',
  })).result).agent_type).toBe('rh:test');
  // Now OpenCode reports GLM 5.4's real variants (low, high, max).
  glm.efforts = ['low', 'high', 'max'];

  // Saving an unsupported effort via tool is refused for both a variant-listed model and a zero-variant model.
  const badGlm = JSON.parse((await $.tool.call({
    tool:'mcp__rh__create_named_agent', name:'bad-glm', harness:'OpenCode', model:'opencode-go/glm-5.4', effort:'xhigh',
  })).result);
  expect(badGlm.error).toContain('default, low, high, max');
  const badStep = JSON.parse((await $.tool.call({
    tool:'mcp__rh__create_named_agent', name:'bad-step', harness:'OpenCode', model:'opencode-go/step-5', effort:'high',
  })).result);
  expect(badStep.error).toContain('does not offer effort choices');

  // Launching the broken saved named agent explains that its effort needs fixing in Settings.
  const launchErr = (await $.command.run({command:'rh', args:'ask test Review this'})).text;
  expect(launchErr).toContain('xhigh');
  expect(launchErr).toContain('Settings');

  await $.command.run({command:'rh', args:'settings'});
  const pane = await $.ui.mount({plugin:'rh', component:'Pane', requestId:'rh-agents', surface:'desktop',
    viewport:{columns:100, rows:44}, props:{title:'rh-mod', isFocused:true, bodyColumns:58, placement:'dock', scroll:{offset:0, bodyRows:38}, view:{}}});
  const drawnText = async () => renderText(await pane.drawn(), 58).join(' ').replace(/\s+/g, ' ');
  // The saved broken effort is flagged clearly on the Settings tab.
  expect(await drawnText()).toContain('Effort not offered — edit to fix');
  // Open editor for "test": shows warning, refuses saving xhigh, and offers only OpenCode's reported variants.
  await pane.press({key:'named-agent-test'});
  const effortSelect = await pane.find({type:'Select', key:'named-effort'});
  expect(effortSelect.props.options.map(o => o.value)).toEqual(['xhigh', 'default', 'low', 'high', 'max']);
  expect(await drawnText()).toContain('“xhigh” effort is not offered by this model');
  await pane.press({key:'named-save'});
  expect(await drawnText()).toContain('default, low, high, max');
  // Fixing the effort to an offered variant succeeds and clears the warning.
  await pane.select({key:'named-effort', value:'high'});
  await pane.press({key:'named-save'});
  expect(await drawnText()).not.toContain('Effort not offered');
  expect(await drawnText()).toContain('OpenCode · GLM 5.4 · high effort');

  // Adding a new named agent on Step 5 offers only "default" effort.
  await pane.press({key:'named-add'});
  await pane.select({key:'named-harness', value:'harness:OpenCode'});
  await pane.select({key:'named-model', value:'opencode-go/step-5'});
  const stepSelect = await pane.find({type:'Select', key:'named-effort'});
  expect(stepSelect.props.options.map(o => o.value)).toEqual(['default']);
  await pane.unmount();
});
