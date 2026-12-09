import { expect, mock, test } from 'claude-code/testing';

test('project history requires the shown project and an explicit current confirmation', async ($, on) => {
  mock.store(on);
  const clock = mock.clock(on);
  on('session.root', () => ({value:'/test/project'}));
  on("session.surfaces", () => ({value:["terminal"]}));
  on('session.id', () => ({value:'current-chat'}));
  on('ui.open', () => ({value:{isPlaced:true}}));
  let preview = {project:'/fixture/project', agents:1, turns:1, busy:false, token:'first'};
  const confirmations = [];
  on('process.run', (_, e) => {
    const op = e.argv.at(-1), body = JSON.parse(e.init.stdin);
    let value;
    if (op === 'project-history') {
      if (body.confirm !== undefined) {
        confirmations.push(body.confirm);
        if (preview.token !== body.confirm)
          return {value:{exitCode:1,stdout:'',stderr:'Project activity changed. Review the current count before clearing it.'}};
        value = {project:preview.project,cleared:preview.turns};
        preview = {...preview, agents:0, turns:0, token:'empty'};
      } else value = preview;
    } else if (op === 'catalog') value = {harnesses:[{name:'OpenCode',found:true}],skills:[]};
    else if (op === 'accounts') value = {profiles:[]};
    else if (op === 'permissions') value = {project:preview.project, grants:[], pending:[]};
    else if (op === 'quota-reading') value = {readings:[],profiles:[]};
    else if (op === 'usage') value = {sessionCosts:preview.turns ? [{harness:'OpenCode',amount:0.04,currency:'USD'}] : []};
    else value = [];
    return {value:{exitCode:0,stdout:JSON.stringify(value),stderr:''}};
  });
  await $.command.run({command:'rh',args:''});
  const pane = await $.ui.mount({plugin:'rh',component:'Pane',requestId:'rh-agents',surface:'terminal',
    viewport:{columns:120,rows:40},props:{title:'rh-mod',isFocused:true,bodyColumns:60,placement:'dock',
    scroll:{offset:0,bodyRows:30},view:{}}});
  const text = async () => JSON.stringify(await pane.drawn());
  await clock.advance(20);
  expect(await text()).toContain('$0.04 reported');
  expect(await text()).not.toContain('tok this chat');
  await pane.press({key:'settings'});
  await pane.press({key:'project-history-settings'});
  expect(await text()).toContain('/fixture/project');
  expect(await text()).toContain('1 agent and 1 turn recorded.');
  expect(await text()).toContain('This removes the saved assignments, replies, events and usage for this project.');
  expect(await text()).not.toMatch(/worktree|branch|never landed|edits will be lost/i);
  expect(await text()).not.toContain('Back to Settings');
  expect(await text()).not.toContain('stay on disk');
  await pane.press({key:'cancel-history'});
  expect(confirmations).toEqual([]);
  preview.busy = true;
  await pane.press({key:'project-history-settings'});
  expect(await pane.find({key:'confirm-history'})).toBeUndefined();
  await pane.press({key:'cancel-history'});
  preview.busy = false;
  await pane.press({key:'project-history-settings'});
  preview = {...preview,token:'updated',turns:2};
  await pane.press({key:'confirm-history'});
  expect(confirmations).toEqual(['first']);
  expect(await text()).toContain('1 agent and 2 turns recorded.');
  expect(await text()).toContain('Project activity changed');
  await pane.press({key:'confirm-history'});
  expect(confirmations).toEqual(['first','updated']);
  await clock.advance(20);
  expect(await text()).toContain('Cleared project activity for /fixture/project');
  expect(await text()).not.toContain('$0.04 reported');
  await pane.press({key:'settings'});
  await pane.press({key:'project-history-settings'});
  expect(await pane.find({key:'confirm-history'})).toBeUndefined();
  await pane.unmount();
});
