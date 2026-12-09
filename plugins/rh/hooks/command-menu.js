import { code } from './markdown.js';

export const settingsDescription = 'Manage named agents and standing permissions, or clear project history';
export const commands = [
  ['', '', 'Open Harnesses or check active agents'],
  ['agents', ' [<handle>]', 'See what agents are doing and what they returned'],
  ['usage', ' [<run>]', 'See Claude usage, agent tokens, allowances and costs', 'See Claude usage, agent tokens, allowances and costs (<run>: run ID or exact assignment text, not an agent handle)'],
  ['permissions', ' [<harness>]', 'Review waiting permissions, revoke standing approvals, or reply by ID', 'Review waiting permissions, revoke standing approvals (optional <harness>), or pass <request-id> allow-once|deny'],
  ['stop', ' <handle>', 'Stop an agent in this chat'],
  ['ask', ' <target> [MODEL ::] [on <effort>] <task>', 'Start an agent'],
  ['settings', '', settingsDescription],
  ['help', '', 'Show rh-mod commands'],
];
const spelling = (name, args = '') => '/rh' + (name ? ' ' + name : '') + args;
export const commandHint = '[' + commands.slice(1).map(([name]) => name).join(' | ') + ']';

export function commandHelp({markdown = false} = {}) {
  return commands.map(([name, args, description, help = description]) =>
    (markdown ? '- ' + code(spelling(name, args)) : spelling(name, args)) + ' · ' + help).join('\n');
}

// A name as one word so a typed command can refer to it.
export const targetSlug = name => String(name).trim().toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');

export async function commandSuggestions({text, token, start, cursor}, {readTargets, stopTargets}) {
  if (cursor !== text.length) return [];
  if (start === 0 && token.toLowerCase() === '/rh')
    return commands.slice(1).map(([name, , description]) => ({text:spelling(name), description}));

  const before = text.slice(0, start);
  const prefix = token.toLowerCase();
  if (/^\/rh[ \t]+stop[ \t]+$/i.test(before)) return prefix ? stopTargets(prefix) : [];
  if (/^\/rh[ \t]+ask[ \t]+$/i.test(before)) {
    return (await readTargets()).map(name => [targetSlug(name), name])
      .filter(([slug]) => slug.startsWith(prefix) && slug !== prefix)
      .map(([slug, name]) => ({text:slug, label:spelling('ask', ' ' + slug), description:name}));
  }
  if (!/^\/rh[ \t]+$/i.test(before)) return [];
  return commands.filter(([name]) => name && name.startsWith(prefix) && name !== prefix)
    .map(([name, , description]) => ({text:name, label:spelling(name), description}));
}
