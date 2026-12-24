// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0

const BUILT_IN = new Set(["CURSOR_PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT", "workspaceFolder", "workspaceFolderBasename", "userHome", "pathSeparator"]);

// Cursor requires the manifest to declare every ${VAR} from mcp.json under "variables", so that
// a team can enter its value: https://docs.grok.com/build/agents-window/reference/plugins#variables
export function undeclaredMcpVariables(mcp, manifest) {
  const declared = manifest.variables?.properties ?? {};
  const names = [...JSON.stringify(mcp).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g)].map((match) => match[1]);
  return [...new Set(names)].filter((name) => !BUILT_IN.has(name) && !Object.hasOwn(declared, name));
}
