#!/usr/bin/env node
// hey-codex — bridge the current Claude Code conversation to OpenAI Codex.
//
// Invoked by the /hey-codex skill as:  node hey-codex.mjs ask "<args>"
//   ask <message>     send the conversation to Codex and print its reply.
//                       - first time in this Claude Code session: start a new Codex thread and
//                         hand over the WHOLE (cleaned) conversation transcript.
//                       - afterwards: `codex exec resume <thread>` and hand over ONLY the new
//                         (cleaned) conversation since the last successful sync, capped to the
//                         last RESUME_MAX_TURNS user turns. Codex already has the rest in-thread.
//                     <message> == "--status" | "--reset" | "--setup" runs that subcommand.
//   status            show the Codex thread + pending delta linked to this Claude Code session.
//   reset             forget the stored Codex thread (next `ask` starts fresh with the whole convo).
//   setup             check that `codex` is installed/authenticated and the transcript is findable.
//
// State lives in ~/.hey-codex/sessions/<cc-session-id>.json:
//   { ccSessionId, transcriptPath, codexSessionId, lastWatermarkUuid, exchanges, lastSyncAt }
// lastWatermarkUuid = uuid of the last transcript entry at sync time; the next resume sends only
// entries after it. If that uuid is no longer in the transcript (compaction / clear), we start a
// fresh Codex thread with the full transcript.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// ---- tunables ----------------------------------------------------------------
const RESUME_MAX_TURNS = 15;         // resume delta capped to this many most-recent user turns
const MAX_TOTAL_CHARS = 200_000;     // first-call full-transcript render cap (~50k tokens)
const MAX_RESUME_CHARS = 60_000;     // resume-delta render cap
const MAX_MSG_CHARS = 8_000;         // cap on any single rendered user/assistant message
const MAX_TOOLRESULT_INLINE = 600;   // tool results up to this length are shown in full
const MAX_TOOLRESULT_HEAD = 400;     // ...otherwise this many leading chars are shown
const MAX_TOOLUSE_INPUT = 240;       // chars of a tool_use input shown
const CODEX_MAXBUFFER = 256 * 1024 * 1024;
const CODEX_SANDBOX = "read-only";   // codex exec sandbox: read-only | workspace-write | danger-full-access

const BRIDGE_PROMPT_MARKER = "You are a thin bridge between this Claude Code conversation and OpenAI Codex.";
const CODEX_REPLY_HEADER = "━━━ Codex reply  (thread ";

// ---- paths -------------------------------------------------------------------
const HOME = os.homedir();
const STATE_ROOT = path.join(HOME, ".hey-codex");
const SESSIONS_DIR = path.join(STATE_ROOT, "sessions");
const PROJECTS_DIR = path.join(HOME, ".claude", "projects");

// ---- small helpers -----------------------------------------------------------
function die(msg, code = 1) {
  process.stderr.write(String(msg).replace(/\n?$/, "\n"));
  process.exit(code);
}
const ensureDir = (d) => fs.mkdirSync(d, { recursive: true });
const nowIso = () => new Date().toISOString();
const stateFile = (id) => path.join(SESSIONS_DIR, `${id}.json`);

function ccSessionId() {
  const id = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID;
  if (!id) die("CLAUDE_CODE_SESSION_ID is not set. Run this from inside an interactive Claude Code session.");
  return id;
}

// Walk ~/.claude/projects looking for "<sessionId>.jsonl" (transcript filenames are the session id).
function findTranscript(sessionId) {
  if (!fs.existsSync(PROJECTS_DIR)) return null;
  const target = `${sessionId}.jsonl`;
  const stack = [PROJECTS_DIR];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && e.name === target) return full;
    }
  }
  return null;
}

function loadState(id) {
  try { return JSON.parse(fs.readFileSync(stateFile(id), "utf8")); } catch { return null; }
}
function saveState(id, st) {
  ensureDir(SESSIONS_DIR);
  fs.writeFileSync(stateFile(id), JSON.stringify(st, null, 2) + "\n", "utf8");
}

// ---- transcript parsing ------------------------------------------------------
function readEntries(transcriptPath) {
  const out = [];
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* ignore malformed lines */ }
  }
  return out;
}
function lastUuid(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i] && typeof entries[i].uuid === "string") return entries[i].uuid;
  }
  return null;
}
function indexOfUuid(entries, uuid) {
  if (!uuid) return -1;
  for (let i = 0; i < entries.length; i++) if (entries[i] && entries[i].uuid === uuid) return i;
  return -1;
}

const stripReminders = (s) => String(s).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();

function clip(s, n) {
  s = String(s);
  return s.length <= n ? s : `${s.slice(0, n)}\n…[+${s.length - n} chars truncated]`;
}

function toolResultText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b?.type === "text" ? b.text ?? "" : b?.type === "image" ? "[image]" : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text;
  return "";
}

// Returns { text, isMeta } — isMeta marks slash-command invocations, local-command output, and
// the /hey-codex bridge wrapper that gets injected into the transcript when this skill runs.
function renderUserEntry(entry) {
  const content = entry?.message?.content;
  const blocks = [];
  if (typeof content === "string") {
    blocks.push({ kind: "text", text: content });
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (b?.type === "text") blocks.push({ kind: "text", text: b.text ?? "" });
      else if (b?.type === "tool_result") blocks.push({ kind: "toolResult", text: toolResultText(b.content), isError: !!b.is_error });
      else if (b?.type === "image") blocks.push({ kind: "text", text: "[image attachment]" });
    }
  }
  const joined = blocks.map((b) => b.text).join("\n");
  const isMeta =
    /<command-name>|<command-message>|<command-args>|<command-caveat>|<local-command-stdout>|<local-command-stderr>/.test(joined) ||
    /^\s*\/[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?(?:\s|$)/.test(joined) ||
    joined.includes(BRIDGE_PROMPT_MARKER) ||
    /^\s*Base directory for this skill: .*hey-codex/m.test(joined);
  const rendered = blocks
    .map((b) => {
      if (b.kind === "toolResult") {
        const body = stripReminders(b.text);
        if (!body) return `[tool result${b.isError ? " (error)" : ""}: (empty)]`;
        if (body.startsWith(CODEX_REPLY_HEADER)) return "[hey-codex tool output — Codex's reply, relayed below]";
        const shown = body.length <= MAX_TOOLRESULT_INLINE ? body : clip(body, MAX_TOOLRESULT_HEAD);
        return `[tool result${b.isError ? " (error)" : ""}]\n${shown}`;
      }
      return stripReminders(b.text);
    })
    .filter(Boolean)
    .join("\n\n")
    .trim();
  return { text: clip(rendered, MAX_MSG_CHARS), isMeta };
}

function renderAssistantEntry(entry) {
  const content = entry?.message?.content;
  const parts = [];
  if (typeof content === "string") {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (b?.type === "text") parts.push(b.text ?? "");
      else if (b?.type === "tool_use") {
        let input = "";
        try { input = JSON.stringify(b.input ?? {}); } catch { input = "{…}"; }
        parts.push(`[tool call → ${b.name}: ${clip(input, MAX_TOOLUSE_INPUT)}]`);
      }
      // "thinking" / "redacted_thinking" blocks are intentionally dropped.
    }
  }
  const text = clip(parts.map((s) => String(s).trim()).filter(Boolean).join("\n\n").trim(), MAX_MSG_CHARS);
  // Don't feed Codex's own (relayed) prior replies back into its context — replace with a marker.
  if (text.includes(CODEX_REPLY_HEADER)) return "[Claude relayed your previous Codex reply to the user]";
  return text;
}

// transcript entries -> [{ role: "user"|"assistant", text }] (noise filtered out)
function toRenderables(entries) {
  const out = [];
  for (const e of entries) {
    if (!e || e.isSidechain) continue; // skip sub-agent internals
    if (e.type === "user" && e.message?.role === "user") {
      const { text, isMeta } = renderUserEntry(e);
      if (!text || isMeta) continue;
      out.push({ role: "user", text });
    } else if (e.type === "assistant" && e.message?.role === "assistant") {
      const text = renderAssistantEntry(e);
      if (!text) continue;
      out.push({ role: "assistant", text });
    }
    // ignored: permission-mode, file-history-snapshot, summary, attachment-only lines, system, ...
  }
  return out;
}

// Keep the renderables from the start of the Nth-most-recent user turn onward.
function lastNTurns(renderables, n) {
  if (n <= 0) return [];
  let userSeen = 0;
  let cut = 0;
  for (let i = renderables.length - 1; i >= 0; i--) {
    if (renderables[i].role === "user") {
      userSeen++;
      if (userSeen === n) { cut = i; break; }
    }
  }
  return renderables.slice(cut);
}

// Render renderables to text, keeping the most recent ones within maxChars.
function renderTranscript(renderables, maxChars) {
  if (renderables.length === 0) return "";
  const LABEL = { user: "User", assistant: "Claude" };
  const blocks = renderables.map((m) => `### ${LABEL[m.role]}\n${m.text}`);
  let total = 0;
  const kept = [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const len = blocks[i].length + 2;
    if (total + len > maxChars && kept.length > 0) {
      kept.unshift(`### […${i + 1} earlier message(s) omitted to fit the size limit…]`);
      break;
    }
    total += len;
    kept.unshift(blocks[i]);
  }
  return kept.join("\n\n");
}

// ---- codex invocation --------------------------------------------------------
function runCodex({ prompt, resumeId }) {
  ensureDir(STATE_ROOT);
  const outFile = path.join(os.tmpdir(), `hey-codex-${process.pid}-${Date.now()}.txt`);
  // For `codex exec resume`, sandbox flags must precede the `resume` subcommand.
  const base = ["exec", "-s", CODEX_SANDBOX, "--skip-git-repo-check"];
  const tail = ["--json", "-o", outFile, "-"]; // "-" => read prompt from stdin
  const args = resumeId ? [...base, "resume", resumeId, ...tail] : [...base, ...tail];

  const res = spawnSync("codex", args, { input: prompt, encoding: "utf8", maxBuffer: CODEX_MAXBUFFER });
  if (res.error) {
    try { fs.unlinkSync(outFile); } catch {}
    if (res.error.code === "ENOENT") {
      die("`codex` was not found on PATH.\nInstall it with:  npm install -g @openai/codex\nThen sign in with:  codex login");
    }
    die(`failed to run codex: ${res.error.message}`);
  }

  let threadId = null;
  let usage = null;
  const agentMsgs = [];
  const errMsgs = [];
  for (const line of String(res.stdout || "").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let ev;
    try { ev = JSON.parse(t); } catch { continue; }
    if (ev.type === "thread.started" && ev.thread_id) threadId = ev.thread_id;
    else if (ev.type === "item.completed" && ev.item?.type === "agent_message" && typeof ev.item.text === "string") agentMsgs.push(ev.item.text);
    else if (ev.type === "turn.completed" && ev.usage) usage = ev.usage;
    else if (ev.type === "error" || ev.type === "stream_error" || ev.type === "turn.failed") {
      errMsgs.push(typeof ev.message === "string" ? ev.message : JSON.stringify(ev));
    }
  }

  let lastMsg = "";
  try { lastMsg = fs.readFileSync(outFile, "utf8").trim(); } catch {}
  try { fs.unlinkSync(outFile); } catch {}

  const reply = (lastMsg || agentMsgs.join("\n\n").trim()).trim();
  const stderr = String(res.stderr || "").trim();

  // Hardening: a non-zero exit means the run is not trustworthy — fail and DON'T let the caller
  // advance the sync watermark, even if some partial text came back.
  if (res.status !== 0) {
    const detail = [reply && `--- partial output ---\n${reply}`, errMsgs.join("\n"), stderr].filter(Boolean).join("\n\n").trim();
    die(`codex exited non-zero (exit ${res.status}); not advancing sync state.\n${detail || "(no output)"}`);
  }
  if (!reply) {
    const detail = [errMsgs.join("\n"), stderr].filter(Boolean).join("\n").trim();
    die(`codex returned no reply (exit ${res.status}).\n${detail || "(no further detail)"}`);
  }
  return { reply, threadId, usage };
}

function fmtUsage(u) {
  if (!u) return "";
  const k = (n) => (typeof n !== "number" ? "?" : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const inTok = u.input_tokens ?? 0;
  const cached = u.cached_input_tokens ?? 0;
  const outTok = u.output_tokens ?? 0;
  return ` · tokens in≈${k(inTok)}${cached ? ` (cached ${k(cached)})` : ""} / out≈${k(outTok)}`;
}

// ---- commands ----------------------------------------------------------------
function cmdAsk(userMessage) {
  const trimmed = String(userMessage || "").trim();
  if (trimmed === "--status") return cmdStatus();
  if (trimmed === "--reset") return cmdReset();
  if (trimmed === "--setup") return cmdSetup();

  const id = ccSessionId();
  const transcriptPath = findTranscript(id);
  if (!transcriptPath) die(`Could not find this session's transcript (${id}.jsonl) under ${PROJECTS_DIR}.`);

  const entries = readEntries(transcriptPath);
  const newWatermark = lastUuid(entries);
  const prev = loadState(id);

  let firstSend = true;
  let resumeId = null;
  let sent;            // renderables actually sent
  let deltaCount = 0;  // renderables in the delta before the turn cap (resume only)
  let watermarkLost = false;

  if (prev && prev.codexSessionId && prev.lastWatermarkUuid) {
    const idx = indexOfUuid(entries, prev.lastWatermarkUuid);
    if (idx >= 0) {
      firstSend = false;
      resumeId = prev.codexSessionId;
      const delta = toRenderables(entries.slice(idx + 1));
      deltaCount = delta.length;
      sent = lastNTurns(delta, RESUME_MAX_TURNS);
    } else {
      // Sync point no longer in the transcript (compaction / clear) — re-seed a fresh Codex thread.
      watermarkLost = true;
      sent = toRenderables(entries);
    }
  } else {
    // First send for this Claude Code session (or upgrading from a pre-watermark state file).
    sent = toRenderables(entries);
  }

  const cappedTurns = !firstSend && deltaCount > sent.length;
  const maxChars = firstSend ? MAX_TOTAL_CHARS : MAX_RESUME_CHARS;
  let transcriptText = renderTranscript(sent, maxChars);
  if (cappedTurns && transcriptText) {
    transcriptText = `### […older delta turns omitted — keeping only the most recent ${RESUME_MAX_TURNS} turns…]\n\n${transcriptText}`;
  }

  let msg = trimmed;
  if (!msg) {
    msg = firstSend
      ? "Read the whole conversation above and call out anything missing — overlooked angles, hidden risks, or a better approach."
      : "Comment on what's new above, or help me continue from here.";
  }

  let prompt;
  if (firstSend) {
    prompt = [
      "You (Codex) are joining an in-progress conversation between another coding agent (Claude Code) and a user.",
      "Below is the cleaned full transcript of that conversation (tool calls/results are summarized/truncated). Get the context, then answer the \"User request\" at the end.",
      `Your working directory is the actual project directory, mounted ${CODEX_SANDBOX}${CODEX_SANDBOX === "read-only" ? " — you may read files to verify things, but cannot modify files or run commands" : ""}.`,
      "",
      "════════ Claude Code conversation transcript ════════",
      transcriptText || "(nothing to render)",
      "════════ end of transcript ════════",
      "",
      "──── User request ────",
      msg,
    ].join("\n");
  } else {
    prompt = [
      "Continuation of the Claude Code conversation we discussed earlier in this thread. You already have everything up to our last sync; below is only what's new since then, followed by the user's request.",
      "",
      "════════ new in the conversation since our last sync ════════",
      transcriptText || "(nothing new since the last sync)",
      "════════ end ════════",
      "",
      "──── User request ────",
      msg,
    ].join("\n");
  }

  const { reply, threadId, usage } = runCodex({ prompt, resumeId });

  const codexSessionId = threadId || resumeId || (prev && prev.codexSessionId) || null;
  const exchanges = (prev?.exchanges ?? 0) + 1;
  saveState(id, {
    ccSessionId: id,
    transcriptPath,
    codexSessionId,
    lastWatermarkUuid: newWatermark,
    exchanges,
    lastSyncAt: nowIso(),
  });

  const shortId = codexSessionId ? `${codexSessionId.slice(0, 8)}…` : "?";
  let sentDesc;
  if (firstSend) {
    sentDesc = watermarkLost
      ? `sync point lost → new thread; resent full transcript (${sent.length} msgs)`
      : `new thread; sent full transcript (${sent.length} msgs)`;
  } else {
    sentDesc = `resumed thread; sent ${sent.length} new msg${sent.length === 1 ? "" : "s"} since last sync${cappedTurns ? ` (delta was ${deltaCount}, capped to last ${RESUME_MAX_TURNS} turns)` : ""}`;
  }

  const out = [
    `━━━ Codex reply  (thread ${shortId}, exchange #${exchanges}) ━━━`,
    "",
    reply,
    "",
    `━━━ ${sentDesc}${fmtUsage(usage)} ━━━`,
    "Ask again with `/hey-codex <message>` (Codex keeps the thread context). Start over: `/hey-codex --reset`. State: `/hey-codex --status`.",
  ].join("\n");
  process.stdout.write(out + "\n");
}

function cmdStatus() {
  const id = ccSessionId();
  const transcriptPath = findTranscript(id);
  const prev = loadState(id);
  const lines = [];
  lines.push(`Claude Code session: ${id}`);

  let entries = null;
  if (transcriptPath) {
    try { entries = readEntries(transcriptPath); } catch { entries = null; }
    const n = entries ? entries.length : "?";
    lines.push(`Transcript: ${transcriptPath} (${n} entries)`);
  } else {
    lines.push(`Transcript: (not found under ${PROJECTS_DIR})`);
  }

  if (prev && prev.codexSessionId) {
    lines.push(`Codex thread: ${prev.codexSessionId}`);
    lines.push(`Exchanges: ${prev.exchanges ?? "?"} · last sync: ${prev.lastSyncAt ?? "?"}`);
    if (!prev.lastWatermarkUuid) {
      lines.push(`No sync watermark stored (old state) — next /hey-codex re-seeds a fresh Codex thread with the whole conversation.`);
    } else if (entries) {
      const idx = indexOfUuid(entries, prev.lastWatermarkUuid);
      if (idx >= 0) {
        const pending = toRenderables(entries.slice(idx + 1)).length;
        lines.push(`Pending delta: ~${pending} msg(s) — next /hey-codex resumes this thread and sends only the delta (capped to last ${RESUME_MAX_TURNS} turns).`);
      } else {
        lines.push(`⚠ Sync watermark not in the current transcript (compaction/clear) — next /hey-codex starts a fresh Codex thread with the whole conversation.`);
      }
    }
    lines.push("");
    lines.push(`Open it directly in the Codex CLI:  codex resume ${prev.codexSessionId}`);
  } else {
    lines.push(`Codex thread: (none)`);
    lines.push(`Next /hey-codex starts a fresh Codex thread and hands over the whole conversation.`);
  }
  process.stdout.write(lines.join("\n") + "\n");
}

function cmdReset() {
  const id = ccSessionId();
  const f = stateFile(id);
  if (fs.existsSync(f)) {
    const prev = loadState(id);
    try { fs.unlinkSync(f); } catch (e) { die(`Failed to delete state file: ${e.message}`); }
    process.stdout.write(
      `Reset done. (previous Codex thread: ${prev?.codexSessionId ?? "?"})\n` +
        `The next /hey-codex will start a fresh Codex thread and hand over the whole conversation again.\n`
    );
  } else {
    process.stdout.write(`No stored Codex state for this session — the next /hey-codex will start a fresh thread.\n`);
  }
}

function cmdSetup() {
  const lines = [];
  const whichCmd = process.platform === "win32" ? "where" : "which";
  const which = spawnSync(whichCmd, ["codex"], { encoding: "utf8" });
  const codexPath = String(which.stdout || "").split("\n")[0].trim();
  if (!codexPath) {
    lines.push("✗ codex: not found on PATH");
    lines.push("  install:  npm install -g @openai/codex");
  } else {
    lines.push(`✓ codex: ${codexPath}`);
    const v = spawnSync("codex", ["--version"], { encoding: "utf8" });
    lines.push(`  version: ${String(v.stdout || v.stderr || "").trim() || "?"}`);
    const ls = spawnSync("codex", ["login", "status"], { encoding: "utf8" });
    const authOut = `${String(ls.stdout || "")}${String(ls.stderr || "")}`.trim();
    if (ls.status === 0) lines.push(`✓ login: ${authOut || "OK"}`);
    else lines.push(`? login status unknown: ${authOut || "(no output)"}   (if needed:  codex login)`);
  }
  lines.push(`✓ node: ${process.version}`);
  const id = process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID;
  if (id) {
    lines.push(`✓ CLAUDE_CODE_SESSION_ID: ${id}`);
    const tp = findTranscript(id);
    lines.push(tp ? `✓ transcript: ${tp}` : `✗ transcript not found under ${PROJECTS_DIR}`);
  } else {
    lines.push("✗ CLAUDE_CODE_SESSION_ID not set — run this from an interactive Claude Code session");
  }
  lines.push("");
  lines.push("When ready:  /hey-codex <message for Codex>");
  process.stdout.write(lines.join("\n") + "\n");
}

// ---- entrypoint --------------------------------------------------------------
const mode = process.argv[2];
const rest = process.argv.slice(3).join(" ");
try {
  if (mode === "ask") cmdAsk(rest);
  else if (mode === "status") cmdStatus();
  else if (mode === "reset") cmdReset();
  else if (mode === "setup") cmdSetup();
  else die(`unknown mode: ${mode || "(none)"}\nusage: hey-codex.mjs <ask|status|reset|setup> [message]`);
} catch (e) {
  die(`hey-codex internal error: ${e && e.stack ? e.stack : String(e)}`);
}
