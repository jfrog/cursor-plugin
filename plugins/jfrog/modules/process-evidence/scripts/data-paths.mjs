// Process-evidence data directory resolution.
// Default: ~/.jfrog/process-evidence.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const GLOBAL_DIR = path.join(os.homedir(), ".jfrog", "process-evidence");
const SETTINGS_PATH = path.join(GLOBAL_DIR, "settings.json");

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function dataDir() {
  if (process.env.PROCESS_EVIDENCE_DATA)
    return path.resolve(process.env.PROCESS_EVIDENCE_DATA);
  const s = loadSettings();
  if (s.data_dir) return path.resolve(s.data_dir);
  return GLOBAL_DIR;
}

const DB_FILE = "process-evidence.db";

function defaultDbPath() {
  if (process.env.MONITORING_DB) return path.resolve(process.env.MONITORING_DB);
  const s = loadSettings();
  if (s.monitoring_db) return path.resolve(s.monitoring_db);
  return path.join(dataDir(), DB_FILE);
}

export { dataDir, defaultDbPath };
