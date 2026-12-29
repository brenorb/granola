export const title = "What happens if another wallet write finishes first?";
export function state({ s }) {
  if (s.db !== "ready")
    return { unopened: "Database closed", opening: "Opening database", invalidated: "Storage invalidated" }[
      s.db
    ];
  if (s.key !== "ready") return s.key === "loading" ? "Loading encryption key" : "Waiting for key";
  if (s.snapshot < 0) return "Ready for wallet work";
  if (s.snapshot !== s.version) return "Stale result";
  return s.receipt ? "Current result with receipt" : "Current result";
}
export const step = (a, f, t) =>
  ({
    OpenDb: "Open",
    OpenResult: t.s.db === "ready" ? "Database opens" : "Open fails",
    Invalidate: "Access revoked",
    StartKey: "Load key",
    LoadKey: t.s.key === "ready" ? "Key loaded" : "Key missing",
    Snapshot: "Start external work",
    AnnouncementCommit: "Save receipt",
    CompetingFinancialCommit: "Another write commits",
    Merge: "Apply current result",
    RejectStale: "Reject stale result",
  })[a] ?? null;
