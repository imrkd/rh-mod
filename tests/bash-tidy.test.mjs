// Post-Bash auto-tidy: when a main-session Bash tool call moves the checkout's branch HEAD,
// rh-mod immediately tidies finished agent worktrees merged into that branch.
import './support/container-only.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { register } from '../plugins/rh/hooks/register.js';
import { gatewayProject } from './support/gateway-project.mjs';

const pluginRoot = fileURLToPath(new URL('../plugins/rh', import.meta.url));
const nothingLeft = { registered: [], refs: [], branches: [], worktrees: [] };

function runProcess(argv, { cwd, stdin, timeoutMs = 15000 } = {}, env) {
  return new Promise((resolve) => {
    const child = execFile(argv[0], argv.slice(1), { cwd, env, timeout: timeoutMs }, (error, stdout, stderr) => {
      resolve({
        exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: stdout ?? '',
        stderr: stderr ?? '',
      });
    });
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

function hookHarness({ root, session = 'bash-tidy-session', run }) {
  const hooks = new Map();
  const calls = [];
  register((name, filter, handler) => {
    if (typeof filter === 'function') [handler, filter] = [filter, {}];
    const entry = { handler, filter };
    if (!hooks.has(name)) hooks.set(name, []);
    hooks.get(name).push(entry);
    return { catch(recover) { entry.recover = recover; } };
  });

  const lookup = (name, e) => hooks.get(name)?.findLast(({ filter }) =>
    Object.entries(filter).every(([key, value]) => value instanceof RegExp ? value.test(e[key]) : e[key] === value));

  const host = {
    plugin: { root: pluginRoot },
    session: {
      root: async () => root,
      id: async () => session,
      info: async () => ({}),
      usage: async () => ({}),
      surfaces: async () => ['terminal'],
    },
    agent: { list: async () => [], register: async () => ({ agent: '', dispose: async () => {} }) },
    command: { register: async () => {} },
    tool: { register: async () => {} },
    clock: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    ui: { invalidate() {}, log: async () => {} },
    process: {
      async run(argv, init) {
        calls.push({ argv, init });
        return run(argv, init);
      },
    },
  };

  async function dispatch(name, e, core = async () => ({ result: {} }), remainingMs = 10000) {
    const registration = lookup(name, e);
    if (!registration) return core(e);
    let called = false, last;
    const next = Object.assign(async (arg) => {
      called = true;
      return last = await core(arg);
    }, { budget: { remainingMs }, signal: new AbortController().signal, trace: [] });
    try {
      return await registration.handler(host, e, next);
    } catch (error) {
      if (!registration.recover) throw error;
      const caught = Object.assign(arg => called ? last : next(arg), {
        called, budget: { remainingMs: 1000 }, signal: new AbortController().signal, trace: [], error,
      });
      return registration.recover(host, e, caught);
    }
  }

  return {
    calls,
    bash: (e, core, remainingMs) => dispatch('tool.call', { tool: 'Bash', command: 'echo ok', ...e }, core, remainingMs),
    endSession: () => dispatch('session.end', { sessionId: session, reason: 'unload' }),
  };
}

test('merging two agent commits via Bash tidies both worktrees and branches immediately while leaving a running agent untouched', async (t) => {
  const project = await gatewayProject(t);
  await project.write('base.txt', 'base\n');
  project.commit('Base');

  // Two finished agents with committed edits in isolated worktrees.
  const first = await project.start('fixture:partial fixture:commit', { session: 'owner' });
  assert.equal(first.state, 'done', first.error);
  const second = await project.start('fixture:revise fixture:commit', { session: 'owner' });
  assert.equal(second.state, 'done', second.error);

  // One concurrently running agent whose worktree must remain untouched.
  const running = await project.startOpen('Still working', { session: 'owner' });
  t.after(() => project.finish(running).catch(() => {}));

  const harness = hookHarness({
    root: project.root,
    session: 'owner',
    run: (argv, init) => runProcess(argv, init, project.env),
  });
  t.after(() => harness.endSession());

  // 1. A Bash call that does not move HEAD must not invoke the gateway at all.
  await harness.bash({ command: 'git status' }, async () => ({ result: { stdout: 'clean' } }));
  assert.equal(harness.calls.filter((c) => c.argv[0] === 'node').length, 0);
  assert.equal((await project.leftovers()).worktrees.length, 3);

  // 2. Subsequent non-moving Bash call runs at most one git rev-parse and zero gateway calls.
  harness.calls.length = 0;
  await harness.bash({ command: 'ls' }, async () => ({ result: { stdout: 'base.txt' } }));
  assert.equal(harness.calls.filter((c) => c.argv[0] === 'git').length, 1);
  assert.equal(harness.calls.filter((c) => c.argv[0] === 'node').length, 0);

  // 3. Merging the first agent commit by SHA via Bash immediately tidies only that worktree and branch.
  harness.calls.length = 0;
  await harness.bash({ command: 'git merge --no-edit ' + first.work.commit }, async () => {
    project.git('merge', '-q', '--no-edit', first.work.commit);
    return { result: { stdout: 'Merged' } };
  });
  const firstGatewayCalls = harness.calls.filter((c) => c.argv[0] === 'node');
  assert.equal(firstGatewayCalls.length, 1);
  assert.equal(firstGatewayCalls[0].argv.at(-1), 'tidy-merged');
  const afterFirst = await project.leftovers();
  assert.ok(!afterFirst.worktrees.includes(first.id), 'first worktree removed right after merge');
  assert.ok(!afterFirst.branches.includes(first.work.worktreeBranch), 'first branch removed right after merge');
  assert.ok(afterFirst.worktrees.includes(second.id), 'unmerged second worktree stays');
  assert.ok(afterFirst.worktrees.includes(running.id), 'running agent worktree stays');

  // 4. Merging the second agent commit via Bash immediately tidies it too; running agent stays.
  harness.calls.length = 0;
  await harness.bash({ command: 'git merge --no-edit ' + second.work.commit }, async () => {
    project.git('merge', '-q', '--no-edit', second.work.commit);
    return { result: { stdout: 'Merged' } };
  });
  const afterSecond = await project.leftovers();
  assert.deepEqual(afterSecond.worktrees, [running.id]);
  assert.deepEqual(afterSecond.branches, ['rh/agent-' + running.id.slice(0, 8)]);

  // Finish the running agent cleanly with no edits so it retires normally.
  const finished = await project.finish(running);
  assert.equal(finished.state, 'done', finished.error);
  assert.deepEqual(await project.leftovers(), nothingLeft);
});

test('Bash hook ignores subagents, denied calls, detached HEAD, and non-moving errors, but tidies on non-zero exit after merge and branch checkout from detached HEAD', async (t) => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const shaC = 'c'.repeat(40);
  let head = shaA;
  let ref = 'refs/heads/main';
  let gitFails = false;
  let gatewayFails = false;

  const harness = hookHarness({
    root: '/repo',
    run: async (argv) => {
      if (argv[0] === 'git') {
        if (gitFails) return { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' };
        return { exitCode: 0, stdout: head + '\n' + ref + '\n', stderr: '' };
      }
      if (gatewayFails) return { exitCode: 1, stdout: '', stderr: 'store busy' };
      return { exitCode: 0, stdout: JSON.stringify({ removed: [] }), stderr: '' };
    },
  });
  t.after(() => harness.endSession());

  const gatewayCalls = () => harness.calls.filter((c) => c.argv[0] === 'node');
  const gitCalls = () => harness.calls.filter((c) => c.argv[0] === 'git');

  // Subagent Bash call: completely ignored (0 git, 0 gateway).
  await harness.bash({ agentId: 'sub-1' }, async () => {
    head = shaB;
    return { result: {} };
  });
  assert.equal(gitCalls().length, 0);
  assert.equal(gatewayCalls().length, 0);

  // Reset head for main-session observation; denied call does not call gateway.
  head = shaA;
  harness.calls.length = 0;
  const denied = await harness.bash({}, async () => ({ deny: 'User declined' }));
  assert.deepEqual(denied, { deny: 'User declined' });
  assert.equal(gatewayCalls().length, 0);

  // Moving to detached HEAD must not invoke gateway tidy.
  harness.calls.length = 0;
  await harness.bash({}, async () => {
    head = shaB;
    ref = 'HEAD';
    return { result: {} };
  });
  assert.equal(gatewayCalls().length, 0);

  // Checking out a branch at the same detached SHA DOES invoke tidy-merged.
  harness.calls.length = 0;
  await harness.bash({}, async () => {
    ref = 'refs/heads/main';
    return { result: {} };
  });
  assert.equal(gatewayCalls().length, 1);
  assert.equal(gatewayCalls()[0].argv.at(-1), 'tidy-merged');

  // Command that merges (moves HEAD) and then exits non-zero (isError: true) still triggers tidy,
  // and returns the original Bash error result untouched even if the gateway fails.
  harness.calls.length = 0;
  gatewayFails = true;
  const errResult = await harness.bash({}, async () => {
    head = shaC;
    return { result: { stderr: 'test failed' }, isError: true };
  });
  assert.deepEqual(errResult, { result: { stderr: 'test failed' }, isError: true });
  assert.equal(gatewayCalls().length, 1);

  // Non-git directory (git rev-parse fails) never invokes gateway and returns Bash result untouched.
  harness.calls.length = 0;
  gatewayFails = false;
  gitFails = true;
  const nonGitResult = await harness.bash({}, async () => ({ result: { stdout: 'ok' } }));
  assert.deepEqual(nonGitResult, { result: { stdout: 'ok' } });
  assert.equal(gatewayCalls().length, 0);
});

test('concurrent HEAD-moving Bash calls serialize tidy-merged without racing', async (t) => {
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const shaC = 'c'.repeat(40);
  let head = shaA;
  let active = 0;
  let maxConcurrent = 0;
  let releaseFirst;
  let gatewayCount = 0;

  const harness = hookHarness({
    root: '/repo-concurrent',
    run: async (argv) => {
      if (argv[0] === 'git') {
        return { exitCode: 0, stdout: head + '\nrefs/heads/main\n', stderr: '' };
      }
      gatewayCount++;
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      if (gatewayCount === 1) {
        await new Promise((r) => { releaseFirst = r; });
      }
      active--;
      return { exitCode: 0, stdout: JSON.stringify({ removed: [] }), stderr: '' };
    },
  });
  t.after(() => harness.endSession());

  // Prime observed HEAD.
  await harness.bash({}, async () => ({ result: {} }));

  // Start first HEAD-moving Bash call (holds tidy-merged open).
  const firstDone = harness.bash({}, async () => {
    head = shaB;
    return { result: { id: 1 } };
  });
  for (let i = 0; i < 50 && !releaseFirst; i++) await new Promise((r) => setImmediate(r));
  assert.ok(releaseFirst, 'first HEAD-moving Bash call should start tidy-merged');

  // Second HEAD-moving Bash call finishes while first tidy-merged is still running.
  const secondDone = harness.bash({}, async () => {
    head = shaC;
    return { result: { id: 2 } };
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(maxConcurrent, 1, 'second tidy-merged must not overlap with the first');

  releaseFirst();
  assert.deepEqual(await firstDone, { result: { id: 1 } });
  assert.deepEqual(await secondDone, { result: { id: 2 } });
  assert.equal(maxConcurrent, 1);
  assert.equal(gatewayCount, 2, 'coalesced rerun executes after the first finishes');
});
