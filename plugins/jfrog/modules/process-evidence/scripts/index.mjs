// process-evidence capability — harness-agnostic multi-event entrypoint.
//
// Invoked by modules/cursor-process-evidence-entry-point.mjs via
// process-evidence/hooks/safe-handle-event.mjs.
// Performs NO harness-specific I/O (no stdin/stdout).

import { normalize, eventName as resolveEventName } from "./storage/record.mjs";
import { harnessVersion } from "../hooks/harness-surface.mjs";
import { runHandlers } from "./pipeline.mjs";
import { GitCoordinateHandler } from "./git/bind.mjs";
import { StoreHandler } from "./storage/event-store.mjs";
import { GitWatchHandler } from "./git/supervise.mjs";

function defaultHandlers() {
  return [
    new GitCoordinateHandler(),
    new StoreHandler(),
    new GitWatchHandler(),
  ];
}

const processEvidence = {
  name: "process-evidence",

  /**
   * @param {string} eventName — canonical (Cursor) event name
   * @param {object} payload — parsed hook stdin; stored unchanged as
   *   `record.hook_payload`
   * @param {object} [ctx] — adapter ctx; `ide` and `surface` are stored as
   *   `record.harness` and `record.surface`; `record.harness_version` is
   *   resolved here for every harness
   * @returns {Promise<{ allow: false, message?: string } | null>}
   */
  async handleEvent(eventName, payload, ctx) {
    const record = normalize(eventName, payload || {});
    record.harness = ctx?.ide || null;
    record.surface = ctx?.surface || null;
    record.harness_version = harnessVersion(
      record.harness,
      record.hook_payload,
    );
    const resolved = resolveEventName(record);
    return runHandlers(defaultHandlers(), record, resolved);
  },
};

export default processEvidence;
export { processEvidence };
