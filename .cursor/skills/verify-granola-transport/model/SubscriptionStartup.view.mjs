export const title = "Concurrent relay startup cleanup";
export const state = (v) => {
  if (v.outcome === "failed") {
    return Object.values(v.starts).includes("pending")
      ? "Cleanup ran while a relay was pending"
      : "Startup failed and connections closed";
  }
  if (v.outcome === "live") return "Both relays listening";
  if (v.outcome === "stopped") return "Subscriptions stopped";
  if (!Object.values(v.starts).includes("pending")) return "Relay starts settled";
  return Object.values(v.starts).includes("failed") && Object.values(v.starts).includes("pending")
    ? "One relay failed; waiting for its sibling"
    : "Starting relay connections";
};
export const step = (action) => ({
  FinishStart: "A relay start finishes",
  CleanupFailedStart: "Close acquired connections and clear the AUTH key",
  ReturnSubscription: "Both starts succeed",
  StopSubscription: "Stop listening"
})[action] ?? null;
