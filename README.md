# rh-mod

Run Codex, OpenCode, Antigravity or another Claude account as a background agent from Claude Code. Keep working in the same conversation while the agent runs; its answer and any edits come back to the chat that assigned it.

<!-- screenshot: Claude Code desktop with a conversation delegating work to several harnesses, their native task rows running in the chat, and the /rh side pane open on the Agents tab beside it -->

## Install

You need Claude Code with mods enabled and Node.js 22.13 or newer on the `PATH` used by Claude Code. If Node is missing or too old, rh-mod shows a toast at startup. rh-mod finds `codex`, `opencode` and `agy` on `PATH` and uses their existing configuration and sign-ins. No separate service runs in the background.

In Claude Code, add the marketplace and install the plugin:

```
/plugin marketplace add imrkd/rh-mod
/plugin install rh@rh-mod
```

Or run the equivalent commands from a terminal:

```sh
claude plugin marketplace add imrkd/rh-mod
claude plugin install rh@rh-mod
```

- **Activate:** start Claude Code, or run `/reload-plugins` in an open session.

If a harness is installed but signed out, sign in with its CLI before launching it:

| Harness | Sign-in command |
| --- | --- |
| Codex | `codex login` |
| OpenCode | `opencode auth login` |
| Antigravity | `agy acp --login` |
| Claude | `claude auth login` |

Saved Claude accounts are connected and signed in from the **Harnesses** tab (**Add account ›**).

## First run

Ask Claude in chat to delegate work (for example, "Have Codex review this diff" or "Ask Gemini to check this plan"). If you do not name a model, Claude can pick one for you. To launch an agent yourself, use `/rh ask`:

- By model or named agent: `/rh ask <model-or-name> <task>`
- By harness or saved Claude account: `/rh ask Codex <model> :: Review the changes in this checkout`
- With an effort level: `/rh ask Codex <model> :: on high Review the concurrency logic`

While an agent works in the background, Claude Code shows its native task row with its route, current step, elapsed time and tokens. Open the side pane with `/rh` to inspect allowances, running agents and settings in one place.

## How Claude picks a model

- **Native Agent types:** rh-mod registers every available Codex, Antigravity and saved Claude account model as a native `rh:` Agent type. Your current Claude login stays on Claude Code's built-in subagents, so only extra saved Claude accounts add new types. Because OpenCode can expose many providers, an OpenCode model registers automatically only when both a price and an engineering score are known; any unlisted model is still reachable when you ask for it by name.
- **Decision signals:** each Agent type label carries the harness or account and, when known, its per-million-token price, Artificial Analysis Engineering Index (`Eng`) score, and current allowance reading (the tightest active `% used` window, or remaining credit balance). Prices and scores come from bundled catalogues refreshed at most once a day in the background.
- **Guided selection:** rh-mod ships a `working-with-agents` skill that guides Claude on when to delegate, how to write standalone briefs (external harnesses see no chat history), and how to pick a model. Your explicit choice of harness, account, model or effort is always honoured without substitution. Otherwise Claude compares prices within a harness, weighs `Eng` (general engineering, not coding alone) against the stakes of the task, avoids allowances near 100% used, never treats an unreadable allowance as unused, and never picks an unscored free model by price alone. For reviews and second opinions, Claude picks a different model family from the author, Claude included.

## Harnesses, accounts and allowances

Open `/rh` to check connected accounts, external harnesses and current allowances on the **Harnesses** tab.

<!-- screenshot: the /rh Harnesses tab in Claude Code desktop showing the current Claude account, a saved Claude account, installed external harnesses with % used allowance bars and reset times, Disable toggles, and one signed-out harness line such as "Signed out · run codex login" -->

- **Allowances, resets and costs:** **Harnesses** shows `% used` bars and reset countdowns for active windows (session, weekly, monthly, and model- or scope-specific sub-windows), plus Codex and Claude limit reset credits (`available`), OpenCode Console Go windows and monthly USD budgets (`left`), and Claude extra-usage credits. The same readings feed into Agent type labels so Claude sees remaining headroom when choosing a model. Aged readings are dimmed with `Last read` (and `(last known)` on Agent types), expired windows drop off, and unreadable readings show `Could not read its allowance.` rather than `0%`. Pay-as-you-go harnesses with no subscription window show `No allowance window` along with provider-reported session costs when available. Use **Refresh** at the bottom to re-check on demand.
- **Signed-out and disabled harnesses:** a signed-out harness or saved Claude account shows one plain sign-in line (for example, `Signed out · run codex login` or `Signed out · open account to sign in`), is omitted from Agent types, and refuses launches until signed in. Before refusing a launch for a harness marked signed out, rh-mod rechecks it and refuses only on positive sign-out evidence—never on a transient read failure. Use **Disable** or **Enable** on any external harness or saved account to stop rh-mod from offering, probing or launching it; already-running agents finish normally, while follow-ups are refused.
- **Saved Claude accounts:** under **Claude**, choose **Add account ›** to sign in with your browser (with a manual command fallback if the browser does not open) or **Use an existing folder ›** to link an existing Claude profile directory in place. Managed profiles live in `~/.rh-mod/claude-accounts/`. Select a saved account to rename it, check or renew its sign-in (including if the underlying login changed), enable it while disabled, or remove it (removing keeps the login on disk and lets running agents finish); disable it from its row on **Harnesses**. Your current Claude session has no disable switch, but you can label it with **Name it ›**.

## Steering, follow-ups and named agents

- **Session lifetime:** delegated agents live with the chat that started them. When the chat ends (on quit, `/clear`, `/resume`, `/logout`, a fork, or Claude Code exiting), rh-mod stops its running and waiting agents, keeps any worktree edits as partial work, and sets itself up for the new session. Results are not delivered to a reopened chat.
- **Live steering vs. follow-up:** tell Claude in chat or use the agent's detail screen in **Agents** to adjust or continue work. Running Codex, OpenCode and Antigravity turns accept live corrections (**Steer**); any finished agent accepts follow-up turns (**Follow up**) on the same thread. Saved Claude accounts and turns waiting on a permission or question do not accept live corrections—resolve the prompt or wait for the turn to finish, then follow up or stop.
- **Named agents:** open **Settings** (`/rh settings`) and choose **Add named agent ›** (or ask Claude to save one) to give a harness or account, exact model and effort level a short name such as `reviewer`. Use it in chat (`rh:reviewer`) or with `/rh ask reviewer <task>`. A named agent saves only the route and effort, with no instructions. If its harness or account becomes unavailable, disabled or signed out, it stays in **Settings** with a status note and is not offered for launch.

## Permissions, questions and notifications

Agents run under their own harness and profile permissions (Antigravity enters `auto` mode when offered unless `agentMode` is explicitly set; Codex uses `auto_review` unless `approvals_reviewer` is explicitly set in Codex config). Delegated agents work directly without spawning their own subagents, and Antigravity also blocks timer tools (for Antigravity, both depend on a hook that is not mounted for some project paths). When a harness requests approval, rh-mod opens a dialog in the assigning chat listing the requested action—including affected files for Codex file changes and tool arguments for saved Claude accounts. The dialog offers **Allow once**, any native choices the harness offered for that request (such as Codex prefix/host rules or **Allow for this Codex session**, **OpenCode: always allow this**, or saved Claude permission suggestions), **Allow for this assignment** (where the harness does not offer a native session choice), **Always allow for this project**, and **Deny** (using **More choices** when more than four options apply). Native rule choices whose label would be cut off are not offered. Selecting a native choice sends that exact decision back to the harness so the harness records and applies it itself.

<!-- screenshot: a permission approval dialog inside Claude Code chat showing a harness's requested command and its native and rh-mod choices -->

- **Standing approvals and safety limits:** **Always allow for this project** applies only to the displayed harness and profile in that project and never overrides a native harness denial. If an action exceeds 6,000 characters and part of it is hidden in the dialog, broad standing approvals are withheld—only **Deny**, **Allow once**, and any native choice whose short rule is fully shown are offered. Reopen a waiting request with `/rh permissions` (or **Review ›** in **Agents**), and revoke standing approvals in **Settings** or `/rh permissions`.
- **Agent questions:** Codex questions arrive in the assigning chat with their options. Claude can answer from the assignment or ask you, or you can answer directly via **Answer ›** in **Agents**.
- **Notifications:** when an agent is waiting on a permission or question while Claude Code is not focused, rh-mod sends one system notification naming the agent and what it needs—never agent-supplied text—and cancels it automatically once resolved.

## The `/rh` pane and commands

The `/rh` pane has three tabs:

- **Harnesses** shows your current Claude account, saved Claude accounts, external harnesses, allowance bars, reset times and **Disable**/**Enable** controls.
- **Agents** lists **Active** agents (putting those waiting on a permission or answer first with **Review ›** or **Answer ›** links) and **Finished** agents (uniform outcomes and edited-file counts), plus this chat's cumulative agent tokens and **Show earlier project work ›** for other chats in the same project.

  <!-- screenshot: the /rh Agents tab in Claude Code desktop alongside a chat, showing Active (one running agent with its live step), Finished (one completed agent with its edited-file count), and the chat token total at the bottom -->

  Select any agent to open its detail screen: reply (long replies fold with **Show all ›**; oversized replies are saved to disk with **Copy full reply file path**), **Work** summary (files read/edited, commands run), step log (starts open; toggle with **Hide steps ‹** / **Show every step ›**), and inline **Answer**, **Steer**, **Follow up**, **Review ›** and **Stop** controls.

  <!-- screenshot: an agent detail screen in the /rh pane showing the agent's model and token breakdown, its Reply, the Work summary (files read/edited, commands run), step log, and the Follow up input -->

- **Settings** manages named agents, standing permissions (**Revoke ›**) and **Clear project history…** (deletes recorded assignments, replies, events and usage for this project while keeping account connections, named agents, standing permissions, Claude chats, and any dirty, locked or unmerged worktrees).

Usage is always a text reply rather than a fourth tab. Run `/rh usage` for this chat's Claude context, rate limits and prompt cache status (when reported), cumulative delegated tokens by harness and model (`in`, `out`, `cached`; ACP and Claude cache writes count as `in`), inline allowances and reported costs—or pass `<run>` (a run ID or the exact assignment text) to inspect one assignment.

| Command | What it does |
| --- | --- |
| `/rh` | Open **Harnesses**. |
| `/rh agents [<handle>]` | Open **Agents** or one agent's details. |
| `/rh usage [<run>]` | Print this chat's Claude usage, agent tokens by model, allowances and reported costs. Optional `<run>` takes a run ID or the exact assignment text (not an agent handle). |
| `/rh permissions [<harness>]` | Review waiting permission requests or revoke standing approvals (optionally filtered by `<harness>`), or decide directly with `<request-id> allow-once` or `deny`. |
| `/rh stop <handle>` | Stop an active agent in this chat (autocompletes active handles; omit `<handle>` to list them). |
| `/rh ask <target> [MODEL ::] [on <effort>] <task>` | Start an agent by named agent, model, harness or saved Claude account (autocompletes targets). |
| `/rh settings` | Open **Settings**. |
| `/rh help` | List these commands. |

The pane is drawn by the app hosting the session (Claude desktop app, VS Code or terminal). To use the pane in the Claude desktop app, start the session there or move a terminal session with `/desktop`. A desktop, phone or web window viewing a terminal session over Remote Control gets text replies and native choices instead.

## Workspaces and worktrees

Installing with the default user scope does not modify `.claude/settings.json` or any tracked file in your repository.

- **Project folder (default):** agents work directly in your checkout, so edits land in your working tree immediately and cannot be discarded by rh-mod.
- **Isolated Git worktrees:** when Claude runs an agent in isolation (for proposals or parallel edits), rh-mod follows Claude Code's native worktree rules. It creates a linked Git worktree under `~/.rh-mod/worktrees/` from committed `HEAD` on a local `rh/agent-*` branch; uncommitted and untracked files in your checkout are not copied. If you launch from a subfolder that is not committed in `HEAD`, the agent starts at the top of the worktree instead, and both the agent and Claude are told the folder is missing.
- **Worktree preparation:** git-ignored files are copied only when listed in `.worktreeinclude` (skipping `node_modules`, Python virtualenvs and symlinks). Directories in Claude Code's `worktree.symlinkDirectories` setting (for example, `node_modules`) are symlinked from your checkout—edits through a symlink are shared with your checkout, not isolated. Matching Claude Code's native worktree subagents, rh-mod does not install dependencies or run build scripts automatically; configure `worktree.symlinkDirectories` to share directories such as `node_modules`, or let the agent install dependencies itself under its own sandbox and permissions.
- **Integration and cleanup:** rh-mod never commits on the harness's behalf. Unchanged worktrees and branches are removed immediately. Changed worktrees stay on disk so Claude can inspect and integrate wanted edits into your checkout with Git (or leave proposals unmerged). Once a clean, unlocked worktree's commits are merged into a checked-out branch, rh-mod removes the worktree and branch automatically; Claude uses `discard_agent` for rejected worktrees or edits that were copied or squashed instead of merged.

## Remove

In Claude Code:

```
/plugin uninstall rh@rh-mod
```

Optionally remove the marketplace as well:

```
/plugin marketplace remove rh-mod
```

Or from a terminal:

```sh
claude plugin uninstall rh@rh-mod
claude plugin marketplace remove rh-mod
```

Local data stays in `~/.rh-mod/` (or `$RH_MOD_HOME` if set): the activity database (`activity.sqlite`), any remaining agent worktrees, full replies and managed Claude profiles. Delete that folder once you no longer need them.

## Develop

The marketplace manifest lives in `.claude-plugin/marketplace.json` and the installable mod lives in `plugins/rh/`. Start with the [architecture guide](./docs/architecture.md) and follow the [test guide](./tests/README.md) to run checks in disposable containers.

To load a local checkout for one session without installing:

```sh
claude --plugin-dir /path/to/rh-mod/plugins/rh
```

### Rebuild the gateway wire

The wire bundle uses the source and protocol constants in `scripts/wire/src/` and the esbuild version pinned in `package-lock.json`:

```sh
node scripts/test-in-container.mjs --out plugins/rh/gateway sh -c \
  'node scripts/build-wire.mjs && cp plugins/rh/gateway/wire.mjs /out/'
```

Pass `--metafile` to `scripts/build-wire.mjs` to inspect esbuild's input and output graph (paths are relative to `scripts/wire/`).
