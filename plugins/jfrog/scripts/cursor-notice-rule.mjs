#!/usr/bin/env node
// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0
//
// Cursor sessionStart hook: adds the Agent Guard notice rule
// (rules/jfrog-agent-guard-notices.mdc) to the session's context.
//
// Cursor puts the warn notice that agent-guard returns on preToolUse inside
// the Read's result, where the model treats it as file content unless a rule
// says otherwise. The plugin ships that rule under rules/, but the Cursor CLI
// does not load a plugin's rules, so this hook sends the same text as
// additional_context. The rule file is the only copy of the text.
//
// stdout: {"additional_context": "<rule body>"}, or "{}" when the rule file is
// missing or empty. Never exits non-zero: a failure must not break the session.

import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { isMainEntry } from "../modules/core/entry.mjs";

export const RULE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "rules",
  "jfrog-agent-guard-notices.mdc",
);

/**
 * The rule's body: the file without its front matter.
 * @param {string} text
 * @returns {string}
 */
export function ruleBody(text) {
  return text.replace(/^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/, "").trim();
}

/**
 * The hook's answer for the rule file at rulePath.
 * @param {string} [rulePath]
 * @returns {string}
 */
export function sessionStartAnswer(rulePath = RULE_PATH) {
  let body;
  try {
    body = ruleBody(readFileSync(rulePath, "utf8"));
  } catch {
    return "{}";
  }
  return body ? JSON.stringify({ additional_context: body }) : "{}";
}

if (isMainEntry(import.meta.url)) {
  process.stdout.write(sessionStartAnswer());
}
