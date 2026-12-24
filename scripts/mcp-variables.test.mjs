// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { mcpVariableErrors } from "./mcp-variables.mjs";

const read = (file) => JSON.parse(readFileSync(new URL(`../plugins/jfrog/${file}`, import.meta.url), "utf8"));
const withUrl = (url) => ({ mcpServers: { jfrog: { url } } });
const undeclared = (name) => [`mcp.json uses "\${${name}}" but plugin.json does not declare it under "variables".`];
const declares = (...names) => ({ variables: { properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])) } });

test("the shipped plugin declares every variable", () => {
  assert.deepEqual(mcpVariableErrors(read("mcp.json"), read(".cursor-plugin/plugin.json")), []);
});

test("an undeclared variable is reported once", () => {
  assert.deepEqual(mcpVariableErrors(withUrl("https://${HOST}/${HOST}"), {}), undeclared("HOST"));
});

test("a variable with a default must be declared too", () => {
  assert.deepEqual(mcpVariableErrors(withUrl("https://${HOST:-example.com}/mcp"), declares("OTHER")), undeclared("HOST"));
});

test("declared and built-in names pass", () => {
  assert.deepEqual(mcpVariableErrors(withUrl("https://${HOST}/mcp?dir=${workspaceFolder}"), declares("HOST")), []);
});

for (const url of ["https://${env:HOST}/mcp", "https://$HOST/mcp", "https://<HOST>/mcp", "https://${HOST/mcp"]) {
  test(`another spelling is an error: ${url}`, () => {
    assert.deepEqual(mcpVariableErrors(withUrl(url), declares("HOST")), [
      `mcp.json server "jfrog": write variables in the url as \${NAME}, found ${url}`,
    ]);
  });
}

test("a variable nested in a default is an error", () => {
  const url = "https://${HOST:-${OTHER}}/mcp";
  assert.deepEqual(mcpVariableErrors(withUrl(url), declares("HOST")), [
    ...undeclared("OTHER"),
    `mcp.json server "jfrog": write variables in the url as \${NAME}, found ${url}`,
  ]);
});

test("the validator fails when the manifest declares no variables", (t) => {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(path.join(tmpdir(), "cursor-plugin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of [".cursor-plugin", "plugins"]) cpSync(path.join(repo, name), path.join(dir, name), { recursive: true });
  const { variables, ...manifest } = read(".cursor-plugin/plugin.json");
  writeFileSync(path.join(dir, "plugins/jfrog/.cursor-plugin/plugin.json"), JSON.stringify(manifest));

  const { status, stderr } = spawnSync(process.execPath, [path.join(repo, "scripts/validate-template.mjs")], { cwd: dir, encoding: "utf8" });
  assert.deepEqual({ status, stderr }, { status: 1, stderr: `Validation failed:\n- jfrog: ${undeclared("JFROG_PLATFORM_URL")[0]}\n` });
});
