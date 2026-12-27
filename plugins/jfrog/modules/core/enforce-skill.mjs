#!/usr/bin/env node
// Agent Guard launcher for the skill-governance hooks.
//   node enforce-skill.mjs --client <claude-code|cursor|vscode> [--prefer-offline]
//
// Starts `npx @jfrog/agent-guard@<GOVERNANCE_AGENT_GUARD_VERSION>
// --enforce-skill --client <name> --server <id> [--project <key>]`.
// The server and project are the AI Governance ones
// from setup.json: the server is "" when none is set, and --project is left
// out when no project is saved or no server is sent. The hook string is only
// `node` plus this file: VS Code (and Claude Code without Git Bash) runs
// hook strings with PowerShell on Windows, which cannot parse a POSIX env
// prefix or $(date). This process computes the deadline, bounds the npm
// fetch, then spawns npx. It does not read the verdict: Agent Guard's exit 0
// or 2 passes through with its stdout.
//
// On Windows it runs npm's npx-cli.js with node and no shell, so arguments
// arrive intact. Only when npm is not beside node.exe does it fall back to
// npx.cmd under cmd.exe, and then it refuses an argument cmd.exe cannot carry
// (%, ", CR/LF) rather than mangle it, except the optional server id, which it
// empties, and the project, which it leaves out.
//
// A client with an entry in CLIENT_EXTRA_ARGS adds arguments for Agent Guard
// from the hook payload. Claude Code's strategy finds the folders Claude was
// started with (`claude --add-dir <dir>`) on a skill event and builds one
// `["--add-dir", <abs>]` argument group per folder; the launcher appends the
// groups, see enforce-skill-claude.mjs. Such a client's
// payload is buffered, within MAX_PAYLOAD_BYTES and PAYLOAD_READ_TIMEOUT_MS,
// and written to Agent Guard unchanged, byte for byte. When either bound is
// hit the lookup is skipped and Agent Guard gets the bytes read so far and then
// the rest of stdin, so it applies its own limits and verdict. Clients with no
// entry have stdin piped straight through.
//
// A stdin read error is the one failure that blocks: exit 2 with no stdout and a
// stderr line naming the cause, for every client, see failClosedMessage. Every
// other outcome (bad argv, spawn failure, signal, any other exit code) fails
// open in the shape the client reads as "allow", see FAIL_OPEN. Agent
// Guard's own stderr always reaches the client; the launcher adds a line naming
// the cause except where the client would show it to the user, see FAIL_OPEN.
// Each fail-open and the stdin-error block is also logged to agent-hooks.log;
// an allow or Agent Guard's own block is not, since PreToolUse fires on every
// Read.
//
// The Agent Guard version is GOVERNANCE_AGENT_GUARD_VERSION, fixed in the
// plugin: JFROG_AGENT_GUARD_VERSION and JFROG_AGENT_GUARD_BIN are ignored.
// JFROG_AGENT_GUARD_REPO still redirects the registry.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { isMainEntry } from "./entry.mjs";
import { claudeCodeExtraArgs } from "./enforce-skill-claude.mjs";
import { resolveAiGovernanceConfig } from "./jfrog-ai-governance-config.mjs";
import { createLogger } from "./logger.mjs";
import { GOVERNANCE_AGENT_GUARD_SPEC } from "./agent-guard-version.mjs";
import { resolveAgentGuardNpmRegistry } from "./rewrite-mcp-json.mjs";

const log = createLogger("enforce-skill");

export const DEADLINE_SLACK_SEC = 25;
export const NPM_FETCH_RETRIES = "0";
export const NPM_FETCH_TIMEOUT_MS = "10000";
// The size Agent Guard allows a hook payload (maxHookPayloadBytes in
// commands/enforce_skill.go).
export const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
// The most time, in total from the start of the read, the launcher spends
// buffering the payload before leaving the read to Agent Guard. A client writes
// the event at once, so a payload not complete by then is stalled; the wait
// comes out of the DEADLINE_SLACK_SEC Agent Guard has, so it is kept well under
// it.
export const PAYLOAD_READ_TIMEOUT_MS = 5000;

/**
 * How each client reads a launcher that could not get a verdict, except a stdin
 * read error, which blocks (see failClosedMessage). Exit 2 is the
 * only deliberate block everywhere. Claude Code treats any other non-zero exit
 * as a non-blocking error and shows its stderr, so it keeps exit 1. VS Code's
 * PreToolUse denies on any other non-zero exit, and Cursor reads its answer
 * from stdout, so both get an empty JSON answer and exit 0.
 *
 * `notice` adds failOpenMessage to stderr. Claude Code shows a non-blocking
 * error's stderr to the user, and claude-plugin's hook printed nothing of its
 * own, so it gets none and its user-facing text is unchanged. VS Code and
 * Cursor keep stderr in their hook output log, where the line helps debugging.
 */
export const FAIL_OPEN = Object.freeze({
  "claude-code": Object.freeze({ code: 1, stdout: "", notice: false }),
  cursor: Object.freeze({ code: 0, stdout: "{}", notice: true }),
  vscode: Object.freeze({ code: 0, stdout: "{}", notice: true }),
});

/**
 * Without a known client, `{}` with exit 0 is an allow for every client, and
 * the notice names the miswiring.
 */
export const FAIL_OPEN_UNKNOWN_CLIENT = Object.freeze({
  code: 0,
  stdout: "{}",
  notice: true,
});

// Longest command line the cmd.exe fallback builds (cmd.exe allows 8191).
// npx.cmd forwards it with `"%NODE_EXE%" "%NPX_CLI_JS%" %*`, which swaps the
// 7-character `npx.cmd` for two quoted paths: about 590 characters of room covers
// two MAX_PATH (260) paths and their quotes.
const CMD_LINE_CAP = 7600;

export const CLIENTS = Object.freeze(Object.keys(FAIL_OPEN));

/**
 * Per client, the strategy that returns the extra argument groups for Agent
 * Guard from the parsed hook payload (each group is a flag followed by its
 * values, e.g. `["--add-dir", "/abs"]`), or null when the client adds none (its
 * stdin is then piped straight through). The strategy gets the payload and one
 * context object: `env`, `platform` and `onFailure` from the launcher, plus the
 * caller's `strategyOptions`, which the launcher does not read. Same keys as
 * CLIENTS.
 *
 * @type {Readonly<Record<string, ((payload: unknown, ctx?: object) => string[][]) | null>>}
 */
export const CLIENT_EXTRA_ARGS = Object.freeze({
  "claude-code": claudeCodeExtraArgs,
  cursor: null,
  vscode: null,
});

/**
 * The stderr line for a fail-open, worded as vscode-plugin's launcher words it.
 *
 * @param {string} cause
 * @returns {string}
 */
export function failOpenMessage(cause) {
  return `[jfrog-agent-guard] skill governance did not run (${cause}); this skill was not governed.\n`;
}

/**
 * The stderr line for a stdin read error, which blocks (exit 2, no stdout) for
 * every client. Claude Code shows exit-2 stderr to the model as the block
 * reason, VS Code and Cursor use it as the reason. The cause carries no payload.
 *
 * @param {string} cause
 * @returns {string}
 */
export function failClosedMessage(cause) {
  return `[jfrog-agent-guard] skill governance did not run (${cause}); this action was blocked.\n`;
}

/**
 * @param {string | undefined} client
 * @returns {{ code: number, stdout: string, notice: boolean }}
 */
export function failOpenFor(client) {
  return Object.hasOwn(FAIL_OPEN, client ?? "")
    ? FAIL_OPEN[/** @type {keyof typeof FAIL_OPEN} */ (client)]
    : FAIL_OPEN_UNKNOWN_CLIENT;
}

/**
 * @param {string[]} argv — process.argv.slice(2)
 * @returns {{ client: string, preferOffline: boolean }}
 * @throws {Error} on a missing or unknown --client, or an unknown argument
 */
export function parseEnforceArgs(argv) {
  let client;
  let preferOffline = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--prefer-offline") {
      preferOffline = true;
    } else if (arg === "--client") {
      client = argv[++i];
    } else {
      throw new Error(`unknown argument: ${JSON.stringify(arg)}`);
    }
  }
  if (!CLIENTS.includes(client ?? "")) {
    throw new Error(
      `--client must be one of ${CLIENTS.join(", ")}: ${JSON.stringify(client)}`,
    );
  }
  return { client, preferOffline };
}

/**
 * npm's npx entry point, installed next to node.exe by the Windows Node
 * installer. Running it with node needs no shell, unlike npx.cmd.
 *
 * @param {string} execPath
 * @param {(p: string) => boolean} [exists]
 * @returns {string | undefined}
 */
export function bundledNpxCli(execPath, exists = existsSync) {
  const cli = path.win32.join(
    path.win32.dirname(execPath),
    "node_modules",
    "npm",
    "bin",
    "npx-cli.js",
  );
  return exists(cli) ? cli : undefined;
}

/**
 * Quote one argument for the npx.cmd fallback under `cmd.exe /d /s /c`. That
 * command line has no escape for `%` (`%%` stays literal, `%VAR%` expands) and
 * none for `"` inside quotes, so an argument holding either is refused.
 * Backslashes right before the closing quote are doubled, because Node reads
 * `\"` as a literal quote (2n backslashes before a closing quote read as n),
 * so `C:\` is sent as `"C:\\"`.
 *
 * @param {string} arg
 * @returns {string}
 * @throws {Error} when the argument holds `%`, `"`, CR or LF
 */
export function quoteCmdArg(arg) {
  const value = String(arg ?? "");
  if (/[\r\n%"]/.test(value)) {
    throw new Error(
      `cmd.exe cannot carry this argument intact: ${JSON.stringify(value)}`,
    );
  }
  // Node reads `\"` as a literal quote, so backslashes right before the closing
  // quote are doubled (2n of them read back as n).
  return `"${value.replace(/\\+$/, "$&$&")}"`;
}

/**
 * The AI Governance server and project saved in setup.json by /jfrog-init.
 * When no server is set the launcher passes `--server ""`, which Agent Guard
 * reads as no server set, so it allows the skill and contacts nothing.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ serverId: string, project: string }} "" for each one not set
 */
export function aiGovernanceTarget(env = process.env) {
  const config = resolveAiGovernanceConfig({ env, log });
  if (config.status === "ok") {
    return { serverId: config.serverId, project: config.project };
  }
  return {
    serverId: config.status === "no_project" ? config.serverId : "",
    project: "",
  };
}

/**
 * Reads the stream until it ends, as long as it stays within `maxBytes` and
 * `timeoutMs`. When either bound is hit the stream is left paused, with nothing
 * lost: `head` holds every byte taken from it so far, so the caller can write
 * `head` and then pipe the rest. A chunk that crosses `maxBytes` is in `head`
 * whole. A string chunk, as a test stream may give, is taken as UTF-8.
 *
 * @param {NodeJS.ReadableStream} stream
 * @param {{ maxBytes?: number, timeoutMs?: number }} [limits]
 * @returns {Promise<{ complete: true, body: Buffer } | { complete: false, head: Buffer, bound: "size" | "time" }>}
 *   rejects when the stream errors
 */
export function readBounded(
  stream,
  { maxBytes = MAX_PAYLOAD_BYTES, timeoutMs = PAYLOAD_READ_TIMEOUT_MS } = {},
) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    const timer = setTimeout(
      () => stop({ complete: false, bound: "time" }),
      timeoutMs,
    );
    const detach = () => {
      clearTimeout(timer);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.pause();
    };
    /** @param {{ complete: boolean, bound?: "size" | "time" }} outcome */
    const stop = (outcome) => {
      detach();
      const bytes = Buffer.concat(chunks);
      resolve(
        outcome.complete
          ? { complete: true, body: bytes }
          : { complete: false, head: bytes, bound: outcome.bound },
      );
    };
    const onData = (/** @type {Buffer | string} */ chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      chunks.push(buf);
      size += buf.length;
      if (size > maxBytes) stop({ complete: false, bound: "size" });
    };
    const onEnd = () => stop({ complete: true });
    const onError = (/** @type {Error} */ err) => {
      detach();
      reject(err);
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}

/** @param {Buffer} body @returns {unknown} the parsed JSON, or undefined */
function parseJson(body) {
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Spawn plan for `npx --enforce-skill`. POSIX runs npx with no shell. Windows
 * runs npx-cli.js with node, falling back to npx.cmd under cmd.exe (not
 * ComSpec, which may be PowerShell) only when npm is not beside node.exe.
 * `--server` and the id always follow `--client`, the id empty when none is
 * set. `--project` and the project follow them, and are left out when there is
 * no project or the server id is sent empty. The cmd.exe fallback sends an
 * empty id when cmd.exe cannot carry the real one, so the flag is never absent
 * and the id is never worth failing open over. It leaves out a project it
 * cannot carry. The client's extra argument groups (`extraArgs`, e.g.
 * `--add-dir <abs>`) come last. A group whose values (all but its first
 * element) are empty or start with `-` is not sent, so a group never injects a
 * flag. The cmd.exe fallback drops a group it cannot carry, and stops adding
 * groups once the command line would pass CMD_LINE_CAP.
 *
 * @param {{
 *   client: string,
 *   preferOffline?: boolean,
 *   serverId?: string,
 *   project?: string,
 *   extraArgs?: string[][],
 *   env?: NodeJS.ProcessEnv,
 *   nowSec?: number,
 *   platform?: NodeJS.Platform,
 *   execPath?: string,
 *   exists?: (p: string) => boolean,
 * }} opts
 * @returns {{ command: string, args: string[], shell: "cmd.exe" | false, env: NodeJS.ProcessEnv }}
 * @throws {Error} when the cmd.exe fallback cannot carry an argument
 */
export function resolveEnforceSpawn(opts) {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const execPath = opts.execPath ?? process.execPath;
  const childEnv = {
    ...env,
    npm_config_fetch_retries: NPM_FETCH_RETRIES,
    npm_config_fetch_timeout: NPM_FETCH_TIMEOUT_MS,
  };
  // Without --project, Agent Guard takes the project from setup.json. It still
  // reads these env vars when set, so drop them (AX-2405 removes that fallback
  // in Agent Guard).
  delete childEnv.JF_PROJECT;
  delete childEnv.JFROG_PROJECT;
  // An inherited absolute deadline would pin this run to an earlier instant.
  if (Number.isFinite(opts.nowSec)) {
    childEnv.JF_AGENT_GUARD_ENFORCE_DEADLINE = String(
      Math.trunc(opts.nowSec) + DEADLINE_SLACK_SEC,
    );
  } else {
    delete childEnv.JF_AGENT_GUARD_ENFORCE_DEADLINE;
  }

  const args = ["--yes"];
  if (opts.preferOffline === true) args.push("--prefer-offline");
  args.push(
    "--registry",
    resolveAgentGuardNpmRegistry(env),
    GOVERNANCE_AGENT_GUARD_SPEC,
    "--enforce-skill",
    "--client",
    opts.client,
  );

  // An id starting with `--` is sent empty, and a project starting with `--`
  // or without its server is not sent.
  const serverId =
    opts.serverId && !opts.serverId.startsWith("--") ? opts.serverId : "";
  const server = ["--server", serverId];
  const project =
    serverId && opts.project && !opts.project.startsWith("--")
      ? ["--project", opts.project]
      : [];
  const groups = (opts.extraArgs ?? []).filter(
    (g) =>
      Array.isArray(g) &&
      g.length > 0 &&
      typeof g[0] === "string" &&
      g
        .slice(1)
        .every((v) => typeof v === "string" && v !== "" && !v.startsWith("-")),
  );
  const extra = groups.flat();
  if (platform !== "win32") {
    return {
      command: "npx",
      args: [...args, ...server, ...project, ...extra],
      shell: false,
      env: childEnv,
    };
  }
  const cli = bundledNpxCli(execPath, opts.exists);
  if (cli) {
    return {
      command: execPath,
      args: [cli, ...args, ...server, ...project, ...extra],
      shell: false,
      env: childEnv,
    };
  }
  const quoted = args.map(quoteCmdArg);
  let carriesServer = true;
  try {
    quoted.push(...server.map(quoteCmdArg));
  } catch {
    // cmd.exe cannot carry this id; send no server rather than fail open.
    carriesServer = false;
    quoted.push(...["--server", ""].map(quoteCmdArg));
  }
  if (carriesServer) {
    try {
      quoted.push(...project.map(quoteCmdArg));
    } catch {
      // cmd.exe cannot carry this project; Agent Guard reads it from setup.json.
    }
  }
  // The command line is "npx.cmd" and the arguments joined with spaces.
  let length = "npx.cmd".length + quoted.reduce((n, a) => n + 1 + a.length, 0);
  for (const group of groups) {
    let q;
    try {
      q = group.map(quoteCmdArg);
    } catch {
      // cmd.exe cannot carry this group; drop it whole.
      continue;
    }
    const added = q.reduce((n, a) => n + 1 + a.length, 0);
    // cmd.exe fails past 8191 characters, which would fail open: send fewer.
    if (length + added > CMD_LINE_CAP) break;
    quoted.push(...q);
    length += added;
  }
  return {
    command: "npx.cmd",
    args: quoted,
    shell: "cmd.exe",
    env: childEnv,
  };
}

/**
 * Runs Agent Guard with the hook payload on its stdin and resolves the
 * launcher's exit code: the child's 0 or 2 with its stdout, otherwise the
 * client's fail-open answer.
 *
 * @param {{
 *   argv?: string[],
 *   env?: NodeJS.ProcessEnv,
 *   nowSec?: number,
 *   platform?: NodeJS.Platform,
 *   execPath?: string,
 *   exists?: (p: string) => boolean,
 *   strategyOptions?: object,
 *   maxPayloadBytes?: number,
 *   payloadTimeoutMs?: number,
 *   spawnFn?: typeof spawn,
 *   stdin?: NodeJS.ReadableStream,
 *   stdout?: NodeJS.WritableStream,
 *   stderr?: NodeJS.WritableStream,
 * }} [opts]
 * @returns {Promise<number>}
 */
export function runEnforceSkill(opts = {}) {
  // First, so the deadline counts from the hook's start.
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const argv = opts.argv ?? process.argv.slice(2);
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const spawnFn = opts.spawnFn ?? spawn;
  const env = opts.env ?? process.env;
  const clientAt = argv.indexOf("--client");
  const client = clientAt === -1 ? undefined : argv[clientAt + 1];
  const failOpenAnswer = failOpenFor(client);

  return new Promise((resolve) => {
    let settled = false;
    /** @param {number} code @param {string | Buffer} output */
    const finish = (code, output) => {
      if (settled) return;
      settled = true;
      if (output.length === 0) resolve(code);
      else stdout.write(output, () => resolve(code));
    };
    /** @param {string} cause */
    const failOpen = (cause) => {
      if (settled) return;
      log.warn("skill governance failed open", { client, cause });
      if (failOpenAnswer.notice) stderr.write(failOpenMessage(cause));
      finish(failOpenAnswer.code, failOpenAnswer.stdout);
    };
    /** @param {string} cause */
    const failClosed = (cause) => {
      if (settled) return;
      log.warn("skill governance failed closed", { client, cause });
      stderr.write(failClosedMessage(cause));
      finish(2, "");
    };

    /** @type {{ client: string, preferOffline: boolean }} */
    let parsed;
    try {
      parsed = parseEnforceArgs(argv);
    } catch (err) {
      failOpen(err instanceof Error ? err.message : String(err));
      return;
    }
    const strategy = CLIENT_EXTRA_ARGS[parsed.client];

    // The one stdin error path, from before the first read: readBounded drops
    // its own listener once it hits a bound, and pipe() does not forward a
    // source error, so without this an error in that gap would be uncaught.
    // It records the error (launch checks it before spawning) and blocks, for
    // every client; once Agent Guard runs, it ends that stdin too, and its later
    // exit does not answer again. Logged with no payload.
    /** @type {unknown} */
    let stdinError;
    /** @type {ReturnType<typeof spawn> | undefined} */
    let running;
    stdin.on("error", (err) => {
      stdinError ??= err ?? new Error("stdin error");
      running?.stdin?.destroy();
      failClosed(
        `could not read the hook payload: ${/** @type {any} */ (stdinError)?.message ?? stdinError}`,
      );
    });

    /**
     * @param {{ body?: Buffer, head?: Buffer }} input `body`: the whole payload,
     *   already read, with the client's extra arguments to find; `head`: the
     *   bytes read so far, for the rest of stdin to follow with no lookup;
     *   neither: stdin piped straight through
     */
    const launch = ({ body, head }) => {
      if (stdinError !== undefined) return;
      /** @type {ReturnType<typeof resolveEnforceSpawn>} */
      let plan;
      try {
        plan = resolveEnforceSpawn({
          ...parsed,
          ...aiGovernanceTarget(env),
          extraArgs:
            body === undefined || strategy == null
              ? []
              : strategy(parseJson(body), {
                  ...opts.strategyOptions,
                  env,
                  platform: opts.platform,
                  // No folder paths: only that the lookup failed.
                  onFailure: (err) =>
                    log.warn("extra-args lookup failed", {
                      client,
                      cause: err instanceof Error ? err.name : "error",
                    }),
                }),
          env,
          nowSec,
          platform: opts.platform,
          execPath: opts.execPath,
          exists: opts.exists,
        });
      } catch (err) {
        failOpen(err instanceof Error ? err.message : String(err));
        return;
      }

      /** @type {ReturnType<typeof spawn>} */
      let child;
      try {
        child = spawnFn(plan.command, plan.args, {
          env: plan.env,
          shell: plan.shell,
          windowsHide: true,
          stdio: ["pipe", "pipe", "inherit"],
        });
      } catch (err) {
        failOpen(`could not start ${plan.command}: ${err?.message ?? err}`);
        return;
      }
      running = child;

      child.on("error", (err) =>
        failOpen(`could not start ${plan.command}: ${err?.message ?? err}`),
      );
      if (!child.stdin || !child.stdout) {
        child.kill?.();
        failOpen(`${plan.command} has no stdio pipes`);
        return;
      }
      /** @type {Buffer[]} */
      const chunks = [];
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      // A fast exit (including a policy exit 2) can EPIPE the stdin pipe. That must
      // not replace the child's status.
      child.stdin.on("error", () => {});
      if (body !== undefined) child.stdin.end(body);
      else {
        if (head !== undefined) child.stdin.write(head);
        stdin.pipe(child.stdin);
      }
      child.on("close", (code, signal) => {
        if (!signal && (code === 0 || code === 2)) {
          finish(code, Buffer.concat(chunks));
        } else {
          failOpen(
            signal
              ? `npx was killed by ${signal}`
              : `npx exited with code ${code}`,
          );
        }
      });
    };

    // Only a client with an extra-args strategy needs the payload read first.
    if (strategy == null) {
      launch({});
      return;
    }
    readBounded(stdin, {
      maxBytes: opts.maxPayloadBytes,
      timeoutMs: opts.payloadTimeoutMs,
    }).then(
      (read) => {
        if (!read.complete) {
          // Only which bound was hit: no payload bytes, no paths.
          log.warn("hook payload read bound hit; extra-args lookup skipped", {
            client,
            bound: read.bound,
          });
        }
        launch(read.complete ? { body: read.body } : { head: read.head });
      },
      (err) =>
        failClosed(`could not read the hook payload: ${err?.message ?? err}`),
    );
  });
}

if (isMainEntry(import.meta.url)) {
  runEnforceSkill().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(
        failOpenMessage(`launcher error: ${err?.message ?? err}`),
      );
      process.stdout.write(FAIL_OPEN_UNKNOWN_CLIENT.stdout, () =>
        process.exit(FAIL_OPEN_UNKNOWN_CLIENT.code),
      );
    },
  );
}
