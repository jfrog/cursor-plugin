// Copyright (c) JFrog Ltd. 2026
// Licensed under the Apache License, Version 2.0
// https://www.apache.org/licenses/LICENSE-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { GOVERNANCE_AGENT_GUARD_SPEC } from "../plugins/jfrog/modules/core/agent-guard-version.mjs";
import { checkNoticeRule, run, SHIPPED_RULE } from "./validate-notice-rule.mjs";

const SCRIPT = fileURLToPath(new URL("./validate-notice-rule.mjs", import.meta.url));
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
  const log = t.mock.method(console, "log", () => {});
  for (const [rule, code, message] of [[`${shipped}extra\n`, 1, /differs from/], [shipped, 0, /matches/]]) {
    const specs = [];
    const exitCode = run((spec) => {
      specs.push(spec);
      return packageWith(rule);
    });
    assert.equal(exitCode, code);
    assert.deepEqual(specs, [GOVERNANCE_AGENT_GUARD_SPEC]);
    assert.match(log.mock.calls.at(-1).arguments[0], message);
  }
});

// A fake npm first on PATH hands the script a prepared tarball, so the real entry point runs offline.
test("run as a script, it packs the pinned version from the releases registry and exits 1 on drift", { skip: process.platform === "win32" }, (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "notice-rule-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const argsFile = path.join(root, "npm-args");
  mkdirSync(path.join(root, "package", "cursor"), { recursive: true });
  writeFileSync(path.join(root, "package", "cursor", "jfrog-agent-guard-notices.mdc"), `${shipped}extra\n`);
  spawnSync("tar", ["-czf", path.join(root, "pkg.tgz"), "-C", root, "package"]);
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "npm"), `#!/bin/sh
printf '%s\\n' "$@" > "${argsFile}"
while [ "$#" -gt 0 ]; do [ "$1" = --pack-destination ] && dest="$2"; shift; done
cp "${path.join(root, "pkg.tgz")}" "$dest/pkg.tgz" && echo '[{"filename":"pkg.tgz"}]'
`);
  chmodSync(path.join(bin, "npm"), 0o755);
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /differs from @jfrog\/agent-guard@/);
  const args = readFileSync(argsFile, "utf8").split("\n");
  assert.deepEqual(args.slice(0, 4), ["pack", GOVERNANCE_AGENT_GUARD_SPEC, "--registry", "https://releases.jfrog.io/artifactory/api/npm/coding-agents-npm/"]);
});
