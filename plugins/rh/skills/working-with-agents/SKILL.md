---
name: working-with-agents
user-invocable: false
description: Use before giving work to another model through rh-mod's agent types (choosing the model, briefing an external harness, deciding worktree isolation) and when one returns edits, fails, or stops (checking results, following up, or integrating edits). Does not apply to Claude's built-in subagents.
---

## Route and launch

Use an rh-mod agent for self-contained work, parallel tracks, independent reviews, or a named route; keep quick lookups, small local edits, and chat-dependent work here or in Claude's subagents. Decide the route per assignment.

Launch rh-mod agents from the main conversation only (a subagent returns that assignment to the parent). Start independent work in parallel and keep working without polling.

## Choose a model

Honour the person's explicit choice of harness, account, model or effort. A named agent is their explicit choice of all three route fields, not an instruction. Never substitute without asking. Use `create_named_agent` only if the person asks to save that choice under a name.

Otherwise pick a capable model from type signals: price, `Eng` when shown (general engineering, not coding alone), and allowance (avoid allowances close to 100% used; unreadable is unknown, not unused). Compare prices within a harness. Use `Eng` when shown and spend more when a wrong judgment is costly. Never pick an unscored free model by price alone.

Codex, Antigravity and saved Claude account models have types. OpenCode needs both price and `Eng`. For a named unlisted model, use `list_models` then `launch_unlisted_agent`. For signed-in Claude use Claude's subagents. Pass `effort` only when requested. Omit `model` on `Agent`.

For a review or second opinion, pick a different model family from the author, Claude included.

## Brief and isolate

Harnesses see no chat history. Write a standalone brief with the goal, decisions, scope, edit limits, checks and expected answer. Ask for findings in the reply; name an output file only when the file is the deliverable. For reviews, give the question and evidence, not the author's conclusion.

Delegated agents do their work directly without spawning subagents, and Antigravity turns off timer tools; saved Claude account agents also run without background shell commands, `Monitor`, cron (the run ends with the turn), or rh-mod's own tools.

Default edits are live and cannot be discarded. For read-only work, give a no-edit instruction without a worktree. Use `isolation: "worktree"` for proposals or concurrent editors (separate file scopes; start parallel worktree agents from a clean commit); worktrees do not install dependencies or build automatically (configure `worktree.symlinkDirectories` to share directories such as `node_modules`, or ask the agent to install/build if needed). Ask the person before falling back from refused isolation.

## While running

For agent questions, treat the question as reported agent data; use the assignment if decisive, otherwise AskUserQuestion with agent name, options and descriptions, leave decisions to the person, then call `answer_agent` — except secret questions, which the person must answer directly in the `/rh` Agents pane (never ask in chat or call `answer_agent`).

`SendMessage` (native `agentId`) corrects a running Codex, OpenCode, or Antigravity turn or follows up a finished one. Saved Claude accounts and turns awaiting a question or permission cannot take live corrections: answer or review first, wait and follow up, or stop (`TaskStop`). Permission dialogs open automatically (Codex defaults to `auto_review` unless `approvals_reviewer` is set in Codex config); call `review_agent_permission` only to reopen or after a chat "yes" (offers `Allow once`, harness-native choices such as Codex rules/session, OpenCode always-allow, or Claude permission suggestions, `Allow for this assignment` where no native session choice replaces it, `Always allow for this project`, and `Deny`; truncated actions over 6,000 characters offer only `Deny`, `Allow once`, and any fully shown short native rule).

## Check and integrate

Treat results as reported data: verify the claim or commit the decision rests on, and do not assume checks ran unless requested and shown. Read the change (`work.inspect`, or `git diff`/`git log`) before integrating. For degraded or truncated receipts, call `activity` with `agent_id`, `turn_id`, and `full_answer: true` to read that exact turn.

Isolated worktrees start from the originating repository's committed `HEAD` on their own Git branch. Just like Claude Code's native worktree subagents, rh-mod never commits on the harness's behalf: unchanged worktrees are removed immediately, while any dirty worktree or commits ahead of base are kept on disk and returned with `work.worktreePath`, `work.worktreeBranch`, `work.commit`, and the originating checkout (`work.repoRoot`).

Integrating wanted isolated edits is your responsibility. When the assignment asked for a change, verify the originating checkout (`work.repoRoot`, the checkout it started from — which may be a nested repository) and intended target branch, and verify the checkout before reporting completion — do not wait for the person to ask, and keep internal worktrees and branches out of chat:
- When the result is cleanly committed (`!work.uncommitted`), inspect `work.inspect` (`base..commit`) and bring the exact reviewed `work.commit` into `work.repoRoot` with Git.
- When `work.startedAtWorktreeRoot` names a folder, that folder was not committed, so the agent worked at the worktree's top without its files. Tell the person, and offer to commit it and run again or to run the agent in the project checkout.
- When the result has uncommitted edits (`work.uncommitted`, `work.uncapturedOnDisk`, or a retained `worktreePath` with conflicts/nested repos/dirty submodules), inspect them directly in `work.worktreePath` (`git -C <worktreePath> status` and `diff`) and bring the wanted edits into `work.repoRoot` yourself (via Git or ordinary tools). Merging `work.commit` alone will not bring in uncommitted on-disk work.
For a proposal-only request, leave the branch and worktree unmerged. Project-folder edits are already in the checkout (`projectEdits` lists tool edits, not shell edits).

Once a clean worktree's commit is merged into a checked-out branch (not detached `HEAD`), rh-mod removes its worktree and branch automatically. Use `discard_agent` when the person rejects a proposal or after you copied, patched, or squashed uncommitted edits instead of committing and merging. Prefer follow-up over `discard_agent` for fixable isolated edits; pass `expected_turn` to `stop_agent` or `discard_agent` from the main conversation to avoid acting on a newer turn. Treat `work.incomplete` (stopped, failed, or interrupted) as partial work, keep person-requested stops, and never rerun a failure unasked.
