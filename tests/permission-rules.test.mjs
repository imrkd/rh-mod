import './support/container-only.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { openDatabase } from '../plugins/rh/gateway/database.mjs';
import {
  awaitPermission,
  decidePermission,
  derivePermissionRule,
  describePermission,
  hasAgentApproval,
  pendingPermissions,
  permissionSettings,
  permissionTarget,
  revokeApproval,
} from '../plugins/rh/gateway/agent-permissions.mjs';
import { deriveBashRule } from '../plugins/rh/gateway/permission-rules.mjs';
import { alwaysAllowLabel, ruleSummary } from '../plugins/rh/permission-rules.js';
import { askPermission } from '../plugins/rh/hooks/permissions.js';
import { DatabaseSync } from 'node:sqlite';

async function permissionFixture(t, adapter = 'Codex') {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rh-perm-rules-')));
  const project = join(dir, 'project');
  await mkdir(project);
  const db = await openDatabase(join(dir, 'activity.sqlite'));
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  let turnSeq = 0;
  const target = permissionTarget(project, { adapter, harness: adapter }, undefined, { HOME: dir });

  function createRunningTurn(op = 'op-' + (turnSeq + 1)) {
    const id = 'agent-' + (++turnSeq);
    const batch = 'batch-' + turnSeq;
    const now = Date.now();
    db.prepare('INSERT INTO agents(id,root,brief,route) VALUES(?,?,?,?)')
      .run(id, project, 'brief', JSON.stringify({ harness: adapter, adapter, model: 'test' }));
    const turn = Number(db.prepare("INSERT INTO turns(agent,batch,input,state,created,started,heartbeat) VALUES(?,?,'brief','running',?,?,?)")
      .run(id, batch, now, now, now).lastInsertRowid);
    db.prepare('INSERT INTO receipts(root,op,digest,batch) VALUES(?,?,?,?)').run(project, op, 'digest', batch);
    db.prepare('INSERT INTO receipt_owners(root,op,session) VALUES(?,?,?)').run(project, op, 'owner');
    return { turn, op };
  }

  async function waitForPending(turn) {
    for (let i = 0; i < 40; i++) {
      const rows = pendingPermissions(db, project, 'owner', turn);
      if (rows.length) return rows[0];
      await new Promise((r) => setTimeout(r, 15));
    }
    throw Error('Timed out waiting for pending permission');
  }

  return { db, dir, project, target, createRunningTurn, waitForPending };
}

test('standing approval for one command approves matching prefix commands and does not approve a different command', async (t) => {
  const { db, project, target, createRunningTurn, waitForPending } = await permissionFixture(t, 'Codex');
  const events = [];
  const record = (kind, key, body) => events.push({ kind, key, body });
  const ctl = new AbortController();

  // 1. First turn runs `npm test -- unit` and gets a standing approval.
  const first = createRunningTurn('req-1');
  const firstParams = { command: 'npm test -- unit', cwd: project };
  const firstDesc = describePermission('item/commandExecution/requestApproval', firstParams);
  const firstWait = awaitPermission(
    db, target, first.turn, firstDesc,
    ctl.signal, record, { projectRoot: project, cwd: project },
  );
  const p1 = await waitForPending(first.turn);
  assert.equal(p1.rule, 'Bash(npm test:*)');

  // Verify dialog shows the scoped rule label.
  const dialogs = [];
  const $ = {
    session: { id: async () => 'owner', root: async () => project },
    plugin: { root: '/plugin' },
    ui: {
      ask: async (title, choices) => {
        dialogs.push({ title, options: choices.options });
        return choices.options[2]; // the scoped "Always allow ..." choice
      },
      toast() {},
    },
    process: {
      run: async (_argv, { stdin }) => ({
        exitCode: 0,
        stdout: JSON.stringify(decidePermission(db, project, JSON.parse(stdin))),
        stderr: '',
      }),
    },
  };
  await askPermission($, 'owner', p1.requestId, p1);
  assert.deepEqual(dialogs[0].options, [
    'Allow once',
    'Allow for this assignment',
    'Always allow `npm test` commands in this project',
    'Deny',
  ]);
  assert.equal(await firstWait, true);

  // 2. Second turn runs `npm test -- integration` -> auto-approved by `Bash(npm test:*)`.
  const second = createRunningTurn('req-2');
  const secondParams = { command: 'npm test -- integration', cwd: project };
  const secondDesc = describePermission('item/commandExecution/requestApproval', secondParams);
  const secondApproved = await awaitPermission(
    db, target, second.turn, secondDesc,
    ctl.signal, record, { projectRoot: project, cwd: project },
  );
  assert.equal(secondApproved, true);
  assert.ok(events.some((e) => e.kind === 'permission-auto-allowed' && e.body.includes('npm test -- integration')));

  // 3. Third turn runs a DIFFERENT command (`git status`) -> must NOT auto-approve; must wait as pending!
  const third = createRunningTurn('req-3');
  const thirdParams = { command: 'git status', cwd: project };
  const thirdDesc = describePermission('item/commandExecution/requestApproval', thirdParams);
  const thirdWait = awaitPermission(
    db, target, third.turn, thirdDesc,
    ctl.signal, record, { projectRoot: project, cwd: project },
  );
  const p3 = await waitForPending(third.turn);
  assert.equal(p3.rule, 'Bash(git status:*)');
  assert.equal(decidePermission(db, project, { id: p3.id, requestId: p3.requestId, decision: 'deny', session: 'owner' }).applied, true);
  assert.equal(await thirdWait, false);

  // 4. Fourth turn runs a compound command sharing the prefix (`npm test && rm -rf /`) -> must NOT auto-approve and has no standing rule!
  const fourth = createRunningTurn('req-4');
  const fourthParams = { command: 'npm test && rm -rf /', cwd: project };
  const fourthDesc = describePermission('item/commandExecution/requestApproval', fourthParams);
  const fourthWait = awaitPermission(
    db, target, fourth.turn, fourthDesc,
    ctl.signal, record, { projectRoot: project, cwd: project },
  );
  const p4 = await waitForPending(fourth.turn);
  assert.equal(p4.rule, null);
  assert.equal(decidePermission(db, project, { id: p4.id, requestId: p4.requestId, decision: 'deny', session: 'owner' }).applied, true);
  assert.equal(await fourthWait, false);
});

test('sandbox widening and MCP server connections are never offered "always" and cannot save standing approvals', async (t) => {
  const { db, project, target, createRunningTurn, waitForPending } = await permissionFixture(t, 'Codex');
  const record = () => {};
  const ctl = new AbortController();

  const cases = [
    {
      label: 'Codex item/permissions/requestApproval (sandbox widening)',
      method: 'item/permissions/requestApproval',
      params: { permissions: { fileSystem: { write: ['/etc'] } }, reason: 'Need broader write access' },
    },
    {
      label: 'Codex commandExecution with additionalPermissions',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'npm test', cwd: project, additionalPermissions: { network: { enabled: true } } },
    },
    {
      label: 'Codex commandExecution with networkApprovalContext',
      method: 'item/commandExecution/requestApproval',
      params: { command: 'npm test', cwd: project, networkApprovalContext: { host: 'example.com' } },
    },
    {
      label: 'Claude Bash with dangerouslyDisableSandbox',
      method: 'can_use_tool',
      params: { toolCall: { title: 'Bash', kind: 'other', rawInput: { command: 'npm test', dangerouslyDisableSandbox: true } } },
    },
    {
      label: 'New MCP server connection from .mcp.json',
      method: 'Connect project MCP server',
      params: { reason: 'Connect project MCP server github', toolCall: { locations: [{ path: join(project, '.mcp.json') }] } },
    },
  ];

  for (const [index, entry] of cases.entries()) {
    const { turn } = createRunningTurn('widening-' + index);
    const description = describePermission(entry.method, entry.params);
    const wait = awaitPermission(
      db, target, turn, description,
      ctl.signal, record, { projectRoot: project, cwd: project },
    );
    const pending = await waitForPending(turn);
    assert.equal(pending.rule, null, entry.label + ' must have null rule');

    // Dialog offers ONLY Allow once, Allow for this assignment, and Deny (never "Always allow ...").
    const dialogs = [];
    const $ = {
      session: { id: async () => 'owner', root: async () => project },
      plugin: { root: '/plugin' },
      ui: {
        ask: async (title, choices) => {
          dialogs.push(choices.options);
          return 'Deny';
        },
        toast() {},
      },
      process: {
        run: async (_argv, { stdin }) => ({
          exitCode: 0,
          stdout: JSON.stringify(decidePermission(db, project, JSON.parse(stdin))),
          stderr: '',
        }),
      },
    };
    // Gateway also refuses direct approve-all attempts for non-ruleable requests.
    assert.throws(
      () => decidePermission(db, project, { id: pending.id, requestId: pending.requestId, decision: 'approve-all', session: 'owner' }),
      /standing approval/i,
      entry.label + ' must reject approve-all in gateway',
    );
    await askPermission($, 'owner', pending.requestId, pending);
    assert.deepEqual(dialogs[0], ['Allow once', 'Allow for this assignment', 'Deny'], entry.label);
    assert.equal(await wait, false);
  }
  assert.deepEqual(permissionSettings(db, project, 'owner').grants, []);
});

test('multiple rules per harness coexist and revoke independently, and hasAgentApproval checks the matching rule', async (t) => {
  const { db, project, target, createRunningTurn, waitForPending } = await permissionFixture(t, 'agy');
  const record = () => {};
  const ctl = new AbortController();

  const first = createRunningTurn('agy-1');
  const p1Wait = awaitPermission(
    db, target, first.turn,
    { description: 'run_command\nCommandLine: npm test', method: 'antigravity/tool', params: { name: 'run_command', args: { CommandLine: 'npm test' } } },
    ctl.signal, record, { projectRoot: project, cwd: project },
  );
  const p1 = await waitForPending(first.turn);
  assert.equal(p1.rule, 'Bash(npm test:*)');
  decidePermission(db, project, { id: p1.id, requestId: p1.requestId, decision: 'approve-all', session: 'owner' });
  assert.equal(await p1Wait, true);

  const second = createRunningTurn('agy-2');
  const p2Wait = awaitPermission(
    db, target, second.turn,
    { description: 'read_file\nPath: /tmp/a.md', method: 'antigravity/tool', params: { name: 'read_file', args: { Path: '/tmp/a.md' } } },
    ctl.signal, record, { projectRoot: project, cwd: project },
  );
  const p2 = await waitForPending(second.turn);
  assert.equal(p2.rule, 'read_file');
  decidePermission(db, project, { id: p2.id, requestId: p2.requestId, decision: 'approve-all', session: 'owner' });
  assert.equal(await p2Wait, true);

  const third = createRunningTurn('agy-3');
  assert.equal(hasAgentApproval(db, target, third.turn, 'Bash(npm test:*)'), true);
  assert.equal(hasAgentApproval(db, target, third.turn, 'read_file'), true);
  assert.equal(hasAgentApproval(db, target, third.turn, 'Bash(git status:*)'), false);
  assert.equal(hasAgentApproval(db, target, third.turn, null), false);

  const { grants } = permissionSettings(db, project, 'owner');
  assert.deepEqual(grants.map((g) => g.rule), ['Bash(npm test:*)', 'read_file']);
  assert.equal(revokeApproval(db, project, grants[0].id), true);
  assert.deepEqual(permissionSettings(db, project, 'owner').grants.map((g) => g.rule), ['read_file']);
  assert.equal(hasAgentApproval(db, target, third.turn, 'Bash(npm test:*)'), false);
  assert.equal(hasAgentApproval(db, target, third.turn, 'read_file'), true);
});

test('shell command prefix derivation follows native rules and refuses unsafe commands', () => {
  for (const [cmd, expected] of [
    ['npm test', 'Bash(npm test:*)'],
    ['npm test -- --watch', 'Bash(npm test:*)'],
    ['npm run lint -- --fix', 'Bash(npm run lint:*)'],
    ['pnpm exec vitest run', 'Bash(pnpm exec vitest:*)'],
    ['npx vitest run', 'Bash(npx vitest:*)'],
    ['git status --short', 'Bash(git status:*)'],
    ['git diff main..HEAD', 'Bash(git diff:*)'],
    ['git remote show origin', 'Bash(git remote show:*)'],
    ['cargo test --workspace', 'Bash(cargo test:*)'],
    ['go test ./...', 'Bash(go test:*)'],
    ['node --test tests/a.test.mjs', 'Bash(node --test:*)'],
    ['python3 -m pytest tests/', 'Bash(python3 -m pytest:*)'],
    ['uv run pytest -q', 'Bash(uv run pytest:*)'],
    ["cat '/tmp/guide-a.md'", 'Bash(cat:*)'],
    ['find src -name "*.js"', 'Bash(find:*)'],
    ['make test', 'Bash(make test:*)'],
  ]) {
    assert.equal(deriveBashRule(cmd), expected, cmd);
  }

  // Codex outer shell wrapper unwraps once, but still refuses inner shells or compound ops.
  assert.equal(deriveBashRule(['/bin/bash', '-lc', "cat '/tmp/a.md'"], { unwrapShellWrapper: true }), 'Bash(cat:*)');
  assert.equal(deriveBashRule('/bin/bash -lc "npm test -- unit"', { unwrapShellWrapper: true }), 'Bash(npm test:*)');
  assert.equal(deriveBashRule('/bin/bash -lc "bash -c \'npm test\'"', { unwrapShellWrapper: true }), null);
  assert.equal(deriveBashRule('/bin/bash -lc "npm test && rm -rf /"', { unwrapShellWrapper: true }), null);

  // Unsafe commands must never produce a standing rule.
  for (const unsafe of [
    '',
    'npm test && git status',
    'npm test || true',
    'npm test; id',
    'npm test | head',
    'echo hi > .bashrc',
    'cat < /etc/passwd',
    'echo $(whoami)',
    'echo `id`',
    'echo "$HOME"',
    'FOO=bar npm test',
    'npm test\ngit status',
    'bash -c "npm test"',
    'sh -c "ls"',
    'eval "npm test"',
    'sudo npm test',
    'rm -rf dist',
    'curl https://example.com',
    'git -c core.sshCommand=evil fetch',
    'git push origin main',
    'git reset --hard',
    'node -e "console.log(1)"',
    'python3 -c "import os"',
    'npx',
    'npm run',
    'npm publish',
    'find . -exec rm {} +',
    'sed -i "s/a/b/" file',
    '*/bin/ls',
  ]) {
    assert.equal(deriveBashRule(unsafe), null, 'must refuse: ' + JSON.stringify(unsafe));
  }
});

test('per-harness permission request shapes derive safe scoped rules and refuse unsafe or opaque ones', () => {
  const project = '/workspace/app';
  const ctx = { projectRoot: project, cwd: project };

  // Codex app-server
  assert.equal(derivePermissionRule('item/commandExecution/requestApproval', { command: ['/bin/bash', '-lc', 'git status'] }, ctx), 'Bash(git status:*)');
  assert.equal(derivePermissionRule('item/fileChange/requestApproval', { paths: [join(project, 'src/a.js')] }, ctx), 'Edit');
  assert.equal(derivePermissionRule('item/fileChange/requestApproval', { grantRoot: project }, ctx), 'Edit');
  assert.equal(derivePermissionRule('item/fileChange/requestApproval', { paths: ['/etc/hosts'] }, ctx), null);
  assert.equal(derivePermissionRule('item/fileChange/requestApproval', { paths: [join(project, '.claude/settings.json')] }, ctx), null);
  assert.equal(derivePermissionRule('item/fileChange/requestApproval', { paths: [join(project, '.git/config')] }, ctx), null);
  assert.equal(derivePermissionRule('item/fileChange/requestApproval', { paths: [join(project, '.mcp.json')] }, ctx), null);
  assert.equal(derivePermissionRule('item/fileChange/requestApproval', {}, ctx), null);
  assert.equal(derivePermissionRule('item/permissions/requestApproval', { permissions: { network: true } }, ctx), null);

  // ACP (OpenCode & Antigravity editor)
  assert.equal(derivePermissionRule('session/request_permission', { toolCall: { kind: 'execute', rawInput: { command: 'npm test' } } }, ctx), 'Bash(npm test:*)');
  assert.equal(derivePermissionRule('session/request_permission', { toolCall: { kind: 'execute' } }, ctx), null);
  assert.equal(derivePermissionRule('session/request_permission', { toolCall: { kind: 'edit', locations: [{ path: join(project, 'README.md') }] } }, ctx), 'Edit');
  assert.equal(derivePermissionRule('session/request_permission', { toolCall: { kind: 'edit', locations: [{ path: '/other/README.md' }] } }, ctx), null);
  assert.equal(derivePermissionRule('session/request_permission', { toolCall: { kind: 'fetch', rawInput: { url: 'https://docs.example.com/api' } } }, ctx), 'WebFetch(domain:docs.example.com)');
  assert.equal(derivePermissionRule('session/request_permission', { toolCall: { kind: 'read', title: 'Read file', rawInput: { Path: '/tmp/guide.md' } } }, ctx), 'Read');
  assert.equal(derivePermissionRule('session/request_permission', { toolCall: { kind: 'read', rawInput: { Path: '/home/u/.ssh/id_rsa' } } }, ctx), null);
  assert.equal(derivePermissionRule('session/request_permission', { toolCall: { kind: 'other', title: 'Do something vague' } }, ctx), null);
  assert.equal(derivePermissionRule('session/request_permission', { toolCall: { _meta: { opencode: { tool: 'external_directory' } } } }, ctx), null);

  // Antigravity native hook
  assert.equal(derivePermissionRule('antigravity/tool', { name: 'run_command', args: { CommandLine: 'npm test' } }, ctx), 'Bash(npm test:*)');
  assert.equal(derivePermissionRule('antigravity/tool', { name: 'write_file', args: { Path: join(project, 'src/x.js') } }, ctx), 'Edit');
  assert.equal(derivePermissionRule('antigravity/tool', { name: 'write_file', args: { Path: '/tmp/outside.js' } }, ctx), null);
  assert.equal(derivePermissionRule('antigravity/tool', { name: 'read_file', args: { Path: '/tmp/guide.md' } }, ctx), 'read_file');
  assert.equal(derivePermissionRule('antigravity/tool', { name: 'read_url_content', args: { Url: 'https://github.com/org/repo' } }, ctx), 'WebFetch(domain:github.com)');

  // Saved Claude accounts (`can_use_tool`)
  assert.equal(derivePermissionRule('can_use_tool', { toolCall: { title: 'Bash', rawInput: { command: 'npm test' } } }, ctx), 'Bash(npm test:*)');
  assert.equal(derivePermissionRule('can_use_tool', { toolCall: { title: 'Bash', rawInput: { command: 'npm test', dangerouslyDisableSandbox: true } } }, ctx), null);
  assert.equal(derivePermissionRule('can_use_tool', { toolCall: { title: 'Edit', rawInput: { file_path: join(project, 'a.ts') } } }, ctx), 'Edit');
  assert.equal(derivePermissionRule('can_use_tool', { toolCall: { title: 'Write', rawInput: { file_path: join(project, '.mcp.json') } } }, ctx), null);
  assert.equal(derivePermissionRule('can_use_tool', { toolCall: { title: 'Read', kind: 'read', rawInput: { file_path: '/tmp/guide.md' } } }, ctx), 'Read');
  assert.equal(derivePermissionRule('can_use_tool', { toolCall: { title: 'WebFetch', rawInput: { url: 'https://code.claude.com/docs' } } }, ctx), 'WebFetch(domain:code.claude.com)');
  assert.equal(derivePermissionRule('can_use_tool', { toolCall: { title: 'mcp__docs__search', rawInput: {} } }, ctx), 'mcp__docs__search');
  assert.equal(derivePermissionRule('can_use_tool', { toolCall: { title: 'ExitPlanMode', rawInput: {} } }, ctx), null);

  // Labels & summaries
  assert.equal(alwaysAllowLabel('Bash(npm test:*)'), 'Always allow `npm test` commands in this project');
  assert.equal(alwaysAllowLabel('Edit'), 'Always allow edits in this project');
  assert.equal(alwaysAllowLabel('WebFetch(domain:github.com)'), 'Always allow fetching `github.com` in this project');
  assert.equal(alwaysAllowLabel('Read'), 'Always allow `Read` in this project');
  assert.equal(alwaysAllowLabel(null), null);
  assert.equal(ruleSummary('Edit'), 'Project edits');
  assert.equal(ruleSummary('Bash(npm test:*)'), 'Bash(npm test:*)');
});

test('database schema check refuses the old harness-wide agent_project_approvals table without rule', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'rh-old-approvals-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'activity.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE "agent_project_approvals"(id TEXT PRIMARY KEY,project TEXT NOT NULL,adapter TEXT NOT NULL,profile TEXT NOT NULL,label TEXT NOT NULL,UNIQUE(project,adapter,profile))');
  db.close();
  await assert.rejects(openDatabase(file), /move aside the incompatible rh-mod database/);
});
