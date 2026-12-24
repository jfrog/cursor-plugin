// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { undeclaredMcpVariables } from "./mcp-variables.mjs";

const read = (file) => JSON.parse(readFileSync(new URL(`../plugins/jfrog/${file}`, import.meta.url), "utf8"));
const withUrl = (url) => ({ mcpServers: { jfrog: { url } } });
const declares = (...names) => ({ variables: { properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])) } });

test("the shipped plugin declares every variable", () => {
  assert.deepEqual(undeclaredMcpVariables(read("mcp.json"), read(".cursor-plugin/plugin.json")), []);
});

test("an undeclared variable is reported once", () => {
  assert.deepEqual(undeclaredMcpVariables(withUrl("https://${HOST}/${HOST}"), {}), ["HOST"]);
});

test("a variable with a default must be declared too", () => {
  assert.deepEqual(undeclaredMcpVariables(withUrl("https://${HOST:-example.com}/mcp"), declares("OTHER")), ["HOST"]);
});

test("declared and built-in names pass", () => {
  assert.deepEqual(undeclaredMcpVariables(withUrl("https://${HOST}/mcp?dir=${workspaceFolder}"), declares("HOST")), []);
});
