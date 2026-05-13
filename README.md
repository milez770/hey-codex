# hey-codex

**Talk to OpenAI Codex from inside Claude Code.** `hey-codex` is a [Claude Code skill](https://code.claude.com/docs/en/slash-commands) that takes your current Claude Code conversation, cleans it up, hands it to the [Codex CLI](https://developers.openai.com/codex/cli/), and prints Codex's reply back to you.

```
/hey-codex what edge cases am I missing in this refactor?
```

```
━━━ Codex reply  (thread 019e1ac7…, exchange #1) ━━━

A few I'd watch:
- ...

━━━ new thread; sent full transcript (42 msgs) · tokens in≈18.2k / out≈260 ━━━
Ask again with `/hey-codex <message>` (Codex keeps the thread context). Start over: `/hey-codex --reset`. State: `/hey-codex --status`.
```

The first call seeds a fresh Codex thread with the whole (cleaned) transcript. Every call after that resumes the same Codex thread and only sends what's new since the last sync — so follow-ups are cheap and Codex keeps the context.

It's a thin bridge: Claude relays Codex's answer verbatim and does **not** act on it unless you tell it to.

> Inspired by [`openai/codex-plugin-cc`](https://github.com/openai/codex-plugin-cc) — but where that's about code review and task delegation, this is one thing: *"hey Codex, about this conversation…"*

### Example

`/hey-codex` relays Codex's reply verbatim, then you can keep talking to Claude about it:

![hey-codex in a Claude Code session: asking Codex what it thinks, getting its take verbatim, then discussing it with Claude](assets/example.png)

---

## Requirements

- [**Codex CLI**](https://developers.openai.com/codex/cli/) — `npm install -g @openai/codex`, then `codex login` (ChatGPT account or OpenAI API key). Usage counts toward your Codex limits.
- **Node.js 18+**
- An interactive Claude Code session (headless / one-shot runs may not expose `CLAUDE_CODE_SESSION_ID`).

## Install

This repo *is* the skill, so the simplest install is to clone it straight into your Claude Code skills directory:

```bash
git clone https://github.com/milez770/hey-codex ~/.claude/skills/hey-codex
```

(If `~/.claude/skills/` didn't exist before, restart Claude Code so it picks up the new directory.)

Or, if you keep the repo somewhere else, run the installer (copies `SKILL.md` + `scripts/` into `~/.claude/skills/hey-codex/`):

```bash
./install.sh
```

Then verify in Claude Code:

```
/hey-codex --setup
```

## Usage

| Command | What it does |
| --- | --- |
| `/hey-codex <message>` | Send the conversation (full on the first call, the delta since last sync after) plus your message to Codex; print Codex's reply. Empty message → a sensible default ("review this conversation"). |
| `/hey-codex --status` | Show the Codex thread linked to this session, exchange count, and how much is pending sync. |
| `/hey-codex --reset` | Forget the Codex thread for this session → the next `/hey-codex` starts a fresh thread with the whole conversation. |
| `/hey-codex --setup` | Check that `codex` is installed/authenticated and that this session's transcript is findable. |

```bash
# get Codex's take on the work so far
/hey-codex any edge cases I'm missing in this refactor?

# follow up — same Codex thread; whatever you discussed with Claude in between is synced too
/hey-codex OK, if I go with your first suggestion, how should the migration work?

# start over
/hey-codex --reset
```

The thread id from `/hey-codex --status` can be opened directly in the Codex CLI to continue there:

```bash
codex resume <thread-id>
```

## How it works

```
/hey-codex <message>
  │
  ├─ read $CLAUDE_CODE_SESSION_ID  → the current session id
  ├─ locate ~/.claude/projects/**/<session-id>.jsonl   (the transcript)
  ├─ clean the transcript:
  │     user / assistant text kept as-is
  │     tool calls → one-line summary,  tool results → leading chars only
  │     system-reminder / file-history-snapshot / deferred-tools / thinking blocks  → stripped
  │     the /hey-codex wrapper and previously-relayed "━━━ Codex reply" blocks  → stripped
  ├─ FIRST call in this session:  new Codex thread,  hand over the WHOLE cleaned transcript
  │  LATER calls:                 codex exec resume <thread>,  hand over only the delta since
  │                               last sync (capped to the last 15 user turns)
  │     → codex exec [resume <thread>] -s read-only --skip-git-repo-check --json -o … -
  │       (prompt is piped on stdin; Codex's last message is read back from -o)
  └─ print Codex's reply to stdout  →  Claude relays it verbatim
```

State — which Claude Code session is linked to which Codex thread, and the sync watermark — lives in `~/.hey-codex/sessions/<cc-session-id>.json`. If the watermark uuid is no longer in the transcript (e.g. after `/clear` or a context compaction), the next call re-seeds a fresh Codex thread with the full transcript.

## Configuration

Tunables at the top of [`scripts/hey-codex.mjs`](scripts/hey-codex.mjs):

| Constant | Default | Meaning |
| --- | --- | --- |
| `CODEX_SANDBOX` | `read-only` | Codex `exec` sandbox. Set `workspace-write` to let Codex edit files / run commands. |
| `RESUME_MAX_TURNS` | `15` | Resume delta is capped to this many most-recent user turns. |
| `MAX_TOTAL_CHARS` | `200_000` | Cap on the first-call full-transcript render. |
| `MAX_RESUME_CHARS` | `60_000` | Cap on the resume-delta render. |
| `MAX_MSG_CHARS` / `MAX_TOOLRESULT_*` / `MAX_TOOLUSE_INPUT` | — | Per-message / per-tool-output truncation limits. |

Codex's own model and reasoning effort come from your `~/.codex/config.toml` (or a project `.codex/config.toml`) — `hey-codex` doesn't override them.

## Why a skill, not a plugin?

Skills installed under `~/.claude/skills/<name>/` are invoked directly as `/<name>`. Plugin-bundled commands and skills are namespaced (`/<plugin>:<name>`). Distributing this as a skill keeps the command a clean `/hey-codex`.

## Safety / limitations

- Codex runs **read-only** by default — it can read your project files to answer accurately, but can't modify files, run commands, or use the network. Change `CODEX_SANDBOX` if you want more.
- Codex's reply is only displayed. Claude won't act on it automatically — ask it to if you want that.
- Uses `--skip-git-repo-check`, so it works in non-git directories too.
- For a very long conversation the cleaned transcript can still exceed `MAX_TOTAL_CHARS`; in that case it sends the most recent messages and drops the oldest (with an "omitted" marker at the top).
- Transcript parsing depends on Claude Code's local `.jsonl` format; a future Claude Code change could require an update here.
- If the slash-command argument contains a `"`, shell quoting can mangle it — reword the message.

## License

[MIT](LICENSE) © 2026 wonseon
