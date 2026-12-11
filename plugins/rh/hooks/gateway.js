import { isStoreRefusal } from '../store-refusal.js';

const nodeHelp =
  'Use Node.js 22.13 or newer on Claude Code’s PATH to run rh-mod. After installing Node, reopen Claude Code and run /rh.';
let nodeHelpShown = false;
export const resetNodeHelp = () => { nodeHelpShown = false; };
export const isNodeHelpError = error => error?.message === nodeHelp;
export function showNodeHelpOnce($, error) {
  if (nodeHelpShown || !isNodeHelpError(error)) return false;
  nodeHelpShown = true;
  try { $.ui.toast(nodeHelp, { timeoutMs: 10000 }); }
  catch { /* Toast is optional when no UI surface is attached. */ }
  return true;
}

let quotaObserver;
export const observeQuota = callback => { quotaObserver = callback; };
export const clearQuotaObserver = () => { quotaObserver = undefined; };
export const publishQuota = (readings, replace, samples) => { if (Array.isArray(readings)) quotaObserver?.(readings, replace, samples); };

function isMissingRuntime(message) {
  return /(?:spawn\s+node\s+ENOENT|node.{0,40}(?:not found|no such file)|no such built-in module.{0,8}node:sqlite|unknown built-in module.{0,8}node:sqlite)/i.test(
    message,
  );
}

export async function gateway($, action, body, deadline, cwd) {
  let answer;
  try {
    cwd ??= await $.session.root();
    const timeoutMs = deadline === undefined ? 48000 : deadline - Date.now();
    if (action === 'quota-reading' && deadline !== undefined) {
      // Give the gateway time to cancel the subprocesses and return partial results.
      const readBudgetMs = Math.min(5500, timeoutMs - 1200);
      if (readBudgetMs <= 0) throw Error('Could not read its allowance.');
      body = {...body, readBudgetMs};
    }
    if (timeoutMs <= 0) throw Error('The gateway could not confirm the agent start in time.');
    answer = await $.process.run(
      ['node', '--no-warnings', $.plugin.root + '/gateway/agents.mjs', action],
      {
        cwd,
        stdin: JSON.stringify(body),
        timeoutMs,
      },
    );
  } catch (error) {
    if (isMissingRuntime(String(error.message || error))) throw Error(nodeHelp);
    throw error;
  }
  if (answer.exitCode !== 0) {
    const message = (answer.stderr || '').trim();
    throw Error(
      isMissingRuntime(message) ? nodeHelp : message || 'Could not reach the local gateway.',
    );
  }
  if (answer.isStdoutTruncated)
    throw Error('The gateway response for ' + action + ' was too large for Claude Code' +
      (answer.stdout?.length ? ' (at least ' + answer.stdout.length.toLocaleString('en-US') + ' characters)' : '') +
      '. Request one agent or one run.');
  const result = JSON.parse(answer.stdout);
  // Pane reads are published only after the pane accepts its latest request.
  if (action === 'quota-reading' && !body?.includeProfiles) publishQuota(result?.readings, undefined, result?.samples);
  return result;
}

const unconfirmed = 'The gateway could not confirm the agent start in time. Check activity before trying again.';
export class UnknownAgentStart extends Error {
  constructor() {
    super('The agent start outcome is unknown. Do not retry until you check activity for the original assignment.');
  }
}

export async function withinStartBudget($, deadline, call) {
  let timer;
  try {
    const left = deadline - Date.now();
    if (left <= 0) throw Error(unconfirmed);
    const expired = new Promise((_, reject) => { timer = $.clock.after(left, () => reject(Error(unconfirmed))); });
    return await Promise.race([call(), expired]);
  } finally { timer?.cancel(); }
}

export async function startAgentAssignment($, body, deadline) {
  let cwd, sent = false, launch;
  try {
    launch = await withinStartBudget($, deadline, async () => {
      cwd = await $.session.root();
      if (Date.now() >= deadline) throw Error(unconfirmed);
      sent = true;
      const result = await gateway($, 'start', body, deadline, cwd);
      if (!result?.[0]?.id && typeof result?.refused !== 'string')
        throw Error('The gateway did not confirm an agent start.');
      return result;
    });
  } catch (error) {
    if (!sent || error.message === nodeHelp || isStoreRefusal(error.message)) throw error;
    const recoveryDeadline = deadline + 3150; // Leave the host 350 ms of its ten seconds.
    let recovered;
    try {
      recovered = await withinStartBudget($, recoveryDeadline, () =>
        gateway($, 'agent-start-status', {
          requestId: body.requestId, session: body.session, acceptBefore: body.acceptBefore,
        }, recoveryDeadline, cwd));
    } catch { throw new UnknownAgentStart(); }
    if (recovered?.[0]?.id) return recovered;
    throw error;
  }
  if (typeof launch?.refused === 'string') throw Error(launch.refused);
  return launch;
}
