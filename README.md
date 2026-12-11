# rh-mod

Run Codex, OpenCode, Antigravity, or another Claude account as background agents from inside Claude Code.

![rh-mod delegating work to Codex, OpenCode, Antigravity and a saved Claude account, with the /rh pane open beside the chat](docs/demo.gif)

Ask Claude to hand off a code review, a second opinion, or a parallel edit—for example, "have Codex review this diff"—and keep working in the same chat. Each agent runs as a native background task and returns its answer and edits to the conversation that started it. rh-mod uses each tool's existing sign-in and configuration, runs no separate background service, and stops its agents when their chat ends.

## What you get

- **Multiple harnesses in one chat** — Delegate to Codex, OpenCode (any model it serves), Antigravity (Gemini and others), or extra saved Claude accounts.
- **Live progress and control** — Follow steps, files, and tokens in the `/rh` pane, and steer a running agent, send a follow-up, or stop it.
- **In-chat permissions and questions** — Permission requests and agent questions arrive as dialogs in chat, offering each harness's native "always allow" rules plus per-assignment and per-project approvals.
- **Usage and model selection** — See allowance bars, reset times, and token use by model across harnesses, and let Claude pick a capable model from price, allowance headroom, and engineering score.
- **Isolated parallel edits** — Run agents in isolated Git worktrees and get a branch back for Claude to review and merge.
- **Named agents** — Save a harness, model, and effort level under a short name like `reviewer`.

**How Claude picks an agent.** If you name a harness, model or saved agent, Claude uses exactly that and never swaps it for another. Otherwise it chooses. Each model it can launch comes with three signals: its price per million tokens (from models.dev), a general engineering score (from OpenRouter's model index), and how much of that plan's allowance you've already used. Claude picks the cheapest model that's capable enough for the job. It spends more when a wrong answer would be costly and avoids allowances that are nearly used up. For a review or second opinion, it picks a different model family from whoever wrote the work, Claude included.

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
