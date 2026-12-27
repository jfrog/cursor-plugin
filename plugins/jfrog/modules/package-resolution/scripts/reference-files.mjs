// On-demand reference files for the package-resolution policy (ASP-222).
//
// The SessionStart policy is capped by the harness (Claude Code: 10,000
// characters; past it the agent gets only the first 2,000). Long, rarely
// needed guidance therefore lives in `modules/package-resolution/reference/`
// and the policy carries a one-line pointer with an absolute path, the same way
// the setup skill keeps its detail in `references/`.
//
// Safety rules never move here: a reference is an extra Read the agent may
// skip, so everything it must obey regardless stays in the policy text.

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Directory holding the reference files (shipped with `modules/`). */
export const REFERENCE_DIR = path.join(here, "../reference");

/** Topics that have a reference file. Add the file and the topic together. */
export const REFERENCE_TOPICS = Object.freeze(["docker", "helm", "yarn"]);

/**
 * Absolute path of a topic's reference file, as rendered into the policy.
 * @param {string} topic
 * @returns {string}
 */
export function referencePath(topic) {
  if (!REFERENCE_TOPICS.includes(topic)) {
    throw new Error(`unknown package-resolution reference topic: ${topic}`);
  }
  return path.join(REFERENCE_DIR, `${topic}.md`);
}

/**
 * Topics whose file is missing on disk (a packaging bug); empty when healthy.
 * `renderInstruction` logs a warning when this is not empty.
 * @param {string} [dir] directory to check; the shipped one by default
 * @returns {string[]}
 */
export function missingReferenceTopics(dir = REFERENCE_DIR) {
  return REFERENCE_TOPICS.filter((t) => !existsSync(path.join(dir, `${t}.md`)));
}
