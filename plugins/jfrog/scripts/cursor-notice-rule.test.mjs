// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ruleBody, sessionStartAnswer } from "./cursor-notice-rule.mjs";

const SCRIPT = fileURLToPath(new URL("./cursor-notice-rule.mjs", import.meta.url));

test("sends the shipped rule's body, without its front matter", () => {
  const body = JSON.parse(sessionStartAnswer()).additional_context;
  assert.ok(body.startsWith("JFrog Agent Guard is the governance hook"));
  assert.ok(!body.includes("alwaysApply"));
});

test("prints the answer when run as the hook", () => {
  const out = execFileSync(process.execPath, [SCRIPT], { encoding: "utf8" });
  assert.equal(out, sessionStartAnswer());
  assert.ok(JSON.parse(out).additional_context);
});

test("strips only the leading front matter", () => {
  for (const [name, text, body] of [
    ["LF", "---\na: 1\n---\nBody\n---\nkept\n", "Body\n---\nkept"],
    ["CRLF", "---\r\na: 1\r\n---\r\nBody\r\n", "Body"],
    ["empty block", "---\n---\nBody\n", "Body"],
    ["block at end of file", "---\na: 1\n---", ""],
    ["no front matter", "No front matter", "No front matter"],
  ]) {
    assert.equal(ruleBody(text), body, name);
  }
});

test("answers {} when the rule file is missing or empty", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "notice-rule-"));
  assert.equal(sessionStartAnswer(path.join(dir, "missing.mdc")), "{}");
  const empty = path.join(dir, "empty.mdc");
  writeFileSync(empty, "---\nalwaysApply: true\n---\n");
  assert.equal(sessionStartAnswer(empty), "{}");
});
