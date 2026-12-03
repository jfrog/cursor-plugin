#!/usr/bin/env node
// Claude Code process-evidence hook entry point (all mapped Claude events).
//
// Usage: node claude-process-evidence-entry-point.mjs <capability>
// Example: node claude-process-evidence-entry-point.mjs process-evidence
//
// The Claude event name comes from stdin `hook_event_name`. A third argv is
// only a fallback when that field is missing (empty or unparsed stdin). It is
// mapped to the canonical (Cursor) name through events.json; unmapped events
// are dropped.
//
// stdout: always empty, exit 0. Any JSON reply is a decision to Claude: a
// `permissionDecision: "allow"` would skip its permission prompts, and process
// evidence never blocks.

import process from "node:process";

import { runEventCapability } from "./process-evidence/hooks/safe-handle-event.mjs";
import {
  CLAUDE_HARNESS,
  canonicalEventFor,
} from "./process-evidence/hooks/harness-events.mjs";
import { claudeSurface } from "./process-evidence/hooks/harness-surface.mjs";
import { isIgnoredCwd } from "./process-evidence/hooks/ignored-cwd.mjs";
import { isProcessEvidenceEnabled } from "./core/agents-config.mjs";
import {
  readStdin,
  parseSessionId,
  detectHarness,
  parseWorkspaceRoots,
} from "./core/io.mjs";
import { setLogContext, createLogger } from "./core/logger.mjs";

const HARNESS_ID = CLAUDE_HARNESS;
const log = createLogger("pe-entry", { scope: "processEvidence" });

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

function rawEventNameFrom(payload) {
  const fromPayload = payload?.hook_event_name;
  if (typeof fromPayload === "string" && fromPayload) return fromPayload;
  return process.argv[3] || "unknown";
}

// A large payload (a big Write) arrives in chunks. Once it starts, wait this
// long for the rest instead of the 50 ms idle window, which can cut it.
const STDIN_MAX_AFTER_FIRST_BYTE_MS = 1000;

// A hook slower than this is logged at warn, so it shows up in normal mode.
const SLOW_HOOK_MS = 1000;

let rawEventName = process.argv[3] || "unknown";
let eventName = null;
let startedAtMs = Date.now();
let bootMs = null;
// runEventCapability fills in loadMs / handleMs.
const runCtx = {};

function logExit(outcome) {
  const durMs = Date.now() - startedAtMs;
  log.debug("exit", {
    eventName,
    rawEventName,
    outcome,
    loadMs: runCtx.loadMs,
    durMs,
  });
  if (durMs > SLOW_HOOK_MS)
    log.warn("slow hook", { eventName, rawEventName, durMs, bootMs });
}

async function main() {
  const capability = process.argv[2];
  startedAtMs = Date.now();
  const stdinRaw = await readStdin({
    maxAfterFirstByteMs: STDIN_MAX_AFTER_FIRST_BYTE_MS,
  });
  const stdinMs = Date.now() - startedAtMs;
  const payload = parsePayload(stdinRaw);
  // Silent: off by default, and every event of every session lands here.
  if (!isProcessEvidenceEnabled()) return;
  // Silent: a background tool can fire several events a second.
  if (isIgnoredCwd(payload)) return;
  rawEventName = rawEventNameFrom(payload);
  eventName = canonicalEventFor(HARNESS_ID, rawEventName);
  setLogContext({ ide: HARNESS_ID, sessionId: parseSessionId(stdinRaw) });
  // bootMs: node startup + module load, before startedAtMs.
  bootMs = Math.round(process.uptime() * 1000) - stdinMs;
  log.debug("enter", { eventName, rawEventName, bootMs, stdinMs });

  if (!capability) {
    logExit("no_capability");
    return;
  }

  // Cursor runs ~/.claude/settings.json hooks too, with Cursor payloads; those
  // are recorded by the Cursor adapter. Debug, not warn: it fires on every
  // event of every Cursor session.
  const harness = detectHarness(stdinRaw);
  if (harness && harness !== HARNESS_ID) {
    log.debug("harness mismatch; dropped", {
      expected: HARNESS_ID,
      detected: harness,
      adapter: "claude-process-evidence-entry-point",
    });
    logExit("harness_mismatch");
    return;
  }

  if (!eventName) {
    log.debug("unmapped event; dropped", { rawEventName });
    logExit("unmapped_event");
    return;
  }

  const sessionId = parseSessionId(stdinRaw);
  const workspaceRoots = parseWorkspaceRoots(stdinRaw);

  Object.assign(runCtx, {
    ide: HARNESS_ID,
    surface: claudeSurface(),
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
  if (decision && decision.allow === false) {
    log.debug("deny ignored; process evidence never blocks", {
      eventName,
      message: decision.message,
    });
  }

  logExit("ok");
}

main().catch((err) => {
  log.error("hook failed", {
    eventName,
    rawEventName,
    error: err?.message ?? String(err),
  });
  logExit("error");
  process.exit(0);
});
