// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { RULE_PATH, ruleBody, sessionStartAnswer } from "./cursor-notice-rule.mjs";

test("sends the shipped rule's body, without its front matter", () => {
  const answer = JSON.parse(sessionStartAnswer());
  const body = answer.additional_context;
  assert.ok(body.startsWith("JFrog Agent Guard is the governance hook"));
  assert.ok(!body.includes("alwaysApply"));
  assert.equal(body, readFileSync(RULE_PATH, "utf8").split("---\n").slice(2).join("---\n").trim());
});

test("strips only the leading front matter", () => {
  assert.equal(ruleBody("---\na: 1\n---\nBody\n---\nkept\n"), "Body\n---\nkept");
  assert.equal(ruleBody("No front matter"), "No front matter");
});

test("answers {} when the rule file is missing or empty", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "notice-rule-"));
  assert.equal(sessionStartAnswer(path.join(dir, "missing.mdc")), "{}");
  const empty = path.join(dir, "empty.mdc");
  writeFileSync(empty, "---\nalwaysApply: true\n---\n");
  assert.equal(sessionStartAnswer(empty), "{}");
});
