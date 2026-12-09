import { expect, mock, test } from 'claude-code/testing';
import { usageSummary } from './hooks/usage-text.js';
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

test('usage is a display-only command and a structured activity read, never a view', async ($, on) => {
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
  const result = await $.command.run({command:'rh',args:'usage'});
  expect(result.isTextDisplayOnly).toBe(true);
  for (const need of ['Claude · This chat', '42%', '18% used', 'Session 80% used', 'Prompt cache', '16.0k in', '≥26.7k tok', 'Input includes cache where not split.', '$0.04 reported'])
    expect(result.text).toContain(need);
  expect(result.text).not.toContain('high');
  expect(result.text).not.toMatch(/\$0\.25|\$1\.37/);
  const run = await $.command.run({command:'rh',args:'usage naming'});
  expect(run.text).toContain('Selected run');
  expect(run.text).not.toContain('Prompt cache');
  const reading = JSON.parse((await $.tool.call({tool:'mcp__rh__activity',show:'usage'})).result);
  expect(reading.tokens).toBe(26700);
  expect(reading.sessionCosts.map(row => row.text)).toEqual(['$0.04 reported']);
  expect(reading.claude.context.percent).toBe(42);
  expect(opened).toBe(0);
});

test('usage table never invents a count for a running or finished unreported turn', () => {
  const sample = (turn, active = false) => {
    const total = tally([turn], active);
    return {...total,ledger:{harnesses:[{harness:'OpenCode',models:[{model:'zai/glm-5.3',...total}]}]}};
  };
  expect(usageSummary(sample(null, true), {}, 'chat')).toContain('– in · – out · – cached');
  expect(usageSummary(sample(null), {}, 'chat')).toContain('? in · ? out · ? cached');
  expect(usageSummary(sample({input:0,cached:0,output:0}), {}, 'chat')).toContain('0 in · 0 out · 0 cached');
});
