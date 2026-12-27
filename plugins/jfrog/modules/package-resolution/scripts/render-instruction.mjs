// Render the package-resolution session-start instruction text.
//
// Extracted from the poc `inject-instructions.mjs` main(): this is the pure,
// harness-agnostic renderer. It returns a markdown STRING (no stdin/stdout, no
// IDE-specific shaping) so every per-harness adapter can reuse it.
//
//   mode "off"      → "" (nothing to inject)
//   mode "pending"  → the advisory "routing not ready" notice
//   mode "routing"  → the routing policy with resolved Artifactory URLs

import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { GOVERNANCE_AGENT_GUARD_SPEC } from "../../core/agent-guard-version.mjs";

import {
  resolve as resolveRepo,
  getResolveSessionMeta,
  prepareSessionResolve,
  governedPackageTypes,
  getUnresolvedInfo,
} from "./resolver.mjs";
import { createLogger } from "../../core/logger.mjs";
import { globalDeclaredTypes } from "../../core/agents-config.mjs";
import { IdentityCause, getPlatformIdentity } from "../../core/jf-identity.mjs";
import { BROKEN_KEY_CAUSES } from "./repo-types.mjs";
import { CONFLICT_STATUS_LABEL } from "./setup-conflict.mjs";
import { detectPoetryProject } from "./poetry-project.mjs";
import { missingReferenceTopics, referencePath } from "./reference-files.mjs";

const log = createLogger("render-instruction");

const here = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.join(here, "../templates");
const ROUTING_TEMPLATE = "package-resolution.md";
const PENDING_TEMPLATE = "package-resolution-unconfigured.md";

// Command the agent runs after configuring `jf` to load routing in the SAME
// session (no restart). Absolute path so it works regardless of the agent's cwd
// or where the plugin is vendored.
function refreshCommand() {
  return `node "${path.join(here, "print-policy.mjs")}"`;
}

// Opening-clause fragment for the pending-notice {{CAUSE_INTRO}} placeholder.
// Kept in sync with causeRemediation / causeChecklist so the notice never
// contradicts itself (intro vs remediation vs numbered steps).
function causeIntro(cause) {
  if (cause === IdentityCause.JF_NOT_INSTALLED) {
    return "`jf` is not installed (or not on PATH)";
  }
  if (cause === IdentityCause.JF_UNSUPPORTED_AUTH) {
    return (
      "`jf` has a configured server, but its auth method is not supported " +
      "(need an access token or username + password / API key)"
    );
  }
  if (cause === IdentityCause.JF_AUTH_FAILED) {
    return "`jf` credentials were rejected by Artifactory (expired, revoked, or wrong)";
  }
  if (cause === IdentityCause.INSECURE_URL) {
    return "`jf` is configured with a non-HTTPS platform URL (credentials would be sent in cleartext)";
  }
  if (cause === IdentityCause.JF_UNREACHABLE) {
    return "Artifactory did not respond to a readiness probe (network / URL / outage)";
  }
  return "`jf` has no configured server";
}

// Prose fragment for the pending-notice {{CAUSE_REMEDIATION}} placeholder.
function causeRemediation(cause) {
  if (cause === IdentityCause.JF_NOT_INSTALLED) {
    return (
      "Begin by installing the JFrog CLI (`jf`) and adding it to PATH, then " +
      "configure a JFrog server by following the login flow in the base " +
      "`jfrog` skill."
    );
  }
  if (cause === IdentityCause.JF_UNSUPPORTED_AUTH) {
    return (
      "The JFrog CLI is installed and a server is configured, but Agent " +
      "Package Resolution only supports access-token or username + password " +
      "/ API-key auth. Reconfigure with `jf config add` using one of those " +
      "methods (SSH-key-only servers are not supported)."
    );
  }
  if (cause === IdentityCause.JF_AUTH_FAILED) {
    return (
      "The JFrog CLI is installed and a server is configured, but Artifactory " +
      "rejected the credentials. Refresh the access token or password / API " +
      "key with `jf config add` / re-login, then retry."
    );
  }
  if (cause === IdentityCause.INSECURE_URL) {
    return (
      "The JFrog CLI is installed and a server is configured, but the platform " +
      "URL is not HTTPS. Reconfigure with `jf config add` using an https:// URL " +
      "so credentials are not sent in cleartext."
    );
  }
  if (cause === IdentityCause.JF_UNREACHABLE) {
    return (
      "The JFrog CLI is installed and a server is configured, but Artifactory " +
      "did not answer a readiness probe. Confirm the platform URL, network, " +
      "and that Artifactory is up, then retry."
    );
  }
  return (
    "The JFrog CLI is installed and ready. Configure a JFrog server by " +
    "following the login flow in the base `jfrog` skill to finish enabling " +
    "routing."
  );
}

// Numbered steps for {{CAUSE_CHECKLIST}}. When jf is already present, omit the
// "Confirm jf is installed" step so it does not contradict remediation.
function causeChecklist(cause) {
  const configure =
    "Configure a JFrog server (login flow or `jf config add` with access " +
    "token or username + password / API key);\n" +
    "   confirm with `jf config show`.";
  const reconfigure =
    "Reconfigure the server with a supported auth method (`jf config add` " +
    "with access token or username + password / API key);\n" +
    "   confirm with `jf config show`.";
  const refreshCreds =
    "Refresh credentials (`jf config add` / re-login) and confirm with " +
    "`jf config show`.";
  const reconfigureHttps =
    "Reconfigure the server with an https:// platform URL (`jf config add`) " +
    "and confirm with `jf config show`.";
  const checkReachable =
    "Confirm the platform URL is reachable and Artifactory is healthy, " +
    "then retry.";
  const setup =
    "Invoke **`jfrog-setup-package-managers`** to bind package managers this workspace needs.";
  if (cause === IdentityCause.JF_NOT_INSTALLED) {
    return (
      "1. Confirm `jf` is installed (`jf --version`).\n" +
      `2. ${configure}\n` +
      `3. ${setup}`
    );
  }
  if (cause === IdentityCause.JF_UNSUPPORTED_AUTH) {
    return `1. ${reconfigure}\n2. ${setup}`;
  }
  if (cause === IdentityCause.JF_AUTH_FAILED) {
    return `1. ${refreshCreds}\n2. ${setup}`;
  }
  if (cause === IdentityCause.INSECURE_URL) {
    return `1. ${reconfigureHttps}\n2. ${setup}`;
  }
  if (cause === IdentityCause.JF_UNREACHABLE) {
    return `1. ${checkReachable}\n2. ${setup}`;
  }
  return `1. ${configure}\n2. ${setup}`;
}

function jfrogPlatformUrlHint() {
  const raw = process.env.JFROG_PLATFORM_URL?.trim();
  if (!raw) {
    return (
      "When configuring `jf`, check whether `JFROG_PLATFORM_URL` is set in the " +
      "IDE launch environment and use it as the platform URL (`jfrog-login-flow.md`)."
    );
  }
  return (
    "IDE launch env `JFROG_PLATFORM_URL` is `" +
    raw +
    "` — use this when configuring `jf` (web login or `jf config add --url`; " +
    "prefix `https://` if the value is hostname-only)."
  );
}

/**
 * Human-readable category for a resolver failure cause. Every cause used to
 * render as "was rejected by Artifactory", which is wrong for `unreachable`
 * (Artifactory never responded), 401/403 (a credentials/permissions problem,
 * not the repo key), and 5xx (a service failure) — telling the agent
 * "rejected" for those steers it toward replacing a valid repo key instead
 * of fixing connectivity/auth/service health. The raw cause token stays
 * visible alongside this as secondary detail.
 * @param {string} cause
 * @returns {string}
 */
function causeDescription(cause) {
  if (cause === "not-found") return "was not found in Artifactory";
  if (cause === "package-type-mismatch")
    return "resolved, but as a different package type";
  if (cause === "unreachable")
    return "did not receive a response from Artifactory";
  if (cause === "insecure-url")
    return "cannot be verified over a non-HTTPS platform URL";
  if (cause === "jf-unsupported-auth")
    return "cannot be verified — the configured jf auth method is unsupported";
  if (cause === "jf-not-configured")
    return "cannot be verified — no JFrog server is configured";
  if (cause === "unresolved-cached")
    return "did not resolve in the last verify pass (served from cache)";
  const status = Number(/^http-(\d+)$/.exec(cause)?.[1]);
  if (status === 401 || status === 403) {
    return "was rejected — check jf credentials/permissions, not the repo key";
  }
  if (status >= 500) return "Artifactory returned a server error";
  // Some Artifactory servers answer 400, not 404, for a repo key they do not
  // have. "Unexpected response" hid that, and the agent kept the key and the
  // server instead of asking which server holds it.
  if (status === 400) {
    return "was not found or not accepted by this server";
  }
  if (status) return "Artifactory returned an unexpected response";
  return "could not be verified";
}

/**
 * Governed-but-unresolved table-cell text for `type`. Prefers the real verify
 * failure cause over a blank `<no … repo resolved>` — an unfilled-looking
 * placeholder next to an onboarding nudge framing routing as opt-in is
 * exactly the contradiction that let an agent read "unresolved" as
 * "unconfigured, decline if you like" instead of "blocked, do not proceed".
 * Kept short — full detail lives once in the leading BLOCKED block, not
 * repeated here (both types are unresolved for the same reason).
 * Plain prose, not a code value — the table renders it without backticks
 * (unlike a real URL) so a repo key/cause can't produce nested/broken
 * backticks inside the markdown table cell.
 * @param {string} type
 * @returns {string}
 */
const NO_REPO = (type) => {
  const info = getUnresolvedInfo(type);
  if (info?.cause) return `NOT ROUTED (${info.cause})`;
  return `<no ${type} repo resolved>`;
};

/**
 * How-to-route cell for a resolved type. The URL itself lives once in the
 * row's URL cell; flag hints say `<URL>` instead of repeating it (a long
 * Artifactory host used to appear ~19 times and pushed the policy toward the
 * 10,000-char hook cap).
 * @param {string} type
 * @param {{ baseUrl: string, repoKey: string }} r
 * @returns {string}
 */
function routeHint(type, r) {
  const setup = "config-driven (Decision step 5)";
  switch (type) {
    case "npm":
      // Yarn's shell variants, lockfile and Corepack rules live in a reference
      // file (ASP-222), but the file sits outside the project and a headless
      // run may be refused the read, so the two working commands stay inline.
      return (
        "`npm install <pkg> --registry <URL>`, `pnpm add <pkg> --registry <URL>`. " +
        "Yarn Classic: `npm_config_always_auth=true yarn add <pkg> --registry <URL>`; " +
        "Berry: `YARN_NPM_REGISTRY_SERVER=<URL> YARN_NPM_ALWAYS_AUTH=true yarn add <pkg>`. " +
        `Yarn: MUST read \`${referencePath("yarn")}\` before any yarn command ` +
        "(bare `yarn add` → 401; no public fallback, no token on a command line). " +
        "Classic `yarn.lock` `resolved` URLs on `registry.yarnpkg.com` or `registry.npmjs.org`: " +
        "swap for `<URL>`; URLs on other hosts: ask first"
      );
    case "pypi":
      return (
        "`pip install <pkg> --index-url <URL>`, `uv pip install <pkg> --index-url <URL>`, " +
        "`pipenv install <pkg> --pypi-mirror <URL>`, `uv add --default-index <URL> <pkg>`"
      );
    case "go":
      return "`GOPROXY=<URL>,direct go get <mod>`";
    case "docker":
      return "`docker pull`, `podman pull`, `FROM`: prefix image refs (see Docker)";
    case "helm":
      // `jf setup helm` only runs `helm registry login`. urlFor gives
      // `oci://<host>/<repoKey>` for OCI repos (the default) and the classic
      // https URL only when verify saw `helm`.
      if (!r.baseUrl.startsWith("oci://")) {
        return (
          "the user runs `helm repo add <name> <URL> --username <user>` " +
          "and types their own token at Helm's hidden prompt (never read, echo or store it), then " +
          "`helm pull`/`install <name>/<chart>`; `Chart.yaml` `dependencies[].repository` → `<URL>`. " +
          "No public URL. Unbound → setup skill. " +
          `MUST read \`${referencePath("helm")}\` before \`helm repo add\` or editing \`Chart.yaml\``
        );
      }
      return (
        "login-only setup; `helm pull`/`install`/`template` `oci://<public-host>/…` → `<URL>/…`; " +
        "`Chart.yaml` `dependencies[].repository` `oci://<public-host>/…` → `<URL>/…` before `helm dependency build`/`update`. " +
        "No public `helm repo add`. Unbound → setup skill. " +
        `MUST read \`${referencePath("helm")}\` before writing an \`oci://\` ref or editing \`Chart.yaml\``
      );
    case "maven":
      return `\`mvn\`: ${setup}`;
    case "nuget":
      return `\`nuget\`, \`dotnet\`: ${setup}`;
    default:
      return `\`${type}\`: ${setup}`;
  }
}

/**
 * Builds the "Routes" markdown table, one row per governed type: its URL
 * (once) and how to route. Ungoverned types are omitted entirely;
 * governed-but-unresolved types keep a NOT ROUTED row so Decision step 1
 * steers the agent to setup.
 * @param {string[]} governed
 * @param {Record<string, { baseUrl: string, repoKey: string }>} resolved
 * @returns {string}
 */
export function buildResolvedTable(governed, resolved) {
  const rows = governed.map((type) => {
    const r = resolved[type];
    return r
      ? `| ${type} | \`${r.baseUrl}\` | ${routeHint(type, r)} |`
      : `| ${type} | ${NO_REPO(type)} | Decision step 1 |`;
  });
  return ["| Type | URL | How to route |", "|---|---|---|", ...rows].join("\n");
}

/**
 * Renders one unmissable blocking line per governed-but-unresolved type,
 * placed ABOVE the scope paragraph and tables ("do not install" previously
 * only appeared buried inside a 7-branch Decision table and an 8-item hard-
 * rule list — nothing said it up front). Returns "" when every governed
 * type resolved, so the common case adds nothing.
 * @param {string[]} governed
 * @param {Record<string, { baseUrl: string }>} resolved
 * @returns {string}
 */
function buildUnresolvedBlock(governed, resolved) {
  const unresolvedTypes = governed.filter((type) => !resolved[type]);
  if (!unresolvedTypes.length) return "";
  // "Do not install / invoke the setup skill" is stated once, generically,
  // by Decision step 1 below — not repeated per type here, or this block
  // (and the token budget) grows with every unresolved type.
  const lines = unresolvedTypes.map((type) => {
    const info = getUnresolvedInfo(type);
    const detail = info
      ? `the configured repo \`${info.repoKey}\` ${causeDescription(info.cause)} (${info.cause})`
      : "no repo could be resolved for it";
    return `**${type} is BLOCKED — not routed.** ${detail}.`;
  });
  const repairable = unresolvedTypes.filter((type) =>
    BROKEN_KEY_CAUSES.has(getUnresolvedInfo(type)?.cause),
  );
  const serverNote = buildServerNote(unresolvedTypes, repairable.length > 0);
  if (serverNote) lines.push(serverNote);
  if (repairable.length) lines.push(buildRepairNote(repairable));
  // A 400 is not a Repair cause (`set-repo` keeps the key), but the setup
  // skill still has a path for it: the key may live on another server.
  const rejected = unresolvedTypes.filter(
    (type) => getUnresolvedInfo(type)?.cause === "http-400",
  );
  if (rejected.length) lines.push(buildOtherServerNote(rejected));
  return "\n" + lines.join("\n\n") + "\n";
}

/** True when Artifactory answered about the key (it was reached). */
function serverAnswered(cause) {
  return (
    cause === "not-found" ||
    cause === "package-type-mismatch" ||
    /^http-\d+$/.test(cause ?? "")
  );
}

/** Causes that fit a key that exists on a different JFrog server. */
function maybeOtherServer(cause) {
  return cause === "not-found" || cause === "http-400";
}

/**
 * Names the `jf` server the keys were checked on. The resolver always uses
 * the `jf` default server, and the admin keys carry no server. When the
 * default is a different JFrog server from the one holding the keys, every
 * type blocks, and without the server's name the agent cannot tell a wrong
 * server from a broken key. Any HTTP answer counts as the server answering,
 * 401/403 included. Empty only when no server answered (unreachable,
 * insecure URL) or the identity is unknown.
 * @param {string[]} unresolvedTypes
 * @param {boolean} hasRepair — a **Repair** line follows this one
 * @returns {string}
 */
function buildServerNote(unresolvedTypes, hasRepair) {
  const causes = unresolvedTypes.map((t) => getUnresolvedInfo(t)?.cause);
  if (!causes.some(serverAnswered)) return "";
  const id = getPlatformIdentity().identity;
  if (!id?.url) return "";
  let host;
  try {
    host = new URL(id.url).host;
  } catch {
    return "";
  }
  // A server id is user-chosen text; keep it from breaking the code span.
  const serverId = String(id.serverId ?? "").replace(/[`\r\n]/g, "");
  const named = serverId ? `\`${serverId}\` (${host})` : host;
  let note = `**Checked on:** \`jf\` default server ${named}.`;
  if (causes.some(maybeOtherServer)) {
    // The setup skill never switches servers and its Repair replaces the
    // key on this server, which is the wrong fix when the key lives on
    // another one. So: ask first, and leave the switch to the user.
    // With no Repair line (only 400s), do not promise one.
    const ask = hasRepair
      ? "ask the user before any **Repair**"
      : "ask the user";
    note +=
      ` A missing repo may be on another server: ${ask} ` +
      "(`jf config use <server-id>` is theirs to run). " +
      "Never switch servers yourself.";
  }
  return note;
}

/**
 * One line for every repairable type, so the text stays the same size
 * however many types are blocked.
 * @param {string[]} types
 * @returns {string}
 */
function buildRepairNote(types) {
  const named = types.map((t) => `\`${t}\``).join(", ");
  return (
    `**Repair** (${named}): invoke \`jfrog-setup-package-managers\`, ` +
    `section "Broken global repo key" (\`blocked-key-repair.md\`). Do not pick a repo yourself, ` +
    `and do not type a repo key into a command from this notice.`
  );
}

/**
 * One line for every type the server rejected with HTTP 400, so the text
 * stays the same size however many types are blocked. Not a Repair: the
 * setup skill keeps the key and asks about the server instead.
 * @param {string[]} types
 * @returns {string}
 */
function buildOtherServerNote(types) {
  const named = types.map((t) => `\`${t}\``).join(", ");
  return (
    `**Other server?** (${named}): invoke \`jfrog-setup-package-managers\`, ` +
    `section "Key on another server" (\`blocked-key-repair.md\`).`
  );
}

// The "## Docker" section, rendered ONLY when docker is governed. Empty string
// otherwise so ungoverned docker never appears in the policy.
function buildDockerSection(governed, resolved) {
  if (!governed.includes("docker")) return "";
  const resolvedDocker = resolved.docker;
  const body = resolvedDocker
    ? [
        "- **Setup is login-only** (`jf setup docker|podman` only runs `docker login`): a bare `alpine` still",
        "  pulls from Docker Hub. Path method only: `<URL>/<img>` with the docker row's URL (not `https://…`),",
        "  also for explicit public hosts: drop leading PUBLIC hosts (`docker.io`, `ghcr.io`, `quay.io`, …).",
        "- **Prefix every image ref** in `pull`, `run`, `create`, `FROM` (not `scratch`, stage names, `localhost`, the JFrog host; private/internal hosts stay as-is).",
        "  `docker build` is not an indirect install that trusts PM config.",
        "  Never edit an existing Dockerfile, compose or devcontainer file silently: say what you changed.",
        `- Compose, devcontainer, Containerfile, internal hosts, existing files: MUST read \`${referencePath("docker")}\` first.`,
      ].join("\n")
    : [
        "- **Unresolved docker ⇒ no docker commands.** Do not run `docker pull/run/create`",
        "  until setup completes and you have a prefixed ref. Do not try first, fix later.",
      ].join("\n");
  return "\n## Docker (before any image reference)\n\n" + body + "\n";
}

// The "## Poetry" section, rendered ONLY when pypi is governed and resolved and
// the workspace is a Poetry project (ASP-143). `jf setup poetry` stores only
// credentials and a named repo in Poetry's own user settings, and Poetry has no
// global default index, so nothing redirects installs until the project's
// `pyproject.toml` declares the repo as a source. APR never auto-runs it.
// The source is named after the repo key: that is the name `jf setup poetry`
// files the credentials under (`http-basic.<repo-key>`).
export function buildPoetrySection(governed, resolved, poetryProject) {
  const r = resolved.pypi;
  if (!poetryProject || !governed.includes("pypi") || !r) return "";
  const intro = [
    "",
    "## Poetry (Poetry project)",
    "",
    "Poetry ignores `pip.conf`/`PIP_INDEX_URL`: `poetry add|install|update|lock` hit PyPI until `pyproject.toml`",
    "has the pypi repo as a primary source. Never run `poetry self ...` (no project source applies).",
  ];
  // Cases where the source cannot be added safely: say so instead of a command
  // that fails or leaks. Poetry reserves the source name `pypi`; a source over
  // http sends the `http-basic.<repo-key>` credentials in clear text.
  const blocker = /^pypi$/i.test(r.repoKey)
    ? "Repo key `pypi` is a source name Poetry reserves: do not run `poetry source add`; stop and tell the user to use another repo key."
    : !/^https:\/\//i.test(r.baseUrl)
      ? "The platform URL is not `https://`: a source would send credentials in clear text. Do not add it; stop and tell the user."
      : "";
  if (blocker) return [...intro, "Do not run those. " + blocker, ""].join("\n");
  return [
    ...intro,
    "Before the project commands, unless it already does:",
    `1. \`poetry source add --priority=primary ${r.repoKey} ${r.baseUrl}\` (Poetry 1.5+; older: tell the user); say you edit \`pyproject.toml\`.`,
    "   Any other source not `explicit` (`pypi`/`pypi.org`, a mirror; any or no priority), or that name on another",
    "   URL/priority: ask before removing/replacing it; on no, stop (no `poetry add|install|lock`).",
    "2. Setup skill for credentials (`jf setup poetry`, source name = repo key).",
    "   No token in `pyproject.toml` or argv.",
    "3. No `--source PyPI`, public source or `jf poetry ...`. Sources changed and `poetry.lock` exists: run `poetry lock`",
    "   (Poetry 1.x: `poetry lock --no-update`) and say so.",
    "4. Then run the user's command.",
    "",
  ].join("\n");
}

// Agent Guard carve-out only when npm is governed (the exception is npm-scoped).
function buildAgentGuardSection(governed) {
  if (!governed.includes("npm")) return "";
  return [
    "6. **Agent Guard bootstrap — exception to Decision steps 4 and 7.** A command that installs",
    "`@jfrog/agent-guard` and no other package may keep the registry its Agent Guard policy specifies",
    `(e.g. \`npx --yes --registry <url> ${GOVERNANCE_AGENT_GUARD_SPEC}\`). Nothing else is covered. This exception`,
    "never authorizes a public registry, and it never widens to another package.",
    "",
  ].join("\n");
}

// Decision steps 2–3 apply only when the zero-touch status line is present
// (step 3 only when it reports a foreign-host conflict). Without the line they
// were dead text, so they are rendered on demand. Step numbers stay fixed
// because the hard rules and the route table refer to steps 2, 5 and 7. The
// status line itself carries the full "Switch to this JFrog instance?" ask.
function buildDecisionSetupSteps(autoSetupStatus) {
  if (!autoSetupStatus) return "";
  const steps = [
    "2. **Zero-touch handled** — per the status line: `already set up` → normal command (trust PM config). " +
      "**No** `--registry`, `--index-url`, `GOPROXY=…`. `setting up in the background` → " +
      "**direct rewrite only** (no `npx`/`-r`/postinstall until `already set up`).",
  ];
  if (autoSetupStatus.includes(CONFLICT_STATUS_LABEL)) {
    steps.push(
      "3. **Foreign-host conflict** — `left unchanged` → follow the status line: ask first, then " +
        "`jf setup` only the approved package managers.",
    );
  }
  return steps.join("\n") + "\n";
}

// Pending-mode scope line — the governed package managers are known from config
// alone (no network / no resolution needed). Does NOT claim any type is routed.
function buildPendingGovernedScope() {
  const governed = globalDeclaredTypes();
  if (!governed.length) {
    return "No package managers are declared for routing yet; ask an admin which to govern.";
  }
  return `**Governed once ready:** ${governed.join(", ")}. Anything else is out of scope.`;
}

// Scope line so the agent knows which package managers are in scope and
// treats everything else as hands-off.
function buildGovernedScope(governed) {
  return (
    `**This policy governs only:** ${governed.join(", ")}. ` +
    "Anything else is out of scope: install normally, no setup skill."
  );
}

/**
 * Render the instruction text for a resolved feature-flag result.
 *
 * Returns BOTH the markdown and a flat `meta` object describing what happened
 * (cause / resolved repos / cache file / source …). The dispatcher folds `meta`
 * into its single "sessionStart injected" EVENT line so the default-level log
 * stays one line but still carries the detail the POC printed.
 *
 * Routing with no governed type renders "" — every rule is scoped to governed
 * types, so the policy would instruct nothing.
 *
 * @param {{ mode: "off"|"pending"|"routing", cause?: string }} flag
 * @param {{ workspaceRoots?: string[], autoSetupStatus?: string }} [ctx]
 * @returns {Promise<{ text: string, meta: object }>} text is "" when there is
 *   nothing to inject.
 */
export async function renderInstruction(flag, ctx = {}) {
  if (!flag || flag.mode === "off") return { text: "", meta: { mode: "off" } };

  if (flag.mode === "pending") {
    let notice = await readFile(
      path.join(TEMPLATES_DIR, PENDING_TEMPLATE),
      "utf8",
    );
    notice = notice.replace(/\{\{CAUSE_INTRO\}\}/g, causeIntro(flag.cause));
    notice = notice.replace(
      /\{\{CAUSE_REMEDIATION\}\}/g,
      causeRemediation(flag.cause),
    );
    notice = notice.replace(
      /\{\{CAUSE_CHECKLIST\}\}/g,
      causeChecklist(flag.cause),
    );
    notice = notice.replace(
      /\{\{JFROG_PLATFORM_URL_HINT\}\}/g,
      jfrogPlatformUrlHint(),
    );
    notice = notice.replace(/\{\{REFRESH_COMMAND\}\}/g, refreshCommand());
    notice = notice.replace(
      /\{\{GOVERNED_SCOPE\}\}/g,
      buildPendingGovernedScope(),
    );
    // Detail line — kept at debug so the default level shows a single EVENT per
    // session (the dispatcher's "sessionStart injected"). Raise the level to see
    // the cause/byte breakdown.
    log.debug("pending notice rendered", {
      cause: flag.cause,
      bytes: notice.length,
    });
    return {
      text: notice,
      meta: { cause: flag.cause, template: PENDING_TEMPLATE },
    };
  }

  // routing: resolve governed types (admin ∪ applied workspace overlay)
  // and build the table / docker section dynamically so ungoverned types
  // disappear entirely (not blocked).
  await prepareSessionResolve({ workspaceRoots: ctx.workspaceRoots });
  const governed = governedPackageTypes();
  const resolved = {};
  const unresolved = [];
  for (const t of governed) {
    const r = await resolveRepo(t);
    if (r) resolved[t] = r;
    else unresolved.push(t);
  }

  let template = "";
  if (governed.length) {
    // A shipped plugin without its reference files is a packaging bug: the
    // policy would point at files that do not exist. The inline rules still
    // hold, so render anyway, but say so in the hook log.
    const missingRefs = missingReferenceTopics();
    if (missingRefs.length) {
      log.warn("package-resolution reference files missing", {
        topics: missingRefs.join(","),
      });
    }
    template = await readFile(
      path.join(TEMPLATES_DIR, ROUTING_TEMPLATE),
      "utf8",
    );
    template = fillRoutingTemplate(template, {
      governed,
      resolved,
      autoSetupStatus: ctx.autoSetupStatus,
      poetryProject:
        governed.includes("pypi") && detectPoetryProject(ctx.workspaceRoots),
    });
  }

  const resolvedCompact =
    Object.entries(resolved)
      .map(([t, r]) => `${t}:${r.repoKey}`)
      .join(",") || "-";
  const unresolvedCompact = unresolved.join(",") || "-";

  const rm = getResolveSessionMeta();
  // Detail line — kept at debug (see the pending branch above) so the default
  // level shows a single EVENT per session.
  log.debug("routing instruction rendered", {
    governed: governed.join(",") || "-",
    resolved: resolvedCompact,
    unresolved: unresolvedCompact,
    source: rm?.source ?? "-",
    bytes: template.length,
  });

  const meta = {
    source: rm?.source ?? "-",
    serverId: rm?.serverId ?? "-",
    cacheFile: rm?.cacheFile ?? "-",
    cacheHit: rm?.cacheHit ?? false,
    resolveSource: rm?.resolveSource ?? "-",
    governed: governed.join(",") || "-",
    resolved: resolvedCompact,
    unresolved: unresolvedCompact,
    template: ROUTING_TEMPLATE,
  };

  // Workspace fields only when a local file was read and applied to resolution.
  if (rm?.workspaceConfigFile) {
    meta.workspaceRootsCount = rm.workspaceRootsCount;
    meta.workspaceConfigFile = rm.workspaceConfigFile;
    meta.workspaceOverrides = rm.workspaceOverrides;
  }

  return { text: template, meta };
}

/**
 * Fills the routing template's placeholders. Exported so tests can feed it a
 * CRLF copy of the template (Windows checkouts): the `{{DECISION_SETUP_STEPS}}`
 * line must disappear whole whatever the line ending.
 * @param {string} template
 * @param {{ governed: string[], resolved: object, autoSetupStatus?: string, poetryProject?: boolean }} parts
 * @returns {string}
 */
export function fillRoutingTemplate(
  template,
  { governed, resolved, autoSetupStatus, poetryProject = false },
) {
  return template
    .replace(
      /\{\{UNRESOLVED_BLOCK\}\}/g,
      // Function form: a `$` in the note must not be expanded as a replacement.
      () => buildUnresolvedBlock(governed, resolved),
    )
    .replace(/\{\{GOVERNED_SCOPE\}\}/g, buildGovernedScope(governed))
    .replace(/\{\{DECISION_SETUP_STEPS\}\}\r?\n/g, () =>
      buildDecisionSetupSteps(autoSetupStatus),
    )
    .replace(/\{\{RESOLVED_TABLE\}\}/g, () =>
      buildResolvedTable(governed, resolved),
    )
    .replace(/\{\{DOCKER_SECTION\}\}/g, () =>
      buildDockerSection(governed, resolved),
    )
    .replace(/\{\{POETRY_SECTION\}\}/g, () =>
      buildPoetrySection(governed, resolved, poetryProject),
    )
    .replace(/\{\{AGENT_GUARD_SECTION\}\}/g, buildAgentGuardSection(governed))
    .replace(/\{\{AUTO_SETUP_STATUS\}\}/g, () =>
      autoSetupStatus ? `\n${autoSetupStatus}\n` : "",
    );
}
