// Read-only Claude Code check at session start. When the admin's managed
// settings restrict MCP servers, it tells the user to run /jfrog-migrate-mcps
// if some MCP does not run Agent Guard MCP_AGENT_GUARD_VERSION. It checks only
// the files that command changes, and never writes:
//   <project>/.mcp.json   project MCPs, minus disabledMcpjsonServers
//   ~/.claude.json        user MCPs, top-level mcpServers
//   plugin .mcp.json      files the caller passes

import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";

import {
  AGENT_GUARD_PACKAGE,
  MCP_AGENT_GUARD_VERSION,
} from "./agent-guard-version.mjs";

export const MIGRATE_COMMAND = "/jfrog-migrate-mcps";

/** @param {unknown} value */
function asObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};
}

/** @param {unknown} value */
function asList(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * A JSON object file, or {} when it is missing or not an object.
 * @param {string} file
 * @param {typeof readFileSync} readFn
 */
function readJsonFile(file, readFn) {
  try {
    return asObject(JSON.parse(String(readFn(file, "utf8"))));
  } catch {
    return {};
  }
}

/**
 * The package `npx <args>` runs when it comes after only the options Agent
 * Guard entries use (--yes, --registry <url>). Any other option may take a
 * value, so the package is not known: undefined.
 * @param {unknown[]} args
 * @returns {string | undefined}
 */
function npxPackage(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== "string") return undefined;
    if (arg === "--yes" || arg === "-y" || arg.startsWith("--registry=")) {
      continue;
    }
    if (arg === "--registry") {
      i++;
      continue;
    }
    return arg.startsWith("-") ? undefined : arg;
  }
  return undefined;
}

/**
 * True for an MCP that does not run the pinned Agent Guard, local or remote:
 * migrate turns an approved remote MCP into Agent Guard too.
 * @param {unknown} server
 * @param {string} [version]
 */
export function isBlockedMcp(server, version = MCP_AGENT_GUARD_VERSION) {
  if (!server || typeof server !== "object") return false;
  const pkg =
    server.command === "npx" ? npxPackage(asList(server.args)) : undefined;
  return pkg !== `${AGENT_GUARD_PACKAGE}@${version}`;
}

/** True when `text` matches `pattern`, where `*` matches any characters. */
function wildcardMatch(pattern, text) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replaceAll("*", ".*")}$`).test(text);
}

const DEFAULT_PORTS = { "http:": "80", "https:": "443" };

/**
 * A URL's scheme, host, port and path, with the scheme and host lower-cased
 * and no trailing dot on the host, as Claude Code compares them.
 */
function parseUrl(url) {
  const match = /^([^/]*:)\/\/([^/]*)(.*)$/s.exec(url);
  if (!match) return undefined;
  const [, host, port] = /^(.*?)(?::([^:\]]*))?$/.exec(match[2].toLowerCase());
  return {
    scheme: match[1].toLowerCase(),
    host: host.replace(/\.$/, ""),
    port,
    path: match[3],
  };
}

/**
 * True when `url` matches an admin serverUrl `pattern`: `*` matches any
 * characters, no path matches any path, and no port matches the default port
 * (any port when the host has a `*`).
 */
function urlMatch(pattern, url) {
  const rule = parseUrl(pattern);
  const target = parseUrl(url);
  if (!rule || !target) return false;
  const defaultPort = DEFAULT_PORTS[target.scheme];
  const targetPort = target.port || defaultPort;
  const portMatches =
    rule.port === undefined
      ? targetPort === defaultPort || rule.host.includes("*")
      : wildcardMatch(rule.port, targetPort ?? "");
  return (
    wildcardMatch(rule.scheme, target.scheme) &&
    wildcardMatch(rule.host, target.host) &&
    portMatches &&
    wildcardMatch(rule.path || "/*", target.path || "/")
  );
}

/**
 * True when an admin allowedMcpServers rule allows the MCP, like Claude Code:
 * a remote MCP by serverUrl, a local one by the exact serverCommand. A
 * serverName rule counts only when the list has no rule of that kind.
 * @param {string} name
 * @param {Record<string, unknown>} server
 * @param {unknown[]} allowedMcpServers
 */
function allowedByAdmin(name, server, allowedMcpServers) {
  const rules = allowedMcpServers.map(asObject);
  const isRemote = typeof server.url === "string";
  const ruleKey = isRemote ? "serverUrl" : "serverCommand";
  const command = [server.command, ...asList(server.args)];
  const matchesServer = (rule) => {
    if (isRemote) {
      return (
        typeof rule.serverUrl === "string" &&
        urlMatch(rule.serverUrl, server.url)
      );
    }
    const allowed = asList(rule.serverCommand);
    return (
      allowed.length === command.length &&
      allowed.every((arg, i) => arg === command[i])
    );
  };
  if (rules.some((rule) => ruleKey in rule)) return rules.some(matchesServer);
  return rules.some((rule) => rule.serverName === name);
}

/**
 * @param {unknown} servers
 * @param {string} version
 * @param {unknown[]} allowedMcpServers
 * @returns {string[]}
 */
function blockedNames(servers, version, allowedMcpServers) {
  return Object.entries(asObject(servers))
    .filter(
      ([name, server]) =>
        isBlockedMcp(server, version) &&
        !allowedByAdmin(name, asObject(server), allowedMcpServers),
    )
    .map(([name]) => name);
}

/**
 * A plugin .mcp.json's servers, read like Agent Guard migrate: under
 * mcpServers, or the whole file when every top-level value is a server (an
 * object with a command or a url).
 * @param {Record<string, unknown>} root
 */
function pluginServers(root) {
  if (root.mcpServers !== undefined) return root.mcpServers;
  const hasText = (value) => typeof value === "string" && value.trim() !== "";
  const isServer = (value) =>
    hasText(asObject(value).command) || hasText(asObject(value).url);
  const values = Object.values(root);
  return values.length > 0 && values.every(isServer) ? root : {};
}

/**
 * @param {{
 *   cwd: string,
 *   pluginMcpJsonPaths?: string[],
 *   env?: NodeJS.ProcessEnv,
 *   home?: string,
 *   version?: string,
 *   allowedMcpServers?: unknown[],
 *   locked?: boolean,
 *   readFileSyncFn?: typeof readFileSync,
 * }} opts
 * @returns {string[]} the names of the blocked MCPs, sorted: not the pinned
 *   Agent Guard and not allowed by an admin rule (or, when not `locked`, by
 *   a user or project rule)
 */
export function findBlockedMcps(opts) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const version = opts.version ?? MCP_AGENT_GUARD_VERSION;
  const read = (file) =>
    readJsonFile(file, opts.readFileSyncFn ?? readFileSync);

  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  const claudeJson = read(path.join(configDir || home, ".claude.json"));
  const thisProject = asObject(claudeJson.projects?.[opts.cwd]);

  const settingsFiles = [
    path.join(configDir || path.join(home, ".claude"), "settings.json"),
    path.join(opts.cwd, ".claude", "settings.json"),
    path.join(opts.cwd, ".claude", "settings.local.json"),
  ];
  const disabled = new Set([
    ...settingsFiles.flatMap((file) =>
      asList(read(file).disabledMcpjsonServers),
    ),
    ...asList(thisProject.disabledMcpjsonServers),
  ]);
  const allowed = [
    ...(opts.allowedMcpServers ?? []),
    ...(opts.locked
      ? []
      : settingsFiles.flatMap((file) => asList(read(file).allowedMcpServers))),
  ];
  const projectServers = read(path.join(opts.cwd, ".mcp.json")).mcpServers;

  const pluginBlocked = (opts.pluginMcpJsonPaths ?? []).flatMap((file) =>
    blockedNames(pluginServers(read(file)), version, allowed),
  );
  const blocked = new Set([
    ...blockedNames(projectServers, version, allowed).filter(
      (n) => !disabled.has(n),
    ),
    ...blockedNames(claudeJson.mcpServers, version, allowed),
    ...pluginBlocked,
  ]);
  return [...blocked].sort();
}

/** Where Claude Code reads file-based managed settings on each platform. */
function managedSettingsDir(platform) {
  if (platform === "darwin") return "/Library/Application Support/ClaudeCode";
  if (platform === "win32") return "C:\\Program Files\\ClaudeCode";
  return "/etc/claude-code";
}

/**
 * The admin's MCP policy, read like Claude Code from the admin console
 * settings and the managed files (managed-settings.json and its drop-ins,
 * one source with their lists combined; MDM profiles and the Windows registry
 * are not read). `locked` when allowManagedMcpServersOnly is set, `allowed`
 * the allowedMcpServers list in force, `restricts` when there is one: the
 * lock alone blocks nothing.
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   home?: string,
 *   platform?: NodeJS.Platform,
 *   readFileSyncFn?: typeof readFileSync,
 *   readdirSyncFn?: typeof readdirSync,
 * }} opts
 */
export function readAdminMcpPolicy(opts) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const readFn = opts.readFileSyncFn ?? readFileSync;
  const listFn = opts.readdirSyncFn ?? readdirSync;
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, ".claude");
  const managedDir = managedSettingsDir(opts.platform ?? process.platform);
  const dropInDir = path.join(managedDir, "managed-settings.d");
  let dropIns = [];
  try {
    dropIns = listFn(dropInDir)
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort()
      .map((name) => path.join(dropInDir, name));
  } catch {
    // No drop-in folder.
  }
  const remote = readJsonFile(
    path.join(configDir, "remote-settings.json"),
    readFn,
  );
  const managedFiles = [
    path.join(managedDir, "managed-settings.json"),
    ...dropIns,
  ].map((file) => readJsonFile(file, readFn));
  const all = [remote, ...managedFiles];
  const hasList = (settings) => Array.isArray(settings.allowedMcpServers);
  const remoteList = hasList(remote) ? remote.allowedMcpServers : undefined;
  const managedFilesList = managedFiles.some(hasList)
    ? managedFiles.filter(hasList).flatMap((s) => s.allowedMcpServers)
    : undefined;
  const locked = all.some((s) => s.allowManagedMcpServersOnly === true);
  const mergeSources = all.some((s) => s.managedSourcesBehavior === "merge");
  // These keys say how sources combine; they are not policy.
  const controlKeys = ["managedSourcesBehavior", "wslInheritsWindowsSettings"];
  const remoteHasPolicy = Object.keys(remote).some(
    (key) => !controlKeys.includes(key),
  );
  // Locked or "merge": the highest source that sets a list wins. Otherwise
  // the highest source that sets any policy key wins, list or not.
  const remoteWins =
    locked || mergeSources ? remoteList !== undefined : remoteHasPolicy;
  const allowed = remoteWins ? remoteList : managedFilesList;
  return {
    restricts: allowed !== undefined,
    locked,
    allowed: allowed ?? [],
  };
}

export const BLOCKED_MCPS_MESSAGE = `JFrog: some MCP servers may be blocked by your admin's policy. Run ${MIGRATE_COMMAND} to secure them with JFrog Agent Guard.`;

/**
 * SessionStart hook stdout: a systemMessage when the admin restricts MCP
 * servers and some MCP is blocked, otherwise "".
 * @param {Parameters<typeof findBlockedMcps>[0] & Parameters<typeof readAdminMcpPolicy>[0]} opts
 */
export function sessionStartOutput(opts) {
  const policy = readAdminMcpPolicy(opts);
  if (!policy.restricts) return "";
  if (
    findBlockedMcps({
      ...opts,
      allowedMcpServers: policy.allowed,
      locked: policy.locked,
    }).length === 0
  ) {
    return "";
  }
  return JSON.stringify({ systemMessage: BLOCKED_MCPS_MESSAGE });
}
