// Predicate for the signed `agentic-process/v0.1` evidence on a pushed
// commit. `jf evd create --predicate` takes this object as is; jf adds the
// in-toto envelope (`_type`, `subject`, `createdAt`, `createdBy`).
//
// Optional fields are left out when their source has no value. They are
// never set to "" or null.

import { spawnSync } from "node:child_process";

import { EventStore } from "../storage/event-store.mjs";
import {
  eventName,
  hookPayload,
  sessionId,
  toolName,
} from "../storage/record.mjs";
import { backgroundGitEnv } from "../git/git-env.mjs";

export const PREDICATE_TYPE = "https://jfrog.com/evidence/agentic-process/v0.1";

const PROCESS_TYPE = "code-development";
const RESULT = "COMPLETED";

/** `record.harness` → predicate `harness.name`. */
const HARNESS_NAMES = Object.freeze({
  cursor: "cursor",
  claude_code: "claude-code",
});

/** Claude `PreToolUse` is stored under the canonical `preToolUse`. */
const TOOL_EVENT = "preToolUse";
const MCP_EVENT = "beforeMCPExecution";

const CLAUDE_MCP_PREFIX = "mcp__";
const CURSOR_MCP_PREFIX = "MCP:";

// Exact versions only: `pkg@latest`, `pkg@^1.2` and `pkg>=1.2` are not pinned.
const VERSION = String.raw`\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.+-]+)?`;
// npx / bunx / pnpm dlx: `pkg@1.2.3`, `@scope/pkg@1.2.3`.
const NPM_PINNED = new RegExp(
  String.raw`^(?:@[^\s/@]+\/)?[^\s/@=]+@(${VERSION})$`,
);
// uvx / pipx: `pkg==1.2.3`, `pkg[extra]==1.2.3`.
const PY_PINNED = new RegExp(
  String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]*\])?==(${VERSION})$`,
);

function str(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function harnessName(record) {
  const harness = str(record.harness);
  if (!harness) return null;
  return HARNESS_NAMES[harness] || harness;
}

/** `record.harness_version`, set by `harnessVersion()` in harness-surface.mjs. */
function recordVersion(record) {
  return str(record.harness_version);
}

function sessionKey(record) {
  return sessionId(record) || "";
}

function withVersion(name, version) {
  return version ? { name, version } : { name };
}

/**
 * Exact version pinned in an MCP server's launch command, e.g.
 * `npx -y @acme/mcp@1.2.3` or `uvx acme-mcp==1.2.3`.
 * @param {unknown} command
 * @returns {string | null}
 */
export function pinnedVersion(command) {
  const text = str(command);
  if (!text) return null;
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(/^["']|["']$/g, "");
    const m = NPM_PINNED.exec(token) || PY_PINNED.exec(token);
    if (m) return m[1];
  }
  return null;
}

/**
 * Web URL of a git remote: `git@host:org/repo.git` and
 * `https://host/org/repo.git` → `https://host/org/repo`. Credentials and ssh
 * ports are dropped.
 * @param {unknown} remote
 * @returns {string | null} null when the remote does not parse
 */
export function remoteToWebUrl(remote) {
  const text = str(remote);
  if (!text) return null;
  let scheme = "https";
  let host;
  let repoPath;
  const scp = /^(?:[^@\s/]+@)?([^:\s/\\]+):(?!\/)([^\\\s]+)$/.exec(text);
  if (scp && !text.includes("://")) {
    host = scp[1];
    repoPath = scp[2];
  } else {
    let url;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    const protocol = url.protocol.replace(/:$/, "");
    if (protocol === "http" || protocol === "https") {
      scheme = protocol;
      host = url.host;
    } else if (["ssh", "git", "git+ssh", "ssh+git"].includes(protocol)) {
      host = url.hostname;
    } else {
      return null;
    }
    repoPath = url.pathname;
  }
  const cleaned = repoPath
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  if (!host || cleaned.split("/").filter(Boolean).length < 2) return null;
  return `${scheme}://${host}/${cleaned}`;
}

/**
 * Normalized tool entries of one session's tool events. Claude
 * `mcp__<server>__<tool>` and Cursor `beforeMCPExecution` become
 * `mcp/<server>/<tool>`; a Cursor `MCP:<tool>` is covered by its matching
 * `beforeMCPExecution`, and is `mcp/<tool>` only when none was recorded.
 */
function sessionTools(events) {
  const mcpCalls = new Set();
  for (const record of events) {
    if (eventName(record) === MCP_EVENT && str(toolName(record)))
      mcpCalls.add(str(toolName(record)));
  }
  const tools = [];
  for (const record of events) {
    const event = eventName(record);
    const tool = str(toolName(record));
    if (!tool) continue;
    if (event === MCP_EVENT) {
      const payload = hookPayload(record);
      const server = str(payload.mcp_server_name);
      const name = server ? `mcp/${server}/${tool}` : `mcp/${tool}`;
      tools.push(withVersion(name, pinnedVersion(payload.command)));
    } else if (event !== TOOL_EVENT) {
      continue;
    } else if (tool.startsWith(CLAUDE_MCP_PREFIX)) {
      const rest = tool.slice(CLAUDE_MCP_PREFIX.length);
      const split = rest.indexOf("__");
      const name =
        split > 0 && split < rest.length - 2
          ? `mcp/${rest.slice(0, split)}/${rest.slice(split + 2)}`
          : `mcp/${rest}`;
      // The Claude MCP launch command is not recorded yet.
      tools.push({ name });
    } else if (tool.startsWith(CURSOR_MCP_PREFIX)) {
      const mcpTool = tool.slice(CURSOR_MCP_PREFIX.length);
      if (!mcpCalls.has(mcpTool)) tools.push({ name: `mcp/${mcpTool}` });
    } else {
      tools.push(withVersion(tool, recordVersion(record)));
    }
  }
  return tools;
}

function buildTools(events) {
  const bySession = new Map();
  for (const record of events) {
    const key = sessionKey(record);
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key).push(record);
  }
  const unique = new Map();
  for (const sessionEvents of bySession.values()) {
    for (const tool of sessionTools(sessionEvents)) {
      unique.set(`${tool.name}\0${tool.version || ""}`, tool);
    }
  }
  return [...unique.values()].sort(
    (a, b) =>
      a.name.localeCompare(b.name) ||
      (a.version || "").localeCompare(b.version || ""),
  );
}

/** One provider per harness; the latest version and surface win. */
function buildProviders(events) {
  const byHarness = new Map();
  for (const record of events) {
    const name = harnessName(record);
    if (!name) continue;
    let entry = byHarness.get(name);
    if (!entry) {
      entry = { version: null, surface: null, models: new Set() };
      byHarness.set(name, entry);
    }
    entry.version = recordVersion(record) || entry.version;
    entry.surface = str(record.surface) || entry.surface;
    const model = str(hookPayload(record).model);
    if (model) entry.models.add(model);
  }
  return [...byHarness.keys()].sort().map((name) => {
    const { version, surface, models } = byHarness.get(name);
    const provider = { harness: withVersion(name, version) };
    if (surface) provider.agent = { name: surface };
    if (models.size) {
      provider.languageModels = [...models]
        .sort()
        .map((model) => ({ inferenceProvider: model }));
    }
    return provider;
  });
}

function buildSessionsLogs(sessions) {
  return sessions
    .filter((s) => str(s?.uri) && str(s?.sha256))
    .map((s) => ({ uri: s.uri, digest: { sha256: s.sha256 } }));
}

function timeRange(events) {
  let min = Infinity;
  let max = -Infinity;
  for (const record of events) {
    const ms = record.timestamp_ms;
    if (!Number.isFinite(ms)) continue;
    if (ms < min) min = ms;
    if (ms > max) max = ms;
  }
  if (min === Infinity) return null;
  return {
    start: new Date(min).toISOString(),
    end: new Date(max).toISOString(),
  };
}

/**
 * Build the predicate object. Pure.
 *
 * @param {{
 *   commit: { sha: string, parentSha?: string, authorEmail?: string },
 *   repo?: { webUrl?: string },
 *   sessions?: Array<{ cid: string, uri: string, sha256: string }>,
 *   events?: object[],
 * }} input
 *   commit.parentSha — first parent; absent for a root commit.
 *   repo.webUrl — `remoteToWebUrl(remote.origin.url)`; absent when unknown.
 *   sessions — the uploaded session tarballs, in `sessionsLogs` order.
 *   events — `hooks_events` records of those sessions (any order).
 * @returns {object}
 */
export function buildPredicate({ commit, repo, sessions, events }) {
  const records = Array.isArray(events) ? events : [];
  const predicate = {
    processType: PROCESS_TYPE,
    providers: buildProviders(records),
    sessionsLogs: buildSessionsLogs(Array.isArray(sessions) ? sessions : []),
    tools: buildTools(records),
  };
  const parentSha = str(commit?.parentSha);
  if (parentSha) {
    const webUrl = str(repo?.webUrl);
    predicate.custom = {
      baseCommit: {
        ...(webUrl && { uri: `${webUrl}/commit/${parentSha}` }),
        digest: { gitCommit: parentSha },
      },
    };
  }
  predicate.result = RESULT;
  const owner = str(commit?.authorEmail);
  if (owner) predicate.owner = owner;
  const range = timeRange(records);
  if (range) {
    predicate.startTimestamp = range.start;
    predicate.endTimestamp = range.end;
  }
  return predicate;
}

function git(args, cwd) {
  try {
    const out = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      env: backgroundGitEnv(),
      timeout: 5000,
    });
    return out.status === 0 ? (out.stdout || "").trim() || null : null;
  } catch {
    return null;
  }
}

/**
 * Build the predicate for a pushed commit from the event store and git.
 * Synchronous.
 *
 * @param {{
 *   root: string,
 *   sha: string,
 *   sessions: Array<{ cid: string, uri: string, sha256: string }>,
 *   dbPath?: string,
 * }} input
 *   root — repository root (git commands run there).
 *   dbPath — event store DB; defaults to the process-evidence DB.
 * @returns {object}
 * @throws {Error} when `sha` is not a commit in `root`
 */
export function buildCommitPredicate({ root, sha, sessions, dbPath }) {
  if (!git(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], root))
    throw new Error(`commit ${sha} not found in ${root}`);
  const list = Array.isArray(sessions) ? sessions : [];
  const store = new EventStore(dbPath);
  const events = [];
  for (const cid of new Set(list.map((s) => s?.cid).filter(Boolean)))
    events.push(...store.eventsFor(cid));
  const commit = { sha };
  const parentSha = git(["rev-parse", "--verify", "--quiet", `${sha}^1`], root);
  if (parentSha) commit.parentSha = parentSha;
  const authorEmail = git(["show", "-s", "--format=%ae", sha], root);
  if (authorEmail) commit.authorEmail = authorEmail;
  const repo = {};
  const webUrl = remoteToWebUrl(
    git(["config", "--get", "remote.origin.url"], root),
  );
  if (webUrl) repo.webUrl = webUrl;
  return buildPredicate({ commit, repo, sessions: list, events });
}
