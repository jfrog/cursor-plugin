// Opt-in skip list for hook events. A hook whose payload cwd sits under one of
// `processEvidence.ignoreCwdPrefixes` is dropped by the entry point before it
// logs or touches the DB. For local tools that run the agent CLI in the
// background, e.g. Boost polling `claude --print /usage` from its own folder.
//
//   ~/.jfrog/agents-conf.json
//   { "processEvidence": { "ignoreCwdPrefixes": ["~/Library/Application Support/boost"] } }

import os from "node:os";
import path from "node:path";

import { loadAgentsConfig } from "../../core/agents-config.mjs";

function expandPrefix(prefix) {
  let p = prefix;
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
    p = path.join(os.homedir(), p.slice(1));
  }
  return path.resolve(p);
}

/**
 * @param {string[]} [prefixes] — normalized `processEvidence.ignoreCwdPrefixes`
 * @returns {string[]} absolute prefixes (empty when unset)
 */
export function ignoredCwdPrefixes(
  prefixes = loadAgentsConfig().processEvidence.ignoreCwdPrefixes,
) {
  return prefixes.map(expandPrefix);
}

// Claude sends `cwd`; Cursor sends `workspace_roots`.
function payloadCwd(payload) {
  if (typeof payload?.cwd === "string" && payload.cwd) return payload.cwd;
  const roots = payload?.workspace_roots;
  if (Array.isArray(roots) && typeof roots[0] === "string" && roots[0]) {
    return roots[0];
  }
  return null;
}

/**
 * True when the payload's cwd is a configured prefix or sits below one.
 * `/a/boost` matches `/a/boost` and `/a/boost/x`, not `/a/boost-x`.
 */
export function isIgnoredCwd(payload, prefixes = ignoredCwdPrefixes()) {
  if (!prefixes.length) return false;
  const cwd = payloadCwd(payload);
  if (!cwd) return false;
  const dir = path.resolve(cwd);
  return prefixes.some(
    (p) => dir === p || dir.startsWith(p.endsWith(path.sep) ? p : p + path.sep),
  );
}
