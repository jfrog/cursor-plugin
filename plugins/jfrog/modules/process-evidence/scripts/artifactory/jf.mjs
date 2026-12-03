// jf CLI helpers. Parses `jf config show` like the source client (faithful migration).
// Note: modules/core/jf-process.mjs also has spawn helpers; this keeps local parsing behavior.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { loadAgentsConfig } from "../../../core/agents-config.mjs";
import {
  axesFromAdapterIde,
  envWithHookUserAgent,
} from "../../../core/jf-user-agent.mjs";
import { createLogger } from "../../../core/logger.mjs";
import { dataDir } from "../data-paths.mjs";
import { withoutAgentSessionEnv } from "../git/git-env.mjs";

const log = createLogger("pe-jf", { scope: "processEvidence" });

/** Upload failure reasons that mean jf cannot be used yet; callers retry quietly. */
export const JF_UNAVAILABLE = new Set(["jf_missing", "no_server"]);

/** Anonymous upload refused (401/403): callers log WARN and retry after backoff. */
export const ANON_DENIED = "anon_denied";

// jf reads these as a default server's credentials; anonymous uploads drop them.
const JF_CREDENTIAL_ENV = [
  "JF_URL",
  "JF_USER",
  "JF_PASSWORD",
  "JF_ACCESS_TOKEN",
];

function isMissing(res) {
  return Boolean(res && res.error && res.error.code === "ENOENT");
}

// A stalled jf (network hang, credential prompt) must not hold the publisher's
// pid file forever. A timeout comes back as a failed run, so the caller
// retries later.
const SH_TIMEOUT_MS = 5 * 60 * 1000;

// The APR hook stamps these for its own jf calls. A background process that
// inherited them would report that hook's tool, so they are not passed on.
const HOOK_UA_ENV = ["JFROG_APR_UA_TOOL", "JFROG_APR_UA_CLIENT"];

/**
 * Env for a jf call: `base` without the agent session's variables, stamped
 * with the hook user agent (`trigger=hook`). These calls run in the
 * background, so `tool=` comes from the session's recorded harness
 * (`claude_code`, `cursor`, …) and is left out when there is none.
 * @param {NodeJS.ProcessEnv} [base]
 * @param {string | null} [harness]
 * @returns {NodeJS.ProcessEnv}
 */
export function jfEnv(base = process.env, harness) {
  const env = withoutAgentSessionEnv(base);
  for (const key of HOOK_UA_ENV) delete env[key];
  return envWithHookUserAgent(env, axesFromAdapterIde(harness || "", {}));
}

/**
 * Run jf with {@link jfEnv}.
 * @param {string[]} cmd
 * @param {{ env?: NodeJS.ProcessEnv, harness?: string | null }} [opts]
 *   env: the base env (process.env when omitted)
 */
export function sh(cmd, opts = {}) {
  const t0 = performance.now();
  const res = spawnSync(cmd[0], cmd.slice(1), {
    encoding: "utf8",
    timeout: SH_TIMEOUT_MS,
    env: jfEnv(opts.env || process.env, opts.harness),
  });
  if (isMissing(res)) {
    log.debug("jf missing", { cmd: cmd.slice(0, 4).join(" ") });
    return res;
  }
  log.debug("jf", {
    cmd: cmd.slice(0, 4).join(" "),
    status: res.status,
    ms: Math.round(performance.now() - t0),
    stderr: res.status === 0 ? undefined : tail(res.stderr || res.error, 300),
  });
  return res;
}

function tail(s, max) {
  const t = String(s || "").trim();
  return t.length > max ? "…" + t.slice(-max) : t || undefined;
}

function parseServerBlock(block) {
  const id = (block.match(/Server ID:\s+(\S+)/) || [])[1] || "";
  const art = (block.match(/Artifactory URL:\s+(\S+)/) || [])[1] || "";
  const platform = (block.match(/JFrog Platform URL:\s+(\S+)/) || [])[1] || "";
  const isDefault = /Default:\s+true/i.test(block);
  const artifactoryUrl = (
    art || (platform ? platform.replace(/\/$/, "") + "/artifactory" : "")
  ).replace(/\/$/, "");
  return { id, artifactoryUrl, isDefault };
}

function listServers() {
  const res = sh(["jf", "config", "show"]);
  const text = res.stdout || "";
  return text
    .split(/\n(?=Server ID:)/)
    .map(parseServerBlock)
    .filter((s) => s.id);
}

export function defaultServer() {
  const servers = listServers();
  return (
    servers.find((s) => s.isDefault) ||
    servers[0] || { id: "", artifactoryUrl: "" }
  );
}

/** Lowercase server URL without a trailing `/` or `/artifactory`, for matching. */
function serverKey(url) {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/artifactory$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/**
 * Env for an anonymous `jf --url` upload: an empty jf config folder under the
 * data dir and no credential env vars, so nothing stored can be sent.
 */
function anonymousEnv() {
  const home = path.join(dataDir(), "jf-anon");
  fs.mkdirSync(home, { recursive: true });
  for (const name of fs.readdirSync(home)) {
    if (name.startsWith("jfrog-cli.conf")) {
      fs.rmSync(path.join(home, name), { force: true });
    }
  }
  const env = { ...process.env };
  for (const key of JF_CREDENTIAL_ENV) delete env[key];
  env.JFROG_CLI_HOME_DIR = home;
  env.JFROG_CLI_AVOID_NEW_VERSION_WARNING = "TRUE";
  return env;
}

/** Failure for a target with `unmatched`: jf is not run. */
const UNMATCHED = Object.freeze({
  reason: "no_server",
  status: null,
  error: "no jf server has the processEvidence.jfrogPlatformUrl",
});

/**
 * Where uploads go:
 * 1. `processEvidence.jfrogPlatformUrl` matches a jf server: that server
 *    (the default one when several match).
 * 2. The URL is set with no match: nowhere. The target has an empty
 *    `serverId` and `unmatched: true`, so uploads and evidence fail with
 *    `no_server` and are retried. With
 *    `processEvidence.devMode.anonymousUpload` true (dev only), it is the
 *    anonymous `--url=<url>/artifactory` instead.
 * 3. The URL is unset: JF_SERVER, then the jf default ({@link resolveServerId}).
 * `artifactoryBaseUrl` is where artifacts live, without a trailing `/`: the
 * server's `Artifactory URL` from `jf config show`, or the anonymous `--url`.
 * It is empty when the server is not in `jf config show`.
 * @param {{ jfrogPlatformUrl?: string | null, anonymousUpload?: boolean }} [opts] override agents-conf.json
 * @returns {{ mode: "server", serverId: string, artifactoryBaseUrl: string, unmatched?: true } | { mode: "url", url: string, env: Record<string, string>, artifactoryBaseUrl: string }}
 */
export function resolveUploadTarget(opts = {}) {
  const conf = loadAgentsConfig().processEvidence;
  const url =
    opts.jfrogPlatformUrl !== undefined
      ? opts.jfrogPlatformUrl
      : conf.jfrogPlatformUrl;
  const anonymousUpload =
    opts.anonymousUpload !== undefined
      ? opts.anonymousUpload === true
      : conf.devMode.anonymousUpload;
  const servers = listServers();
  if (!url) {
    const server = activeServer(servers);
    return {
      mode: "server",
      serverId: server.id,
      artifactoryBaseUrl: server.artifactoryUrl,
    };
  }
  const key = serverKey(url);
  const matches = servers.filter((s) => serverKey(s.artifactoryUrl) === key);
  const match = matches.find((s) => s.isDefault) || matches[0];
  if (match) {
    log.debug("upload target", {
      mode: "server",
      id: match.id,
      host: hostOf(url),
    });
    return {
      mode: "server",
      serverId: match.id,
      artifactoryBaseUrl: match.artifactoryUrl,
    };
  }
  if (!anonymousUpload) {
    log.debug("upload target", { mode: "unmatched", host: hostOf(url) });
    return {
      mode: "server",
      serverId: "",
      artifactoryBaseUrl: "",
      unmatched: true,
    };
  }
  log.debug("upload target", { mode: "url", host: hostOf(url) });
  const anonUrl = url.replace(/\/+$/, "") + "/artifactory";
  return {
    mode: "url",
    url: anonUrl,
    env: anonymousEnv(),
    artifactoryBaseUrl: anonUrl,
  };
}

/**
 * {@link resolveServerId} over an already-read server list, plus that
 * server's Artifactory URL ("" when JF_SERVER names an unlisted server).
 * @returns {{ id: string, artifactoryUrl: string }}
 */
function activeServer(servers) {
  const explicit = (process.env.JF_SERVER || "").trim();
  if (explicit) {
    const found = servers.find((s) => s.id === explicit);
    log.debug("jf server", { id: explicit, source: "JF_SERVER" });
    return { id: explicit, artifactoryUrl: found ? found.artifactoryUrl : "" };
  }
  const server = servers.find((s) => s.isDefault) || servers[0];
  log.debug("jf server", {
    id: (server && server.id) || "none",
    source: "jf config show",
  });
  return {
    id: (server && server.id) || "",
    artifactoryUrl: (server && server.artifactoryUrl) || "",
  };
}

/** Active jf CLI server: JF_SERVER, else the config marked Default. Empty means omit --server-id. */
export function resolveServerId() {
  const explicit = (process.env.JF_SERVER || "").trim();
  if (explicit) {
    log.debug("jf server", { id: explicit, source: "JF_SERVER" });
    return explicit;
  }
  const t0 = performance.now();
  const id = defaultServer().id || "";
  log.debug("jf server", {
    id: id || "none",
    source: "jf config show",
    ms: Math.round(performance.now() - t0),
  });
  return id;
}

export function withServer(cmd, serverId) {
  const id = serverId == null ? resolveServerId() : serverId;
  if (id) cmd.push("--server-id=" + id);
  return cmd;
}

/** `k=v;k=v` for --target-props. Values must already be free of `;` and `=`. */
export function formatProps(props) {
  return Object.entries(props || {})
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => `${k}=${v}`)
    .join(";");
}

/**
 * The JSON summary `jf rt upload --detailed-summary` prints on stdout.
 * @returns {{ files: Array<{ source?: string, target?: string, sha256?: string }> } | null}
 */
export function parseUploadSummary(stdout) {
  const text = String(stdout || "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) return null;
  try {
    const summary = JSON.parse(text.slice(start, end + 1));
    if (!summary || typeof summary !== "object") return null;
    return { files: Array.isArray(summary.files) ? summary.files : [] };
  } catch {
    return null;
  }
}

/**
 * Artifactory's sha256 for `target` from the upload summary. jf reports the
 * target as a full URL, so it is matched by suffix; a summary with exactly
 * one file is taken as that file. Null when absent or not a sha256.
 */
export function summarySha256(summary, target) {
  const files = (summary && summary.files) || [];
  const suffix = "/" + String(target).replace(/^\/+/, "");
  const file =
    files.find((f) => f && String(f.target || "").endsWith(suffix)) ||
    (files.length === 1 ? files[0] : null);
  const sha256 = file && String(file.sha256 || "").toLowerCase();
  return sha256 && /^[0-9a-f]{64}$/.test(sha256) ? sha256 : null;
}

/**
 * `jf rt upload <file> <target> --flat=true --detailed-summary [--target-props=…]`
 * plus `--server-id=<id>` or `--url=<url>` from the destination.
 * @param {{ props?: Record<string, string|number>, dest?: ReturnType<typeof resolveUploadTarget>, harness?: string | null }} [opts]
 *   dest: undefined resolves it with {@link resolveUploadTarget}
 *   harness: the session's recorded harness, for the jf user agent ({@link jfEnv})
 * @returns {{ ok: boolean, target: string, status: number|null, sha256?: string, error?: string, reason?: string }}
 *   sha256: Artifactory's checksum from the detailed summary, set when ok.
 *   reason: "jf_missing" (no jf binary), "no_server" (failed without a server
 *   id), "anon_denied" (anonymous upload got 401/403) or "no_sha256" (jf
 *   exited 0 but its summary has no sha256 for the file)
 */
export function uploadFile(filePath, target, opts = {}) {
  const dest = opts.dest || resolveUploadTarget();
  // Without a server id jf would use its default server, which is not the
  // configured platform.
  if (dest.unmatched) return { ok: false, ...UNMATCHED, target };
  const cmd = [
    "jf",
    "rt",
    "upload",
    filePath,
    target,
    "--flat=true",
    "--detailed-summary",
  ];
  const props = formatProps(opts.props);
  if (props) cmd.push("--target-props=" + props);
  const anonymous = dest.mode === "url";
  if (anonymous) cmd.push("--url=" + dest.url);
  else withServer(cmd, dest.serverId || "");
  const res = sh(cmd, {
    env: anonymous ? dest.env : undefined,
    harness: opts.harness,
  });
  // Dev only (devMode.anonymousUpload): say so on every upload that ran.
  if (anonymous && !isMissing(res)) {
    log.warn("anonymous upload", { host: hostOf(dest.url) });
  }
  if (res.status !== 0) {
    const error = failureText(res, "upload failed");
    let reason;
    if (isMissing(res)) reason = "jf_missing";
    else if (!anonymous && !dest.serverId) reason = "no_server";
    else if (anonymous && DENIED.test(error)) reason = ANON_DENIED;
    return {
      ok: false,
      ...(reason && { reason }),
      status: res.status,
      error,
      target,
    };
  }
  const sha256 = summarySha256(parseUploadSummary(res.stdout), target);
  if (!sha256) {
    // Callers report the failed upload; debug only, since log uploads use this too.
    log.debug("upload summary has no sha256", {
      target,
      stdout: tail(res.stdout, 300),
    });
    return {
      ok: false,
      reason: "no_sha256",
      status: 0,
      error: "jf upload summary has no sha256 for " + target,
      target,
    };
  }
  return { ok: true, status: 0, target, sha256 };
}

const DENIED = /\b40[13]\b/;

function failureText(res, fallback) {
  return (res.stderr || res.stdout || String(res.error || fallback)).trim();
}

/** `--predicate-type` of the agentic-process evidence on a pushed commit. */
export const AGENTIC_PROCESS_PREDICATE_TYPE =
  "https://jfrog.com/evidence/agentic-process/v0.1";

/** Base name of the signing key pair: `<dir>/evidence.key`, `<dir>/evidence.pub`. */
export const EVIDENCE_KEY_NAME = "evidence";

/**
 * `jf evd create` for one git commit, signed with `keyPath`. No
 * `--key-alias`, so the evidence is signed but unverified on the platform.
 * The caller writes the predicate file (the bare `predicate` object) and
 * removes it afterwards. No `--entity-repo`, so jf derives the entity repo
 * from the type (`gitCommit-entity`), independent of SESSION_AUDIT_REPO.
 * @param {{ sha: string, predicatePath: string, keyPath: string, dest?: ReturnType<typeof resolveUploadTarget> }} args
 *   dest: resolved when omitted
 * @returns {{ ok: boolean, status: number|null, error?: string, reason?: string }}
 *   reason: "jf_missing", "no_server" (no server id, or an anonymous `--url`
 *   destination, which the Evidence service rejects), "evidence_denied"
 *   (401/403) or "evidence_failed"
 */
export function createEvidence({ sha, predicatePath, keyPath, dest }) {
  dest = dest || resolveUploadTarget();
  if (dest.unmatched) return { ok: false, ...UNMATCHED };
  if (dest.mode === "url") {
    return {
      ok: false,
      reason: "no_server",
      status: null,
      error: "evidence needs a jf server, not an anonymous --url",
    };
  }
  const cmd = [
    "jf",
    "evd",
    "create",
    "--entity-type=gitCommit",
    "--entity-id=" + sha,
    "--predicate=" + predicatePath,
    "--predicate-type=" + AGENTIC_PROCESS_PREDICATE_TYPE,
    "--key=" + keyPath,
  ];
  withServer(cmd, dest.serverId || "");
  // A commit can bind sessions from several harnesses, so no tool= here.
  const res = sh(cmd);
  if (res.status === 0) return { ok: true, status: 0 };
  const error = failureText(res, "evidence create failed");
  let reason = "evidence_failed";
  if (isMissing(res)) reason = "jf_missing";
  else if (!dest.serverId) reason = "no_server";
  else if (DENIED.test(error)) reason = "evidence_denied";
  return { ok: false, reason, status: res.status, error };
}

/**
 * `jf evd gen-keys` into `dir` as `evidence.key` / `evidence.pub`. The
 * public key is never uploaded (that needs an admin token).
 * @returns {{ ok: boolean, error?: string, reason?: string }} reason: "jf_missing" when there is no jf binary
 */
export function generateKeys(dir) {
  const res = sh([
    "jf",
    "evd",
    "gen-keys",
    "--key-file-path=" + dir,
    "--key-file-name=" + EVIDENCE_KEY_NAME,
    "--upload-public-key=false",
  ]);
  if (res.status === 0) return { ok: true };
  return {
    ok: false,
    ...(isMissing(res) && { reason: "jf_missing" }),
    error: failureText(res, "gen-keys failed"),
  };
}
