# How rh-mod fits together

rh-mod runs inside Claude Code and launches local harness processes when work is assigned. It has no separate service to install and no idle gateway listener.

## Where to make a change

| Boundary | Responsibility | Entry point |
| --- | --- | --- |
| Claude Code | Register Agent types, commands, tools, native task and step rendering, and the side pane. | [Hooks registration](../plugins/rh/hooks/register.js) |
| Hooks to gateway | Start a Node process in the selected project, send a JSON request on stdin and read its JSON reply. | [Gateway bridge](../plugins/rh/hooks/gateway.js) |
| Gateway to harness | Validate and record the request, then start a detached runner. Dispatch hands off to the Codex app-server, ACP (OpenCode and Antigravity editor), Antigravity CLI, or Claude CLI runner, sharing JSON-RPC session lifecycle, permission/question handling, and usage/context accounting. | [Gateway](../plugins/rh/gateway/), [harness dispatch](../plugins/rh/gateway/harnesses.mjs), [Codex](../plugins/rh/gateway/codex-agent.mjs), [ACP](../plugins/rh/gateway/acp-agent.mjs), [Antigravity](../plugins/rh/gateway/antigravity-agent.mjs), [Claude](../plugins/rh/gateway/claude-agent.mjs), [session](../plugins/rh/gateway/harness-session.mjs), [requests](../plugins/rh/gateway/harness-requests.mjs), and [usage](../plugins/rh/gateway/harness-usage.mjs) |
| Durable state | Record agent sessions, turns, activity, permission requests, usage, disabled and signed-out harness state, worktree metadata, and chat delivery in local SQLite. Record named agents separately in Claude's versioned plugin store. | [Database](../plugins/rh/gateway/database.mjs), per-table stores (`agent-store.mjs`, `turn-store.mjs`, `receipt-store.mjs`, `worktree-store.mjs`, `harness-auth.mjs`) and [named agent store](../plugins/rh/hooks/named-agent-store.js) |
| Git workspace | Create linked worktrees from committed `HEAD` on ordinary Git branches (`rh/agent-*`), inspect changes read-only (never committing on the harness's behalf), remove unchanged worktrees immediately, and tidy merged or discarded worktrees and branches safely. | [Git helpers](../plugins/rh/gateway/git-snapshots.mjs), [worktrees](../plugins/rh/gateway/worktrees.mjs), [preparation](../plugins/rh/gateway/worktree-preparation.mjs), [edits](../plugins/rh/gateway/worktree-edits.mjs), and [tidy checks](../plugins/rh/gateway/worktree-tidy.mjs) |

### Gateway agent modules

| Module | Responsibility |
| --- | --- |
| [agents.mjs](../plugins/rh/gateway/agents.mjs) | CLI entry point, process/context bootstrap and action dispatch. |
| [agent-assignment.mjs](../plugins/rh/gateway/agent-assignment.mjs) | Route validation, request deduplication, scheduling, runner spawning and inline submission. |
| [agent-steering.mjs](../plugins/rh/gateway/agent-steering.mjs) | Live steering instructions, `message-agent` routing, stop requests and question claims. |
| [agent-runner.mjs](../plugins/rh/gateway/agent-runner.mjs) | Detached runner loop: worktree setup, prompt envelope, harness execution and turn finalization. |
| [agent-completions.mjs](../plugins/rh/gateway/agent-completions.mjs) | Completion receipt polling, result projection and native relay progress/return waits. |
| [agent-views.mjs](../plugins/rh/gateway/agent-views.mjs) | Read views for agent status (including chat-scoped exact-turn reads), turn evidence, history, lists, chat summary, active loop, activity and reply files. |
| [agent-landing.mjs](../plugins/rh/gateway/agent-landing.mjs) | Discarding agents and clearing project history under project and worktree locks. |
| [agent-worktree.mjs](../plugins/rh/gateway/agent-worktree.mjs) | Worktree edit capture, retiring unedited worktrees, merged-branch tidying, disposal and store/repo reconciliation. |
| [agent-eligibility.mjs](../plugins/rh/gateway/agent-eligibility.mjs) | Input validation (`needed`) and action eligibility guards for follow-ups, discarding and output reads. |
| [database.mjs](../plugins/rh/gateway/database.mjs) | SQLite schema verification, database opening and transaction helpers. |
| [agent-store.mjs](../plugins/rh/gateway/agent-store.mjs) | `agents` and `session_cost` queries, visibility lookups and route JSON updates. |
| [turn-store.mjs](../plugins/rh/gateway/turn-store.mjs) | `turns`, `turn_silence`, `turn_gateway_revisions` and turn-scoped observations/permissions/instructions/questions access. |
| [receipt-store.mjs](../plugins/rh/gateway/receipt-store.mjs) | `receipts`, `receipt_owners`, `run_owners`, `run_bases`, `chat_returns` and `store_reconciled` access. |
| [worktree-store.mjs](../plugins/rh/gateway/worktree-store.mjs) | `agent_worktrees`, `turn_evidence` and native-task worktree binding queries. |

## From assignment to reply

1. Claude launches a registered type with its native `Agent` tool, or the person runs `/rh ask`. The [launch hook](../plugins/rh/hooks/agent-launch.js) offers agent types and handles `Agent` tool calls and `agent.spawn`; [assignment submission](../plugins/rh/hooks/agent-submission.js) submits single turns from commands and tools and attaches carrier native tasks; an explicitly requested model that has no registered type is validated and launched by [unlisted agent launch](../plugins/rh/hooks/unlisted-agent.js) through `launch_unlisted_agent`.
2. The gateway records the assignment, initial turn and request receipt, and starts the runner. A repeated request with the same ID and contents returns its existing receipt. The runner can continue independently of the Claude UI.
3. The runner starts in the project, or prepares an isolated worktree if requested. It records harness events and results. [Native task bookkeeping](../plugins/rh/hooks/native-tasks.js) tracks live native task bindings and run lifecycles, while [native task controls](../plugins/rh/hooks/native-task-controls.js) handle `SendMessage`, `TaskStop`, resume and follow-ups. Corrections and stops target a turn, while a follow-up starts a new turn on the same agent. A runner that disappears does not cause an unconfirmed turn to start again.
4. The assigning chat receives requests and results. [Native task reports](../plugins/rh/hooks/native-task-report.js) run `turn.step`, deliver `agent.report`, release git worktrees and rewrite failed task notices. [Chat delivery](../plugins/rh/hooks/work-returns.js) reads outstanding receipts and coordinates with native task delivery so the same result is not posted twice. A pending result can be picked up when the chat reopens, and degraded receipts carry `turn_id` so Claude can retrieve that exact turn with `activity`. Each isolated worktree starts from the checkout's committed `HEAD` on its own Git branch (`rh/agent-*`). Just like Claude Code's native worktree subagents, rh-mod never commits on the harness's behalf: if nothing changed (clean working tree at `HEAD`), the worktree and branch are removed immediately; otherwise uncommitted edits stay in `worktreePath` and committed edits stay on `worktreeBranch`, and the result returns `worktreePath`, `worktreeBranch`, `commit`, `repoRoot` (and a per-turn edit count for the pane) so Claude inspects and integrates the edits into `repoRoot` before reporting completion. Clean, unlocked finished worktrees whose commit is reachable from a checked-out branch HEAD (not detached `HEAD`) tidy themselves automatically when their branch has not moved; `discard_agent` removes the worktree and its checked-out branch explicitly, while `clearHistory` applies native's non-explicit removal rule (keeping dirty, locked, or unmerged worktrees). Worktree preparation links directories configured in Claude Code's `worktree.symlinkDirectories` setting (for example, `node_modules`) and copies ignored files only when `.worktreeinclude` lists them (matching Claude Code's native rules); it never installs dependencies automatically, leaving installs to the agent under its own sandbox and permissions.

In-memory hook display state lives in [shared display state](../plugins/rh/hooks/state.js) with single-module ownership for every field; operational state (timers, request counters, in-flight loads, dialog sets and task maps) lives in its owning module and resets on both `session.start` and `session.end` through [session lifecycle hooks](../plugins/rh/hooks/session-hooks.js).

A permission decision answers a request the native harness is already offering. Standing grants are scoped to the project, harness and profile. Codex questions carry their options back to the assigning chat, where Claude can answer from the assignment or ask the person. Delegated agents work directly without starting their own subagents, and Antigravity also disables timer tools.

## What the pane reads

The [pane](../plugins/rh/hooks/pane.js) renders three tabs. **Harnesses** groups availability, Claude accounts and reported allowances, shows one plain sign-in line for signed-out harnesses or accounts (distinct from transient read failures), lets you disable or enable any harness or saved Claude account, and opens account screens. **Agents** shows current work and can include earlier project work, rendering uniform run outcomes and per-turn edited-file counts regardless of workspace mode; an agent's detail screen reads turns, replies and recorded steps. **Settings** contains named agents, standing permissions and history clearing.

The [command menu](../plugins/rh/hooks/command-menu.js) defines the eight commands. [Dispatch](../plugins/rh/hooks/commands.js) handles `/rh`, `/rh agents [<handle>]`, `/rh usage [<run>]`, `/rh permissions [<harness>]` (and `<request-id> allow-once|deny`), `/rh stop <handle>`, `/rh ask`, `/rh settings` and `/rh help`. Usage is a text reply. A pane is drawn only by the app hosting the session; a terminal-only host gets no pane from a Remote Control viewer.

## Data on disk

The [data folder resolver](../plugins/rh/gateway/data-folder.mjs) defaults to `~/.rh-mod/` and accepts `RH_MOD_HOME`. The folder holds `activity.sqlite`, mod-owned worktrees and full replies. Saved Claude profiles managed by rh-mod live under `~/.rh-mod/claude-accounts/` by default. An existing profile can be linked in place. `CLAUDE_CONFIG_DIR` selects the active Claude configuration and does not move the mod's data.

The [installed pane check](../tests/installed-pane.mjs) exercises pane navigation and agent details with the pinned Claude Code binary. The [review journey](../tests/review-journey.mjs) checks that a result from a delegated review reaches its original chat. See the [test guide](../tests/README.md) to run them.
