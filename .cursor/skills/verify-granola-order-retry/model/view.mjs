export const title = "Can an open order retry leave after its cancellation is acknowledged?";
export function state({s}) {
  if (s.step === "blocked") return "Stale retry blocked";
  if (s.selected && s.step === "checked") return "Cancellation selected";
  const phase = {query: "Awaiting query", checked: "No cancellation selected", connecting: "Relay connecting", sent: "Open order sent"}[s.step];
  if (!s.ack) return phase;
  return phase + (s.cached ? " · cancellation retained" : " · cancellation outside cache");
}
export function step(action, from, to) {
  if (action === "Done") return null;
  if (action === "RecordAck") return to.s.full ? "Cancellation ACK [cache full]" : "Cancellation ACK [space available]";
  if (action === "HandOff") return to.s.step === "blocked" ? "Stop before relay handoff" : "Hand off to transport";
  if (action === "Send") return to.s.step === "blocked" ? "Stop at connection" : "Write to relay";
  return "Relay returns nothing";
}
