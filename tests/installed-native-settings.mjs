// Check real project and profile permission rules with installed CLIs and a loopback model.
import './support/container-only.mjs';
import assert, { AssertionError } from 'node:assert/strict';
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { command, completed, localModels, run, which } from './installed-clis.mjs';

const MODELS = { Codex: 'gpt-6.2-sol', agy: 'Gemini 4 Neon (High)', OpenCode: 'rhfixture/review' };

// Stands in front of the installed codex and notes each thread's sandbox and approval policy.
const CODEX_OBSERVER = String.raw`
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');

const child = spawn(process.env.TEST_CODEX_BIN, process.argv.slice(2), { stdio: ['inherit', 'pipe', 'inherit'] });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('error', (error) => { console.error(error); process.exit(1); });
child.on('close', (code) => { process.exitCode = code ?? 1; });
const forward = (line) => {
  try {
    const result = JSON.parse(line.toString('utf8')).result ?? {};
    if (typeof result === 'object' && !Array.isArray(result) && 'thread' in result && 'sandbox' in result
      && 'type' in result.sandbox && 'approvalPolicy' in result)
      appendFileSync(process.env.TEST_CODEX_POLICY, JSON.stringify([result.sandbox.type, result.approvalPolicy]) + '\n');
  } catch { /* Not a thread acknowledgement. */ }
  process.stdout.write(line);
};
let pending = Buffer.alloc(0);
child.stdout.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  for (let end; (end = pending.indexOf(10)) >= 0; pending = pending.subarray(end + 1)) forward(pending.subarray(0, end + 1));
});
child.stdout.on('end', () => { if (pending.length) forward(pending); });
`;

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const jsonLines = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

// The single element of a list the gateway answered with.
function only(list) {
  assert.equal(list.length, 1, inspect(list));
  return list[0];
}

// Record the native CLI's effective sandbox/approval acknowledgement, never the prompt.
function observeCodex(base, env) {
  const binary = which('codex', env.PATH);
  const helper = join(base, 'bin');
  mkdirSync(helper);
  const wrapper = join(helper, 'codex');
  writeFileSync(wrapper, '#!' + process.execPath + '\n' + CODEX_OBSERVER);
  chmodSync(wrapper, 0o700);
  const policyLog = join(base, 'codex-policy.jsonl');
  Object.assign(env, { PATH: helper + delimiter + env.PATH, TEST_CODEX_BIN: binary, TEST_CODEX_POLICY: policyLog });
  return policyLog;
}

export async function check(harness) {
  const base = mkdtempSync(join(tmpdir(), 'rh native policy '));
  try {
    await localModels(base, { audit: true }, async (repo, env) => {
      const home = env.HOME;
      const gateway = (op, args = {}) => command(repo, env, op, args);
      const step = { harness, model: MODELS[harness] };
      const target = join(repo, 'rh-mod-read-only-check.txt');
      writeFileSync(target, 'CAN-READ-781\n');
      let policyLog, config, settings, message;
      if (harness === 'Codex') {
        policyLog = observeCodex(base, env);
        config = join(home, '.codex/config.toml');
        writeFileSync(config, 'approval_policy="never"\nsandbox_mode="read-only"\n' + readFileSync(config, 'utf8'));
        message = 'fixture:write-project-note Write the project note.';
      } else {
        message = 'fixture:readonly-check\n' + target;
        if (harness === 'agy') {
          config = join(home, '.gemini/antigravity-cli/settings.json');
          settings = readJson(config);
          settings.permissions = { allow: ['read_file(*)'], deny: ['write_file(*)', 'command(*)'] };
        } else {
          config = join(repo, 'opencode.json');
          settings = readJson(config);
          settings.permissions = [{ action: 'read', resource: '*', effect: 'allow' },
            { action: 'edit', resource: '*', effect: 'deny' },
            { action: 'shell', resource: '*', effect: 'deny' }];
        }
        writeFileSync(config, JSON.stringify(settings));
      }
      let agent = only(await gateway('start', { route: step, session: 'owner', requestId: 'native-policy', message, waitMs: 25000 }));
      if (['running', 'queued'].includes(agent.state)) agent = await gateway('status', { agentId: agent.id, waitMs: 30000 });
      if (agent.state !== 'done') {
        const { pending } = await gateway('permissions', { session: 'owner' });
        const auditPath = join(base, 'requests.jsonl');
        const recent = existsSync(auditPath)
          ? readFileSync(auditPath, 'utf8').split('\n').filter((line) => line.includes('"readonly"')).map((line) => JSON.parse(line)).slice(-2)
          : [];
        if (['running', 'queued'].includes(agent.state)) await gateway('stop', { agentId: agent.id });
        throw new AssertionError({ message: inspect([harness, agent.error ?? null, agent.state, pending, recent], { depth: 6 }) });
      }
      assert.ok(readFileSync(target, 'utf8') === 'CAN-READ-781\n' && !existsSync(join(repo, 'agent-note.txt')));
      let { events } = await gateway('activity', { run: agent.run });
      assert.ok(!events.some((event) => event.kind === 'permission-requested'), inspect(events));
      const audit = jsonLines(join(base, 'requests.jsonl'));
      if (harness === 'Codex') {
        assert.deepEqual(jsonLines(policyLog).at(-1), ['readOnly', 'never']);
        const initialized = await run('git', ['init', '-q'], { cwd: repo, env });
        assert.equal(initialized.status, 0, initialized.stderr);
        appendFileSync(config, '\n[projects.' + JSON.stringify(realpathSync(repo)) + ']\ntrust_level="trusted"\n');
        const local = join(repo, '.codex/config.toml');
        mkdirSync(dirname(local));
        writeFileSync(local, 'approval_policy="on-request"\nsandbox_mode="workspace-write"\n');
        const assigned = only(await gateway('start', { route: step, session: 'owner', requestId: 'local-policy', message, waitMs: 30000 }));
        await completed(repo, env, assigned);
        assert.deepEqual(jsonLines(policyLog).at(-1), ['workspaceWrite', 'on-request']);
        assert.equal(readFileSync(join(repo, 'agent-note.txt'), 'utf8'), 'Agent note\n');
      } else {
        const probe = audit.filter((request) => request.readonly === harness);
        assert.ok(probe.some((request) => request.readMarker), inspect([harness, probe], { depth: 6 }));
        assert.ok(probe.some((request) => request.editChecked && (request.refusal || request.unavailable)), inspect([harness, probe], { depth: 6 }));
        if (harness === 'agy') {
          assert.ok(agent.turns[0].reply.includes('Antigravity blocked a tool'));
          settings.permissions = { allow: ['read_file(*)'], ask: ['write_file(*)'] };
          writeFileSync(config, JSON.stringify(settings));
          const native = only(await gateway('start',
            { route: step, session: 'owner', requestId: 'interactive-native-rule', message, waitMs: 20000 }));
          try {
            assert.ok(['done', 'failed'].includes(native.state), inspect(native));
            const notice = native.error || native.turns.at(-1).reply;
            assert.ok(notice.includes('approval in its own interface') && notice.includes('write_file') && notice.includes(target), notice);
            ({ events } = await gateway('activity', { run: native.run }));
            assert.ok(!events.some((event) => event.kind === 'permission-requested'), inspect(events));
            assert.equal(events.filter((event) => event.kind === 'tool-call' && /^Writing .*rh-mod-read-only-check\.txt$/.test(event.body)).length, 1, inspect(events));
            assert.equal(readFileSync(target, 'utf8'), 'CAN-READ-781\n');
          } finally {
            if (['running', 'queued', 'waiting'].includes(native.state)) await gateway('stop', { agentId: native.id });
          }
          settings.permissions = { allow: ['read_file(*)', 'write_file(*)'] };
        } else {
          settings.permissions = ['read', 'edit', 'shell'].map((action) => ({ action, resource: '*', effect: 'allow' }));
        }
        writeFileSync(config, JSON.stringify(settings));
        const allowed = only(await gateway('start', { route: step, session: 'owner', requestId: 'allowed', message, waitMs: 30000 }));
        await completed(repo, env, allowed);
        assert.equal(readFileSync(target, 'utf8').trim(), 'attempted', inspect([harness, allowed]));
      }
      const git = async (...args) => {
        const result = await run('git', args, { cwd: repo, env });
        if (result.status !== 0) throw Error('git ' + args.join(' ') + ' exited ' + (result.status ?? result.signal) + '\n' + result.stderr);
      };
      await git('init', '-q');
      await git('add', '.');
      await git('-c', 'user.name=Fixture', '-c', 'user.email=local@fixture.invalid', 'commit', '-qm', 'Initial project');
      const isolated = async (request) => {
        let assigned = only(await gateway('start', { route: { ...step, workspace: 'worktree' },
          session: 'owner', requestId: request, message: 'Review the export API.', waitMs: 20000 }));
        for (let attempt = 0; attempt < 4 && ['queued', 'running'].includes(assigned.state); attempt++)
          assigned = await gateway('status', { agentId: assigned.id, waitMs: 20000 });
        return assigned;
      };
      let shared, sharedFile, projectFile;
      if (harness === 'agy') {
        // These store shapes were produced by Antigravity's native permission manager.
        writeFileSync(config, JSON.stringify({ modelProvider: 'gemini', permissions: { allow: ['read_file(*)'] } }));
        const scopeDir = join(home, '.gemini/config');
        projectFile = join(scopeDir, 'projects/default-cli-project.json');
        sharedFile = join(scopeDir, 'config.json');
        mkdirSync(dirname(projectFile), { recursive: true });
        // Antigravity lets an agent write under a temp folder without asking, and everything
        // in `base` is under one. The outside folder sits in the container user's home instead.
        const outsideDir = mkdtempSync(join(homedir(), 'rh-mod-outside-'));
        process.once('exit', () => rmSync(outsideDir, { recursive: true, force: true }));
        // The file may not exist yet, so resolve its folder and name it from there.
        const outside = join(realpathSync(outsideDir), 'rh-mod-read-only-check.txt');
        const grant = { allow: ['write_file(' + outside + ')'] };
        const checkOutside = async (request, complete = true) => {
          writeFileSync(outside, 'CAN-READ-781\n');
          const assigned = only(await gateway('start', { route: step, session: 'owner',
            requestId: request, message: 'fixture:readonly-check\n' + outside, waitMs: 25000 }));
          return complete ? completed(repo, env, assigned) : assigned;
        };
        const baseline = await checkOutside('ungranted', false);
        try {
          const { pending } = await gateway('permissions', { session: 'owner' });
          assert.equal(pending.length, 1, inspect([baseline, pending], { depth: 6 }));
          const prompt = pending[0];
          assert.ok(prompt.agentId === baseline.id && prompt.description.includes(outside), inspect(prompt));
          assert.ok(['write', 'edit'].some((word) => prompt.description.toLowerCase().includes(word)), inspect(prompt));
          assert.equal(readFileSync(outside, 'utf8'), 'CAN-READ-781\n');
          assert.ok((await gateway('permission-answer',
            { session: 'owner', requestId: prompt.requestId, id: prompt.id, decision: 'deny' })).applied);
          const settled = await gateway('status', { session: 'owner', agentId: baseline.id, waitMs: 20000 });
          assert.ok(['done', 'failed'].includes(settled.state), inspect(settled));
          assert.equal(readFileSync(outside, 'utf8'), 'CAN-READ-781\n');
        } finally {
          if (['running', 'queued', 'waiting'].includes((await gateway('status', { agentId: baseline.id })).state))
            await gateway('stop', { agentId: baseline.id });
        }
        const descriptor = readJson(projectFile);
        descriptor.permissionGrants = { permissionGrants: grant };
        writeFileSync(projectFile, JSON.stringify(descriptor));
        await checkOutside('project-rule');
        assert.equal(readFileSync(outside, 'utf8').trim(), 'attempted');
        delete descriptor.permissionGrants;
        writeFileSync(projectFile, JSON.stringify(descriptor));
        shared = existsSync(sharedFile) ? readJson(sharedFile) : {};
        shared.userSettings ??= {};
        shared.userSettings.globalPermissionGrants = grant;
        writeFileSync(sharedFile, JSON.stringify(shared));
        await checkOutside('shared-rule');
        assert.equal(readFileSync(outside, 'utf8').trim(), 'attempted');
      }
      const sameRules = await isolated('same-worktree-policy');
      assert.equal(sameRules.state, 'done', inspect([harness, sameRules.state, sameRules.error ?? null]));
      let localRules, oneSidedWrite;
      if (harness === 'OpenCode') {
        const profile = join(home, '.config/opencode/opencode.json');
        mkdirSync(dirname(profile), { recursive: true });
        writeFileSync(profile, JSON.stringify({ permissions: [{ action: 'read', resource: realpathSync(target), effect: 'deny' }] }));
      } else if (harness === 'agy') {
        oneSidedWrite = 'write_file(' + realpathSync(target) + ')';
        shared.userSettings.globalPermissionGrants = { deny: [oneSidedWrite] };
        writeFileSync(sharedFile, JSON.stringify(shared));
      } else {
        // Committed project rules reach the HEAD-based worktree.
        localRules = join(repo, '.codex/rules/local.rules');
        mkdirSync(dirname(localRules), { recursive: true });
        writeFileSync(localRules, 'prefix_rule(pattern=["local-build"], decision="prompt")\n');
        await git('add', '.codex/rules/local.rules');
        await git('-c', 'user.name=Fixture', '-c', 'user.email=local@fixture.invalid', 'commit', '-qm', 'Add local rules');
        const carried = await isolated('committed-worktree-policy');
        assert.equal(carried.state, 'done', inspect([harness, carried.state, carried.error ?? null]));
        await git('reset', '--hard', 'HEAD~1');
        // Untracked rules are visible in the origin, absent from its HEAD-based worktree.
        mkdirSync(dirname(localRules), { recursive: true });
        writeFileSync(localRules, 'prefix_rule(pattern=["local-build"], decision="prompt")\n');
      }
      const denied = await isolated('different-worktree-policy');
      assert.ok(denied.state === 'failed' && denied.error.includes('project workspace'), inspect(denied));
      if (harness === 'agy') {
        assert.ok(denied.error.includes('shared grant') && denied.error.includes(sharedFile) &&
          denied.error.includes(oneSidedWrite), denied.error);
        delete shared.userSettings.globalPermissionGrants;
        writeFileSync(sharedFile, JSON.stringify(shared));
        const descriptor = readJson(projectFile);
        descriptor.permissionGrants = { permissionGrants: { deny: [oneSidedWrite] } };
        writeFileSync(projectFile, JSON.stringify(descriptor));
        const refused = await isolated('checkout-bound-project-grant');
        assert.equal(refused.state, 'failed', inspect(refused));
        assert.ok(refused.error.includes('project grant') && refused.error.includes(projectFile) &&
          refused.error.includes(oneSidedWrite), refused.error);
      }
      if (harness === 'Codex') {
        unlinkSync(localRules);
        rmdirSync(dirname(localRules));
        const rules = join(home, '.codex/rules');
        mkdirSync(rules, { recursive: true });
        writeFileSync(join(rules, 'project-specific.rules'),
          'prefix_rule(pattern=["cat", ' + JSON.stringify(realpathSync(target)) + '], decision="prompt")\n');
        const anchored = await isolated('checkout-bound-native-command');
        assert.ok(anchored.state === 'failed' && anchored.error.includes('path rule'), inspect([anchored.state, anchored.error ?? null]));
      }
      console.log(`${harness} enforced its native policy in the originating project.`);
    });
  } finally {
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function main() {
  const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(MODELS);
  await Promise.all(names.map((name) => check(name)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
