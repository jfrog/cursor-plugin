// Claude Code's part of the skill-governance launcher (enforce-skill.mjs).
//
// A Claude Code skill event (a Skill tool call, a slash command, or a Read of a
// SKILL.md) also needs the folders Claude was started with (`claude --add-dir
// <dir>`): no hook payload carries them, so they are read from Claude's own
// command line (claude-launch.mjs). Relative values resolve against
// CLAUDE_PROJECT_DIR, the folder Claude started in (the payload cwd follows
// `cd`). Other events do no lookup, since PreToolUse fires on every Read. The
// lookup is bounded by ADD_DIR_LOOKUP_BUDGET_MS and fails soft: on any failure
// there are no folders.
//
// The launcher reaches this through its per-client table (CLIENT_EXTRA_ARGS)
// and does not import back from it.

import { execFileSync } from "node:child_process";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";

import { findClaude, launchFromArgs, walkAncestors } from "./claude-launch.mjs";

// Total time the --add-dir lookup may spend on process-list commands.
export const ADD_DIR_LOOKUP_BUDGET_MS = 4000;

/**
 * Whether a file name is SKILL.md under Unicode simple case folding, as Go's
 * strings.EqualFold sees it. toLowerCase().toUpperCase() also folds the Kelvin
 * sign (U+212A) to K and the long s (U+017F) to S, which toUpperCase() alone
 * does not. It may match a few more names, which only costs a walk.
 *
 * @param {string} name
 * @returns {boolean}
 */
function foldsToSkillMd(name) {
  return name.toLowerCase().toUpperCase() === "SKILL.MD";
}

/**
 * Whether a Claude Code hook payload is one Agent Guard governs as a skill
 * event, mirroring its parser (parseClaudeCodeHookEvent): a slash command
 * (UserPromptExpansion, or a command_name, unless expansion_type says it is
 * not a slash command), a Skill tool call naming a skill, or a Read of a file
 * named SKILL.md (folded as Agent Guard folds case, see foldsToSkillMd).
 *
 * @param {unknown} payload
 * @returns {boolean}
 */
export function isClaudeSkillEvent(payload) {
  if (typeof payload !== "object" || payload === null) return false;
  const p = /** @type {Record<string, any>} */ (payload);
  const str = (v) => (typeof v === "string" && v !== "" ? v : "");
  if (p.hook_event_name === "UserPromptExpansion" || str(p.command_name)) {
    return (
      str(p.command_name) !== "" &&
      (!str(p.expansion_type) || p.expansion_type === "slash_command")
    );
  }
  const input =
    typeof p.tool_input === "object" && p.tool_input !== null
      ? p.tool_input
      : {};
  if (p.tool_name === "Skill") {
    return Boolean(str(input.skill) || str(input.name) || str(input.command));
  }
  if (p.tool_name === "Read") {
    const file = str(input.file_path);
    return file !== "" && foldsToSkillMd(path.win32.basename(file));
  }
  return false;
}

/**
 * `execFileSync` that stops spending time once the shared budget is used up:
 * each call's timeout is cut to what is left, and a call with nothing left
 * throws, which the walk reads as the end of the chain.
 *
 * @param {number} budgetMs
 * @param {typeof execFileSync} [execFn]
 * @param {() => number} [now] monotonic clock in ms
 * @returns {typeof execFileSync}
 */
export function budgetedExec(
  budgetMs,
  execFn = execFileSync,
  now = () => performance.now(),
) {
  const start = now();
  return /** @type {any} */ (
    (
      /** @type {string} */ file,
      /** @type {any} */ args,
      /** @type {any} */ options,
    ) => {
      // Whole ms: Node rejects a fractional timeout, and 0 means no timeout.
      const left = Math.floor(budgetMs - (now() - start));
      if (left <= 0) throw new Error("add-dir lookup budget used up");
      const timeout = Math.min(options?.timeout ?? left, left);
      return execFn(file, args, { ...options, timeout });
    }
  );
}

/**
 * The absolute `--add-dir` folders Claude Code was started with, in order and
 * without duplicates, or [] when the payload is not a skill event, no Claude
 * is found, or the lookup fails. Relative values resolve against
 * CLAUDE_PROJECT_DIR (the start folder), else the payload cwd.
 *
 * @param {unknown} payload
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   platform?: NodeJS.Platform,
 *   walkAncestorsFn?: typeof walkAncestors,
 *   statFn?: (p: string) => { isDirectory(): boolean },
 *   budgetMs?: number,
 *   onFailure?: (err: unknown) => void,
 * }} [opts]
 * @returns {string[]}
 */
export function claudeAddDirs(payload, opts = {}) {
  if (!isClaudeSkillEvent(payload)) return [];
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const walkAncestorsFn = opts.walkAncestorsFn ?? walkAncestors;
  const cwd =
    (typeof env.CLAUDE_PROJECT_DIR === "string" && env.CLAUDE_PROJECT_DIR) ||
    (typeof (/** @type {any} */ (payload).cwd) === "string"
      ? /** @type {any} */ (payload).cwd
      : undefined);
  try {
    // findClaude stops pulling at the first Claude: nothing above it is read
    // on Linux and macOS (Windows reads its whole chain in one PowerShell call).
    const claude = findClaude(
      walkAncestorsFn({
        platform,
        env,
        utf8: true,
        execFn: budgetedExec(opts.budgetMs ?? ADD_DIR_LOOKUP_BUDGET_MS),
      }),
    );
    if (!claude) return [];
    const { add_dirs: dirs = [] } = launchFromArgs(claude.args, {
      cwd,
      exact: claude.exact,
      ...(opts.statFn && { statFn: opts.statFn }),
      // Only --add-dir is wanted: never read --mcp-config files for it.
      readFileFn: () => {
        throw new Error("not needed");
      },
    });
    return [...new Set(dirs)].filter((d) => !d.startsWith("-"));
  } catch (err) {
    opts.onFailure?.(err);
    return [];
  }
}

/**
 * The launcher's strategy for Claude Code: the extra argument groups for Agent
 * Guard from the parsed hook payload, one `["--add-dir", <abs folder>]` per
 * startup folder. The launcher's context (env, platform, onFailure) and this
 * strategy's own options (walkAncestorsFn, statFn, budgetMs) arrive in one
 * object.
 *
 * @param {unknown} payload the parsed hook payload, or undefined when it was
 *   not JSON
 * @param {Parameters<typeof claudeAddDirs>[1]} [ctx]
 * @returns {string[][]}
 */
export function claudeCodeExtraArgs(payload, ctx = {}) {
  return claudeAddDirs(payload, ctx).map((dir) => ["--add-dir", dir]);
}
