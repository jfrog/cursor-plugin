# Docker and Podman images through Artifactory

<!-- Owner: this file for the session policy. Twin: the Docker rules in the jfrog-skills setup skill. A change to a shared sentence is made in both repos; test/render-instruction.test.mjs pins the shared sentences here. -->

Read this before editing or running anything that names an image: `Dockerfile` /
`Containerfile`, compose files, `.devcontainer/devcontainer.json`, `docker build`,
`buildx`, `podman build`.
`<URL>` is the docker row's URL in the session policy's "Resolved URLs" table.
The policy's rules still apply: no public registry, a curation block is surfaced
verbatim, and an unresolved docker type means no docker commands.

## Prefix every image reference

Path method only: `<URL>/<img>` (the URL without `https://`). Drop a leading
PUBLIC host (`docker.io`, `ghcr.io`, `quay.io`, …) when you prefix.

Apply it in:

- `docker pull`, `run`, `create`; `podman pull`
- `FROM` in a Dockerfile, also under `docker build`, `buildx` and `podman build`
- a Containerfile `FROM`: same prefix rules
- compose `image:`
- `.devcontainer/devcontainer.json`

`docker build` is not an indirect install that trusts PM config: the build reads
`FROM` lines, so rewrite them.

## Leave these refs alone

`localhost`, `scratch`, build-stage names, and the JFrog host itself.
Private or internal hosts stay as-is. If unsure, resolve the host: a
private or loopback IP means internal, leave it.

## Existing files

Rewrite the commands you run and the lines you write. Do not edit a user's
existing Dockerfile, compose or devcontainer file silently; say what you changed.
