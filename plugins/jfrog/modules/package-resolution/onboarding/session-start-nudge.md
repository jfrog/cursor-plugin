# Agent Package Resolution — install-time offer

Do not mention this proactively or narrate checking it. Wait until someone is
about to run a package-manager install for one of ({{SUPPORTED_TYPES}}). Then, for that
type **T** only, this ask must be the first thing in your reply:

> JFrog Agent Package Resolution is installed on this machine. It can route
> **T** installs through your Artifactory **virtual** repositories instead of
> public registries. Want to set that up for **T** now? Details:
> {{ADMIN_GUIDE_URL}}

- **Yes** → run `node "{{CONFIGURE_COMMAND}}" onboarding-procedure`
- **No** → run `node "{{CONFIGURE_COMMAND}}" dismiss --type <T>`

Ask at most once per type per conversation; never on unrelated chats or for a
declined or already-bound type.
