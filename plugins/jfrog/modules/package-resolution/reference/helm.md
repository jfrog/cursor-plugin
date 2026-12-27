# Helm through Artifactory

<!-- Owner: this file for the session policy. Twin: the Helm rules in the jfrog-skills setup skill. A change to a shared sentence is made in both repos; test/render-instruction.test.mjs pins the shared sentences here. -->

Read this before `helm repo add`, before writing an `oci://` ref, and before
editing `Chart.yaml` `dependencies[].repository`.
`<URL>` is the helm row's URL in the session policy's "Resolved URLs" table. The
policy's rules still apply: no public registry or public `helm repo add`, a
curation block is surfaced verbatim.
Setup is login-only: `jf setup helm` runs `helm registry login` and writes no
repo config.

## OCI repo (`oci://<host>/<repoKey>`, the default)

Rewrite `oci://<public-host>/…` to `<URL>/…` in every `helm pull`, `install`,
`template` ref and in `Chart.yaml` `dependencies[].repository`, before
`helm dependency build` or `update`. Private or internal hosts stay as-is.

## Classic repo (`https://<host>/artifactory/<repoKey>/`)

A classic repo serves `index.yaml`, not OCI, and `jf setup helm` does not
authenticate it. Do not write `oci://` refs for it.

- The user runs `helm repo add <name> <URL> --username <user>` themselves, with
  their own Artifactory user. Helm prompts for the access token with hidden
  input; do not add `--password-stdin`, which reads stdin with no prompt and
  shows what is typed. Show the command with placeholders; never read, echo or store the
  secret. Tell the user Helm saves that credential in its `repositories.yaml`.
- Then use `<name>/<chart>`, and set each `Chart.yaml` `dependencies[].repository`
  to `<URL>` (or `@<name>`).
- Never `helm repo add` a public URL.
