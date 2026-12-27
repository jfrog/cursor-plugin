// Read-only Claude Code check at session start. When the admin's managed
// settings restrict MCP servers, it tells the user to run /jfrog-migrate-mcps
// if some MCP does not run Agent Guard MCP_AGENT_GUARD_VERSION. It checks only
// the files that command changes, and never writes:
//   .mcp.json             project MCPs, in the project folder and each folder
//                         above it, minus disabledMcpjsonServers (migrate
//                         doesn't change those above the project folder and
//                         outside the home folder, so the message lists them)
//   ~/.claude.json        user MCPs (top-level mcpServers) and this project's
//                         local MCPs (projects[<key>].mcpServers, the default
//                         of `claude mcp add`; see claudeProjectKeys), minus
//                         the ones turned off in /mcp (disabledMcpServers)
//   plugin .mcp.json      files the caller passes

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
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

/** p's real path, or p when it can't be resolved. */
function realPathOf(p, realpathFn) {
  try {
    return realpathFn(p);
  } catch {
    return p;
  }
}

/**
 * The projects keys Claude Code may use for cwd in ~/.claude.json, the current
 * one first: the git repository's main folder (also from a subfolder or a
 * linked worktree), then the repository's own folder (Claude Code 2.0 for a
 * worktree), then cwd, each with / separators (2.1 and later) and the
 * system's (2.0), for cwd's real path and the path as given (Windows). Same
 * rule and test cases as Agent Guard's claudeProjectKeys.
 * @param {string} cwd
 * @param {{ statFn: typeof statSync, realpathFn: typeof realpathSync, readFn: typeof readFileSync }} fs
 */
export function claudeProjectKeys(cwd, { statFn, realpathFn, readFn }) {
  const real = (p) => realPathOf(p, realpathFn);
  const toSlash = (p) => (path.sep === "\\" ? p.replaceAll("\\", "/") : p);
  const keys = [];
  for (const dir of [real(cwd), path.resolve(cwd)]) {
    const [main, repo] = gitFolders(dir, { statFn, real, readFn });
    for (const key of [main, repo, dir]) {
      for (const form of [toSlash(key), key]) {
        if (form && !keys.includes(form)) keys.push(form);
      }
    }
  }
  return keys;
}

/** The projects key Claude Code writes today for cwd. */
export function claudeLocalProject(cwd, fs) {
  return claudeProjectKeys(cwd, fs)[0];
}

/**
 * The first of keys that projects has: exactly, or without case on Windows
 * and macOS, where the file system ignores case. Else keys[0], the key Claude
 * Code writes today.
 * @param {string[]} keys
 * @param {string[]} projects
 * @param {NodeJS.Platform} platform
 */
export function matchProjectKey(keys, projects, platform) {
  const sorted = [...projects].sort();
  const ignoreCase = platform === "win32" || platform === "darwin";
  for (const key of keys) {
    if (sorted.includes(key)) return key;
    const lower = key.toLowerCase();
    const found = ignoreCase && sorted.find((p) => p.toLowerCase() === lower);
    if (found) return found;
  }
  return keys[0];
}

/** The main folder and the own folder of the git repository dir is in, or "". */
function gitFolders(dir, { statFn, real, readFn }) {
  for (let d = dir; ; d = path.dirname(d)) {
    const dotGit = path.join(d, ".git");
    let isDir;
    try {
      isDir = statFn(dotGit).isDirectory();
    } catch {
      if (path.dirname(d) === d) return ["", ""];
      continue;
    }
    return [isDir ? d : gitMainFolder(d, dotGit, { real, readFn }), d];
  }
}

/** A linked worktree's main repository folder, else folder. */
function gitMainFolder(folder, dotGit, { real, readFn }) {
  try {
    const line = String(readFn(dotGit, "utf8")).trim();
    if (!line.startsWith("gitdir:")) return folder;
    const gitDir = path.resolve(folder, line.slice("gitdir:".length).trim());
    const common = String(
      readFn(path.join(gitDir, "commondir"), "utf8"),
    ).trim();
    const commonDir = real(path.resolve(gitDir, common));
    return path.basename(commonDir) === ".git"
      ? path.dirname(commonDir)
      : folder;
  } catch {
    return folder;
  }
}

/**
 * The project MCPs Claude Code loads: .mcp.json in cwd and in each folder
 * above its real path. The nearest file wins when two use the same name.
 * `files` maps each name to its file.
 * @param {string} cwd
 * @param {(file: string) => Record<string, unknown>} read
 */
function projectMcpServers(cwd, read) {
  // No prototype, so any MCP name (such as __proto__) is kept.
  const servers = Object.create(null);
  const files = Object.create(null);
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const file = path.join(dir, ".mcp.json");
    for (const [name, server] of Object.entries(
      asObject(read(file).mcpServers),
    )) {
      if (!Object.hasOwn(servers, name)) {
        servers[name] = server;
        files[name] = file;
      }
    }
    if (path.dirname(dir) === dir) return { servers, files };
  }
}

/** True when file is inside dir. */
function isWithin(file, dir) {
  const relative = path.relative(dir, file);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative)
  );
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
 *   statSyncFn?: typeof statSync,
 *   realpathSyncFn?: typeof realpathSync,
 * }} opts
 * @returns {string[]} the names of the blocked MCPs, sorted: not the pinned
 *   Agent Guard and not allowed by an admin rule (or, when not `locked`, by
 *   a user or project rule)
 */
export function findBlockedMcps(opts) {
  return blockedMcps(opts).names;
}

/**
 * findBlockedMcps, plus `byHand`: the sorted .mcp.json files above the project
 * folder (cwd's real path, as migrate's workspace) and outside the home folder
 * that hold a blocked MCP, which migrate does not change, and `migratable`:
 * whether migrate changes any blocked MCP.
 * @param {Parameters<typeof findBlockedMcps>[0] & { platform?: NodeJS.Platform }} opts
 */
function blockedMcps(opts) {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const version = opts.version ?? MCP_AGENT_GUARD_VERSION;
  const read = (file) =>
    readJsonFile(file, opts.readFileSyncFn ?? readFileSync);

  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  const claudeJson = read(path.join(configDir || home, ".claude.json"));
  const realpathFn = opts.realpathSyncFn ?? realpathSync;
  const fs = {
    statFn: opts.statSyncFn ?? statSync,
    realpathFn,
    readFn: opts.readFileSyncFn ?? readFileSync,
  };
  const projectKey = matchProjectKey(
    claudeProjectKeys(opts.cwd, fs),
    Object.keys(asObject(claudeJson.projects)),
    opts.platform ?? process.platform,
  );
  const thisProject = asObject(claudeJson.projects?.[projectKey]);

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
  const project = projectMcpServers(realPathOf(opts.cwd, realpathFn), read);
  const turnedOff = new Set(asList(thisProject.disabledMcpServers));
  const enabled = (n) => !turnedOff.has(n);

  const pluginBlocked = (opts.pluginMcpJsonPaths ?? []).flatMap((file) =>
    blockedNames(pluginServers(read(file)), version, allowed),
  );
  const projectBlocked = blockedNames(project.servers, version, allowed).filter(
    (n) => !disabled.has(n) && enabled(n),
  );
  const realCwd = realPathOf(opts.cwd, realpathFn);
  const realHome = realPathOf(home, realpathFn);
  const isByHand = (f) => !isWithin(f, realCwd) && !isWithin(f, realHome);
  const byHand = [
    ...new Set(projectBlocked.map((n) => project.files[n]).filter(isByHand)),
  ].sort();
  const migratable = new Set([
    ...projectBlocked.filter((n) => !isByHand(project.files[n])),
    ...blockedNames(claudeJson.mcpServers, version, allowed).filter(enabled),
    ...blockedNames(thisProject.mcpServers, version, allowed).filter(enabled),
    ...pluginBlocked,
  ]);
  const names = [...new Set([...migratable, ...projectBlocked])].sort();
  return { names, byHand, migratable: migratable.size > 0 };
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

/** The line added for .mcp.json files outside the home folder, which migrate does not change. */
export const byHandMessage = (files) =>
  ` ${MIGRATE_COMMAND} doesn't change files outside your home folder; change these by hand: ${files.join(", ")}.`;

/** The message when every blocked MCP is in such a file, so migrate has nothing to change. */
export const byHandOnlyMessage = (files) =>
  `JFrog: some MCP servers may be blocked by your admin's policy. They're in .mcp.json files outside your home folder, which ${MIGRATE_COMMAND} doesn't change; change these by hand: ${files.join(", ")}.`;

/**
 * SessionStart hook stdout: a systemMessage when the admin restricts MCP
 * servers and some MCP is blocked, otherwise "".
 * @param {Parameters<typeof findBlockedMcps>[0] & Parameters<typeof readAdminMcpPolicy>[0]} opts
 */
export function sessionStartOutput(opts) {
  const policy = readAdminMcpPolicy(opts);
  if (!policy.restricts) return "";
  const { names, byHand, migratable } = blockedMcps({
    ...opts,
    allowedMcpServers: policy.allowed,
    locked: policy.locked,
  });
  if (names.length === 0) return "";
  const message = !migratable
    ? byHandOnlyMessage(byHand)
    : BLOCKED_MCPS_MESSAGE + (byHand.length > 0 ? byHandMessage(byHand) : "");
  return JSON.stringify({ systemMessage: message });
}
