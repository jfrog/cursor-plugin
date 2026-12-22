#!/usr/bin/env node
// JFrog Agent Guard activation check
//
// Silent gate for session hooks. Determines whether Agent Guard is enabled
// for the current environment.
//
// Contract (key off `code`, not `reason` text):
//   - code 0 -> Agent Guard ENABLED (caller may proceed)
//   - code 2 -> reachable but the platform has the MCP registry DISABLED
//   - code 1 -> DISABLED for any other reason: no credentials, timeout,
//               network/DNS error (caller must silently abort)
//
// Set JF_AGENT_GUARD_DEBUG=true for verbose tracing on stderr.
// Library callers use runAgentGuardCheck(); CLI entry calls process.exit.

import { execFileSync } from "node:child_process";
import process from "node:process";

import { isMainEntry } from "./entry.mjs";
import { jfInvocation } from "./jf-process.mjs";
import { resolveAiGovernanceConfig } from "./jfrog-ai-governance-config.mjs";
import { skillsProductUserAgent } from "./jf-user-agent.mjs";
import { proxyFetch } from "./proxy-fetch.mjs";

export const SETTINGS_PATH =
  "/ml/core/api/v1/administration/account-settings/mcp_gateway_plugin_enabled";
// A 404, a 307 (aisec isn't registered on this JPD) or another redirect the
// gate doesn't follow moves on to SETTINGS_PATH. Redirects on the same server
// are followed first.
export const AISEC_SETTINGS_PATH = "/aisec/api/v1/enforcement/settings";
// Self-hosted JPDs serve SETTINGS_PATH behind `/bridge-client`. Tried ONLY
// after the root path 404s.
export const BRIDGE_CLIENT_PREFIX = "/bridge-client";
export const REQUEST_TIMEOUT_MS = 5000;
// Enough for a proxy chain, and ends a loop.
const MAX_REDIRECTS = 5;

export const EXIT_ENABLED = 0;
export const EXIT_DISABLED = 1;
export const EXIT_REGISTRY_DISABLED = 2;

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} newName
 * @param {string} [oldName]
 * @returns {string | undefined}
 */
function envLookup(env, newName, oldName) {
  const pick = (name) => {
    if (!name) return undefined;
    const raw = env[name];
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed || undefined;
  };
  return pick(newName) ?? pick(oldName);
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {(message: string) => void} [debug]
 */
function makeDebug(env, debug) {
  if (typeof debug === "function") return debug;
  const enabled = env.JF_AGENT_GUARD_DEBUG === "true";
  return (message) => {
    if (enabled) console.error(`[jfrog-agent-guard] ${message}`);
  };
}

/**
 * Resolve credentials from the JFrog CLI config of one server: `serverId`, or
 * the AI Governance server from setup.json when none is given.
 *
 * Intentionally distinct from `jf-identity.mjs`:
 * - package-resolution identity is the jf default server and may use Basic auth;
 * - Agent Guard's settings probe needs a Bearer access token for the AI
 *   Governance server. JFROG_URL/JF_URL credentials are not used.
 * Do not reuse getPlatformIdentity() here without preserving that contract.
 *
 * @param {{
 *   serverId?: string,
 *   env?: NodeJS.ProcessEnv,
 *   execFileSyncFn?: typeof execFileSync,
 *   debug?: (message: string) => void,
 *   platform?: NodeJS.Platform,
 * }} [opts]
 * @returns {{ baseUrl: string, token: string, source: string } | null}
 */
export function resolveAgentGuardCredentials(opts = {}) {
  const env = opts.env ?? process.env;
  const debug = makeDebug(env, opts.debug);
  let serverId = opts.serverId?.trim() || undefined;
  if (!serverId) {
    const config = resolveAiGovernanceConfig({ env, log: { debug } });
    if (config.status !== "ok" && config.status !== "no_project") {
      debug(`No AI Governance server (${config.status}).`);
      return null;
    }
    serverId = config.serverId;
  }
  return resolveFromCliConfig({
    serverId,
    env,
    execFileSyncFn: opts.execFileSyncFn ?? execFileSync,
    debug,
    platform: opts.platform,
  });
}

/**
 * @param {{
 *   serverId: string,
 *   env?: NodeJS.ProcessEnv,
 *   execFileSyncFn?: typeof execFileSync,
 *   debug?: (message: string) => void,
 *   platform?: NodeJS.Platform,
 * }} opts
 */
function resolveFromCliConfig(opts) {
  const debug = opts.debug ?? (() => {});
  const env = opts.env ?? process.env;
  const execFn = opts.execFileSyncFn ?? execFileSync;
  const invocation = jfInvocation(["config", "export", opts.serverId], {
    env,
    platform: opts.platform,
  });
  if (!invocation.command) {
    debug(
      invocation.refused
        ? `'jf config export' not run: ${invocation.refused} for cmd.exe`
        : "'jf config export' skipped: jf not on PATH",
    );
    return null;
  }
  let exported;
  try {
    exported = execFn(invocation.command, invocation.args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
      windowsHide: true,
      shell: invocation.shell,
      env,
    }).trim();
  } catch (error) {
    debug(
      `'jf config export' failed (jf not on PATH or no server configured): ${error?.message}`,
    );
    return null;
  }

  let cfg;
  try {
    cfg = JSON.parse(Buffer.from(exported, "base64").toString("utf8"));
  } catch (error) {
    debug(`Could not decode the jf config export token: ${error?.message}`);
    return null;
  }

  const baseUrl = cfg?.url;
  const token = cfg?.accessToken;
  if (!baseUrl) {
    debug("Exported JFrog CLI config has no platform URL.");
    return null;
  }
  if (!token) {
    debug(
      "Exported JFrog CLI config has no access token (bearer auth needed).",
    );
    return null;
  }

  const id = cfg?.serverId ?? "default";
  return {
    baseUrl,
    token,
    source: `JF CLI config (server '${id}')`,
  };
}

/** Drops the internal markers from a fetchSetting() result. */
function strip({
  notFound: _notFound,
  redirected: _redirected,
  unrecognized: _unrecognized,
  ...result
}) {
  return result;
}

/**
 * @param {string} baseUrl
 * @param {string} token
 * @param {{
 *   fetchFn?: typeof fetch,
 *   timeoutMs?: number,
 *   debug?: (message: string) => void,
 * }} [opts]
 */
export async function isGatewayPluginEnabled(baseUrl, token, opts = {}) {
  const debug = opts.debug ?? (() => {});
  const fetchFn = opts.fetchFn ?? proxyFetch;
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;

  const root = baseUrl.replace(/\/+$/, "").replace(/\/artifactory$/, "");

  const aisecResult = await fetchSetting(root + AISEC_SETTINGS_PATH, token, {
    debug,
    fetchFn,
    timeoutMs,
    redirect: "manual",
  });
  if (
    !aisecResult.notFound &&
    !aisecResult.redirected &&
    !aisecResult.unrecognized
  ) {
    return strip(aisecResult);
  }
  debug(`${AISEC_SETTINGS_PATH} is not served here; asking ${SETTINGS_PATH}.`);

  const rootResult = await fetchSetting(root + SETTINGS_PATH, token, {
    debug,
    fetchFn,
    timeoutMs,
  });
  if (!rootResult.notFound) return strip(rootResult);

  // Root 404 -> possibly self-hosted. Each attempt gets its OWN timeout
  // budget: a reused AbortController would start the retry already spent.
  debug(
    `Root ${SETTINGS_PATH} returned 404; retrying behind ${BRIDGE_CLIENT_PREFIX}.`,
  );
  const bridgeResult = await fetchSetting(
    root + BRIDGE_CLIENT_PREFIX + SETTINGS_PATH,
    token,
    { debug, fetchFn, timeoutMs },
  );
  // Bridge may only UPGRADE the verdict; anything else keeps the root result.
  if (bridgeResult.ok || bridgeResult.registryOff) return strip(bridgeResult);
  return strip(rootResult);
}

/**
 * Where a redirect the gate follows itself leads, or null when it is not
 * followed: a 307, which the caller reads, or a move to another host or port,
 * or from https to http, since each request carries the token.
 *
 * @param {Response} response
 * @param {URL} current
 */
function followableRedirect(response, current) {
  const { status } = response;
  if (status < 300 || status >= 400 || status === 307) return null;
  const location = response.headers.get("location");
  if (!location) return null;
  let next;
  try {
    next = new URL(location, current);
  } catch {
    return null;
  }
  const sameServer =
    next.hostname === current.hostname && next.port === current.port;
  const safeScheme =
    next.protocol === current.protocol || next.protocol === "https:";
  return sameServer && safeScheme ? next : null;
}

/**
 * One HTTP attempt against a fully-built settings URL. `notFound` marks the
 * 404 that triggers the next attempt, and `redirected` a redirect left
 * unfollowed (a 307, or one to another server) and `unrecognized` a 2xx that
 * isn't JSON, which both do so for aisec. Callers strip them before returning
 * so the public result shape is unchanged. fetch follows redirects by default, which would hide aisec's 307
 * behind the page it points to; `redirect: "manual"` returns it as it came, at
 * any hop, and follows the other redirects here, on the same server.
 *
 * @param {string} url
 * @param {string} token
 * @param {{
 *   fetchFn: typeof fetch,
 *   timeoutMs: number,
 *   debug: (message: string) => void,
 *   redirect?: RequestRedirect,
 * }} opts
 */
async function fetchSetting(
  url,
  token,
  { debug, fetchFn, timeoutMs, redirect = "follow" },
) {
  debug(`Fetching gateway plugin setting from ${url}`);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const request = (target) =>
      fetchFn(target, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          "User-Agent": skillsProductUserAgent(),
        },
        redirect,
        signal: controller.signal,
      });
    let response = await request(url);
    let current = new URL(url);
    for (let hop = 0; redirect === "manual" && hop < MAX_REDIRECTS; hop++) {
      const next = followableRedirect(response, current);
      if (!next) break;
      current = next;
      response = await request(current.href);
    }
    if (!response.ok) {
      debug(`Settings request returned HTTP ${response.status}.`);
      return {
        ok: false,
        notFound: response.status === 404,
        redirected: response.status >= 300 && response.status < 400,
        reason: `settings endpoint returned HTTP ${response.status}`,
      };
    }
    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      debug(`Settings response is not JSON: ${error.message}`);
      return {
        ok: false,
        unrecognized: true,
        reason: `settings endpoint unreachable (${error.message})`,
      };
    }
    const unwrap = (v) => (v !== null && typeof v === "object" ? v?.value : v);
    const container = data?.settings ?? data;
    const named =
      container?.mcpGatewayPluginEnabled ??
      container?.mcp_gateway_plugin_enabled ??
      container?.["mcp-gateway-plugin-enabled"]; // aisec
    const value =
      typeof data === "boolean"
        ? data
        : named !== undefined
          ? unwrap(named)
          : unwrap(container);
    debug(`Settings response indicates gateway plugin enabled=${value}.`);
    if (value === true) return { ok: true };
    if (value === false) {
      return {
        ok: false,
        registryOff: true,
        reason: "mcp gateway plugin setting returned false",
      };
    }
    return {
      ok: false,
      reason: "settings endpoint returned an invalid gateway-plugin setting",
    };
  } catch (error) {
    const reason =
      error?.name === "AbortError"
        ? "timeout"
        : (error?.message ?? "unknown error");
    debug(`Settings request failed: ${reason}`);
    return {
      ok: false,
      reason: `settings endpoint unreachable (${reason})`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Run the Agent Guard activation check without exiting the process.
 * @param {{
 *   serverId?: string,
 *   env?: NodeJS.ProcessEnv,
 *   fetchFn?: typeof fetch,
 *   execFileSyncFn?: typeof execFileSync,
 *   timeoutMs?: number,
 *   debug?: (message: string) => void,
 * }} [opts]
 * @returns {Promise<{ code: number, reason: string }>}
 */
export async function runAgentGuardCheck(opts = {}) {
  const env = opts.env ?? process.env;
  const debug = makeDebug(env, opts.debug);

  try {
    const forceDisabled =
      envLookup(env, "_JF_AGENT_GUARD_FORCE_DISABLE") === "true";
    const forceEnabled =
      envLookup(env, "JF_AGENT_GUARD_FORCE_ENABLE") === "true";
    if (forceDisabled) {
      return {
        code: EXIT_DISABLED,
        reason: "Disabled: forced via _JF_AGENT_GUARD_FORCE_DISABLE",
      };
    }
    if (forceEnabled) {
      return {
        code: EXIT_ENABLED,
        reason: "Enabled: forced via JF_AGENT_GUARD_FORCE_ENABLE",
      };
    }

    const creds = resolveAgentGuardCredentials({
      serverId: opts.serverId,
      env,
      execFileSyncFn: opts.execFileSyncFn,
      debug,
    });
    if (!creds) {
      return {
        code: EXIT_DISABLED,
        reason:
          "Disabled: no AI Governance server with an access token in the JF CLI config",
      };
    }

    const result = await isGatewayPluginEnabled(creds.baseUrl, creds.token, {
      fetchFn: opts.fetchFn,
      timeoutMs: opts.timeoutMs,
      debug,
    });
    if (result.ok) {
      return {
        code: EXIT_ENABLED,
        reason: `Enabled: via ${creds.source}`,
      };
    }
    if (result.registryOff) {
      return {
        code: EXIT_REGISTRY_DISABLED,
        reason: `RegistryDisabled: ${result.reason}`,
      };
    }
    return {
      code: EXIT_DISABLED,
      reason: `Disabled: ${result.reason}`,
    };
  } catch (error) {
    debug(`Unexpected error: ${error?.stack ?? error?.message ?? error}`);
    return { code: EXIT_DISABLED, reason: "Disabled: unexpected error" };
  }
}

async function main() {
  const result = await runAgentGuardCheck({
    serverId: process.argv[2],
  });
  process.stdout.write(`${result.reason}\n`);
  process.exit(result.code);
}

if (isMainEntry(import.meta.url)) {
  main().catch((error) => {
    console.error(`[jfrog-agent-guard] Unexpected error: ${error?.message}`);
    process.exit(EXIT_DISABLED);
  });
}
