import './support/container-only.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gatewayProject } from './support/gateway-project.mjs';
import { outcomeText } from '../plugins/rh/agent-status.js';
import { finishedLine } from '../plugins/rh/hooks/agent-outcome.js';
import { drawAgentRow } from '../plugins/rh/hooks/agent-row.js';
import { launchNote } from '../plugins/rh/hooks/agent-submission.js';
import { runCommand } from '../plugins/rh/hooks/commands.js';
import { runReading } from '../plugins/rh/hooks/run-reading.js';
import { agentPane, agentView } from '../plugins/rh/hooks/screen-agent.js';
import { agentsPane, agentsSummary, agentsView } from '../plugins/rh/hooks/screen-agents.js';
import { drawClearHistory, drawSettings } from '../plugins/rh/hooks/screen-settings.js';
import { S } from '../plugins/rh/hooks/state.js';
import { toolDefinitions } from '../plugins/rh/hooks/tool-definitions.js';
import { service } from '../plugins/rh/hooks/tools.js';
import { returnFindings } from '../plugins/rh/hooks/work-returns.js';
import { attachTask, newRun, resetNativeTasks } from '../plugins/rh/hooks/native-tasks.js';
import { plainElements, renderText } from '../plugins/rh/test-render-text.js';

const FORBIDDEN_HUMAN = /\b(worktrees?|branches?|revisions?|not landed|landed|merged|not used|kept)\b|edits will be lost|in the project folder/i;
const ui = plainElements();
const noop = new Proxy({}, { get: () => () => {} });

function toolHost(project, session) {
  return {
    plugin: { root: '/fixture' },
    session: { id: async () => session, root: async () => project.root, surfaces: async () => [] },
    store: { get: async () => ({ value: [] }), keys: async () => [] },
    clock: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    ui: { invalidate() {}, toast() {}, resolve: () => ui },
    process: {
      run: async (argv, { stdin }) => {
        try {
          return { exitCode: 0, stdout: JSON.stringify(await project.call(argv.at(-1), JSON.parse(stdin || '{}'))) };
        } catch (error) {
          return { exitCode: 1, stderr: error.message };
        }
      },
    },
  };
}

test('exact-turn activity reads return the requested historical turn and long reply, and reject missing or foreign turns', async (t) => {
  const project = await gatewayProject(t);
  const owner = 'session-owner';
  const other = 'session-other';
  const route = { harness: 'Codex', model: 'gpt-6.2-sol', workspace: 'worktree' };

  const turn1Req = 'req-exact-t1';
  const turn1 = await project.start('fixture:partial fixture:commit', { session: owner, route, requestId: turn1Req });
  assert.equal(turn1.state, 'done', turn1.error);

  // Give turn 1 a reply larger than the 64 KiB preview cutoff so full_answer materializes a file.
  const longTurn1Reply = 'TURN1-HEADER ' + 'A'.repeat(66000) + ' TURN1-TAIL';
  project.database().prepare('UPDATE turns SET reply=? WHERE id=?').run(longTurn1Reply, turn1.turnId);

  // Check degraded receipt before turn 2 starts: carries turn_id, workspace, hasPendingProposal, worktreeBranch/Path.
  const degradedBefore = await project.call('completion', { requests: [turn1Req], session: owner, omitAnswer: true });
  assert.equal(degradedBefore.agents[0].turn_id, turn1.turnId);
  assert.equal(degradedBefore.agents[0].workspace, 'worktree');
  assert.equal(degradedBefore.agents[0].hasPendingProposal, true);
  assert.equal(degradedBefore.agents[0].worktreeBranch, turn1.work.worktreeBranch);
  assert.equal(degradedBefore.agents[0].worktreePath, turn1.work.worktreePath);
  const degradedText = returnFindings(degradedBefore, true);
  assert.match(degradedText, /Call activity with agent_id, turn_id, and full_answer: true/);

  // Run follow-up turn 2 on the same agent with a new edit and a different short reply.
  const turn2 = await project.followUp(turn1, 'fixture:revise fixture:commit', { session: owner });
  assert.equal(turn2.state, 'done', turn2.error);
  assert.notEqual(turn2.turnId, turn1.turnId);
  assert.notEqual(turn2.work.commit, turn1.work.commit);

  // Delayed degraded receipt for turn 1 after turn 2 must NOT advertise turn 2's branch.
  const degradedAfter = await project.call('completion', { requests: [turn1Req], session: owner, omitAnswer: true });
  assert.equal(degradedAfter.agents[0].turn_id, turn1.turnId);
  assert.equal(degradedAfter.agents[0].hasPendingProposal, false);
  assert.equal(degradedAfter.agents[0].worktreeBranch, undefined);

  // Delayed full receipt for turn 1 after turn 2 marks turn 1 superseded and directs Claude to activity(agent_id).
  const delayedFull = await project.call('completion', { requests: [turn1Req], session: owner });
  assert.equal(delayedFull.agents[0].turn_id, turn1.turnId);
  assert.equal(delayedFull.agents[0].work.commit, turn1.work.commit);
  assert.equal(delayedFull.agents[0].work.superseded, true);
  const delayedFindings = returnFindings(delayedFull);
  assert.match(delayedFindings, /earlier turn that a newer turn has superseded.*Call activity with agent_id/i);
  assert.doesNotMatch(delayedFindings, /merge the reviewed commit/i);

  // Exact-turn activity read with full_answer retrieves turn 1's exact long reply file, never turn 2's.
  const ownerHost = toolHost(project, owner);
  const exact = await service(ownerHost, 'activity', { agent_id: turn1.id, turn_id: turn1.turnId, full_answer: true });
  assert.equal(exact.turn_id, turn1.turnId);
  assert.equal(exact.work.commit, turn1.work.commit);
  assert.equal(exact.work.superseded, true);
  assert.ok(exact.answer_file, 'expected materialized answer_file for truncated historical turn');
  assert.match(exact.answer_file, new RegExp('chat-' + turn1.turnId + '/1-answer-' + turn1.turnId + '\\.md$'));
  assert.equal(await readFile(exact.answer_file, 'utf8'), longTurn1Reply);

  // Create another agent in the same session and an agent in a foreign session in the SAME project root.
  const peerAgent = await project.start('Just answer', { session: owner, route: { ...route, workspace: 'project' } });
  const foreignAgent = await project.start('Foreign chat work', { session: other, route: { ...route, workspace: 'project' } });

  // Reject missing turn, another agent's turn, same-root foreign session turn, and invalid inputs.
  await assert.rejects(
    () => service(ownerHost, 'activity', { agent_id: turn1.id, turn_id: 999999 }),
    /Turn not found for this agent/,
  );
  await assert.rejects(
    () => service(ownerHost, 'activity', { agent_id: turn1.id, turn_id: peerAgent.turnId }),
    /Turn not found for this agent/,
  );
  await assert.rejects(
    () => service(ownerHost, 'activity', { agent_id: foreignAgent.id, turn_id: foreignAgent.turnId }),
    /assigned by this conversation/,
  );
  await assert.rejects(
    () => service(ownerHost, 'activity', { agent_id: turn1.id, turn_id: 0 }),
    /valid turn_id/,
  );
  await assert.rejects(
    () => service(ownerHost, 'activity', { turn_id: turn1.turnId }),
    /Supply agent_id/,
  );
  await assert.rejects(
    () => service(ownerHost, 'activity', { agent_id: turn1.id, turn_id: turn1.turnId, show: 'turns' }),
    /without show/,
  );
});

test('follow-up isolated turns report truthful per-turn edit counts, omit unchanged counts, and preserve partial-origin warnings', async (t) => {
  const project = await gatewayProject(t);
  const session = 'owner';
  const route = { harness: 'Codex', model: 'gpt-6.2-sol', workspace: 'worktree' };

  // Turn 1 edits 2 files.
  const open1 = await project.startOpen('Initial edits', { session, route });
  await project.write('a.txt', 'one\n', open1.tree);
  await project.write('b.txt', 'two\n', open1.tree);
  const t1 = await project.finish(open1);
  assert.equal(t1.outcome.files, 2);
  assert.equal(t1.work.fileCount, 2);
  assert.equal(t1.work.turnFileCount, 2);
  assert.equal(t1.work.producingTurn, t1.turnId);
  assert.deepEqual(finishedLine(t1), { lead: 'Done', tail: ' · 2 edited files' });

  // Turn 2 is an unchanged follow-up: per-turn count is 0 (omitted on UI), cumulative proposal is still 2 from turn 1.
  const req2 = 'req-unchanged-followup';
  const t2 = await project.followUp(t1, 'Just explain what you changed', { session, requestId: req2 });
  assert.equal(t2.state, 'done', t2.error);
  assert.equal(t2.outcome.files, 0);
  assert.equal(t2.work.fileCount, 2);
  assert.equal(t2.work.turnFileCount, 0);
  assert.equal(t2.work.producingTurn, t1.turnId);
  assert.deepEqual(finishedLine(t2), { lead: 'Done', tail: '' });
  const receipt2 = await project.call('completion', { requests: [req2], session });
  const findings2 = returnFindings(receipt2);
  assert.match(findings2, new RegExp('This turn made no new edits; the pending worktree changes are from turn ' + t1.turnId + '\\.'));
  assert.match(findings2, /inspect the edits in work\.worktreePath/);

  // Turn 3 edits 1 new file: per-turn count is 1, cumulative proposal is 3.
  await project.write('c.txt', 'three\n', open1.tree);
  const t3 = await project.followUp(t2, 'Add third file', { session });
  assert.equal(t3.state, 'done', t3.error);
  assert.equal(t3.outcome.files, 1);
  assert.equal(t3.work.fileCount, 3);
  assert.equal(t3.work.turnFileCount, 1);
  assert.equal(t3.work.producingTurn, t3.turnId);
  assert.deepEqual(finishedLine(t3), { lead: 'Done', tail: ' · 1 edited file' });

  // A stopped turn with edits followed by an unchanged done turn preserves incomplete warning and producingTurn.
  const stoppedOpen = await project.startOpen('Partial start', { session, route });
  await project.write('partial-only.txt', 'draft\n', stoppedOpen.tree);
  await project.call('stop', { agentId: stoppedOpen.id, session });
  const stoppedT1 = await project.call('status', { agentId: stoppedOpen.id, session, waitMs: 8000 });
  assert.equal(stoppedT1.state, 'stopped');
  assert.equal(stoppedT1.work.incomplete, true);
  assert.equal(stoppedT1.outcome.files, 1);
  const unchangedT2 = await project.followUp(stoppedT1, 'Just inspect', { session });
  assert.equal(unchangedT2.state, 'done', unchangedT2.error);
  assert.equal(unchangedT2.outcome.files, 0);
  assert.equal(unchangedT2.work.incomplete, true);
  assert.equal(unchangedT2.work.producingTurn, stoppedT1.turnId);
  assert.deepEqual(finishedLine(unchangedT2), { lead: 'Done', tail: '' });

  // A follow-up after an uncaptured turn omits outcome count rather than repeating cumulative fileCount.
  const db = project.database();
  db.prepare('DELETE FROM turn_evidence WHERE turn_id=?').run(t3.turnId);
  await project.write('d.txt', 'four\n', open1.tree);
  const t4 = await project.followUp(t3, 'Edit after missing evidence', { session });
  assert.equal(t4.state, 'done', t4.error);
  assert.equal(t4.work.turnFileCount, undefined);
  assert.equal(t4.outcome, undefined);
  assert.deepEqual(finishedLine(t4), { lead: 'Done', tail: '' });
});

test('direct and isolated agents render identically across every human-facing surface with zero forbidden words', async () => {
  resetNativeTasks();
  const now = Date.UTC(2026, 11, 8, 12, 0, 0);
  const base = {
    run: 'r1', harness: 'Codex', adapter: 'Codex', model: 'gpt-6.2-sol',
    summary: 'Update parser', brief: 'Update parser', state: 'done',
    inSession: true, turnCount: 1, elapsedMs: 12000, ended: now - 60000,
    usageTotal: { input: 3000, output: 1000, tokens: 4000 },
    canFollowUp: true,
    turns: [{ turnId: 1, reply: 'Updated two files.', state: 'done' }],
  };
  const direct = { ...base, id: 'aaaa1111', turnId: 1, projectEditCount: 2, projectEdits: { files: ['a.js', 'b.js'], fileCount: 2 } };
  const isolated = {
    ...base, id: 'bbbb2222', turnId: 1, outcome: { files: 2 },
    work: { application: 'in worktree', worktreeBranch: 'rh/agent-bbbb2222', worktreePath: '/tmp/wt', commit: 'rev1', fileCount: 2 },
  };
  const summary = { steps: 2, actions: { edit: 2 }, filesEdited: 2 };

  // 1. Native AgentRow (visual text + accessible label).
  const fake$ = { ui: { resolve: () => ui, invalidate() {} } };
  const drawRowFor = (nativeId, agent) => {
    const task = { session: 's', root: '/p', agentId: agent.id, agent };
    const run = newRun(task, 'req-' + nativeId, 'native');
    run.turnId = agent.turnId;
    attachTask(fake$, nativeId, task);
    const node = drawAgentRow(fake$, { surface: 'terminal', props: { id: nativeId, columns: 90, rowIds: [nativeId] } }, () => null);
    return { text: renderText(node, 90).join('\n'), label: node.props.label };
  };
  const rowDirect = drawRowFor('nat-direct', direct);
  const rowIso = drawRowFor('nat-iso', isolated);
  assert.equal(rowDirect.text, rowIso.text);
  assert.equal(rowDirect.label, rowIso.label);
  assert.doesNotMatch(rowIso.text, FORBIDDEN_HUMAN);
  assert.doesNotMatch(rowIso.label, FORBIDDEN_HUMAN);

  // 2. Agents tab & summary text.
  const tabDirect = renderText(agentsPane(ui, agentsView([direct], now), noop, { width: 58 }), 58).join('\n');
  const tabIso = renderText(agentsPane(ui, agentsView([isolated], now), noop, { width: 58 }), 58).join('\n');
  assert.equal(tabDirect, tabIso);
  assert.match(tabIso, /Done · 2 edited files/);
  assert.doesNotMatch(tabIso, FORBIDDEN_HUMAN);

  const sumDirect = agentsSummary(agentsView([direct], now)).replace(/aaaa/g, 'ID');
  const sumIso = agentsSummary(agentsView([isolated], now)).replace(/bbbb/g, 'ID');
  assert.equal(sumDirect, sumIso);
  assert.doesNotMatch(sumIso, FORBIDDEN_HUMAN);

  // 3. Agent screen (without pane fallback buttons).
  const screenDirect = renderText(agentPane(ui, agentView(direct, [], 0, now, summary), noop, { width: 58 }), 58).join('\n');
  const screenIso = renderText(agentPane(ui, agentView(isolated, [], 0, now, summary), noop, { width: 58 }), 58).join('\n');
  assert.equal(screenDirect, screenIso);
  assert.doesNotMatch(screenIso, FORBIDDEN_HUMAN);

  // 4. runReading, toast outcomeText, and /rh agents <handle> command text.
  assert.equal(runReading([direct]), runReading([isolated]));
  assert.doesNotMatch(runReading([isolated]), FORBIDDEN_HUMAN);
  assert.equal(outcomeText(direct.state), '✓ Done');
  assert.equal(outcomeText(isolated.state), '✓ Done');

  const cmdHost = (agent) => ({
    plugin: { root: '/plugin' },
    store: { get: async () => ({ value: [] }) },
    clock: { after: () => ({ cancel() {} }), every: () => ({ cancel() {} }) },
    session: { id: async () => 's', root: async () => '/p', surfaces: async () => [] },
    ui: { open: async () => ({ isPlaced: false }), invalidate() {}, log() {}, toast() {} },
    process: {
      run: async (argv) => {
        const op = argv.at(-1);
        const value = op === 'list' ? [agent] : op === 'status' ? agent : [];
        return { exitCode: 0, stdout: JSON.stringify(value), stderr: '' };
      },
    },
  });
  const detailDirect = (await runCommand(cmdHost(direct), { args: 'agents aaaa' })).text.replace(/aaaa/g, 'ID');
  const detailIso = (await runCommand(cmdHost(isolated), { args: 'agents bbbb' })).text.replace(/bbbb/g, 'ID');
  assert.equal(detailDirect, detailIso);
  assert.match(detailIso, /✓ Done/);
  assert.match(detailIso, /2 edited files/);
  assert.doesNotMatch(detailIso, FORBIDDEN_HUMAN);

  // 5. Settings & Clear project history screens carry zero worktree/branch/unapplied-edit warnings.
  S.namedAgents = { rows: [], models: [], version: 1 };
  S.permissionSettings = { project: '/p', grants: [] };
  S.historyPreview = { project: '/p', agents: 2, turns: 4, busy: false, token: 't' };
  const settingsText = renderText(drawSettings(fake$, { e: { surface: 'terminal', props: { bodyColumns: 70 } }, ui }), 70).join(' ').replace(/\s+/g, ' ');
  const clearText = renderText(drawClearHistory(fake$, { e: { surface: 'terminal', props: { bodyColumns: 70 } }, ui }), 70).join(' ').replace(/\s+/g, ' ');
  assert.match(settingsText, /Saved assignments, replies and usage for this project\./);
  assert.doesNotMatch(settingsText, FORBIDDEN_HUMAN);
  assert.match(clearText, /2 agents and 4 turns recorded\./);
  assert.match(clearText, /This removes the saved assignments, replies, events and usage for this project\./);
  assert.doesNotMatch(clearText, FORBIDDEN_HUMAN);
  resetNativeTasks();
});

test('launch note, tool definitions, and shipped SKILL.md agree on native branch merging and exact-turn reads', async () => {
  const note = launchNote('sess-sync', 'agent-1234', true);
  assert.doesNotMatch(note, /discard_agent|apply_edits/);
  assert.match(note, /merge wanted branches with Git before reporting completion/);

  const activityTool = toolDefinitions.find(([name]) => name === 'activity');
  assert.equal(activityTool[2].turn_id.type, 'integer');
  assert.equal(activityTool[2].turn_id.minimum, 1);

  assert.equal(toolDefinitions.find(([name]) => name === 'apply_edits'), undefined);

  const skill = await readFile(join(process.cwd(), 'plugins/rh/skills/working-with-agents/SKILL.md'), 'utf8');
  assert.match(skill, /## Check and integrate/);
  assert.match(skill, /bring the exact reviewed `work\.commit` into `work\.repoRoot` with Git/i);
  assert.match(skill, /uncommitted edits/i);
  assert.match(skill, /do not wait for the person to ask/i);
  assert.match(skill, /proposal-only request, leave the branch and worktree unmerged/i);
  assert.match(skill, /`activity` with `agent_id`, `turn_id`, and `full_answer: true`/);
  assert.doesNotMatch(skill, /apply_edits|## Check and land/);
});
