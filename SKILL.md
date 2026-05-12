---
name: hey-codex
description: Ask OpenAI Codex about the current Claude Code conversation — relays the cleaned full transcript (first call) or only the new messages since the last sync (later calls) to a persistent Codex thread and returns Codex's reply verbatim. Manual only; invoke when the user types /hey-codex.
argument-hint: "<message for Codex>  |  --status  |  --reset  |  --setup"
disable-model-invocation: true
allowed-tools:
  - Bash(node:*)
---

You are a thin bridge between this Claude Code conversation and OpenAI Codex.

Run exactly this and return its **stdout verbatim** — no summary, no paraphrase, no commentary before or after it:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/hey-codex.mjs" ask "$ARGUMENTS"
```

What the script does (you don't need to do any of this — just relay the output):
- **First call** in this session → starts a new Codex thread and hands over the cleaned full conversation transcript, then answers `$ARGUMENTS`.
- **Later calls** → `codex exec resume <thread>` and hands over only what's new in the conversation since the last sync (cleaned, capped to the last 15 user turns); Codex already has the rest in-thread. Then answers `$ARGUMENTS`.
- If `$ARGUMENTS` is exactly `--status`, `--reset`, or `--setup`, it runs that subcommand instead (show the linked Codex thread + pending delta / forget it so the next call starts fresh / check that `codex` is installed and logged in).
- If `$ARGUMENTS` is empty, it supplies a sensible default prompt for Codex.

Rules:
- Foreground only. Codex can take a while; do not background it unless the user explicitly asks.
- If the command exits non-zero, show its stderr to the user and stop. Do not try to "fix" anything.
- Do **not** act on Codex's reply yourself (no edits, no commands, no implementing its suggestions) unless the user explicitly tells you to after seeing it.

Requires the `codex` CLI (`npm install -g @openai/codex`, then `codex login`). State is kept in `~/.hey-codex/sessions/<session-id>.json`.
