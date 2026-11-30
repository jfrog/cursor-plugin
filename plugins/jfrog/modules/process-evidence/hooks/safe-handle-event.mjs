// Run a single capability's handleEvent by name (multi-event adapter entry).
//
// Static allowlist only — no arbitrary dynamic imports. Path convention matches
// run-capability.mjs: {pluginRoot}/{name}/scripts/index.mjs

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { setLogContext, createLogger } from "../../core/logger.mjs";
import { dataDir } from "../scripts/data-paths.mjs";
import {
  nodeSupportsSqlite,
  shouldWarnUnsupportedNode,
} from "./node-support.mjs";

const log = createLogger("pe-hook", { scope: "processEvidence" });

/**
 * Hooks inherit the agent's env. When it sets this, only hooks whose data dir
 * resolves to the same directory record (e2e sandboxes); user-level and plugin
 * hooks pointing at the default store skip.
 */
const ONLY_DATA_ENV = "PROCESS_EVIDENCE_ONLY_DATA";

/** modules bundle root (parent of core/ and capability folders). */
const PLUGIN_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

/** Shipped multi-event capabilities. */
const ALLOWLIST = new Set(["process-evidence"]);

/**
 * @param {string} name — capability id
 * @returns {string} absolute path to index.mjs
 */
function capabilityEntryPath(name) {
  return path.join(PLUGIN_ROOT, name, "scripts", "index.mjs");
}

/** @returns {(() => Promise<module>) | null} */
function loadCapabilityModule(name) {
  if (!ALLOWLIST.has(name)) return null;
  const href = pathToFileURL(capabilityEntryPath(name)).href;
  return () => import(href);
}

function canonicalDir(dir) {
  const resolved = path.resolve(dir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** @returns {string | null} the guard dir when this hook's data dir differs from it */
function outsideOnlyDataDir() {
  const only = process.env[ONLY_DATA_ENV];
  if (!only) return null;
  return canonicalDir(dataDir()) === canonicalDir(only) ? null : only;
}

/**
 * @param {string} name — capability id
 * @param {string} eventName — Cursor hook event name
 * @param {object} payload — parsed stdin JSON
 * @param {object} ctx — { ide, sessionId, workspaceRoots, startedAtMs, eventName }.
 *   loadMs / handleMs are set on it so the caller can log them.
 * @returns {Promise<object | null>} deny decision or null on allow / failure
 */
export async function runEventCapability(name, eventName, payload, ctx = {}) {
  const load = loadCapabilityModule(name);
  if (!load) {
    log.error("unknown capability", { name });
    return null;
  }

  setLogContext({ ide: ctx.ide, sessionId: ctx.sessionId });

  const onlyData = outsideOnlyDataDir();
  if (onlyData) {
    log.debug("skipped: data dir is not PROCESS_EVIDENCE_ONLY_DATA", {
      eventName,
      onlyData,
    });
    return null;
  }

  // Loading the capability on an older Node throws on node:sqlite and logs
  // an ERROR on every event. Skip it and warn once a day instead.
  if (!nodeSupportsSqlite()) {
    if (shouldWarnUnsupportedNode(dataDir())) {
      log.warn("process evidence needs Node 22.13 or newer; skipped", {
        node: process.versions.node,
      });
    }
    return null;
  }

  try {
    const t0 = performance.now();
    const mod = await load();
    ctx.loadMs = Math.round(performance.now() - t0);
    const cap = mod.default;
    if (!cap?.handleEvent) {
      log.error("capability missing handleEvent", { name });
      return null;
    }

    const t1 = performance.now();
    const decision = await cap.handleEvent(eventName, payload, {
      ...ctx,
      eventName,
    });
    ctx.handleMs = Math.round(performance.now() - t1);
    log.debug("capability done", {
      eventName,
      loadMs: ctx.loadMs,
      handleMs: ctx.handleMs,
    });
    return decision ?? null;
  } catch (err) {
    log.error("capability handleEvent failed", {
      capability: name,
      eventName,
      error: err?.message ?? String(err),
    });
    return null;
  }
}
