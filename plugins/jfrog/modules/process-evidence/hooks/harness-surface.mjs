// Which surface and version of a harness fired a hook, stored as
// `record.surface` and `record.harness_version`.
//
// `CURSOR_AGENT` is not a CLI signal: a CLI run under a clean env lacks it,
// and any process launched from a Cursor IDE terminal inherits it.

import process from "node:process";

import { CLAUDE_HARNESS, CURSOR_HARNESS } from "./harness-events.mjs";

export const SURFACES = Object.freeze({
  CURSOR_IDE: "cursor_ide",
  CURSOR_CLI: "cursor_cli",
  CLAUDE_CLI: "claude_cli",
  CLAUDE_DESKTOP: "claude_desktop",
});

// The CLI reports a date-hash (`2026.10.01-e373342`), which also parses as a
// semver with a pre-release tag, so it must be checked first.
const CURSOR_CLI_VERSION = /^\d{4}\.\d{2}\.\d{2}-/;
const SEMVER = /^\d+\.\d+\.\d+/;

/** Set only by the Cursor CLI, to the binary name it was started as. */
const CURSOR_CLI_INVOKED_AS = "cursor-agent";

/** `sdk-cli` is headless `claude -p`; `cli` is interactive `claude`. */
const CLAUDE_CLI_ENTRYPOINTS = new Set(["sdk-cli", "cli"]);

/** Claude Desktop's `CLAUDE_CODE_ENTRYPOINT`. */
const CLAUDE_DESKTOP_ENTRYPOINT = "claude-desktop";

// Claude Code sets `AI_AGENT=claude-code_<version>_<kind>` for its hooks, with
// the version dash-separated (`claude-code_2-1-308_agent`).
const CLAUDE_AI_AGENT = /^claude-code_(\d+(?:[.-]\d+)*)(?:_|$)/;

/**
 * @param {object} payload — parsed Cursor hook stdin
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null} "cursor_cli", "cursor_ide", or null when unknown
 */
export function cursorSurface(payload, env = process.env) {
  const version = payload?.cursor_version;
  const hasVersion = typeof version === "string";
  if (hasVersion && CURSOR_CLI_VERSION.test(version))
    return SURFACES.CURSOR_CLI;
  if (env.CURSOR_INVOKED_AS === CURSOR_CLI_INVOKED_AS)
    return SURFACES.CURSOR_CLI;
  if (hasVersion && SEMVER.test(version)) return SURFACES.CURSOR_IDE;
  return null;
}

/**
 * @param {unknown} entrypoint — raw `CLAUDE_CODE_ENTRYPOINT`
 * @returns {string | null} "claude_cli", "claude_desktop", the raw value for
 *   any other entrypoint (nothing is lost), or null when empty
 */
export function claudeSurfaceFor(entrypoint) {
  if (typeof entrypoint !== "string" || !entrypoint) return null;
  if (CLAUDE_CLI_ENTRYPOINTS.has(entrypoint)) return SURFACES.CLAUDE_CLI;
  if (entrypoint === CLAUDE_DESKTOP_ENTRYPOINT) return SURFACES.CLAUDE_DESKTOP;
  return entrypoint;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null} see `claudeSurfaceFor`; null when the env var is unset
 */
export function claudeSurface(env = process.env) {
  return claudeSurfaceFor(env.CLAUDE_CODE_ENTRYPOINT);
}

/**
 * Version of the harness that fired the hook, stored as `record.harness_version`.
 * Cursor sends it in the payload; Claude Code only in the hook env.
 *
 * @param {string} harness — `cursor` or `claude_code`
 * @param {object} payload — parsed hook stdin
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null} e.g. "3.22.7", "2.1.308"; null when unknown
 */
export function harnessVersion(harness, payload, env = process.env) {
  if (harness === CURSOR_HARNESS) {
    const version = payload?.cursor_version;
    return typeof version === "string" && version ? version : null;
  }
  if (harness === CLAUDE_HARNESS) {
    const match = CLAUDE_AI_AGENT.exec(env.AI_AGENT || "");
    return match ? match[1].replaceAll("-", ".") : null;
  }
  return null;
}
