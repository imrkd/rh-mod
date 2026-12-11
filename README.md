# rh-mod

Run Codex, OpenCode, Antigravity, or another Claude account as background agents from inside Claude Code.

<!-- screenshot: Claude Code desktop with a conversation delegating work to several harnesses, their native task rows running in the chat, and the /rh side pane open on the Agents tab beside it -->

Ask Claude to hand off a code review, a second opinion, or a parallel edit—for example, "have Codex review this diff"—and keep working in the same chat. Each agent runs as a native background task and returns its answer and edits to the conversation that started it. rh-mod uses each tool's existing sign-in and configuration, runs no separate background service, and stops its agents when their chat ends.

## What you get

- **Multiple harnesses in one chat** — Delegate to Codex, OpenCode (any model it serves), Antigravity (Gemini and others), or extra saved Claude accounts.
- **Live progress and control** — Follow steps, files, and tokens in the `/rh` pane, and steer a running agent, send a follow-up, or stop it.
- **In-chat permissions and questions** — Permission requests and agent questions arrive as dialogs in chat, offering each harness's native "always allow" rules plus per-assignment and per-project approvals.
- **Usage and model selection** — See allowance bars, reset times, and token use by model across harnesses, and let Claude pick a capable model from price, allowance headroom, and engineering score.
- **Isolated parallel edits** — Run agents in isolated Git worktrees and get a branch back for Claude to review and merge.
- **Named agents** — Save a harness, model, and effort level under a short name like `reviewer`.

## Install

In Claude Code:

```
/plugin marketplace add imrkd/rh-mod
/plugin install rh@rh-mod
```

Start a new session or run `/reload-plugins` to activate it.

Requires macOS or Linux, Claude Code with mods enabled, Node.js 22.13+ on Claude Code's `PATH`, the harness CLIs you want (`codex`, `opencode`, `agy`), already signed in, and Git 2.36+ for isolated worktree agents.

## Getting started

Ask Claude in chat to delegate work. Name a harness, model, or saved agent, or leave the choice to Claude. Open `/rh` to check allowances, add another Claude account, watch running agents, or manage named agents and permissions.

## More

See [docs/architecture.md](./docs/architecture.md) for how rh-mod is built and the [working-with-agents](./plugins/rh/skills/working-with-agents/SKILL.md) skill for how Claude picks models, briefs agents, and integrates worktree edits.
