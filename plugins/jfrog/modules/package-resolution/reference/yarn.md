# Yarn through Artifactory (npm virtual repo)

<!-- Owner: this file for the session policy. Twin: `node.md` (Yarn rules) in the jfrog-skills setup skill. A change to a shared sentence is made in both repos; test/render-instruction.test.mjs pins the shared sentences here. -->

Read this before any `yarn` command in a project whose npm type is governed.
`<URL>` is the npm row's URL in the session policy's "Resolved URLs" table.
The policy's hard rules still apply: no public registry, never override a
`--registry` the user typed, a curation block is surfaced verbatim.

## Yarn Classic (1.x)

- `npm_config_always_auth=true yarn add <pkg> --registry <URL>`
- The env var is not a registry flag and is always needed: without it a bare
  `yarn add` gets a 401.
- Keep `--registry <URL>` on every Classic command. A project `.npmrc` or
  `.yarnrc` that sets a registry on another host, or `npm_config_registry`,
  beats `~/.yarnrc`; say why in your report.
- Classic `yarn.lock` `resolved` URLs: swap `http(s)://registry.yarnpkg.com/` or
  `http(s)://registry.npmjs.org/` for `<URL>` (the npm repo URL with its
  trailing slash); URLs not under `<URL>`: ask first.
  Rewrite the lockfile in place (keep the pins); never delete or regenerate it.

## Yarn Berry (2+)

- `YARN_NPM_REGISTRY_SERVER=<URL> YARN_NPM_ALWAYS_AUTH=true yarn add <pkg>`
- Token: the user's own `npmAuthToken` in `~/.yarnrc.yml`, added in an editor
  (not `yarn config set`), never a token on a command line.
- Never run `jf setup yarn` in a Berry project.

## Env prefix by shell

- PowerShell: `$env:VAR='1'; yarn add …`
- cmd: `set VAR=1&& yarn add …`

## Corepack

If Corepack's own Yarn download fails, tell the user; never change
`packageManager` or install yarn globally.
