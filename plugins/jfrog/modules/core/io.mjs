// Shared stdin helpers for subprocess-style adapters (Claude, Cursor, VS Code,
// Codex, Devin).
//
// Hooks deliver their JSON payload on stdin immediately; in non-hook contexts
// (CI, npm scripts, terminal smoke tests) nothing arrives, so we bail out after
// a short idle window rather than hang. Session start runs once and can afford a
// longer one: readSessionStartStdin().

import process from "node:process";

/** A whole payload has arrived, as opposed to a prefix of one. */
function isCompletePayload(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return false; // still mid-payload
  }
  // Objects only: a truncated object never parses, but a truncated number
  // does, so `12` arriving out of `1234` must not look finished.
  return typeof value === "object" && value !== null;
}

// Releasing the stream matters as much as reading it. A 'data' listener puts
// stdin in flowing mode, which keeps the handle referenced and the process
// alive even after the hook has written its answer. A caller that holds the
// pipe open would otherwise hang us until the harness kills the process —
// which, on a fail-closed hook, denies the tool call.
//
// The same caller costs us latency even when nothing hangs: waiting out the
// idle window on every preToolUse call added ~60ms to each of the agent's
// shell commands. A hook payload is one JSON object, so once it parses there
// is nothing left to wait for and we stop reading immediately.
/**
 * @param {object} [opts]
 * @param {number} [opts.idleMs=50] — settle after this long with no input.
 * @param {number} [opts.maxAfterFirstByteMs] — once input starts, ignore the
 *   idle window and wait up to this long for EOF or a whole JSON object. A
 *   large payload arrives in chunks, and a pause between two chunks longer
 *   than idleMs would otherwise cut it. Unset keeps the idle window.
 */
export function readStdin({ idleMs = 50, maxAfterFirstByteMs } = {}) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let data = "";
    let settled = false;
    let idleTimer;
    let capped = false;

    const onData = (chunk) => {
      data += chunk;
      if (isCompletePayload(data)) return settle();
      if (capped) return;
      if (maxAfterFirstByteMs === undefined) return idleTimer.refresh();
      capped = true;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(settle, maxAfterFirstByteMs);
    };

    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      process.stdin.off("data", onData);
      process.stdin.off("end", settle);
      process.stdin.off("error", settle);
      process.stdin.pause();
      process.stdin.unref?.();
      resolve(data);
    };

    idleTimer = setTimeout(settle, idleMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.on("end", settle);
    process.stdin.on("error", settle);
  });
}

// On a slow machine the payload can take longer than the 50 ms idle window to
// arrive. A session-start adapter that misses it can't tell which harness ran
// it, so a Cursor session that also runs Claude's hooks gets the policy twice.
//
// These waits add nothing when a client sends its payload and closes stdin.
// Claude Code, the Cursor CLI, Codex and VS Code do; Devin's docs don't say.
// Only a client that leaves stdin open pays them: the first when it sends
// nothing, both when it sends part of a payload. Most plugins give this hook 7 s, and
// checking the repos can take 5 s of that, so keep the sum under 2 s.
const SESSION_START_FIRST_BYTE_MS = 1000;
const SESSION_START_REST_MS = 500;

/** readStdin() for session-start hooks, which run once per session. */
export function readSessionStartStdin() {
  return readStdin({
    idleMs: SESSION_START_FIRST_BYTE_MS,
    maxAfterFirstByteMs: SESSION_START_REST_MS,
  });
}

// `session_id` is what Claude, Codex, Cursor and the Copilot SDK's snake_case
// shape (PascalCase event) send; the SDK's camelCase shape (camelCase event)
// sends `sessionId`.
export function parseSessionId(stdinRaw) {
  if (!stdinRaw) return undefined;
  try {
    const payload = JSON.parse(stdinRaw);
    return [payload?.session_id, payload?.sessionId].find(
      (id) => typeof id === "string",
    );
  } catch {
    return undefined;
  }
}

// Claude's documented SessionStart sources. The Copilot SDK documents
// startup | resume | new, so "startup" and "resume" are shared and only "new"
// is Copilot's alone: those two are told apart by isCopilotSdkPayload() below,
// not by source.
const CLAUDE_SESSION_SOURCES = new Set([
  "startup",
  "resume",
  "clear",
  "compact",
]);

// Codex SessionStart reuses Claude's source values (startup/resume/clear/
// compact). Classify it before those sources or the Codex adapter no-ops.
// Fingerprints: a transcript under `.codex/`, or a `rollout*.jsonl` file
// (Codex's on-disk name is rollout-<time>-<thread id>.jsonl, per codex-rs
// rollout_file_name.rs; the hooks docs' example is rollout.jsonl), or a `thr_`
// session id (the docs' example; real ids are UUIDs). None of these is a
// stable contract. On Windows the path has backslashes.
function isCodexPayload(p) {
  const transcript = p.transcript_path;
  if (typeof transcript === "string" && transcript) {
    const slashed = transcript.replaceAll("\\", "/");
    if (
      slashed.includes("/.codex/") ||
      /(^|\/)rollout[^/]*\.jsonl$/.test(slashed)
    ) {
      return true;
    }
  }
  return typeof p.session_id === "string" && p.session_id.startsWith("thr_");
}

// Devin sets DEVIN_PROJECT_DIR on every hook it runs, and its payloads carry no
// transcript_path. It also runs hooks from ~/.claude/settings.json, with
// Claude's source values (startup/resume), so without this check a Devin
// session fires the Claude adapter as claude_code and the Devin adapter mutes
// itself. A transcript_path still means Claude: a `claude` started from a
// Devin shell may inherit the variable, and Devin's payloads carry no
// transcript_path (confirmed live on Devin CLI 3000.17.16: a SessionStart hook
// run from ~/.claude/settings.json was detected as devin).
// https://docs.devin.ai/cli/extensibility/hooks/overview
function isDevinPayload(p, env) {
  return Boolean(env?.DEVIN_PROJECT_DIR) && !p.transcript_path;
}

// The Copilot harness (GitHub Copilot SDK; VS Code's default since 1.143)
// documents two SessionStart shapes, chosen by how the hook's event is named in
// the hook file: snake_case for a PascalCase `SessionStart` (hook_event_name,
// session_id, an ISO `timestamp`, cwd, source, initial_prompt) and camelCase for
// `sessionStart` (sessionId, a millisecond `timestamp`, cwd, source,
// initialPrompt; no hook_event_name). Its `source` is startup | resume | new,
// two of which are Claude's, so the fields only the SDK documents decide: the
// camelCase `sessionId` key none of the others uses, or a `timestamp` with no
// `transcript_path`. Claude and Codex always send a transcript_path and the SDK
// documents none, so a timestamp either of them adds can't claim their payload.
// The timestamp's type and format are not checked. Devin sends no
// transcript_path either, so a Devin payload that gains a timestamp would be
// named copilot.
// A capture in VS Code (ASP-184, 2026-12-16) matched both shapes and showed no
// transcript_path on either. It only sent source "new", so the startup and
// resume cases rest on the docs.
// https://docs.github.com/en/copilot/reference/hooks-reference
function isCopilotSdkPayload(p) {
  if (typeof p.sessionId === "string" && p.hook_event_name === undefined) {
    return true;
  }
  return (
    p.hook_event_name === "SessionStart" &&
    p.timestamp !== undefined &&
    !p.transcript_path
  );
}

// Positively identify the harness that invoked this hook from its stdin
// payload. Returns "cursor", "copilot", "codex", "devin", "claude_code", or
// null when no harness left a fingerprint (no stdin — e.g. terminal smoke
// tests — or a shape none of them own). Devin is the one harness identified by
// its environment rather than its payload, so `env` is read too.
//
// Why this matters: Cursor and Devin both read hooks from
// ~/.claude/settings.json as well as their own config. Without this, a Cursor
// or Devin session fires the Claude adapter too, double-injecting the policy.
// Each adapter uses this to no-op when a different harness invoked it.
//
// Every branch below is a signal exactly one harness documents, and null means
// "can't tell". An adapter is only ever registered by the harness it serves, so
// a payload no harness claims is left to whichever adapter was invoked.
export function detectHarness(stdinRaw, env = process.env) {
  if (!stdinRaw) return null;
  try {
    const p = JSON.parse(stdinRaw);
    if (!p) return null;
    // Cursor stamps its own version/agent on every hook payload.
    if (p.cursor_version || p.agent_type === "cursor") {
      return "cursor";
    }
    // Before the SessionStart block: its Claude sources are shared with Copilot.
    if (isCopilotSdkPayload(p)) return "copilot";
    if (p.hook_event_name === "SessionStart") {
      // Copilot's documented `new` source is decisive. Current VS Code payloads
      // also include a transcript_path, so path presence cannot classify Claude
      // before the source is checked.
      if (p.source === "new") return "copilot";
      // Codex shares Claude's SessionStart sources — fingerprint first.
      if (isCodexPayload(p)) return "codex";
      // So does Devin, which leaves its mark in the environment instead.
      if (isDevinPayload(p, env)) return "devin";
      if (CLAUDE_SESSION_SOURCES.has(p.source)) return "claude_code";
    }
    if (isCodexPayload(p)) return "codex";
    if (isDevinPayload(p, env)) return "devin";
    // Claude writes a transcript for non-SessionStart hooks too.
    if (p.transcript_path) return "claude_code";
  } catch {
    // stdin wasn't JSON — can't tell.
  }
  return null;
}

/**
 * Workspace roots for this hook invocation.
 * Cursor: workspace_roots[]. Claude, Codex, and VS Code Copilot: payload cwd.
 * Devin documents no cwd field; it sets DEVIN_PROJECT_DIR to the project root.
 * Fallback: process.cwd().
 *
 * @param {string} [stdinRaw]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function parseWorkspaceRoots(stdinRaw, env = process.env) {
  if (stdinRaw?.trim()) {
    try {
      const p = JSON.parse(stdinRaw);
      if (Array.isArray(p.workspace_roots) && p.workspace_roots.length) {
        return p.workspace_roots.filter((r) => typeof r === "string" && r);
      }
      if (typeof p.cwd === "string" && p.cwd) return [p.cwd];
    } catch {
      // fall through
    }
  }

  if (env?.DEVIN_PROJECT_DIR) return [env.DEVIN_PROJECT_DIR];
  return [process.cwd()];
}
