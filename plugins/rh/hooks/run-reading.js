import { completionLabel, findModel, harnessDisplayName, agentModelDisplayName } from '../models.js';
import { outcomeGlyph, outcomeLabel, outcomeState } from '../agent-status.js';
import { tokenTotal } from './usage-format.js';
import { isSecretQuestion, questionGuidance, secretQuestionGuidance } from './question-handoff.js';
export function carrier(j) {
  return j.account || harnessDisplayName(j.adapter || j.harness);
}
export function modelLabel(j) {
  return agentModelDisplayName(j.model);
}
export const agentRoute = (agent, short = false) => [
  agent.account ? 'Claude · ' + agent.account : carrier(agent),
  short && findModel(agent.model)?.name || modelLabel(agent),
].filter(Boolean).join(' · ');
export function agentsInRun(agents, run) {
  return agents
    .filter((j) => (j.run || j.id) === run);
}
export function workTitle(agent, limit = 80) {
  const source = [agent.brief, completionLabel(agent)].find(value => value?.trim()) || 'Delegated work';
  const title = source.trim().replace(/\s+/g, ' ');
  const letters = Array.from(title);
  return letters.length <= limit ? title : letters.slice(0, limit - 1).join('').trimEnd() + '…';
}
export const agentState = (agent) => outcomeState(agent.state);
// How many files the agent's latest turn edited, whether in the project folder or in isolation.
// Omitted (0) when unavailable or 0 so shell-only direct edits are never misreported as "0 edits".
export function editedFileCount(agent) {
  if (agent.removalRequestedAt) return 0;
  const files = agent.outcome?.files;
  if (Number.isFinite(files) && files > 0) return files;
  const inProject = agent.projectEdits?.fileCount ?? agent.projectEditCount ?? 0;
  return Number.isFinite(inProject) && inProject > 0 ? inProject : 0;
}
export function workSummary(agent) {
  const files = editedFileCount(agent);
  if (!files) return '';
  return files === 1 ? '1 edited file' : files + ' edited files';
}
// Plain text also travels in the conversation on clients that do not paint a mod pane.
export function runReading(items) {
  if (!items.length) return 'No delegated work to summarize. Ask Claude to give an agent an assignment.';
  const first = items[0];
  const done = items.filter((j) => j.state === 'done').length;
  const heading = workTitle(first, 140);
  const lines = [
    heading,
    done + ' of ' + items.length + ' complete',
  ];
  for (const j of items) {
    const label = completionLabel(j);
    const symbol = outcomeGlyph(j.state) || (agentState(j) === 'running' ? '●' : '○');
    const route = carrier(j);
    lines.push('', symbol + ' ' + label + (label === route ? '' : ' · ' + route) + ' · ' + outcomeLabel(j.state));
    const details = [
      tokenTotal(j.usageTotal),
      j.turnCount > 1 ? j.turnCount + ' turns' : '',
      workSummary(j),
    ].filter(Boolean);
    if (details.length) lines.push('  ' + details.join(' · '));
  }
  return lines.join('\n');
}

export const pending = (s) => ['queued', 'running', 'stopping'].includes(s);
// Claude's model-facing tools use agent_id. Gateway records use agentId.
export function toolAgentReference(row) {
  if (row.agentId == null) return row;
  const { agentId, ...fields } = row;
  return { agent_id: agentId, ...fields };
}
export function compact(j, full = false) {
  const limit = full ? 64000 : 4000;
  const last = j.turns?.[j.turns.length - 1];
  return {
    agent_id: j.id,
    turn_id: j.turnId,
    harness: j.harness,
    ...(j.account ? { account: j.account } : {}),
    ...(j.model ? { model: j.model } : {}),
    ...(j.effort ? { effort: j.effort } : {}),
    ...(j.adapter ? { via: j.adapter, provider: j.provider || undefined } : {}),
    assignment: j.brief.slice(0, 180),
    state: agentState(j),
    ...(j.removalRequestedAt ? { removalRequestedAt: j.removalRequestedAt } : {}),
    ...(j.workspaceRemovedAt ? { workspaceRemovedAt: j.workspaceRemovedAt } : {}),
    ...(j.awaitingPermission ? { awaitingPermission:true, permission_action:'review_agent_permission' } : {}),
    turns: j.turnCount,
    ...(j.instructions?.length ? {instructions:j.instructions} : {}),
    ...(j.question
      ? isSecretQuestion(j.question)
        ? { awaitingSecretAnswer: true, question_action: secretQuestionGuidance }
        : { question: j.question, question_action: questionGuidance }
      : j.awaitingSecretAnswer
        ? { awaitingSecretAnswer: true, question_action: secretQuestionGuidance }
        : {}),
    elapsed_seconds: Math.floor((j.elapsedMs || 0) / 1000),
    ...(j.gatewayRevision ? {gateway_revision:j.gatewayRevision} : {}),
    ...(typeof j.gatewayCodeChanged === 'boolean' ? {gateway_code_changed:j.gatewayCodeChanged} : {}),
    ...(Number.isFinite(j.longestSilenceMs) ? {longest_silence_seconds:j.longestSilenceMs / 1000} : {}),
    usage: j.usageTotal,
    context: j.context || null,
    ...(j.activity ? { activity: j.activity } : {}),
    ...(j.error ? { error: j.error } : {}),
    ...(j.work ? { work: j.work } : {}),
    ...(j.worktreePath ? { worktreePath: j.worktreePath } : {}),
    ...(j.worktreeBranch ? { worktreeBranch: j.worktreeBranch } : {}),
    ...(j.repoRoot ? { repoRoot: j.repoRoot } : {}),
    ...(j.projectEdits ? { projectEdits: j.projectEdits } : {}),
    ...(j.workspace ? { workspace: j.workspace } : {}),
    ...(j.partialOutput ? { partialOutput: j.partialOutput } : {}),
    ...(last?.reply
      ? {
          answer: last.reply.slice(0, limit),
          ...(last.answerFile ? { answer_file: last.answerFile } : {}),
          ...(last.truncated || last.reply.length > limit ? { answer_truncated: true } : {}),
        }
      : {}),
  };
}
