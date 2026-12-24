# Agent Package Resolution: Admin Guide (Preview)

Route AI-assisted package installs through your JFrog Artifactory repositories when developers use the **JFrog plugin** for Cursor, Claude Code, VS Code, Codex, or Devin.

Agent Package Resolution runs at the start of each agent session. When enabled, it injects routing policy and resolved Artifactory URLs into the session so the agent prefers your repositories over public registries. Durable enforcement still comes from **package manager configuration** (`jf setup`) and **JFrog Curation** on the server.

This guide is for **platform administrators** and **developers** onboarding the JFrog coding-agent plugins. For installing the plugin itself, see the JFrog documentation for your IDE ([Cursor](https://docs.jfrog.com/ai-ml/docs/cursor), [Claude Code](https://docs.jfrog.com/ai-ml/docs/claude-code/), [VS Code](https://docs.jfrog.com/ai-ml/docs/vs-code)), the [Codex plugin README](https://github.com/jfrog/codex-plugin#installation) for Codex, or the [Devin plugin README](https://github.com/jfrog/devin-plugin#installation) for Devin.

> **Related:** [Use the MCP Registry with Agent Guard](https://docs.jfrog.com/ai-ml/docs/configure-coding-agents) covers MCP governance. Agent Package Resolution is a separate capability in the same JFrog plugin family and uses the same local configuration file for admin settings.

---

## Setup summary

| Step | Action                                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------- |
| 1    | Install the JFrog plugin in your coding assistant                                                                         |
| 2    | Install and configure the JFrog CLI (`jf config add`) — required for **routing** mode                                     |
| 3    | If an administrator pre-deployed `.jfrog/agents-conf.json`, confirm it; otherwise continue—the first session creates it    |
| 4    | **Codex:** after install, restart, then `/hooks` and trust the SessionStart command (plugin install does not skip this — see the [Codex plugin README](https://github.com/jfrog/codex-plugin#installation)) |
| 5    | **Devin:** install with `devin plugins install jfrog/devin-plugin -y`, then check `/hooks`. A Devin cloud session runs on its own VM, which needs `node`, `jf` and `jf config` |
| 6    | Start a **new agent session** — missing config is created, then policy and URLs are injected once per session (a Devin cloud session injects them again each time it wakes) |

The shipped template turns Agent Package Resolution **on** (`enabled: true`) with empty `defaultGlobalRepos`. Nothing is routed until Consent Enable or an administrator adds bindings. `JF_AGENT_PACKAGE_RESOLUTION_DISABLE=1` always keeps it off, and so does `enabled: false` — in your own `agents-conf.json` or in the plugin's auto-created default file (one exception for very old default files: see below).

**At a glance:**

- **Default:** on, but routes nothing until you add repositories.
- **To route installs:** add repository keys under `defaultGlobalRepos` (org config or Consent Enable).
- **To turn it off org-wide:** deploy your own `agents-conf.json` with `"enabled": false` (see [Turning Agent Package Resolution off](#turning-agent-package-resolution-off-admins)). Setting `"enabled": false` in the plugin's default file also sticks, and the plugin then adds `"onboardingPrompt": "off"` so the setup offers stop too.

---

## Prerequisites

- **JFrog Platform access** with Artifactory repositories for the package types you use (npm, PyPI, Maven, Go, Docker, Helm, NuGet). The developer environment must be able to reach your JFrog Platform URL — Agent Package Resolution resolves routing from live platform identity and repository metadata.
- **JFrog plugin** installed for your coding assistant.
- **JFrog CLI (`jf`) configured** with `jf config add` (or equivalent). Platform identity for **routing** mode comes **only** from `jf config` (server URL + access token **or** username + password / API key stored by the CLI).

### Identity and environment variables

| Variable / source        | Used by Agent Package Resolution?   | Purpose                                                                                                                                                                                                                |
| ------------------------ | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jf config` (CLI server) | **Yes — required for routing mode** | URL + token used to resolve repos and run eager `jf setup`                                                                                                                                                             |
| `JFROG_PLATFORM_URL`     | **Hint only**                       | Optional. When set in the IDE launch environment, the “routing not ready” notice can show this hostname so the developer knows which platform to configure. It does **not** authenticate or activate routing by itself |
| `JFROG_URL`              | **No**                              | Not read by Agent Package Resolution (may be used by other JFrog products / Agent Guard docs — do not rely on it here)                                                                                                 |
| `JFROG_ACCESS_TOKEN`     | **No**                              | Not read by Agent Package Resolution. Setting a token in the environment does **not** put the hook into routing mode                                                                                                   |

If `jf` is missing or has no usable configured server, the feature stays in **pending** mode (advisory “routing not ready” notice) even when `packageResolution.enabled` is `true`.

---

## Configuration file: `~/.jfrog/agents-conf.json`

All Agent Package Resolution admin settings live in a single JSON file on the developer machine:

- macOS/Linux: `~/.jfrog/agents-conf.json`
- Windows: `%USERPROFILE%\.jfrog\agents-conf.json`

| Property              | Description                                                                      |
| --------------------- | -------------------------------------------------------------------------------- |
| **Scope**             | Per user profile (`$HOME` or `%USERPROFILE%`)                                    |
| **Written by**        | Administrators (MDM, golden image, manual edit) or auto-created on first session |
| **Read by**           | JFrog plugin session hooks on every agent session start                          |
| **Never overwritten** | If the file already exists, the plugin does not replace it                       |

### First session behavior

When a developer opens their first agent session after installing the plugin:

1. If `~/.jfrog/agents-conf.json` **does not exist**, the plugin copies the **shipped default template** into that path.
2. The template ships with Agent Package Resolution **enabled** (`packageResolution.enabled: true`), empty `defaultGlobalRepos`, and `onboardingPrompt: "auto"`. A default file written by an older plugin version is upgraded once on SessionStart, and only while it still matches a shipped fingerprint exactly:
   - The older defaults that shipped **off** without `onboardingPrompt` are turned on, and `onboardingPrompt: "auto"` is added.
   - The older default that shipped **example repository keys** (`npm-virtual`, `docker-virtual`, …) is turned on, and those keys are checked the same way as a file an older plugin already turned on. A missing key, or one of another package type, is removed. A key that exists stays. A key that cannot be checked stays until a later session can check it. A key that existed, and later proves missing or the wrong type, is removed on that later session.
   - If an earlier plugin version already turned that file on, each example key is checked against Artifactory first, in the first session that can reach it. Keys that are missing or of another package type are removed. A shipped example key that Artifactory answers with HTTP 400 is missing: some servers use 400, not 404, for a repository that does not exist. Any other key that returns 400 is kept. Keys that exist keep routing; keys that cannot be checked (offline, 401/403, server error) stay and show as BLOCKED with that cause until a later session can check them. When some example keys are removed and some stay, the file records `packageResolution.scaffoldLineage` so a later session can still remove a kept example key that then proves missing. Changing anything else in that file, or replacing an example key, leaves it alone.
   - A default file you turned off (`enabled: false`) is never turned back on, apart from the exception in [Turning Agent Package Resolution off](#turning-agent-package-resolution-off-admins). The plugin also adds `"onboardingPrompt": "off"` to it (and drops any example keys), so no plugin version, older or newer, offers setup or changes it again.
   - Hand-edited and MDM configs are left alone, as is any file whose content does not match a shipped default.
3. When the offer gate is open (`onboardingPrompt: "auto"` or an untouched scaffold fingerprint) **and** at least one APR package type is missing from `defaultGlobalRepos` and not durably declined, SessionStart injects a short **onboarding nudge** directly into the agent's context (`additional_context` for Cursor, `additionalContext` for Claude Code, VS Code Copilot, and Codex) — **every supported harness gets it**; nothing is written to disk for the nudge itself. SessionStart injects it on every eligible session; the injected text itself instructs the agent to hold off raising it until a real package-manager install is happening, not on every unrelated chat. It names only the still-offerable types, so it only ever shrinks as types get bound or declined; it is injected fresh on every eligible SessionStart.
4. The offer is **per package type**, not one-time-and-done. **No** for one type runs `dismiss --type <t>`, which durably declines just that type in `~/.jfrog/skills-cache/apr-onboarding-v1.json` — other unbound, undeclined types stay offerable. **Yes** runs Consent Enable / `enable` for binding, which stops offering just the types that got bound. A bare `dismiss` (no `--type`) is the global escape hatch: it sets `onboardingPrompt: "off"` and durably silences every type until that config value changes.
5. Routing policy is injected when `packageResolution.enabled` is `true` **and** `jf` identity is usable (`routing`) **and** at least one package type is governed; with nothing governed, nothing is injected (only the onboarding offer, if open). Otherwise `pending` when enabled but `jf` is missing — including when `defaultGlobalRepos` is still empty.

This lets organizations **pre-deploy** their own `agents-conf.json` (via MDM, Ansible, fleet policy, etc.) **before** developers run the plugin. A pre-deployed file is never clobbered. The `onboardingPrompt` field is the **global** offer gate:

| `onboardingPrompt` | Behavior                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| `"off"`            | Never offer, for any type — global silence (bare `dismiss`, or admin-set)                              |
| `"auto"`           | Explicit opt-in — keep offering whichever types remain unbound and undeclined                          |
| absent             | Offer only when the file still matches a shipped scaffold fingerprint; a hand-edited file stays silent |

Per-type durable declines live in `~/.jfrog/skills-cache/apr-onboarding-v1.json` (not in `agents-conf.json`).

Throughout this guide, `~/.jfrog/...` means the current user-profile `.jfrog`
directory. On Windows, substitute `%USERPROFILE%\.jfrog\...`; the JSON schema
and filenames are identical on every platform.

### Windows verification (PowerShell)

Confirm that the executables and profile config are visible to the same
Windows user that launches the IDE. `jf` can be the native `jf.exe` or the
`jf.cmd` that `npm install -g jfrog-cli-v2-jf` puts on PATH. When PATH has
both, the hooks use the first `jf.exe`, even if npm's folder comes first. A
plain `jf` in the terminal, and the jfrog skills, take whichever comes first
(in PowerShell often npm's `jf.ps1`), so check the `jf` the hooks run:

```powershell
Get-Command node.exe
$jf = (Get-Command jf.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $jf) { $jf = (Get-Command jf.cmd -ErrorAction Stop | Select-Object -First 1).Source }
$jf
& $jf --version
& $jf config show
Test-Path "$env:USERPROFILE\.jfrog\agents-conf.json"
```

If that `jf.exe` is older than the one npm installed, update or remove it.

The resolver cache is
`%USERPROFILE%\.jfrog\skills-cache\package-resolution.json`, the eager-setup
receipt is
`%USERPROFILE%\.jfrog\skills-cache\package-setup-v2.json`, and hook logs are
written to `%USERPROFILE%\.jfrog\logs\agent-hooks.log`. After installing or
changing a hook, use `Ctrl+Shift+P` → **Developer: Reload Window** in Cursor,
start a new Claude Code or VS Code Copilot session, or restart Codex and
re-trust `/hooks` if the SessionStart command changed.

### Consent Enable (developer chat flow)

When the nudge fires, the agent walks the developer through enabling APR **in chat** (no hand-editing JSON):

1. Confirm `jf` is installed and has a usable server.
2. Ask **which package types** to govern (free text; default is not “all”).
3. Configure **one type at a time**. For each type, ask for an Artifactory **project key** or **repository** key/name (either is enough). Resolve with the base **`jfrog` skill** only through a bounded path — never list the catalog, all virtuals, or wildcards (`*-virtual`, `*<type>*`):
   - Repository given → `configure.mjs verify-repo` on that key only (ignore a project if also given).
   - Project given, no repository → one filtered call: that project + `type=virtual` + this `packageType`. 0 → ask again; 1 → bind; 2–10 → show name+key and ask; more than 10 → discard the payload and ask for the exact repository name.
   - Neither given → point-lookup `<type>-virtual`, `<type>-default`, then `<type>-release`. 0 hits → ask again; 1 → bind; 2–3 → ask among those keys only.
   - Query/auth errors are not “none found” — fix and retry the same bounded call. If the type never binds, leave it off and say so (suggest contacting an Artifactory admin). Verify every key with `configure.mjs verify-repo`. There is no discovery skill and no `configure.mjs discover`.
4. Enable and turn on zero-touch `autoSetup` for the bound types (no second auto-setup ask). `enable` **replaces** `defaultGlobalRepos` (it does not merge) — re-include already-bound types. `auto-setup` **replaces** `autoSetup` the same way. `enable` re-verifies keys fail-closed; the types just bound stop being offered, other unbound/undeclined types keep being offered:
   ```bash
   node <plugin>/modules/package-resolution/scripts/configure.mjs enable --repos '{"pypi":"pypi-virtual","go":"go-virtual"}'
   node <plugin>/modules/package-resolution/scripts/configure.mjs auto-setup --types '["pypi","go"]'
   ```
5. Load the in-session routing table and wait for setup: `JFROG_EAGER_SETUP_SYNC=1 node …/print-policy.mjs`. That stdout is the Package Resolution table for this chat. Do not install while the note says `setting up in the background`. Types that show as already set up must use the normal package-manager command (**no** `--registry` / `--index-url` / `GOPROXY=…`). Report pending/failed/conflict types as not ready; do not claim overall success unless every bound type set up.
6. Suggest starting a **new chat/session** so SessionStart injects the full routing table into context.

Other `configure.mjs` commands: `status [--json]` (includes `offerable`/`declined` type lists), `onboarding-procedure` (prints the full Consent Enable steps — the injected nudge only carries the short ask and points here), `verify-repo --type <t> --repo <k>`, `set-repo --type <t> --repo <k>` (see [Fixing a BLOCKED package type](#fixing-a-blocked-package-type)), `dismiss --type <t>` (per-type decline in `apr-onboarding-v1.json`), and bare `dismiss` (global silence via `onboardingPrompt: "off"`).

### Fixing a BLOCKED package type

When a `defaultGlobalRepos` key is missing on the server or is of another package type, the routing policy adds one **Repair** note under the BLOCKED lines. That note sends the agent to the `jfrog-setup-package-managers` skill, which lists your virtual repositories, asks you which one to use, and runs:

```bash
node <plugin>/modules/package-resolution/scripts/configure.mjs set-repo --type docker --repo corp-docker
node <plugin>/modules/package-resolution/scripts/print-policy.mjs
```

`set-repo` changes that one entry for every project on the machine. It refuses, and leaves the file as it was, when:

- the current key works in sessions (including a non-virtual repo of the right type, or a repo with no package type);
- the current key could not be checked (401/403, server error, unreachable): fix `jf` credentials or connectivity instead. An HTTP 400 is different: the server answered, but did not find or accept the key. Check that the default server is the right one (below); if it is, correct the key in `defaultGlobalRepos` by hand;
- the new key is not a virtual repository of that package type, or contains characters other than letters, digits, `.`, `_`, `-`;
- Agent Package Resolution is off, including under `JF_AGENT_PACKAGE_RESOLUTION_DISABLE=1`.

The keys carry no server: sessions check them on the `jf` default server, which the policy names in a **Checked on** line. When the keys exist on another JFrog server, `set-repo` is the wrong fix. Make that server the default (`jf config use <server-id>`), then run `print-policy.mjs`. For a missing key the policy tells the agent to ask you about this before any Repair. For an HTTP 400 there is no Repair: an **Other server?** line sends the agent to the setup skill's "Key on another server" section, which asks you about the server and keeps the key. The agent never switches servers itself.

### Usage telemetry

Agent Package Resolution may report a small usage event while you set it up or repair it, so JFrog can see how many setups and repairs succeed. It is sent like every [usage event](plugin-telemetry.md) and never carries a repository key, package type, path or user name. See [Telemetry](plugin-telemetry.md).

Opt out the same way as for all plugin telemetry: `JF_AGENT_TELEMETRY_DISABLE=1` or `DO_NOT_TRACK=1` in the environment, or `"telemetry": { "enabled": false }` in `~/.jfrog/agents-conf.json`. See [Turn telemetry off](plugin-telemetry.md#turn-telemetry-off). A plugin built from an unreleased checkout reports nothing unless `JF_AGENT_TELEMETRY_DEV=1` is set.

### Shipped default template

The plugin bundles a read-only template equivalent to:

```json
{
  "logLevel": "info",
  "packageResolution": {
    "enabled": true,
    "verifyRepos": true,
    "cacheTtlDays": 7,
    "onboardingPrompt": "auto",
    "defaultGlobalRepos": {},
    "autoSetup": []
  }
}
```

The empty map means no package types are governed yet — installs are not
rewritten to Artifactory until you add bindings. With `enabled: true`, SessionStart
can still inject a pending-mode advisory until `jf` is usable, and the onboarding
nudge may still offer to bind whichever types remain unbound and undeclined on
install intent. Add only the package types
and repository keys that exist on your JFrog Platform (via Consent Enable with
the `jfrog` skill + `verify-repo`, or manually — see
[Selective governance](#selective-governance-choose-which-package-types-to-route)).
With default `verifyRepos: true`, Consent Enable / `configure.mjs enable` accepts
keys Artifactory confirms as virtual repositories of the requested package type.

### Turning Agent Package Resolution off (admins)

> **Old default files are turned on once.** Plugin versions before the feature shipped on wrote a default file with `"enabled": false` and no `onboardingPrompt` (with example repository keys in v0.8, empty `defaultGlobalRepos` in later ones). The plugin turns such a file on once, because it cannot tell it apart from a file nobody touched; it also adds `"onboardingPrompt": "auto"`. For the v0.8 file, example keys that are missing or the wrong package type are removed, and a key that exists stays. Default files from v0.4–v0.7 are left as they are. If you set `enabled: false` on a newer default file (the one with `"onboardingPrompt": "auto"`), it stays off. Changing any other setting, such as adding `"onboardingPrompt": "off"`, also makes the file yours.

**Pick the option that matches how you manage machines:**

| Your situation | Do this | Result |
| -------------- | ------- | ------ |
| You push config with MDM / a golden image | Deploy your own `agents-conf.json` with `"enabled": false` | Durable off — your file is never overwritten or re-enabled |
| You only edited the plugin's auto-created file | Set `"enabled": false`; also set `"onboardingPrompt": "off"` to stop setup offers | Durable off — the plugin does not re-enable a default file you turned off. With `"onboardingPrompt": "off"` this also holds when an older JFrog plugin is installed next to it |
| You need an immediate, per-machine kill switch (CI, break-glass) | Set env var `JF_AGENT_PACKAGE_RESOLUTION_DISABLE=1` | Off for that process, even if the file says `enabled: true` |

**Recommended config for a durable off (works in every case):**

```json
{
  "packageResolution": {
    "enabled": false,
    "onboardingPrompt": "off"
  }
}
```

Setting **only** `"onboardingPrompt": "off"` stops the Consent Enable prompts but does **not** turn the feature off — leave `enabled: false` in place for that. See also [emergency disable](#environment-variable-emergency-disable) for the environment variable.

---

## Admin control: deploy `agents-conf.json` across your organization

Use standard endpoint management to place a consistent `agents-conf.json` on every developer machine.

**Typical rollout pattern:**

1. Build a golden `agents-conf.json` for your org (see [examples](#configuration-examples) below).
2. Deploy to `~/.jfrog/agents-conf.json` with your MDM or configuration management tool.
3. Ensure developers have a configured `jf` CLI (`jf config add`).
4. Ask developers to **start a new chat/session** after deployment (hooks run once per session).

**Tips for administrators**

| Goal                                             | Approach                                                                                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Enable Agent Package Resolution org-wide         | Set `"packageResolution": { "enabled": true, ... }` in the deployed file                                                                                     |
| Map to your Artifactory repos                    | Edit `defaultGlobalRepos` with your real repo keys                                                                                                           |
| Govern only some package types                   | List only those types in `defaultGlobalRepos` — others stay out of scope ([Selective governance](#selective-governance-choose-which-package-types-to-route)) |
| Auto-configure package managers at first session | Add types to `autoSetup` ([Zero-touch setup](#zero-touch-setup-autosetup))                                                                                   |
| Force all cached state to refresh                | Set `"cacheTtlDays": 0` (this also re-runs eligible zero-touch `jf setup` each session), or edit `agents-conf.json`                                          |
| Support troubleshooting                          | Set `"logLevel": "debug"` temporarily; logs go to `~/.jfrog/logs/agent-hooks.log`                                                                            |

---

## Operating modes

After enablement is resolved, Agent Package Resolution runs in one of three modes each session:

| Mode        | When                                                                 | What the developer sees                                                                                                                     |
| ----------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **off**     | `packageResolution.enabled` is not `true`, or disable env var is set | No routing/pending policy. If `enabled` is simply `false` and the offer gate is open, the eligible onboarding nudge can still be injected; the disable env var suppresses that too |
| **pending** | Enabled, but `jf` is missing or not configured                       | Advisory notice: routing is not ready, with setup steps and the governed package types                                                      |
| **routing** | Enabled and `jf` is installed with a usable configured server        | Full routing policy for the **governed** package types + resolved Artifactory URLs, when at least one type is governed; otherwise nothing (only the onboarding offer, if open). Optional zero-touch `jf setup` for types in `autoSetup` |

`pending` steers the agent and the developer toward setup (no governed installs
until `jf` is ready). Kernel-level blocks still come from Curation and durable
package-manager config; the injected **Decision order** is what the agent must
follow in every session.

In `routing` mode the injected policy covers **only the governed package types** (see [Selective governance](#selective-governance-choose-which-package-types-to-route)); package managers you do not govern are left untouched. If `autoSetup` lists **admin-declared** and resolved types, the plugin also runs `jf setup` for them in the background so their durable PM config is ready without manual steps (see [Zero-touch setup](#zero-touch-setup-autosetup)). Workspace-only types never run eager setup.

### Agent decision flow (routing mode)

The injected session template carries the canonical **Decision order** (same matrix the agent must follow).

**Do not conflate these three signals:**

| Signal                                                     | Meaning                                   | Written by                                       |
| ---------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------ |
| Resolved URL in the session table                          | Knows _where_ to route                    | Hook resolver                                    |
| Workspace binding (`.jfrog/local/package-resolution.json`) | Project recorded the repo decision        | Setup skill after `jf setup` — **not** autoSetup |
| Durable PM config (`~/.npmrc`, …)                          | Tool-native routing for indirect installs | `jf setup` via autoSetup **or** the setup skill  |

**Decision order (first match wins)** — mirrored in the injected template:

If the user asks to use a public registry or skip JFrog for a governed PM, apply step 7 **immediately**.

1. Unresolved table row → setup skill; never invent a URL.
2. Zero-touch status line (step rendered only when that line is present): `already set up` → normal command (trust PM config; **no** `--registry` / `--index-url` / `GOPROXY=…`); `setting up in the background` → **direct rewrite only** (no indirect until `already set up`).
3. Foreign-host conflict on the zero-touch status line → ask before `jf setup <pm>` (step rendered only when the line reports `left unchanged`).
4. Governed manifest present **and** workspace binding missing that type → setup skill **first**, then install (no rewrite-flag-only shortcut; Agent Guard bootstrap exempt). This is issue #91.
5. Binding present **or** no governed manifest → flag-based rewrite/trust; config-driven (maven/gradle/nuget) unbound → setup skill first.
6. 401/403 (even when an earlier step matched) → setup skill before any retry; never raw `npm login` / etc.
7. Public-registry / skip-JFrog ask → refuse; offer the next allowed Decision step.

The resolved URL table holds each URL **once**, with the rewrite flags for that type (`<URL>` stands for the row's URL). When no package type is governed, routing mode injects **no** policy text: every rule is scoped to governed types. Claude Code caps hook context at 10,000 characters and shows only the first 2,000 past that, so the policy stays under 8,500 characters even in the worst case (every type governed, a full setup status line).

### Agent hard rules (routing mode)

The injected `package-resolution.md` template includes hard rules the agent must follow for **governed** types only (in addition to the Decision order):

| Rule                  | Behavior                                                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Artifactory URLs only | Route governed installs through the resolved URL table — no public registries, mirrors, or CDNs                                                                                                                                 |
| CLI flags vs. chat    | If the user's **command** already includes a routing flag (`--registry`, `--index-url`, `GOPROXY=…`), surface the conflict and ask before changing it. Verbal requests in chat to skip JFrog routing do **not** override policy |
| Indirect installs     | Trust PM config; if missing, run the setup skill (unless zero-touch lists that PM as `already set up`)                                                                                                                          |
| Curation block        | Surface the server reason verbatim; do not retry another host                                                                                                                                                                   |
| Unresolved PM         | Decision step 1 (stated once there) — do not run the original command; invoke setup first                                                                                                                                                           |
| 401/403               | Decision step 6 — setup skill; never raw `docker login` / `npm login` / `pip config`                                                                                                                                            |
| No public bypass      | Decision step 7 — refuse; offer the **next allowed Decision step** (not a rewrite that step 4 forbids)                                                                                                                                            |
| No delegation bypass  | Refuse launching a child agent unless it receives trusted `sessionStart` injection of this policy; the refusal names the governed installs in the child's task                                                                                                                               |
| Agent Guard bootstrap | Exception to Decision steps 4 **and** 7: installing `@jfrog/agent-guard` alone may keep that package's specified registry even when a governed manifest is unbound                                                    |
| Helm                  | Setup is **login-only and OCI-only** (`jf setup helm` runs `helm registry login`; it writes no repo config and cannot add a classic `helm repo`). The resolved URL is `oci://<host>/<repoKey>` unless verify reports a classic `helm` repo (Artifactory reports OCI repos as `helmoci`; unverified repos default to OCI). Rewrite `helm pull\|install\|template oci://<public-host>/…` to `oci://<host>/<repoKey>/…`, never `helm repo add` a public URL (a classic repo needs `helm repo add <name> <url> --username <user> --password-stdin`), and before `helm dependency build\|update` rewrite `Chart.yaml` `dependencies[].repository` the same way (`oci://<public-host>/…` → `oci://<host>/<repoKey>/…`, keeping the upstream path) |
| Docker                | Setup is **login-only** (`jf setup docker` runs `docker login`; it does not redirect pulls) and routing is the **path method only** (`<host>/<repoKey>/<img>`). Rewrite every image reference — `pull`, `run`, `create`, Dockerfile/Containerfile `FROM` (`docker build`, `buildx`), compose `image:` — that is bare or points at a public host; leave `localhost` and private/internal hosts unchanged. Existing user files are never edited silently. If the Docker/Podman daemon is not running, setup records `daemon-unavailable` and retries next session |
| Manifest unbound      | Decision step 4 — durable `jf setup` + workspace binding before treating the install as done when a **governed** manifest is present and autoSetup did not already handle the PM                                                |

---

## Configuration reference

All keys are optional. Unknown keys are ignored.

### Top level

| Key        | Default | Description                                                                                               |
| ---------- | ------- | --------------------------------------------------------------------------------------------------------- |
| `logLevel` | `info`  | Hook log verbosity: `silent`, `debug`, `info`, `warn`, `error`. Log file: `~/.jfrog/logs/agent-hooks.log` |

### `telemetry`

| Key       | Default | Description                                                                                                                  |
| --------- | ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `enabled` | `true`  | `false`, or the string `"false"` in any letter case, turns plugin telemetry off; see [Plugin telemetry](plugin-telemetry.md) |

### `packageResolution`

| Key                  | Default      | Description                                                                                                                                                                                                                                                                       |
| -------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`            | `true`       | Shipped scaffold default. `true` turns Agent Package Resolution on for the user (subject to a usable `jf` config and the disable env var). Empty `defaultGlobalRepos` means no **admin** governed types yet; a resolved workspace overlay can still govern types in that project. |
| `verifyRepos`        | `true`       | When `true`, each repo key in `defaultGlobalRepos` **and** in the workspace overlay is verified against Artifactory before use                                                                                                                                                    |
| `cacheTtlDays`       | `7`          | Days to reuse a per-server result before re-checking. Governs **both** the verified repo snapshot and eager `jf setup` receipt. A snapshot where a configured key failed verification is re-checked after one hour instead, so a repository created on the server is picked up the same day. `0` always re-checks; use it only when deliberately avoiding all cached state.                                                                    |
| `defaultGlobalRepos` | See template | Map of package type → Artifactory **repository key**. These keys are the **admin** governed set (workspace overlay can add resolved types; see below). `configure.mjs enable --repos` **replaces** this map (it does not merge)                                                   |
| `autoSetup`          | `[]`         | **Admin-declared** types to auto-configure with `jf setup` at session start. Array of type names, or `true` for all admin types (not workspace-only). `configure.mjs auto-setup --types` **replaces** this list. See [Zero-touch setup](#zero-touch-setup-autosetup)              |

**Supported package types:** `npm`, `pypi`, `maven`, `gradle`, `go`, `docker`, `helm`, `nuget`.

**Governed vs. ungoverned.** A package type is **governed** when it is an
administrator key in `defaultGlobalRepos`, **or** a workspace
`.jfrog/local/package-resolution.json` key that **resolved** this session
(validated + verified when `verifyRepos` is on). A workspace file can override
the repository for an admin type or add a type. A workspace-only type that
fails verification is dropped (not shown, not blocked). Only governed types
appear in the injected policy:

- **Governed + resolved** — routed: a table row + rewrite rule. Eager `jf setup` (`autoSetup`) runs only when the type is **also** in `defaultGlobalRepos`.
- **Governed + unresolved** (admin-declared but the repo is missing or fails verification) — shown as `<no … repo resolved>` and blocked until setup, so a misconfiguration is never silently sent to a public registry.
- **Ungoverned** (not admin-declared and not a resolved workspace overlay) — **out of scope**: omitted from the policy entirely.

### Repo resolution order (per package type)

1. **Workspace overlay** — `.jfrog/local/package-resolution.json` in the project (if present)
2. **Cached snapshot** — `~/.jfrog/skills-cache/package-resolution.json` (per JFrog server, respects TTL)
3. **Admin defaults** — `defaultGlobalRepos` in `agents-conf.json` (on cache miss or stale cache)

---

## Selective governance: choose which package types to route

Agent Package Resolution governs **only the package types you declare**. This lets you onboard incrementally — start with, say, `pypi` and `npm`, and leave `docker`, `go`, and everything else untouched until you are ready.

- **To govern a type org-wide**, add it to `defaultGlobalRepos`.
- **To govern a type in one project**, add a supported key in `.jfrog/local/package-resolution.json` (Artifactory verification only when `verifyRepos` is on). That type is in policy for the session; it is **not** autoSetup-eligible.
- **To leave a type alone**, don't declare it in either place. Ungoverned types never appear in the injected policy and the agent installs them normally, with no JFrog routing and no "unresolved" blocking.

Example — govern only PyPI, leave Docker (and the rest) alone:

```json
{
  "packageResolution": {
    "enabled": true,
    "defaultGlobalRepos": {
      "pypi": "corp-pypi-virtual"
    }
  }
}
```

A workspace can override an administrator-approved repository key for its own
checkout. The override is verified when `verifyRepos` is enabled:

```json
{
  "repositories": {
    "pypi": "team-pypi-virtual"
  }
}
```

With the two files above, that project still governs only `pypi`, but resolves it
through `team-pypi-virtual`; everything else stays out of scope. Adding another
validated key in the workspace file (for example `"npm": "team-npm-virtual"`)
would govern npm **in that project only**, without running eager `jf setup` for it.

---

## Zero-touch setup: `autoSetup`

Without `autoSetup`, the injected Decision order still applies: when a governed
project manifest is present and there is no workspace binding, the agent must
run `jfrog-setup-package-managers` (durable `jf setup`) **before** treating a
direct install as done — a rewrite-flag install alone is not enough. With
`autoSetup`, the plugin performs that `jf setup` **automatically at session
start** for the types you choose (and the session note marks them as already
set up / setting up), so a developer's first session already resolves indirect
installs (`npx`, `pip install -r`, postinstall scripts) through Artifactory
without forcing the skill again.

```json
{
  "packageResolution": {
    "enabled": true,
    "defaultGlobalRepos": {
      "npm": "corp-npm-virtual",
      "pypi": "corp-pypi-virtual"
    },
    "autoSetup": ["pypi"]
  }
}
```

- `autoSetup` is a **list of type names**, or `true` to mean "all **admin-declared** types" (not workspace-only).
- It is **repo-agnostic**: setup targets whatever repo actually resolves for that type this session (a workspace override of an admin type wins over the org default).
- Only types that are **in `defaultGlobalRepos` and resolved** are eligible. Workspace-only types are skipped even when `autoSetup` is `true`. Names that aren't admin-declared are ignored (logged as a warning).
- For each eligible type, the plugin runs `jf setup` for **every client tool in that type's family** that the installed CLI supports and that is present on PATH (e.g. `pypi` → pip, pipenv, uv; `npm` → npm, pnpm, yarn). Yarn is set up only for Yarn Classic (v1), which keeps its registry in the user-wide `~/.yarnrc`; for Yarn 2+ (Berry) or an unknown version it is skipped and logged, because Berry ignores `~/.yarnrc` (it reads `~/.yarnrc.yml`, project `.yarnrc.yml` files and `YARN_*` variables) and `jf setup yarn` only writes the Classic keys; Berry support in `jf setup yarn` is an upstream gap (jfrog-cli-artifactory). Berry installs are routed per command with `YARN_NPM_REGISTRY_SERVER` and `YARN_NPM_ALWAYS_AUTH=true`; the token comes from the user's own `npmAuthToken` in `~/.yarnrc.yml`, never from a command line. Yarn is never listed as `already set up`: Yarn 1 sends the token for unscoped packages only with `always-auth` (read from `~/.npmrc` or the environment, never `~/.yarnrc`), so every Classic command carries `npm_config_always_auth=true` and the note lists yarn on the `route per command` line, together with any root that a Berry marker, a project `.npmrc` or `.yarnrc` registry, `npm_config_registry`, or a `yarn.lock` on another host takes out of reach of `~/.yarnrc`. Corepack's own download of the pinned Yarn is outside this routing; if it fails, the agent tells the user. Missing binaries are skipped with a warning (no failed receipt) and listed in the zero-touch note. `pip` requires `pip3`/`pip` on PATH (`jf setup pip` runs `pip config set`). `maven` and `gradle` are separate governed types and are not PATH-gated — `jf setup` only writes `~/.m2/settings.xml` / a Gradle init script (wrapper-only projects still get config). On Windows, PATH lookup also honors `PATHEXT` (`.cmd`, `.exe`, …).
- Poetry is never set up automatically. `jf setup poetry` stores only credentials and a named repository in Poetry's own settings, and Poetry has no global default index, so its installs keep going to PyPI until the project's `pyproject.toml` declares that repository as a source. When `pypi` is governed and resolved and a workspace root is a Poetry project (`poetry.lock`, a `[tool.poetry]` table, or a `[build-system]` that requires `poetry-core`), the session policy gets a **Poetry** section: the agent runs `poetry source add --priority=primary <repo-key> <URL>` (Poetry 1.5 or later), says it edited `pyproject.toml`, and gets credentials through the setup skill (`jf setup poetry`). The agent asks before it removes or replaces any other source that is not `explicit` (an existing `pypi`/`pypi.org` source, a mirror, or a same-named source with another URL or priority) and stops on no; a repo key of `pypi` (a name Poetry reserves) or a platform URL that is not `https://` makes the agent stop instead, and after a source change the agent runs `poetry lock` (`poetry lock --no-update` on Poetry 1.x) when `poetry.lock` exists (sources are part of its hash). A Poetry project in a subdirectory of a workspace root is not detected.
- `jf setup` mutates **user-global** PM config (`~/.npmrc`, `~/.docker/config.json`, …). It runs **off the critical path** in a background worker, so the session's instructions are still injected immediately — the 7-second session-start budget is never at risk.
- Runs are **idempotent**: a receipt at `~/.jfrog/skills-cache/package-setup-v2.json` (schema `2`, keyed by server + **package-manager token**, e.g. `pip` / `uv`) records each result — success **or** failure — and it is trusted for `cacheTtlDays`. A re-run is triggered by a changed repo key, a different server, or an expired TTL; a fresh result (within the TTL) is skipped. The v2 file is separate from legacy `package-setup.json` (schema 1) so older plugin builds cannot thrash the ledger; first run after upgrade starts empty and re-fills via idempotent `jf setup`.
- `jf setup` validates the repo itself; a bad repo or missing permission is recorded as a **failure** for that PM and, crucially, is **not** retried every session — it is deferred until the `cacheTtlDays` window elapses (self-heals if you create/fix the repo server-side) or retried immediately when you correct the repo key or switch servers. The failure is surfaced in the next session's note, and advisory routing always still applies.
- **Foreign-host conflict:** when an existing PM config already points at a **different** Artifactory (or public registry) host, zero-touch **skips** that package manager — it is left unchanged (no silent overwrite). The session note lists each skipped tool with `existingHost → targetHost` and instructs the agent to ask _"Switch to this JFrog instance?"_ before running explicit `jf setup <package-manager>` (with `--server-id` / `--repo` as needed) **only** for the tools the user approves — not bare `jf setup`. Explicit `jf setup` from the user or skill can still overwrite after confirmation.

**Prerequisite:** eager setup only runs in `routing` mode (a configured `jf` server). In `pending` mode nothing is auto-configured; once `jf` is configured, running the refresh command (`node <plugin>/modules/package-resolution/scripts/print-policy.mjs`) triggers eager setup exactly as a fresh session would — no restart needed.

During **Consent Enable**, the agent sets `autoSetup` for the types just configured via `configure.mjs auto-setup --types '[…]'` (no separate second ask), then runs `JFROG_EAGER_SETUP_SYNC=1 node …/print-policy.mjs` so setup finishes in that turn. Types that show as already set up must later install without rewrite flags. Admins can also pre-deploy `autoSetup` in `agents-conf.json` as shown above.

---

## Configuration examples

### Enable Agent Package Resolution with your repository keys

```json
{
  "logLevel": "info",
  "packageResolution": {
    "enabled": true,
    "verifyRepos": true,
    "cacheTtlDays": 7,
    "defaultGlobalRepos": {
      "npm": "corp-npm-virtual",
      "pypi": "corp-pypi-virtual",
      "maven": "corp-maven-virtual",
      "gradle": "corp-gradle-virtual",
      "go": "corp-go-virtual",
      "docker": "art-docker",
      "helm": "corp-helm-local",
      "nuget": "corp-nuget-virtual"
    }
  }
}
```

Deploy this file to `~/.jfrog/agents-conf.json` on developer machines, then have users start a **new agent session**.

### npm and Docker only (minimal rollout)

```json
{
  "packageResolution": {
    "enabled": true,
    "defaultGlobalRepos": {
      "npm": "npm-virtual",
      "docker": "docker-virtual"
    }
  }
}
```

Only `npm` and `docker` are governed here. All other package types are **out of scope** — the agent installs them normally with no JFrog routing until you add them to the map. See [Selective governance](#selective-governance-choose-which-package-types-to-route).

### Debug logging for support

```json
{
  "logLevel": "debug",
  "packageResolution": {
    "enabled": true
  }
}
```

Inspect `~/.jfrog/logs/agent-hooks.log` on the developer machine. Return to `"logLevel": "info"` after troubleshooting.

---

## Environment variable: emergency disable

Organizations can force Agent Package Resolution **off** for a process without editing `agents-conf.json`. This is useful for CI images, break-glass support, or temporary rollback.

| Variable                              | Value | Effect                                                                                                               |
| ------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------- |
| `JF_AGENT_PACKAGE_RESOLUTION_DISABLE` | `1`   | Agent Package Resolution stays **off** for that IDE/terminal process, even if `agents-conf.json` has `enabled: true` |

**Precedence (enablement):**

1. `JF_AGENT_PACKAGE_RESOLUTION_DISABLE=1` → **off**
2. `packageResolution.enabled: true` in `agents-conf.json` → **on** (if `jf` / auth allows)
3. Otherwise → **off** (explicit `enabled: false`, or a hand-edited file that is not the shipped scaffold)

### macOS / Linux (Zsh or Bash)

Add to the IDE launch environment or shell profile:

```bash
export JF_AGENT_PACKAGE_RESOLUTION_DISABLE=1
```

Restart the coding assistant after changing environment variables.

### Windows (PowerShell — user scope)

```powershell
[Environment]::SetEnvironmentVariable("JF_AGENT_PACKAGE_RESOLUTION_DISABLE", "1", "User")
```

Restart the IDE completely so it inherits the new value.

> **Note:** Removing the variable (or setting it to anything other than `1`) restores file-based enablement from `agents-conf.json`.

### Optional: platform URL hint (`JFROG_PLATFORM_URL`)

When `jf` is missing or unconfigured, the hook injects a “routing not ready” notice. If `JFROG_PLATFORM_URL` is set in the **IDE launch environment**, that value is included in the notice as a setup hint (which hostname to use with `jf config add`).

This variable is **not** a substitute for `jf config`. It does not supply credentials and does not move the session into **routing** mode. `JFROG_ACCESS_TOKEN` and `JFROG_URL` are likewise **not** used for Agent Package Resolution identity.

---

## Workspace-level repository overrides

Developers (or project templates) can override global defaults for a specific repository checkout:

**File:** `<workspace>/.jfrog/local/package-resolution.json`

```json
{
  "repositories": {
    "npm": "team-npm-virtual",
    "pypi": "team-pypi-virtual"
  }
}
```

Workspace values win over `agents-conf.json` for matching types during that session. Use this for mono-repo or team-specific repo keys without changing the org-wide `agents-conf.json`.

---

## Confirm it's installed

The hooks live inside the plugin. You won't find them in `~/.claude/settings.json`, `~/.claude/hooks/`, or `~/.cursor/hooks.json`.

1. **Restart the agent or open a new chat** after installing or updating the plugin. The hook runs only at session start, so it does nothing until then.
2. **Check the status file.** Every session start rewrites `~/.jfrog/skills-cache/apr-status-v1.json`:
   - `lastFiredAt` — the last time the hook ran.
   - `mode` — `routing`, `pending`, or `off`. In `pending`, `cause` says why the JFrog CLI identity isn't usable: `jf-not-installed`, `jf-not-configured`, `jf-unsupported-auth`, `jf-auth-failed` (token rejected), or `insecure-url`.
   - `types` — empty unless `mode` is `routing`. In routing, each governed package type with its resolved repository (`null` when it couldn't be resolved) and, under `setup`, the `jf setup` result per package manager as recorded when the session started. A setup still running in the background shows up in the next session's file.

   No file means the hook hasn't run since install (restart the agent), `JF_AGENT_PACKAGE_RESOLUTION_DISABLE=1` is set, or the file couldn't be written (a WARN in `~/.jfrog/logs/agent-hooks.log` says why).
3. **On first use**, when a package type isn't set up yet, the agent tells you "JFrog Agent Package Resolution is installed on this machine" the first time it's about to install that type, and offers to set it up.

The status file records what APR did. It doesn't re-check your package-manager configuration, so a registry changed by hand after setup still shows the original result.

---

## Troubleshooting

| Symptom                                 | What to check                                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Not sure the plugin is running          | See [Confirm it's installed](#confirm-its-installed): restart the agent, then check `lastFiredAt` and `mode` in `~/.jfrog/skills-cache/apr-status-v1.json`                                                                                                                                                                                                   |
| No routing policy in the agent          | `packageResolution.enabled` is `true` in `~/.jfrog/agents-conf.json`, then run `node <plugin>/modules/package-resolution/scripts/print-policy.mjs` to load the policy                                                                                                                                                                                          |
| “Routing not ready” notice              | Install and configure `jf` (`jf config add`). Env vars alone (`JFROG_ACCESS_TOKEN`, `JFROG_URL`) will **not** clear this. Optional: set `JFROG_PLATFORM_URL` so the notice shows your platform hostname. After configuring `jf`, run the notice's refresh command (`node <plugin>/modules/package-resolution/scripts/print-policy.mjs`) or start a new session |
| Policy still off despite enabled config | `JF_AGENT_PACKAGE_RESOLUTION_DISABLE=1` in the IDE environment                                                                                                                                                                                                                                                                                                 |
| `enabled: false` keeps turning back on  | Update **every** JFrog plugin on the machine (Claude Code, Cursor, VS Code Copilot, Codex): they share this file, and an older one still turns it back on each session. Until all are updated, set both `"enabled": false` and `"onboardingPrompt": "off"` — every plugin version leaves that file off. To stop it on one machine right away, set `JF_AGENT_PACKAGE_RESOLUTION_DISABLE=1` |
| `<type> is BLOCKED — not routed`        | An admin `defaultGlobalRepos` key failed verification; the line names the cause. Missing or wrong package type: follow the policy's **Repair** note (pick a virtual repo, the agent runs `configure.mjs set-repo`) — see [Fixing a BLOCKED package type](#fixing-a-blocked-package-type). 401/403 or unreachable: fix `jf` credentials or connectivity; the key is kept. A failed key is re-checked after about an hour. Example keys (`npm-virtual`, `docker-virtual`, …) from an old plugin default are removed once a session can confirm they are missing, including when Artifactory answers HTTP 400 for that example key. A 400 on any other key is kept. A **Checked on** line names the `jf` default server the keys were checked on; the keys carry no server, so if they live on another JFrog server every type blocks: make that server the default (`jf config use <server-id>`) |
| Wrong repository URLs                   | Verify `defaultGlobalRepos` keys exist on your Platform; check `verifyRepos` and `~/.jfrog/skills-cache/package-resolution.json`                                                                                                                                                                                                                               |
| Invalid config ignored                  | Malformed JSON logs a **WARN** in `~/.jfrog/logs/agent-hooks.log` and falls back to the shipped template defaults (`enabled: true`, empty bindings)                                                                                                                                                                                                            |
| A governed type isn't in the policy     | Admin types come from `defaultGlobalRepos`. Workspace-only types appear only when the overlay key is supported (and verified when `verifyRepos` is on); a failed workspace-only key is dropped                                                                                                                                                                 |
| `autoSetup` type not auto-configured    | Must be **admin-declared** + resolved and in `routing` mode (workspace-only types never run eager `jf setup`); check `~/.jfrog/logs/agent-hooks.log` for the `jf setup` result and `~/.jfrog/skills-cache/package-setup-v2.json` for the recorded status. If another session holds the setup lock, the note says setup is deferred until the next session      |
| Re-run an eager `jf setup`              | Change the repo key (or server), delete the PM's entry (e.g. `pip`, `uv`) in `~/.jfrog/skills-cache/package-setup-v2.json` (or the whole file), or wait for `cacheTtlDays` to expire                                                                                                                                                                           |
| A bad repo keeps retrying every session | Fixed in current behavior — a failed `jf setup` is deferred for `cacheTtlDays` instead of retried each session. Correct the repo key to retry immediately, or fix the repo/permission in Artifactory (it self-heals after the TTL)                                                                                                                             |
| No policy when an agent orchestrator launches the agent | Some orchestrators start Claude Code or Codex with isolated settings and a filtered environment, so the JFrog plugin's hooks never run and `lastFiredAt` in `~/.jfrog/skills-cache/apr-status-v1.json` does not move. Example, NVIDIA NeMo Fabric (`github.com/NVIDIA/NeMo-Fabric`) as of commit `f749ece`: its Claude adapter loads no Claude Code settings unless `harness.settings.setting_sources` names them (default `[]`), so add `user` to load the settings where the plugin is enabled; its Codex adapter uses a private temporary `CODEX_HOME` for API-key login (`api_key_env`) or explicit skills, and a Fabric-managed one for non-OpenAI providers, so the JFrog plugin and hooks under your usual `CODEX_HOME` (default `~/.codex`) are not loaded; a cached Codex login with an OpenAI model keeps your `CODEX_HOME`; both adapters blank every parent variable outside their allowlist, including `NODE_EXTRA_CA_CERTS`, `npm_config_*`, `JFROG_*` and `JF_*` (for example `JF_AGENT_PACKAGE_RESOLUTION_DISABLE`), so forward the ones you need with `environment.env_names`. `HOME` and the proxy variables are kept |
| Reset to shipped defaults               | Delete `~/.jfrog/agents-conf.json` and start a new session (template is recopied). Optionally delete `~/.jfrog/skills-cache/package-resolution.json` and `~/.jfrog/skills-cache/package-setup-v2.json` to clear cached snapshots + setup receipts                                                                                                              |

---

## Related documentation

- [JFrog Plugins overview](https://docs.jfrog.com/ai-ml/docs/jfrog-plugins)
- [Install JFrog Plugin for Cursor](https://docs.jfrog.com/ai-ml/docs/install-jfrog-plugin-for-cursor)
- [Install JFrog Plugin for Claude Code](https://docs.jfrog.com/ai-ml/docs/install-jfrog-plugin-for-claude-code)
- [Install JFrog Plugin for VS Code](https://docs.jfrog.com/ai-ml/docs/install-jfrog-plugin-for-vs-code)
- [Install JFrog Plugin for Codex](https://github.com/jfrog/codex-plugin#installation)
- [Use the MCP Registry with Agent Guard](https://docs.jfrog.com/ai-ml/docs/configure-coding-agents)
