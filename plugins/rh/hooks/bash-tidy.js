// Tidy finished agent worktrees as soon as a main-session Bash call moves a branch HEAD.
import { gateway } from './gateway.js';

const GIT_HEAD_ARGS = [
  'git',
  '--no-optional-locks',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  'rev-parse',
  'HEAD',
  '--symbolic-full-name',
  'HEAD',
];

const observedHead = new Map();
const pendingTidy = new Map();

export function resetBashTidy() {
  observedHead.clear();
  pendingTidy.clear();
}

function remainingBudget(next, capMs) {
  const remaining = Number.isFinite(next?.budget?.remainingMs) ? next.budget.remainingMs - 200 : capMs;
  return Math.max(0, Math.min(capMs, remaining));
}

async function readCheckoutHead($, root, timeoutMs) {
  if (!root || timeoutMs <= 0) return null;
  let answer;
  try {
    answer = await $.process.run(GIT_HEAD_ARGS, { cwd: root, timeoutMs });
  } catch {
    return null;
  }
  if (!answer || answer.exitCode !== 0 || answer.isStdoutTruncated) return null;
  const [head = '', ref = ''] = String(answer.stdout || '').trimEnd().split('\n');
  if (!/^[\da-f]{40,64}$/i.test(head)) return null;
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '';
  return { head, branch };
}

function movedToBranch(prev, after) {
  if (!after || !after.branch) return false;
  return !prev || prev.head !== after.head || prev.branch !== after.branch;
}

async function runTidyMerged($, root, next) {
  const existing = pendingTidy.get(root);
  if (existing) {
    existing.rerun = true;
    existing.next = next;
    await existing.promise;
    return;
  }
  const entry = { rerun: false, next, promise: null };
  entry.promise = (async () => {
    try {
      do {
        entry.rerun = false;
        const budget = remainingBudget(entry.next, 5000);
        if (budget <= 0) break;
        await gateway($, 'tidy-merged', {}, Date.now() + budget, root).catch(() => {});
      } while (entry.rerun && pendingTidy.get(root) === entry);
    } finally {
      if (pendingTidy.get(root) === entry) pendingTidy.delete(root);
    }
  })();
  pendingTidy.set(root, entry);
  await entry.promise;
}

async function observeBashHead($, e, next) {
  if (e.agentId) return next(e);
  const root = await $.session.root().catch(() => '');
  if (!root) return next(e);
  if (!observedHead.has(root)) {
    const before = await readCheckoutHead($, root, remainingBudget(next, 1500));
    if (!observedHead.has(root)) observedHead.set(root, before);
  }
  const result = await next(e);
  if (result?.deny) return result;
  const after = await readCheckoutHead($, root, remainingBudget(next, 1500));
  const prev = observedHead.get(root);
  observedHead.set(root, after);
  if (movedToBranch(prev, after)) await runTidyMerged($, root, next);
  else if (pendingTidy.has(root)) await pendingTidy.get(root).promise;
  return result;
}

export function registerBashTidy(on) {
  on('tool.call', { tool: 'Bash' }, observeBashHead).catch((_, e, next) => next(e));
}
