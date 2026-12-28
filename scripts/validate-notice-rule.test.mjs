// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { GOVERNANCE_AGENT_GUARD_SPEC } from "../plugins/jfrog/modules/core/agent-guard-version.mjs";
import { checkNoticeRule, run, SHIPPED_RULE } from "./validate-notice-rule.mjs";

const SPEC = "@jfrog/agent-guard@9.9.9";
const shipped = readFileSync(SHIPPED_RULE, "utf8");

function packageWith(rule) {
  const root = mkdtempSync(path.join(tmpdir(), "notice-rule-test-"));
  if (rule !== undefined) {
    mkdirSync(path.join(root, "cursor"));
    writeFileSync(path.join(root, "cursor", "jfrog-agent-guard-notices.mdc"), rule);
  }
  return root;
}

test("passes when the package ships the same rule", () => {
  assert.deepEqual(checkNoticeRule(packageWith(shipped), SHIPPED_RULE, SPEC).ok, true);
});

test("fails, naming the version, when the package has no rule", () => {
  const result = checkNoticeRule(packageWith(undefined), SHIPPED_RULE, SPEC);
  assert.equal(result.ok, false);
  assert.match(result.message, /@jfrog\/agent-guard@9\.9\.9 does not ship cursor\/jfrog-agent-guard-notices\.mdc/);
});

test("fails on drift, naming the first differing line", () => {
  for (const [name, rule, line] of [
    ["changed line", shipped.replace(/\n/, "\nedited\n"), 2],
    ["extra trailing line", `${shipped}extra\n`, shipped.split("\n").length],
    ["missing trailing line", shipped.slice(0, shipped.lastIndexOf("\n", shipped.length - 2) + 1), shipped.split("\n").length - 1],
    ["plugin has one more line", shipped.slice(0, -1), shipped.split("\n").length],
  ]) {
    const result = checkNoticeRule(packageWith(rule), SHIPPED_RULE, SPEC);
    assert.equal(result.ok, false, name);
    assert.match(result.message, new RegExp(`at line ${line}\\.`), name);
  }
});

test("the CLI packs the pinned governance version and exits 1 on drift, 0 on a match", (t) => {
  t.mock.method(console, "log", () => {});
  for (const [rule, code] of [[`${shipped}extra\n`, 1], [shipped, 0]]) {
    const specs = [];
    const exitCode = run((spec) => {
      specs.push(spec);
      return packageWith(rule);
    });
    assert.equal(exitCode, code);
    assert.deepEqual(specs, [GOVERNANCE_AGENT_GUARD_SPEC]);
  }
});
