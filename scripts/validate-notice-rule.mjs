#!/usr/bin/env node
// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0

// Fails when the plugin's notices rule drifts from the copy in the pinned Agent Guard package.
// The rule tells the agent how to show the notice Agent Guard writes, so the two must match the
// version the hooks actually run: GOVERNANCE_AGENT_GUARD_VERSION in the vendored module.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { GOVERNANCE_AGENT_GUARD_SPEC } from "../plugins/jfrog/modules/core/agent-guard-version.mjs";
import { isMainEntry } from "../plugins/jfrog/modules/core/entry.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const RELEASES_REGISTRY = "https://releases.jfrog.io/artifactory/api/npm/coding-agents-npm/";
const RULE_NAME = "jfrog-agent-guard-notices.mdc";
export const SHIPPED_RULE = path.join(repoRoot, "plugins", "jfrog", "rules", RULE_NAME);

// packageRoot is the extracted npm tarball (its `package/` directory).
export function checkNoticeRule(packageRoot, shippedRulePath, spec) {
  const packageRule = path.join(packageRoot, "cursor", RULE_NAME);
  if (!existsSync(packageRule)) {
    return { ok: false, message: `${spec} does not ship cursor/${RULE_NAME}. Pin a version that does.` };
  }
  const expected = readFileSync(packageRule, "utf8").split("\n");
  const actual = readFileSync(shippedRulePath, "utf8").split("\n");
  const line = expected.findIndex((text, i) => text !== actual[i]);
  if (line === -1 && expected.length === actual.length) return { ok: true, message: `${RULE_NAME} matches ${spec}.` };
  const at = line === -1 ? expected.length : line;
  return {
    ok: false,
    message: `${RULE_NAME} differs from ${spec} at line ${at + 1}.\n` +
      `  package: ${JSON.stringify(expected[at] ?? "<end of file>")}\n` +
      `  plugin:  ${JSON.stringify(actual[at] ?? "<end of file>")}\n` +
      `Copy the package's rule into plugins/jfrog/rules/${RULE_NAME}.`,
  };
}

function packAndExtract(spec, dir) {
  const [packed] = JSON.parse(execFileSync("npm", ["pack", spec, "--registry", RELEASES_REGISTRY, "--pack-destination", dir, "--json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  execFileSync("tar", ["-xzf", path.join(dir, packed.filename), "-C", dir]);
  return path.join(dir, "package");
}

// Packs the pinned version, compares, prints the result and returns the exit code.
export function run(pack = packAndExtract) {
  const dir = mkdtempSync(path.join(tmpdir(), "notice-rule-"));
  try {
    const result = checkNoticeRule(pack(GOVERNANCE_AGENT_GUARD_SPEC, dir), SHIPPED_RULE, GOVERNANCE_AGENT_GUARD_SPEC);
    console.log(result.message);
    return result.ok ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (isMainEntry(import.meta.url)) process.exitCode = run();
