# Changelog

## 0.1.0

Initial release.

- `/hey-codex <message>` — relay this Claude Code session's conversation to OpenAI Codex (`codex exec`) and return Codex's reply verbatim.
- First call in a session hands over the full **cleaned** transcript and starts a new Codex thread; later calls `codex exec resume` that thread and send only what's new since the last sync (capped to the last 15 user turns), since Codex already has the rest in-thread.
- `--status` / `--reset` / `--setup` subcommands.
- Transcript cleaning: strips `system-reminder` blocks, summarizes/truncates tool calls and results, drops thinking blocks and sub-agent sidechains, and filters out the `/hey-codex` wrapper and previously-relayed Codex replies so they don't recursively bloat the context.
- Codex runs in the **read-only** sandbox; its reply is only displayed, never acted on automatically. Per-session state in `~/.hey-codex/sessions/<session-id>.json`.
- A non-zero `codex exec` exit fails the run and does not advance the sync watermark.
