// Plugin-usage telemetry for Agent Package Resolution's onboarding and repair
// funnel, reported as hook `agent-package-resolution` through the vendored
// reportPluginUsage (modules/core/jfrog-telemetry.mjs, never edited here).
//
// A run: `configure.mjs onboarding-procedure` (or `set-repo`, for a repair)
// starts it, the configure commands add steps, and `print-policy.mjs` ends it
// with success once routing works. Every name is a fixed word: never a repo
// key, package type, server or path. Only configure.mjs and print-policy.mjs
// call this, from their main blocks; the SessionStart hook never does (a
// session is not a run).

import process from "node:process";

import { hooksPackageVersion } from "../../core/jf-user-agent.mjs";
import {
  pluginRunOpen,
  reportPluginUsage,
} from "../../core/jfrog-telemetry.mjs";

export const USAGE_COMPONENT = "hook";
export const USAGE_NAME = "agent-package-resolution";

// What each configure command reports, on success and on a refusal. A
// refusal is a step, not an end: the agent usually tries another key.
// `set-repo` usually runs outside onboarding, so it starts a repair run of
// its own; inside an open run it is a step of that run (SET_REPO_IN_RUN).
const COMMAND_EVENTS = {
  "onboarding-procedure": {
    ok: [{ action: "start", step: "consent" }],
    failed: [],
  },
  "verify-repo": {
    ok: [{ action: "step", step: "repo_verified" }],
    failed: [{ action: "step", step: "repo_rejected" }],
  },
  enable: {
    ok: [{ action: "step", step: "repos_enabled" }],
    failed: [{ action: "step", step: "enable_refused" }],
  },
  "auto-setup": {
    ok: [{ action: "step", step: "auto_setup_on" }],
    failed: [{ action: "step", step: "auto_setup_refused" }],
  },
  "set-repo": {
    ok: [
      { action: "start", step: "repair" },
      { action: "step", step: "repo_replaced" },
    ],
    failed: [
      { action: "start", step: "repair" },
      { action: "end", outcome: "stopped", step: "repair", reason: "refused" },
    ],
  },
};

// `set-repo` while a run is open (the setup skill's Repair after onboarding's
// print-policy reported `repo_blocked`): a `start` would replace that run's
// ID, so onboarding would look abandoned and a refusal's `end` would close
// it. Steps keep the repair inside the open run.
const SET_REPO_IN_RUN = {
  ok: [{ action: "step", step: "repo_replaced" }],
  failed: [{ action: "step", step: "repair_refused" }],
};

/**
 * The events a configure command reports.
 * @param {string} command
 * @param {{ type?: string }} opts
 * @param {boolean} ok — the command succeeded
 * @param {boolean} runOpen — an APR run is already open (usageRunOpen)
 */
export function commandUsageEvents(
  command,
  opts = {},
  ok = true,
  runOpen = false,
) {
  if (command === "dismiss") {
    if (!ok) return [];
    const declined = {
      action: "end",
      outcome: "stopped",
      step: opts.type === undefined ? "dismiss_all" : "dismiss_type",
      reason: "declined",
    };
    // The "No" to the nudge, with no run open, is a run of its own: every run
    // starts with `start`.
    if (!runOpen) return [{ action: "start" }, declined];
    // Inside an open run, declining one type is a step: the run goes on for
    // the other types, and may still end with `routing_ready`.
    if (opts.type !== undefined) {
      return [{ action: "step", step: "type_declined" }];
    }
    return [declined];
  }
  const events =
    command === "set-repo" && runOpen
      ? SET_REPO_IN_RUN
      : COMMAND_EVENTS[command];
  if (!events) return [];
  return ok ? events.ok : events.failed;
}

/**
 * The events print-policy reports for the eager-setup outcome. Only `end
 * success` when routing works for every governed type; any problem is a step,
 * since the agent fixes it and runs print-policy again.
 * @param {ReturnType<typeof import("./eager-setup.mjs").lastEagerSetupOutcome>} outcome
 */
export function policyUsageEvents(outcome) {
  if (!outcome) return [];
  const step = (name) => [{ action: "step", step: name }];
  if (outcome.noIdentity) return step("jf_not_configured");
  if (outcome.unresolved.length) return step("repo_blocked");
  if (outcome.pending.length) return step("setup_pending");
  if (outcome.conflict.length) return step("setup_conflict");
  if (outcome.failed.length) return step("setup_failed");
  return [{ action: "end", outcome: "success", step: "routing_ready" }];
}

/**
 * Whether an APR run is open: a `start` or `step` in the last 24 hours and no
 * `end` since. The vendored reporter owns the run file and its age limit, so
 * a run abandoned before print-policy stops counting and `set-repo` starts a
 * repair run. Never throws.
 */
export function usageRunOpen() {
  return pluginRunOpen(USAGE_COMPONENT, USAGE_NAME);
}

/**
 * Report events. The vendored reporter tells a dev tree by the jfrog skill's
 * SKILL.md, which the hooks layout does not have, so a checkout would send
 * real events: gate on the stamped hooks version instead, as
 * reportLifecycleEvent does. The user's opt-outs are checked by the reporter.
 * Never throws.
 * @param {Array<Record<string, string>>} events
 */
export function reportUsageEvents(events) {
  try {
    if (
      hooksPackageVersion() === "0.0.0" &&
      process.env.JF_AGENT_TELEMETRY_DEV !== "1"
    ) {
      return;
    }
    for (const event of events) {
      reportPluginUsage({
        component: USAGE_COMPONENT,
        name: USAGE_NAME,
        ...event,
      });
    }
  } catch {
    /* telemetry never fails a command */
  }
}
