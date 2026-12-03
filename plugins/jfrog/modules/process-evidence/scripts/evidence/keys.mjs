// Local signing key for commit evidence: <dataDir>/evidence.key and evidence.pub.
// Generated once with `jf evd gen-keys`; the public key is never uploaded, so the
// evidence is signed but shows as unverified until an admin trusts evidence.pub.

import fs from "node:fs";
import path from "node:path";

import { generateKeys } from "../artifactory/jf.mjs";
import { createLogger } from "../../../core/logger.mjs";
import { dataDir } from "../data-paths.mjs";

const log = createLogger("pe-evidence", { scope: "processEvidence" });

export const KEY_FILE_NAME = "evidence";

/** `<dir>/evidence.key` and `<dir>/evidence.pub`. */
export function signingKeyPaths(dir = dataDir()) {
  return {
    keyPath: path.join(dir, KEY_FILE_NAME + ".key"),
    pubPath: path.join(dir, KEY_FILE_NAME + ".pub"),
  };
}

function defaultGenerate(dir) {
  return generateKeys(dir);
}

/**
 * Returns the private key path, generating the key pair once when it's missing.
 * Synchronous; `generate` must be synchronous too (like `generateKeys`).
 * @param {{ dir?: string, generate?: (dir: string) => { ok: boolean, error?: string, reason?: string } }} [opts]
 * @returns {{ ok: boolean, keyPath: string, error?: string, reason?: string }}
 *   reason: passed through from `generate` (e.g. "jf_missing")
 */
export function ensureSigningKey({
  dir = dataDir(),
  generate = defaultGenerate,
} = {}) {
  const { keyPath } = signingKeyPaths(dir);
  if (fs.existsSync(keyPath)) return { ok: true, keyPath };
  let res;
  try {
    fs.mkdirSync(dir, { recursive: true });
    res = generate(dir);
  } catch (err) {
    return { ok: false, keyPath, error: String(err?.message || err) };
  }
  if (!res?.ok) {
    return {
      ok: false,
      keyPath,
      ...(res?.reason && { reason: res.reason }),
      error: res?.error || "gen-keys failed",
    };
  }
  if (!fs.existsSync(keyPath)) {
    return { ok: false, keyPath, error: "gen-keys did not write the key" };
  }
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch (err) {
    return { ok: false, keyPath, error: String(err?.message || err) };
  }
  log.info("evidence key generated");
  return { ok: true, keyPath };
}
