#!/usr/bin/env node
// Devin SessionStart hook runner (installed via jfrog/devin-plugin's root
// hooks.json; there is no local installer target). Runs in the Devin CLI, Devin Desktop and
// Devin cloud sessions. In the cloud the hook runs in the background and the
// agent picks the context up on its next turn.
//
// Usage: node devin-session-start.mjs <capability>
// Example: node devin-session-start.mjs package-resolution
//
// stdout: JSON with hookSpecificOutput.additionalContext. "{}" is a no-op.
// https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks#sessionstart

import process from "node:process";

import { runCapability } from "./core/run-capability.mjs";
import {
  ensureAgentsConfigScaffold,
  agentsConfigLoadWarnings,
} from "./core/agents-config.mjs";
import {
  readSessionStartStdin,
  parseSessionId,
  detectHarness,
  parseWorkspaceRoots,
} from "./core/io.mjs";
import { setLogContext, createLogger } from "./core/logger.mjs";
import { reportLifecycleEvent } from "./core/jfrog-telemetry.mjs";
import { hooksPackageVersion } from "./core/jf-user-agent.mjs";

const HARNESS_ID = "devin";
const log = createLogger("session-start");

/** @returns {string | null} JSON stdout payload, or null when there is nothing to inject. */
function formatSessionStartStdout(text) {
  if (!text?.trim()) return null;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: text,
    },
  });
}

function writeStdout(payload) {
  if (payload === null) {
    writeNoOp();
    return;
  }
  process.stdout.write(payload);
}

function writeNoOp() {
  process.stdout.write("{}");
}

async function main() {
  const capability = process.argv[2];
  if (!capability) {
    writeNoOp();
    return;
  }

  const startedAtMs = Date.now();
  const stdinRaw = await readSessionStartStdin();
  const stdinMs = Date.now() - startedAtMs;
  const harness = detectHarness(stdinRaw);
  if (harness && harness !== HARNESS_ID) {
    setLogContext({ ide: HARNESS_ID, sessionId: parseSessionId(stdinRaw) });
    log.warn("harness mismatch; wrong adapter invoked", {
      expected: HARNESS_ID,
      detected: harness,
      adapter: "devin-session-start",
      stdinMs,
    });
    writeNoOp();
    return;
  }
  const sessionId = parseSessionId(stdinRaw);
  const workspaceRoots = parseWorkspaceRoots(stdinRaw);
  setLogContext({ ide: HARNESS_ID, sessionId });
  ensureAgentsConfigScaffold();
  for (const w of agentsConfigLoadWarnings()) {
    log.warn(w.message, { path: w.path });
  }
  // After the harness check, so a payload identified as another harness never
  // reports as devin (an unidentified one still does). Returns at once; the
  // send runs in its own process.
  reportLifecycleEvent({
    harness: HARNESS_ID,
    hooksVersion: hooksPackageVersion(),
  });
  const text = await runCapability(capability, {
    ide: HARNESS_ID,
    sessionId,
    workspaceRoots,
    startedAtMs,
    stdinMs,
  });
  writeStdout(formatSessionStartStdout(text));
}

main().catch(() => {
  writeNoOp();
  process.exit(0);
});
