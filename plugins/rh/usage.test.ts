import { expect, mock, test } from 'claude-code/testing';
import { addTurnUsage, emptyUsage } from './token-usage.js';

const split = {input:16000,cached:2400,output:2100}, unsplit = {inputTotal:7400,output:1200};
const tally = (turns, active = false) => {
  const usage = emptyUsage();
  for (const turn of turns) addTurnUsage(usage, turn, active);
  return usage;
};
const stats = {
  ...tally([split, unsplit, null]),
  ledger:{unsplitInput:true,harnesses:[
    {harness:'Codex',models:[{model:'gpt-6.2-sol',...tally([split])}]},
    {harness:'OpenCode',models:[{model:'zai/glm-5.3',...tally([unsplit,null])}]},
  ]},
  sessionCosts:[{harness:'Codex',currency:'USD',amount:0.25},{harness:'OpenCode',currency:'USD',amount:0.04}],
};
const readings = [{harness:'Codex', window:'session', usedPercent:80}];

test('usage is a structured activity read, never a view', async ($, on) => {
  mock.store(on);
  on('session.root', () => ({value:'/test/project'}));
  on('session.id', () => ({value:'usage-chat'}));
  on('session.usage', () => ({value:{
    cost:{usd:1.37}, context:{tokens:84210,window:200000,percent:42},
    rateLimits:[{kind:'five_hour',percentUsed:18}], promptCache:{isWarm:true},
  }}));
  let opened = 0;
  on('ui.open', () => { opened++; return {value:{isPlaced:true}}; });
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    const value = op === 'usage' ? stats : op === 'quota-reading' ? {readings}
      : op === 'accounts' ? {} : op === 'list' ? [{id:'aaaa1111',run:'naming',brief:'Naming'}] : [];
    return {value:{exitCode:0,stdout:JSON.stringify(value),stderr:''}};
  });
  const reading = JSON.parse((await $.tool.call({tool:'mcp__rh__activity',show:'usage'})).result);
  expect(reading.tokens).toBe(26700);
  expect(reading.sessionCosts.map(row => row.text)).toEqual(['$0.04 reported']);
  expect(reading.claude.context.percent).toBe(42);
  expect(opened).toBe(0);
});
