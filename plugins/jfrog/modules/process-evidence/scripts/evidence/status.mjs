// Values of acked_commits.commit_sessions_evidence_status. Kept apart from
// queue.mjs so hooks (watched-repos via bind) don't load the jf wrappers.

export const EVIDENCE_STATUS = Object.freeze({
  PENDING: "pending",
  DONE: "done",
  FAILED: "failed",
  SKIPPED: "skipped",
});
