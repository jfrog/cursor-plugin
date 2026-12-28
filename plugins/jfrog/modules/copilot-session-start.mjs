#!/usr/bin/env node
// GitHub Copilot Chat SessionStart hook runner (installed via the VS Code
// Copilot plugin — see jfrog/vscode-plugin).
//
// Usage: node copilot-session-start.mjs <capability>
// Example: node copilot-session-start.mjs package-resolution
//
// stdout: JSON carrying the context twice, once per harness: the Copilot SDK's
// top-level `additionalContext` (the only form that reaches the agent on the
// Copilot harness; it ignores the nested one) and the nested
// hookSpecificOutput.additionalContext the Local harness reads. A capture
// (ASP-184) listed a marker written in both forms once. "{}" is a no-op.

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

const HARNESS_ID = "copilot";
const log = createLogger("session-start");

/** @returns {string | null} JSON stdout payload, or null when there is nothing to inject. */
function formatSessionStartStdout(text) {
  if (!text?.trim()) return null;
  return JSON.stringify({
    additionalContext: text,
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
      adapter: "copilot-session-start",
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
  // reports as vscode (an unidentified one still does). Returns at once; the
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
