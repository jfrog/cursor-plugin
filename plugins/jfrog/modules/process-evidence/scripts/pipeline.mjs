// Handler base, hook context, and the process-evidence handler chain.

import { createLogger } from "../../core/logger.mjs";

const log = createLogger("pe-pipeline", { scope: "processEvidence" });

export class Handler {
  handle(_record, _ctx) {
    return null;
  }
}

export class Context {
  constructor(event) {
    this.event = event;
  }

  // stderr is swallowed by the harness, so failures also go to the hook log.
  warn(msg) {
    process.stderr.write("hookkit: " + msg + "\n");
    log.error(msg, { eventName: this.event });
  }
}

function handlerName(handler) {
  return (handler.constructor && handler.constructor.name) || "handler";
}

/**
 * Run the handler chain against a normalized record.
 * @returns {object | null} deny decision `{ allow: false, message? }` or null
 */
export function runHandlers(handlers, record, resolvedEvent) {
  const ctx = new Context(resolvedEvent);
  const timings = {};
  let denied = null;
  const start = performance.now();
  for (const handler of handlers) {
    const name = handlerName(handler);
    const t0 = performance.now();
    let decision = null;
    try {
      decision = handler.handle(record, ctx);
    } catch (exc) {
      ctx.warn(name + " raised: " + exc);
    }
    timings[name] = Math.round(performance.now() - t0);
    if (decision && decision.allow === false && !denied) denied = decision;
  }
  if (log.isDebug()) {
    log.debug("handlers", {
      eventName: resolvedEvent,
      totalMs: Math.round(performance.now() - start),
      ms: Object.entries(timings)
        .map(([k, v]) => `${k}:${v}`)
        .join(","),
    });
  }
  return denied;
}
