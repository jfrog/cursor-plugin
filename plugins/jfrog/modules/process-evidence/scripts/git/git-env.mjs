import process from "node:process";

// Variables that tell git which repository to read. Git sets them for what it
// starts (hooks, `rebase --exec`, aliases), and they win over `-C` and cwd.
// Compared in upper case: Windows variable names are case-insensitive.
const GIT_REPO_LOCATION_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_PREFIX",
]);

/**
 * Environment for git calls made in the background (hooks, watcher,
 * publisher). GIT_OPTIONAL_LOCKS=0 stops `git status` from taking
 * index.lock, so the user's own pull, checkout or commit does not fail
 * while we look. GIT_TERMINAL_PROMPT=0 stops git from waiting on a
 * credential prompt that nobody will answer.
 *
 * Inherited repository-location variables (GIT_DIR, GIT_WORK_TREE and the
 * like) are dropped, so each call reads the repository it names with `-C`
 * or cwd. Other git settings, such as GIT_SSH_COMMAND and GIT_CONFIG_*, are
 * kept.
 */
export function backgroundGitEnv(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (!GIT_REPO_LOCATION_ENV.has(key.toUpperCase())) env[key] = value;
  }
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

// Set by the agent for its own session. jf reads them as ai-agent activity,
// so a background process started from a hook must not carry them.
const AGENT_SESSION_ENV = /^(CLAUDECODE$|CLAUDE_CODE_|CURSOR_)/i;

/**
 * `base` without the agent session's variables (CLAUDECODE, CLAUDE_CODE_*,
 * CURSOR_*). Everything else, such as PATH, HOME and JF_*, is kept.
 */
export function withoutAgentSessionEnv(base = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (!AGENT_SESSION_ENV.test(key)) env[key] = value;
  }
  return env;
}
