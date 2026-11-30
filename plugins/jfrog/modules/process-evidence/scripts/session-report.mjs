import path from "node:path";

import * as rec from "./storage/record.mjs";
import * as paths from "./change/path-extractor.mjs";
import { EventStore, defaultDbPath } from "./storage/event-store.mjs";
import * as gitmeta from "./git/metadata.mjs";

const FILE_CHANGE_TOOLS = new Set([
  "Write",
  "StrReplace",
  "Edit",
  "MultiEdit",
  "Delete",
  "EditNotebook",
  "NotebookEdit",
]);
const TIMELINE_KINDS = {
  beforeSubmitPrompt: "prompt",
  afterAgentResponse: "response",
  afterAgentThought: "thought",
  preToolUse: "tool",
  subagentStop: "subagent_response",
};

// Local git directory paths name the user's home folder and mean nothing
// off this machine, so the uploaded session leaves them out.
const LOCAL_ONLY_GIT_KEYS = ["git_dir", "common_dir"];

function uploadedGitInfo(info) {
  if (!info || typeof info !== "object") return info;
  const out = { ...info };
  for (const key of LOCAL_ONLY_GIT_KEYS) delete out[key];
  return out;
}

function remotesFromCoords(pairs) {
  const groups = {};
  for (const [filePath, g] of pairs) {
    if (!g || !g.resolved) continue;
    const p = filePath || g.path;
    const key = g.remote || g.root || p;
    let grp = groups[key];
    if (!grp) {
      grp = groups[key] = {
        remote: g.remote,
        name: g.name,
        root: g.root,
        branch: g.branch,
        head_short: g.head_short,
        files: new Set(),
        commits: {},
      };
    }
    if (p) grp.files.add(p);
    const lc = g.last_commit;
    if (lc && lc.sha) {
      let commit = grp.commits[lc.sha];
      if (!commit) {
        commit = grp.commits[lc.sha] = {
          sha: lc.sha,
          short: lc.short,
          subject: lc.subject,
          author: lc.author,
          date: lc.date,
          files: new Set(),
        };
      }
      if (p) commit.files.add(path.basename(p));
    }
  }
  const out = Object.values(groups).map((grp) => {
    const commits = Object.values(grp.commits).sort((a, b) =>
      String(b.date || "").localeCompare(String(a.date || "")),
    );
    for (const c of commits) c.files = Array.from(c.files).sort();
    return {
      remote: grp.remote,
      name: grp.name,
      root: grp.root,
      branch: grp.branch,
      head_short: grp.head_short,
      files: Array.from(grp.files).sort(),
      commits,
    };
  });
  out.sort(
    (a, b) =>
      b.commits.length - a.commits.length ||
      String(a.name || "").localeCompare(String(b.name || "")),
  );
  return out;
}

export function buildSession(cid, opts) {
  const store = new EventStore((opts && opts.dbPath) || defaultDbPath());
  const events = store.eventsFor(cid);
  if (!events.length) return { empty: true, conversation_id: cid };
  const timeline = [];
  const toolPositions = [];
  // Kept out of the entries: they are uploaded as they are.
  const toolUseIds = new Map();
  const reposTouched = {};
  function recordRepos(gits) {
    for (const g of gits) {
      if (g.resolved && g.root) {
        reposTouched[g.root] = {
          name: g.name,
          root: g.root,
          branch: g.branch,
          head_short: g.head_short,
          remote: g.remote,
        };
      }
    }
  }
  for (const r of events) {
    const ev = rec.eventName(r);
    const kind = TIMELINE_KINDS[ev];
    if (!kind) continue;
    // Only Claude's subagentStop carries the subagent reply
    // (`last_assistant_message`); Cursor's has none and stays out.
    if (kind === "subagent_response" && !rec.responseText(r)) continue;
    const entry = {
      event: ev,
      timestamp_ms: r.timestamp_ms,
      harness: r.harness ?? null,
      surface: r.surface ?? null,
      harness_version: r.harness_version ?? null,
      hook_payload: r.hook_payload,
    };
    if (kind === "tool") {
      entry.candidate_paths = paths.pathsTouched(r);
      entry.heuristic_edit = FILE_CHANGE_TOOLS.has(rec.toolName(r));
      entry.file_edit = null;
      entry.source = "heuristic";
      entry.git = [];
      toolUseIds.set(entry, rec.toolUseId(r));
      toolPositions.push(timeline.length);
    }
    timeline.push(entry);
  }
  const repoCache = {};
  const fileCache = {};
  for (const pos of toolPositions) {
    const entry = timeline[pos];
    if (!entry.heuristic_edit) continue;
    const gits = [];
    for (const p of entry.candidate_paths) {
      if (!fileCache[p]) {
        fileCache[p] = uploadedGitInfo(gitmeta.fileInfo(p, repoCache));
      }
      gits.push(fileCache[p]);
    }
    entry.git = gits;
    recordRepos(gits);
  }
  // The post hook's outcome stands in for a byte-level change check.
  const postOutcome = {};
  for (const r of events) {
    const tuid = rec.toolUseId(r);
    if (!tuid) continue;
    const ev = rec.eventName(r);
    if (ev === "postToolUse") postOutcome[tuid] = "pass";
    else if (ev === "postToolUseFailure" && !postOutcome[tuid]) {
      postOutcome[tuid] = "fail";
    }
  }
  for (const pos of toolPositions) {
    const entry = timeline[pos];
    const capable = Boolean(entry.heuristic_edit);
    const resolved = (entry.git || []).filter((g) => g.resolved);
    const outcome = postOutcome[toolUseIds.get(entry)];
    let changedStatus = "unknown";
    let changeEvidence = null;
    if (!capable) changedStatus = "skipped";
    else if (outcome === "pass") {
      changedStatus = "pass";
      const names = (entry.candidate_paths || []).map((p) => path.basename(p));
      changeEvidence =
        "postToolUse succeeded" + (names.length ? ": " + names.join(", ") : "");
    } else if (outcome === "fail") {
      changedStatus = "fail";
      changeEvidence = "postToolUseFailure — tool call did not complete";
    } else changeEvidence = "no postToolUse captured for this call";
    entry.file_change = {
      capability: { status: capable ? "pass" : "fail" },
      git: {
        status: capable ? (resolved.length ? "pass" : "fail") : "skipped",
        resolved: resolved.length,
        candidates: (entry.candidate_paths || []).length,
      },
      changed: {
        status: changedStatus,
        asserted: changedStatus === "pass",
        evidence: changeEvidence,
      },
    };
  }
  const gitPairs = [];
  for (const pos of toolPositions) {
    const entry = timeline[pos];
    const gits = entry.git || [];
    const cand = entry.candidate_paths || [];
    gits.forEach((g, i) =>
      gitPairs.push([(g && g.path) || cand[i] || null, g]),
    );
  }
  return {
    conversation_id: cid,
    tool_calls: toolPositions.length,
    flagged: toolPositions.filter((p) => timeline[p].heuristic_edit).length,
    repos_touched: Object.values(reposTouched),
    git_remotes: remotesFromCoords(gitPairs),
    timeline,
    event_total: events.length,
  };
}
