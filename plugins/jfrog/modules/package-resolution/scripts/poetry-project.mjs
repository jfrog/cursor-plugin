// Poetry project detection for the routing policy (ASP-143).
//
// `jf setup poetry` only stores credentials and a named repo in Poetry's own
// user-wide settings. Poetry has no global default index, so installs keep
// going to PyPI until the project's `pyproject.toml` declares that repo as a
// source. APR therefore never auto-runs `jf setup poetry`; for a Poetry
// project the policy instead tells the agent to add the source in the open.
//
// A workspace root counts as a Poetry project when any of these hold:
//   1. `poetry.lock` exists
//   2. `pyproject.toml` has a `[tool.poetry]` table (or a `[tool.poetry.*]`
//      sub-table)
//   3. `pyproject.toml` `[build-system]` `requires` names `poetry-core`
//      (or the legacy `poetry`), in any PEP 503 spelling (`poetry_core`,
//      `poetry.core`, any case)
//
// Only the workspace roots themselves are checked, like yarn-flavor.mjs: a
// Poetry project in a subdirectory of a root gets no Poetry section.
//
// Pure file reads, no process spawn, never throws.

import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { scanToml } from "./toml-lite.mjs";

// A pyproject larger than this is not read: it is not a normal project file.
const MAX_PYPROJECT_BYTES = 1024 * 1024;

// Requirement names are compared in PEP 503 normal form.
const POETRY_BUILD_REQUIREMENTS = new Set(["poetry-core", "poetry"]);

/** Whether a requirement string names poetry-core (or the legacy poetry). */
function isPoetryRequirement(requirement) {
  const name = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(requirement)?.[1];
  return (
    !!name &&
    POETRY_BUILD_REQUIREMENTS.has(name.toLowerCase().replace(/[-_.]+/g, "-"))
  );
}

const inToolPoetry = (keyPath) =>
  keyPath[0] === "tool" && keyPath[1] === "poetry";

/**
 * True when the `pyproject.toml` text marks a Poetry project: a `tool.poetry`
 * table or key, or a `build-system.requires` array naming poetry-core. The
 * text is scanned as TOML (quoted keys, dotted keys, every string form), so a
 * header-looking line inside a string is not a marker.
 * @param {string} text
 * @returns {boolean}
 */
export function pyprojectIsPoetry(text) {
  if (typeof text !== "string" || !text) return false;
  for (const table of scanToml(text).tables) {
    if (inToolPoetry(table.path)) return true;
    for (const entry of table.entries) {
      const full = [...table.path, ...entry.key];
      if (inToolPoetry(full)) return true;
      if (
        entry.kind === "array" &&
        full.length === 2 &&
        full[0] === "build-system" &&
        full[1] === "requires" &&
        entry.values.some(isPoetryRequirement)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * True when one workspace root holds a Poetry project.
 * @param {string} root
 * @returns {boolean}
 */
export function isPoetryProjectRoot(root) {
  try {
    if (existsSync(path.join(root, "poetry.lock"))) return true;
    const file = path.join(root, "pyproject.toml");
    if (!existsSync(file)) return false;
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_PYPROJECT_BYTES) return false;
    return pyprojectIsPoetry(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

/**
 * True when any of the workspace roots holds a Poetry project.
 * @param {string[] | undefined} roots
 * @returns {boolean}
 */
export function detectPoetryProject(roots) {
  return (roots ?? []).some(
    (r) => typeof r === "string" && r && isPoetryProjectRoot(r),
  );
}
