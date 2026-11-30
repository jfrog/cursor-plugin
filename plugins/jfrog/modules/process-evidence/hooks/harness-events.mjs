// Per-harness hook registration, read from events.json.
//
// `events` holds the canonical event names (Cursor's) and their timeouts.
// `harnesses.<id>.hooks` maps each hook name the harness sends to a canonical
// event. Claude `Stop` carries `last_assistant_message`, so it maps to
// `afterAgentResponse`.

import { readFileSync } from "node:fs";

export const CURSOR_HARNESS = "cursor";
export const CLAUDE_HARNESS = "claude_code";

const SPEC = JSON.parse(
  readFileSync(new URL("./events.json", import.meta.url), "utf8"),
);

/** Entry-point file name under modules/, per harness id. */
export const ENTRY_POINTS = Object.freeze(
  Object.fromEntries(
    Object.entries(SPEC.harnesses).map(([id, h]) => [id, h.entryPoint]),
  ),
);

const HOOKS = Object.freeze(
  Object.fromEntries(
    Object.entries(SPEC.harnesses).map(([id, h]) => [
      id,
      Object.freeze(
        Object.entries(h.hooks).map(([hook, event]) =>
          Object.freeze({
            hook,
            event,
            timeout: SPEC.events[event].timeoutSec,
          }),
        ),
      ),
    ]),
  ),
);

/**
 * Hooks a harness registers, in events.json order.
 * @param {string} harness — `ctx.ide` value ("cursor", "claude_code")
 * @returns {ReadonlyArray<{ hook: string, event: string, timeout: number }>}
 *   `hook` is the harness's own name, `event` the canonical one, `timeout` in
 *   seconds.
 */
export function harnessHooks(harness) {
  return HOOKS[harness] || [];
}

/**
 * @param {string} harness — `ctx.ide` value ("cursor", "claude_code")
 * @param {string} rawName — hook event name as the harness sends it
 * @returns {string | null} canonical (Cursor) event name, or null if unmapped
 */
export function canonicalEventFor(harness, rawName) {
  if (!rawName) return null;
  const entry = harnessHooks(harness).find((h) => h.hook === rawName);
  return entry ? entry.event : null;
}
