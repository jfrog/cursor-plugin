@echo off
rem Copyright (c) JFrog Ltd. 2026
rem Licensed under the Apache License, Version 2.0
rem https://www.apache.org/licenses/LICENSE-2.0
rem
rem Runs a modules\ node script, or fails open when node is missing or too old.
rem   cmd /d /c "<plugin>\modules\core\node-guard.cmd" [--session-start] <script relative to modules\> [up to 8 args]
rem   e.g. cmd /d /c "${CLAUDE_PLUGIN_ROOT}\modules\core\node-guard.cmd" core\enforce-skill.mjs --client vscode
rem
rem The Windows twin of node-guard.sh: keep the two in step. Starting it as
rem `cmd /d /c` runs the same under PowerShell (VS Code local agent) and cmd.exe
rem (VS Code Agent Host). Keep the quotes around the path: a path with a space
rem or an apostrophe then still works under both. cmd /c drops those quotes when
rem the path holds an ampersand, a parenthesis, an at sign, a caret, a pipe or an
rem angle bracket, so such a plugin path is not supported. Copilot denies a tool
rem call on any PreToolUse exit other than 0, so a machine without node had every
rem tool call denied. This answers {} with exit 0 instead. Unlike node-guard.sh
rem it writes nothing to stderr: Windows PowerShell 5.1, when its own stderr is
rem redirected, turns a native command's stderr into an error, and its -Command
rem then exits 1. The --session-start answer is the only notice.
rem Node is looked up with the for-loop PATH search, a cmd built-in, so the guard
rem needs no external program, and is run by that full path: a bare node would
rem also find a node.cmd in the working directory, which PowerShell never runs.
rem The version probe does not read stdin, so the hook payload still reaches the
rem script. --session-start: see node-guard.sh
rem (Copilot and Claude-format hosts only, package-resolution SessionStart only).
rem Keep the JSON message free of cmd special characters: ampersand, pipe,
rem angle brackets, caret, percent and exclamation mark.
rem No apostrophe either: node-guard.sh holds the same text in single quotes.
setlocal
set "min_node=20"
rem Save the folder first: shift also moves %%0, so %%~dp0 is wrong after it.
set "here=%~dp0"
set "session_start="
if "%~1"=="--session-start" (
  set "session_start=1"
  shift
)
set "node_exe="
for %%I in (node.exe) do if not "%%~$PATH:I"=="" set "node_exe=%%~$PATH:I"
if not defined node_exe goto failopen
"%node_exe%" -e "process.exit(+process.versions.node.split('.')[0] < %min_node% ? 1 : 0)" <nul >nul 2>nul
if %errorlevel% neq 0 goto failopen
set "script=%here%..\%~1"
shift
"%node_exe%" "%script%" %1 %2 %3 %4 %5 %6 %7 %8
exit /b %errorlevel%

:failopen
if not defined session_start goto noop
echo {"additionalContext":"Before you call any tool, start your first reply in this session with the warning line at the end of this message, then continue with the request in the same turn, including any skill or command it names. The warning does not answer the request, so do not stop after it. If Node.js 20 or later gets installed before you have shown the warning, do not show the warning. Tell the user instead that JFrog governance stays off until they restart the IDE (or start it from a terminal). The warning line, word for word: JFrog: Node.js 20 or later was not found, so JFrog governance (skill checks, package routing, MCP checks) is off. Run /jfrog-init to install Node.js 20 or later, then restart the IDE (or start it from a terminal) so it sees Node.js.","hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"Before you call any tool, start your first reply in this session with the warning line at the end of this message, then continue with the request in the same turn, including any skill or command it names. The warning does not answer the request, so do not stop after it. If Node.js 20 or later gets installed before you have shown the warning, do not show the warning. Tell the user instead that JFrog governance stays off until they restart the IDE (or start it from a terminal). The warning line, word for word: JFrog: Node.js 20 or later was not found, so JFrog governance (skill checks, package routing, MCP checks) is off. Run /jfrog-init to install Node.js 20 or later, then restart the IDE (or start it from a terminal) so it sees Node.js."}}
exit /b 0

:noop
echo {}
exit /b 0
