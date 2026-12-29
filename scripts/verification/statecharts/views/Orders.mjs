export const title = "Can an older relay snapshot bring back a canceled order?";
export function state({ s }) {
  const rev = Object.keys(s.history).length;
  if (s.cached === 2) return "Cancellation retained";
  if (s.relayed.includes(2)) return "Cancellation on relay";
  if (rev === 2) return s.inFlight ? "Sending cancellation" : "Cancellation staged";
  if (s.pending === "committed") return "Open order committed";
  if (s.pending === "acknowledged") return "Open order acknowledged";
  if (s.relayed.includes(1)) return s.inFlight ? "Open order on relay" : "Retry after lost receipt";
  return s.inFlight ? "Sending open order" : "Open order staged";
}
export const step = (a, f, t) =>
  ({
    StartPublish: "Publish",
    RelayAccepts: "Relay stores event",
    RecordAck: "Record receipt",
    Commit: "Commit locally",
    Cancel: "Cancel order",
    ReadSnapshot: "Read cancellation",
    PublishFails: "Send fails or receipt is lost",
  })[a];
