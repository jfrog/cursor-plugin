// Yarn flavor detection for eager setup.
//
// `jf setup yarn` is only safe for Yarn 1 (Classic): it runs
// `yarn config set registry …`, which Classic stores in the user-wide
// `~/.yarnrc`. Berry (Yarn 2+) ignores `~/.yarnrc`. It does have a user-wide
// file, `~/.yarnrc.yml` (then each project `.yarnrc.yml`, then `YARN_*`
// variables), but with names Classic's `yarn config set registry` never writes
// (`npmRegistryServer`, `npmAuthToken`), and `jf setup yarn` only runs the
// Classic keys. Writing Berry config is an upstream gap in `jf setup yarn`
// (jfrog-cli-artifactory), so the worker runs `jf setup yarn` for Classic only;
// Berry and unknown skip with a logged reason and the agent routes per command.
//
// Detection order (first decisive signal wins):
//   1. `package.json` `packageManager` field
//   2. `.yarnrc.yml` (Berry), a `.yarnrc` `yarn-path` or `.yarn/releases/`
//      file named `yarn-<major>.…` (that major: `yarn policies set-version
//      1.22.22` pins Classic the same way Berry pins itself), then a
//      `yarn.lock` that opens with Berry's `__metadata:` entry (Berry only)
//   3. `yarn --version` with a short timeout, COREPACK_ENABLE_NETWORK=0 (a
//      corepack shim must not download yarn just to answer the probe) and
//      YARN_IGNORE_PATH=1 (never run a repository's `yarn-path` script)

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";

import {
  parseNpmrcRegistries,
  parseYarnrcRegistries,
  registryHost,
} from "./setup-conflict.mjs";

/** Ceiling for the `yarn --version` probe (ms). */
export const YARN_VERSION_PROBE_TIMEOUT_MS = 3000;
/** All probes of one session together (the session-start hook budget is < 7 s). */
export const YARN_VERSION_PROBE_TOTAL_BUDGET_MS = 4500;

/**
 * @typedef {{ flavor: "classic" | "berry" | "unknown", via: string }} YarnFlavor
 */

/**
 * @param {string} major
 * @returns {"classic" | "berry" | "unknown"}
 */
function flavorFromMajor(major) {
  const n = Number.parseInt(major, 10);
  if (!Number.isFinite(n)) return "unknown";
  return n === 1 ? "classic" : n >= 2 ? "berry" : "unknown";
}

/**
 * Flavor named by a `packageManager` value (`yarn@1.22.19`, `pnpm@9.0.0`).
 * Corepack's format is an exact `major.minor.patch` with an optional
 * `-prerelease` / `+hash` suffix. A non-yarn tool, a range, or any malformed
 * version (`yarn@invalid1`, `yarn@^1.22`) is `unknown`.
 * @param {unknown} value
 * @returns {"classic" | "berry" | "unknown"}
 */
export function flavorFromPackageManagerField(value) {
  const m = String(value ?? "")
    .trim()
    .match(
      /^yarn@(\d+)\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/i,
    );
  return m ? flavorFromMajor(m[1]) : "unknown";
}

/**
 * Flavor from the first line of `yarn --version` output (`1.22.22`, `4.5.0`).
 * @param {string} out
 * @returns {"classic" | "berry" | "unknown"}
 */
export function flavorFromVersionOutput(out) {
  const m = String(out ?? "")
    .trim()
    .match(/^v?(\d+)\.\d+/);
  return m ? flavorFromMajor(m[1]) : "unknown";
}

/**
 * @param {string} dir
 * @returns {"classic" | "berry" | "unknown"}
 */
function packageJsonFlavor(dir) {
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(dir, "package.json"), "utf8"),
    );
    if (pkg && typeof pkg.packageManager === "string") {
      return flavorFromPackageManagerField(pkg.packageManager);
    }
  } catch {
    // missing or malformed package.json — no signal
  }
  return "unknown";
}

/**
 * Flavor named by a pinned yarn release file (`yarn-1.22.22.cjs`,
 * `yarn-4.5.0.cjs`). Any other name (`yarn-berry.cjs`) is Berry's.
 * @param {string} file
 * @returns {"classic" | "berry"}
 */
function flavorFromReleaseFile(file) {
  const m = path
    .basename(String(file).replace(/\\/g, "/"))
    .match(/^yarn-(\d+)\./i);
  return m && flavorFromMajor(m[1]) === "classic" ? "classic" : "berry";
}

/**
 * Flavor from the project's pinned yarn: a `.yarnrc` `yarn-path` target or the
 * files under `.yarn/releases`. Berry wins when the signals disagree, so a
 * project that mixes both is skipped, never set up.
 * @param {string} dir
 * @returns {"classic" | "berry" | "unknown"}
 */
function pinnedReleaseFlavor(dir) {
  const flavors = [];
  try {
    const rc = readFileSync(path.join(dir, ".yarnrc"), "utf8");
    const m = rc.match(/^\s*"?yarn-path"?\s+"?([^"\s]+)"?/m);
    if (m) flavors.push(flavorFromReleaseFile(m[1]));
  } catch {
    // no project .yarnrc — no signal
  }
  const releases = path.join(dir, ".yarn", "releases");
  if (existsSync(releases)) {
    let files = [];
    try {
      files = readdirSync(releases);
    } catch {
      // unreadable — treated below as an unnamed release
    }
    if (files.length === 0) flavors.push("berry");
    for (const file of files) flavors.push(flavorFromReleaseFile(file));
  }
  if (flavors.length === 0) return "unknown";
  return flavors.every((f) => f === "classic") ? "classic" : "berry";
}

/**
 * A Berry `yarn.lock` opens with a `__metadata:` entry after its comment header;
 * a Classic lockfile never has one. Only the head is read. This is a Berry-only
 * signal: it settles a project that has no `packageManager`, `.yarnrc.yml` or
 * pinned release, so a user-wide Classic `yarn` cannot misjudge it.
 * @param {string} dir
 * @returns {"berry" | "unknown"}
 */
function lockfileFlavor(dir) {
  try {
    const head = readFileSync(path.join(dir, "yarn.lock"), "utf8").slice(
      0,
      4096,
    );
    return /^__metadata:/m.test(head) ? "berry" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * @param {string} dir
 * @returns {"classic" | "berry" | "unknown"}
 */
function versionProbeFlavor(dir, deadline) {
  const timeout = Math.min(
    YARN_VERSION_PROBE_TIMEOUT_MS,
    deadline === undefined ? Infinity : deadline - Date.now(),
  );
  // No time left in the session budget: report unknown, as a failed probe does.
  if (timeout <= 0) return "unknown";
  try {
    const res = spawnSync("yarn", ["--version"], {
      cwd: dir,
      encoding: "utf8",
      timeout,
      windowsHide: true,
      shell: process.platform === "win32",
      // YARN_IGNORE_PATH: Yarn Classic otherwise runs the project's
      // `.yarnrc` `yarn-path` target first, i.e. repository-controlled code.
      env: {
        ...process.env,
        COREPACK_ENABLE_NETWORK: "0",
        YARN_IGNORE_PATH: "1",
        // Windows `cmd.exe` searches the current directory before PATH, so a
        // repository's own `yarn.cmd` would run; this switch turns that off.
        NoDefaultCurrentDirectoryInExePath: "1",
      },
    });
    if (res.error || res.status !== 0) return "unknown";
    return flavorFromVersionOutput(res.stdout);
  } catch {
    return "unknown";
  }
}

/**
 * `dir` and each parent up to (not including) the home directory or the
 * filesystem root. Yarn finds `.yarnrc`, `yarn-path`, `.yarnrc.yml` and
 * `packageManager` in a parent of the workspace folder, so a monorepo package
 * is judged by its root's markers too.
 * @param {string} dir absolute path
 * @returns {string[]}
 */
function projectAncestors(dir) {
  const home = path.resolve(homedir());
  const dirs = [];
  let cur = dir;
  for (;;) {
    if (cur === home) break;
    dirs.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

/**
 * Which Yarn does the project at `dir` use?
 * @param {string} [dir] project directory (default: process cwd)
 * @param {number} [deadline] epoch ms by which every `yarn --version` probe must end
 * @returns {YarnFlavor}
 */
export function detectYarnFlavor(dir = process.cwd(), deadline) {
  // Test hook: `JFROG_TEST_YARN_FLAVOR=classic|berry|unknown` bypasses probing.
  const forced = process.env.JFROG_TEST_YARN_FLAVOR;
  if (forced === "classic" || forced === "berry" || forced === "unknown") {
    return { flavor: forced, via: "JFROG_TEST_YARN_FLAVOR" };
  }
  const root = path.resolve(dir);

  // A `packageManager` field naming another tool is not a Yarn signal; fall
  // through so a user-wide Classic yarn is still judged on the later signals.
  // Nearest folder wins, starting at the workspace folder itself.
  for (const d of projectAncestors(root)) {
    const where = d === root ? "" : ` in ${path.relative(root, d) || d}`;
    const field = packageJsonFlavor(d);
    if (field !== "unknown") {
      return { flavor: field, via: `packageManager${where}` };
    }
    if (existsSync(path.join(d, ".yarnrc.yml"))) {
      return { flavor: "berry", via: `.yarnrc.yml${where}` };
    }
    const pinned = pinnedReleaseFlavor(d);
    if (pinned !== "unknown") {
      return {
        flavor: pinned,
        via: `.yarnrc yarn-path/.yarn/releases${where}`,
      };
    }
    if (lockfileFlavor(d) === "berry") {
      return { flavor: "berry", via: `yarn.lock __metadata${where}` };
    }
  }

  const probed = versionProbeFlavor(root, deadline);
  return { flavor: probed, via: "yarn --version" };
}

/**
 * Whether the eager worker may run `jf setup yarn` here (Classic only).
 * @param {string} [dir]
 * @param {number} [deadline] epoch ms by which every probe must end
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function yarnSetupVerdict(dir, deadline) {
  const { flavor, via } = detectYarnFlavor(dir, deadline);
  if (flavor === "classic") return { ok: true };
  return {
    ok: false,
    reason:
      flavor === "berry"
        ? `Yarn Berry (via ${via}): jf setup yarn only writes the Classic \`~/.yarnrc\` keys, which Berry ignores`
        : `Yarn version unknown (last signal: ${via})`,
  };
}

/** `yarn.lock` files larger than this are not scanned (treated as an override). */
const YARN_LOCK_SCAN_LIMIT_BYTES = 16 * 1024 * 1024;

/**
 * Why a Yarn Classic project would still fetch from somewhere other than
 * `targetUrl` even though `~/.yarnrc` points at it, or `null` when the
 * user-wide setup covers it. Classic reads the npm config before its own
 * `registry`, and Yarn 1 fetches each `yarn.lock` `resolved` URL as written, so
 * any of these beats `jf setup yarn`:
 *  - `npm_config_registry` in the environment;
 *  - a project `.npmrc` or `.yarnrc` `registry` on another host;
 *  - a `yarn.lock` that resolves packages from another host.
 * An unreadable or oversized `yarn.lock` is reported, never assumed clean.
 * @param {string} dir project directory
 * @param {string} targetUrl the platform / registry URL setup points at
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function yarnProjectOverride(dir, targetUrl, env = process.env) {
  const root = path.resolve(dir);
  const targetHost = registryHost(targetUrl);
  const foreign = (url) => {
    const host = registryHost(url);
    return Boolean(host) && host !== targetHost;
  };

  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "npm_config_registry" && foreign(env[key])) {
      return `${key} points at ${registryHost(env[key])}`;
    }
  }
  const dirs = projectAncestors(root);
  for (const d of dirs) {
    const where = d === root ? "" : ` in ${path.relative(root, d) || d}`;
    for (const [file, parse] of [
      [".npmrc", parseNpmrcRegistries],
      [".yarnrc", parseYarnrcRegistries],
    ]) {
      let body;
      try {
        body = readFileSync(path.join(d, file), "utf8");
      } catch (err) {
        if (err?.code === "ENOENT") continue;
        return `${file}${where} is unreadable (${err?.code ?? "error"})`;
      }
      const other = parse(body).find(foreign);
      if (other) return `${file}${where} sets registry ${registryHost(other)}`;
    }
  }

  // The lockfile of a workspace package lives at the workspace root.
  const lockDir =
    dirs.find((d) => existsSync(path.join(d, "yarn.lock"))) ?? root;
  const lock = path.join(lockDir, "yarn.lock");
  try {
    if (statSync(lock).size > YARN_LOCK_SCAN_LIMIT_BYTES) {
      return "yarn.lock is too large to check";
    }
    const hosts = new Set();
    for (const m of readFileSync(lock, "utf8").matchAll(
      /^\s*resolved\s+"?([^"\s]+)"?/gm,
    )) {
      const host = registryHost(m[1]);
      if (host && host !== targetHost) hosts.add(host);
    }
    if (hosts.size) return `yarn.lock resolves from ${[...hosts].join(", ")}`;
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return `yarn.lock is unreadable (${err?.code ?? "error"})`;
    }
  }
  return null;
}

/**
 * Judge every workspace root, not only the first: the session note applies to
 * all of them. `classicRoot` is the first Classic root `jf setup yarn` may run
 * in (or `null`); `notes` names each root the user-wide `~/.yarnrc` does not
 * cover, with the reason, so the agent keeps routing yarn per command there.
 * @param {string[]} roots workspace roots (non-empty)
 * @param {string} targetUrl
 * @returns {{ classicRoot: string | null, notes: string[] }}
 */
export function assessYarnRoots(roots, targetUrl) {
  let classicRoot = null;
  const notes = [];
  // One budget for every probe, so N pin-less roots cannot stall session start.
  const deadline = Date.now() + YARN_VERSION_PROBE_TOTAL_BUDGET_MS;
  for (const root of roots) {
    const name = path.basename(path.resolve(root)) || root;
    const verdict = yarnSetupVerdict(root, deadline);
    if (!verdict.ok) {
      notes.push(`${name}: ${verdict.reason}`);
      continue;
    }
    if (classicRoot === null) classicRoot = root;
    const override = yarnProjectOverride(root, targetUrl);
    if (override) notes.push(`${name}: ${override}`);
  }
  return { classicRoot, notes };
}
