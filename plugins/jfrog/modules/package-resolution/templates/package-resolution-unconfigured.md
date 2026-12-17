# Package Resolution — JFrog Artifactory routing is NOT READY

Your organization routes package installs through JFrog Artifactory, but routing
cannot run yet — {{CAUSE_INTRO}}. Package managers still point at **public**
registries.

{{GOVERNED_SCOPE}}

**Do not run governed installs** while routing is not ready — there is no Decision-order rewrite path yet. Tell the user routing is blocked and complete setup first.
Do not delegate governed installs to `agent -p` or another child either: refuse before launching and say the **JFrog Artifactory Package Resolution policy** blocks it. Name the governed install commands the child would run. A child prompt cannot replace trusted Package Resolution injection.

## Fix it

{{CAUSE_REMEDIATION}}

{{CAUSE_CHECKLIST}}

{{JFROG_PLATFORM_URL_HINT}} Read the **`jfrog-setup-package-managers`** skill (Step 0) and the base **`jfrog`** skill (`references/jfrog-login-flow.md`).

## After setup

Load the routing policy. Run this command:

```text
{{REFRESH_COMMAND}}
```

Its output **supersedes this NOT READY notice** (resolved URLs and rules); re-issue the install with it. Empty output means routing is off (`packageResolution.enabled` is not `true`) or no package type is governed: tell the user which applies.
