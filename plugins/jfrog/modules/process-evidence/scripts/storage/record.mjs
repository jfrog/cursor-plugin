// A stored record is an envelope: the receipt metadata the adapter adds
// around `hook_payload`, which is the harness's stdin JSON exactly as sent.
// Never write to `hook_payload`; read it through the accessors below.

/**
 * @param {string} event — canonical (Cursor) event name
 * @param {object} payload — parsed hook stdin; kept as `hook_payload`, unchanged
 * @returns {object} `{ event, timestamp_ms, harness, surface, harness_version,
 *   hook_payload }`; the caller fills `harness`, `surface` and `harness_version`
 */
export function normalize(event, payload) {
  return {
    event: event || payload.hook_event_name,
    timestamp_ms: Date.now(),
    harness: null,
    surface: null,
    harness_version: null,
    hook_payload: payload,
  };
}

export function hookPayload(record) {
  const payload = record?.hook_payload;
  return payload && typeof payload === "object" ? payload : {};
}

export function eventName(record) {
  return record.event || hookPayload(record).hook_event_name || "unknown";
}

export function toolName(record) {
  return hookPayload(record).tool_name;
}

export function toolUseId(record) {
  return hookPayload(record).tool_use_id;
}

/** Cursor `conversation_id`, or Claude `session_id`. */
export function sessionId(record) {
  const payload = hookPayload(record);
  return payload.conversation_id || payload.session_id || null;
}

/** The agent's reply: Cursor `text`, Claude `last_assistant_message`. */
export function responseText(record) {
  const payload = hookPayload(record);
  if (typeof payload.text === "string" && payload.text) return payload.text;
  const last = payload.last_assistant_message;
  return typeof last === "string" ? last : "";
}

export function toolInput(record) {
  const ti = hookPayload(record).tool_input;
  return ti && typeof ti === "object" && !Array.isArray(ti) ? ti : {};
}

function nonEmptyString(value) {
  return typeof value === "string" && value ? value : null;
}

/**
 * The event's working directory. Only a non-empty string counts: any other
 * shape would make path joins throw and block the session's upload.
 */
export function eventCwd(record) {
  const ti = toolInput(record);
  const payload = hookPayload(record);
  const cwd =
    nonEmptyString(ti.cwd) ||
    nonEmptyString(payload.cwd) ||
    nonEmptyString(payload.workspacePath);
  if (cwd) return cwd;
  const roots = payload.workspace_roots;
  if (Array.isArray(roots)) return nonEmptyString(roots[0]);
  return nonEmptyString(roots);
}

const CLAUDE_HARNESS = "claude_code";

// Claude-only: Cursor payloads also carry `agent_type: "cursor"` and a Task
// `description`, and their snippets must not change.
function claudeToolDetail(ti) {
  return ti.notebook_path || ti.pattern || ti.url || ti.description || "";
}

export function snippet(record) {
  const ev = eventName(record);
  const payload = hookPayload(record);
  const claude = record.harness === CLAUDE_HARNESS;
  if (ev === "beforeSubmitPrompt") return payload.prompt || "";
  if (ev === "afterAgentResponse" || ev === "afterAgentThought")
    return responseText(record);
  if (ev === "beforeShellExecution" || ev === "afterShellExecution")
    return payload.command || "";
  if (ev === "beforeReadFile" || ev === "afterFileEdit")
    return payload.file_path || "";
  if (
    ev === "preToolUse" ||
    ev === "postToolUse" ||
    ev === "postToolUseFailure"
  ) {
    const ti = toolInput(record);
    const extra =
      ti.command ||
      ti.file_path ||
      ti.query ||
      (claude ? claudeToolDetail(ti) : "");
    return ((payload.tool_name || "") + (extra ? "  " + extra : "")).trim();
  }
  if (ev === "beforeMCPExecution" || ev === "afterMCPExecution") {
    return payload.tool_name || payload.url || "";
  }
  if (ev === "subagentStop" && responseText(record))
    return responseText(record);
  if (ev === "subagentStart" || ev === "subagentStop") {
    return (
      payload.task ||
      payload.subagent_type ||
      (claude && payload.agent_type) ||
      ""
    );
  }
  if (ev === "stop") return "status=" + (payload.status || "");
  if (ev === "preCompact") {
    if (claude && !payload.context_usage_percent && payload.trigger)
      return "compaction " + payload.trigger;
    return "compaction " + (payload.context_usage_percent || "?") + "%";
  }
  return "";
}
