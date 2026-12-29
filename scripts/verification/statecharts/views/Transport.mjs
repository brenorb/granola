export const title = "Can an old connection become active after a stop?";
export function state({ s }) {
  if (s.active) return "Listening";
  if (s.captured >= 0)
    return s.captured !== s.generation
      ? "Stopped during setup"
      : s.socket === "fresh_auth"
        ? "Retrying authentication"
        : "Authenticating";
  if (s.relay === "unprobed") return "Checking relay";
  if (s.relay === "failed" || s.relay === "expired") return "Relay unavailable";
  return s.generation >= 2 ? "Stop limit reached" : "Ready to connect";
}
export const step = (a, f, t) =>
  ({
    Probe: t.s.relay === "failed" ? "Probe fails" : "Probe succeeds",
    ProbeAges: "Verification expires",
    Start: "Start listening",
    Stop: "Stop listening",
    Connect: t.s.active ? "Install connection" : "Discard late connection",
    AuthFails: "Retry on fresh socket",
    CloseUnexpectedly: "Connection drops",
  })[a];
