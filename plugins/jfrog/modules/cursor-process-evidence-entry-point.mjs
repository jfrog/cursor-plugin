#!/usr/bin/env node
// Cursor process-evidence hook entry point (all process-evidence events).
//
// Usage: node cursor-process-evidence-entry-point.mjs <capability>
// Example: node cursor-process-evidence-entry-point.mjs process-evidence
//
// The Cursor event name comes from stdin `hook_event_name`. A third argv is
// only a fallback when that field is missing (empty or unparsed stdin).
//
// stdout: {} on every event, the repo's no-opinion reply to Cursor
// (FAIL_OPEN.cursor in core/enforce-skill.mjs). An explicit
// `permission: "allow"` could approve an action that another hook, such as
// JFrog Guard, asked about. Only a deny decision fills in the reply.

import process from "node:process";

import { runEventCapability } from "./process-evidence/hooks/safe-handle-event.mjs";
import { cursorSurface } from "./process-evidence/hooks/harness-surface.mjs";
import { isIgnoredCwd } from "./process-evidence/hooks/ignored-cwd.mjs";
import { isProcessEvidenceEnabled } from "./core/agents-config.mjs";
import {
  readStdin,
  parseSessionId,
  detectHarness,
  parseWorkspaceRoots,
} from "./core/io.mjs";
import { setLogContext, createLogger } from "./core/logger.mjs";

const HARNESS_ID = "cursor";
const log = createLogger("pe-entry", { scope: "processEvidence" });

const PERMISSION_EVENTS = new Set([
  "preToolUse",
  "beforeShellExecution",
  "beforeMCPExecution",
  "beforeReadFile",
  "subagentStart",
]);
const CONTINUE_EVENTS = new Set(["beforeSubmitPrompt"]);

function passthrough() {
  return {};
}

function merge(event, base, decision) {
  if (!decision || decision.allow !== false) return base;
  if (!PERMISSION_EVENTS.has(event) && !CONTINUE_EVENTS.has(event)) return base;
  const resp = { continue: false };
  if (PERMISSION_EVENTS.has(event)) resp.permission = "deny";
  if (decision.message) resp.user_message = decision.message;
  return resp;
}

function parsePayload(stdinRaw) {
  if (!stdinRaw || !stdinRaw.trim()) return {};
  try {
    const payload = JSON.parse(stdinRaw);
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload
      : { _value: payload };
  } catch {
    return { _unparsed_stdin: stdinRaw };
  }
}

function writeReply(response) {
  process.stdout.write(JSON.stringify(response) + "\n");
}

function eventNameFrom(payload) {
  const fromPayload = payload?.hook_event_name;
  if (typeof fromPayload === "string" && fromPayload) return fromPayload;
  return process.argv[3] || "unknown";
}

// A large payload (a big Write) arrives in chunks. Once it starts, wait this
// long for the rest instead of the 50 ms idle window, which can cut it.
const STDIN_MAX_AFTER_FIRST_BYTE_MS = 1000;

// A hook slower than this is logged at warn, so it shows up in normal mode.
const SLOW_HOOK_MS = 1000;

let eventName = process.argv[3] || "unknown";
let startedAtMs = Date.now();
let bootMs = null;
// runEventCapability fills in loadMs / handleMs.
const runCtx = {};

function logExit(outcome, response) {
  const durMs = Date.now() - startedAtMs;
  log.debug("exit", {
    eventName,
    outcome,
    denied: response.permission === "deny" || response.continue === false,
    loadMs: runCtx.loadMs,
    durMs,
  });
  if (durMs > SLOW_HOOK_MS) log.warn("slow hook", { eventName, durMs, bootMs });
}

async function main() {
  const capability = process.argv[2];
  startedAtMs = Date.now();
  const stdinRaw = await readStdin({
    maxAfterFirstByteMs: STDIN_MAX_AFTER_FIRST_BYTE_MS,
  });
  const stdinMs = Date.now() - startedAtMs;
  const payload = parsePayload(stdinRaw);
  eventName = eventNameFrom(payload);
  const base = passthrough();
  // Silent: process evidence is off by default, and a background tool can
  // fire several events a second.
  if (!isProcessEvidenceEnabled() || isIgnoredCwd(payload)) {
    writeReply(base);
    return;
  }
  // Silent: stdin that is not JSON has no session and no tool input, so
  // there is nothing to record.
  if ("_unparsed_stdin" in payload) {
    writeReply(base);
    return;
  }
  setLogContext({ ide: HARNESS_ID, sessionId: parseSessionId(stdinRaw) });
  // bootMs: node startup + module load, before startedAtMs.
  bootMs = Math.round(process.uptime() * 1000) - stdinMs;
  log.debug("enter", { eventName, bootMs, stdinMs });

  if (!capability) {
    logExit("no_capability", base);
    writeReply(base);
    return;
  }

  const harness = detectHarness(stdinRaw);
  if (harness && harness !== HARNESS_ID) {
    log.warn("harness mismatch; wrong adapter invoked", {
      expected: HARNESS_ID,
      detected: harness,
      adapter: "cursor-process-evidence-entry-point",
    });
    logExit("harness_mismatch", base);
    writeReply(base);
    return;
  }

  const sessionId = parseSessionId(stdinRaw);
  const workspaceRoots = parseWorkspaceRoots(stdinRaw);

  Object.assign(runCtx, {
    ide: HARNESS_ID,
    surface: cursorSurface(payload),
    sessionId,
    workspaceRoots,
    startedAtMs,
    eventName,
  });
  const decision = await runEventCapability(
    capability,
    eventName,
    payload,
    runCtx,
  );

  const response = merge(eventName, base, decision);
  logExit("ok", response);
  writeReply(response);
}

main().catch((err) => {
  log.error("hook failed", { eventName, error: err?.message ?? String(err) });
  const response = passthrough();
  logExit("error", response);
  writeReply(response);
  process.exit(0);
});
