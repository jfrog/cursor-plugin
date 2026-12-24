// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0

const BUILT_IN = new Set(["CURSOR_PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT", "workspaceFolder", "workspaceFolderBasename", "userHome", "pathSeparator"]);

// Cursor requires the manifest to declare every ${VAR} from mcp.json under "variables", so that
// a team can enter its value: https://docs.grok.com/build/agents-window/reference/plugins#variables
// Our other plugins write variables as ${env:VAR} or <VAR>, which a team cannot fill in here, so
// anything left in a url that looks like a variable is an error too.
export function mcpVariableErrors(mcp, manifest) {
  const declared = manifest.variables?.properties ?? {};
  const variable = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^${}]*)?\}/g;
  const names = new Set([...JSON.stringify(mcp).matchAll(variable)].map((match) => match[1]));
  const errors = [...names]
    .filter((name) => !BUILT_IN.has(name) && !Object.hasOwn(declared, name))
    .map((name) => `mcp.json uses "\${${name}}" but plugin.json does not declare it under "variables".`);
  for (const [server, { url }] of Object.entries(mcp.mcpServers ?? {})) {
    if (typeof url === "string" && /[${}<>]/.test(url.replace(variable, ""))) {
      errors.push(`mcp.json server "${server}": write variables in the url as \${NAME}, found ${url}`);
    }
  }
  return errors;
}
