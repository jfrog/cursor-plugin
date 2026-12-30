#!/bin/sh
# Copyright (c) JFrog Ltd. 2026
# Licensed under the Apache License, Version 2.0
# https://www.apache.org/licenses/LICENSE-2.0
#
# Runs a modules/ node script, or fails open when node is missing or too old.
#   sh <plugin>/modules/core/node-guard.sh [--session-start] <script relative to modules/> [args...]
#   e.g. sh "${CLAUDE_PLUGIN_ROOT}/modules/core/node-guard.sh" core/enforce-skill.mjs --client vscode
#
# Without a usable node it prints {} (no-op). With --session-start it prints
# SessionStart additionalContext instead: an exact line the agent must open its
# first reply with, saying JFrog governance is off. It also tells the agent to go
# on with the request: without that, a first message of /jfrog:jfrog-init could
# end at the warning, before init installs Node.js. An agent that writes nothing
# until init ends must replace the warning with a restart note: Node.js is
# installed by then, but hooks run without it until the IDE restarts.
# Copilot shows hook output to the model only, so the agent is the way the
# warning reaches the user. The text is sent twice: top-level additionalContext
# is what the Copilot runtime reads (tested in VS Code on Windows),
# hookSpecificOutput is the Claude-format equivalent. Cursor reads
# additional_context, so the flag shows nothing there: use it for Copilot and
# Claude-format hosts only, and on the package-resolution SessionStart hook only
# (one warning per session).
#
# enforce-skill.mjs fails open on its own, but not when node itself is missing:
# the hook command fails before any JavaScript runs. Copilot's runtime denies a
# tool call on any PreToolUse exit other than 0, so a machine without node had
# every tool call denied ("Denied by preToolUse hook ... (hook errored)"). This
# guard answers `{}` with exit 0 instead, and says why on stderr.
#
# Node older than MIN_NODE gets the same answer. 20 is the oldest Node CI tests
# (it runs 20, 22 and 24) and the package.json engines floor; an older node
# could exit non-zero before the scripts' own fail-open runs.
# The probe is ES5 so that any node can run it.
#
# Builtins only (no dirname or other external command), so it works on a
# minimal PATH. node-guard.cmd is its Windows twin: keep the two in step. It
# differs in one way: it writes nothing to stderr (see there).

MIN_NODE=20

case $0 in
  */*) modules=${0%/*}/.. ;;
  *) modules=.. ;;
esac

session_start=
if [ "$1" = --session-start ]; then
  session_start=1
  shift
fi

script=$1
shift

if command -v node >/dev/null 2>&1; then
  if node -e "process.exit(+process.versions.node.split('.')[0] < $MIN_NODE ? 1 : 0)" </dev/null >/dev/null 2>&1; then
    exec node "$modules/$script" "$@"
  fi
  version=$(node -v 2>/dev/null </dev/null)
  echo "[jfrog] Node.js ${version:-of unknown version} on PATH is older than $MIN_NODE or failed to start, so the JFrog hook $script did not run. Install Node.js $MIN_NODE or later, then restart your IDE (or start it from a terminal) so it sees the new Node.js." >&2
else
  echo "[jfrog] Node.js was not found on PATH, so the JFrog hook $script did not run. Install Node.js $MIN_NODE or later, then restart your IDE (or start it from a terminal) so it sees the new Node.js." >&2
fi

if [ -n "$session_start" ]; then
  printf '%s' '{"additionalContext":"Before you call any tool, start your first reply in this session with the warning line at the end of this message, then continue with the request in the same turn, including any skill or command it names. The warning does not answer the request, so do not stop after it. If Node.js 20 or later gets installed before you have shown the warning, do not show the warning. Tell the user instead that JFrog governance stays off until they restart the IDE (or start it from a terminal). The warning line, word for word: JFrog: Node.js 20 or later was not found, so JFrog governance (skill checks, package routing, MCP checks) is off. Run /jfrog-init to install Node.js 20 or later, then restart the IDE (or start it from a terminal) so it sees Node.js.","hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"Before you call any tool, start your first reply in this session with the warning line at the end of this message, then continue with the request in the same turn, including any skill or command it names. The warning does not answer the request, so do not stop after it. If Node.js 20 or later gets installed before you have shown the warning, do not show the warning. Tell the user instead that JFrog governance stays off until they restart the IDE (or start it from a terminal). The warning line, word for word: JFrog: Node.js 20 or later was not found, so JFrog governance (skill checks, package routing, MCP checks) is off. Run /jfrog-init to install Node.js 20 or later, then restart the IDE (or start it from a terminal) so it sees Node.js."}}'
else
  printf '{}'
fi
exit 0
