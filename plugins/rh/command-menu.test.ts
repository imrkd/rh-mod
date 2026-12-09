import { expect, mock, test } from 'claude-code/testing';
import { commandSuggestions } from './hooks/command-menu.js';

test('rh-mod suggests its main actions at /rh and completes the subcommand being typed', async () => {
  const at = async (text, token) => (await commandSuggestions(
    {text, token, cursor:text.length, start:text.length-token.length},
    {readTargets:() => { throw Error('Only target completion reads routes.'); }},
  )).map(s => s.text);
  expect(await at('/rh', '/rh')).toEqual(['/rh agents', '/rh usage', '/rh permissions', '/rh stop', '/rh ask', '/rh settings', '/rh help']);
  expect(await at('/rh per', 'per')).toEqual(['permissions']);
  expect(await at('/rh set', 'set')).toContain('settings');
  expect(await at('/rh qu', 'qu')).toEqual([]);
  expect(await at('/rh pref', 'pref')).toEqual([]);
  expect(await at('/rh ask Work :: per', 'per')).toEqual([]);
  expect(await at('Tell me about /rh per', 'per')).toEqual([]);
  expect(await at('/rh permissions', 'permissions')).toEqual([]);
});

test('rh-mod completes the target of /rh ask as a one-word name', async () => {
  const targets = async () => ['Codex', 'Work Claude', 'Opus reviewer'];
  const at = async (text, token) => commandSuggestions(
    {text, token, cursor:text.length, start:text.length-token.length}, {readTargets:targets});
  expect(await at('/rh ask wo', 'wo')).toEqual([{text:'work-claude', label:'/rh ask work-claude', description:'Work Claude'}]);
  expect((await at('/rh ask ', '')).map(s => s.text)).toEqual(['codex', 'work-claude', 'opus-reviewer']);
  expect(await at('/rh ask work-claude', 'work-claude')).toEqual([]);
  expect(await at('/rh ask work-claude op', 'op')).toEqual([]);
});

test('permission help and the typed command reach the project permission controls', async ($, on) => {
  mock.store(on);
  mock.clock(on);
  on('session.id', () => ({value:'permission-picker-chat'}));
  on('session.root', () => ({value:'/test/project'}));
  let readPermissions = 0;
  on('process.run', (_, e) => {
    const op = e.argv.at(-1);
    let value = [];
    if (op === 'permissions') {
      readPermissions++;
      value = {pending:[], grants:[]};
    }
    return {value:{exitCode:0,stdout:JSON.stringify(value),stderr:''}};
  });
  const help = (await $.command.run({command:'rh',args:'help'})).text;
  expect(help).toContain('/rh usage [<run>] · See Claude usage, agent tokens, allowances and costs (<run>: run ID or exact assignment text, not an agent handle)');
  expect(help).toContain('/rh permissions [<harness>] · Review waiting permissions, revoke standing approvals (optional <harness>), or pass <request-id> allow-once|deny');
  await $.command.run({command:'rh',args:'permissions'});
  expect(readPermissions).toBe(1);
});
