// The Agent Guard versions the hooks use, in one place.

export const AGENT_GUARD_PACKAGE = "@jfrog/agent-guard";

// The version for MCP servers, in every harness. Change it only with the docs,
// the admin card and the skills.
export const MCP_AGENT_GUARD_VERSION = "1.35.0";

// The version skill governance, Local Shadow and pre-warm run. It can follow
// the latest release.
export const GOVERNANCE_AGENT_GUARD_VERSION = "1.35.0";
export const GOVERNANCE_AGENT_GUARD_SPEC = `${AGENT_GUARD_PACKAGE}@${GOVERNANCE_AGENT_GUARD_VERSION}`;

export function resolveAgentGuardSpec() {
  return `${AGENT_GUARD_PACKAGE}@${MCP_AGENT_GUARD_VERSION}`;
}
