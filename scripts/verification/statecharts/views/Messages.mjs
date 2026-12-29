export const title = "Which inbox does a delivery retry use?";
export const state = ({ s }) =>
  s.recovering
    ? "Recovery required"
    : s.seq === 3
      ? "Exchange complete"
      : s.incoming !== "empty"
        ? "Message awaiting validation"
        : s.outbox === "staged"
          ? s.route === "direct"
            ? s.inFlight
              ? "Sending directly"
              : "Direct route saved"
            : s.inFlight
              ? "Sending to discovered inbox"
              : "Discovered route saved"
          : s.inbox === "unregistered"
            ? "Inbox missing"
            : s.inbox === "staged" && !s.direct
              ? "Registration pending"
              : "Ready for next message";
export const step = (a, f, t) =>
  ({
    StageRegistration: "Prepare inbox",
    RegisterInbox: "Confirm inbox",
    StageOutgoing: "Save outbound message",
    StartDelivery: "Send",
    DeliveryFailed: "Retry after failure or restart",
    Restart: "Retry after failure or restart",
    DiscoverFallback: "Save fallback route",
    DeliverAndCommit: "Commit after acknowledgement",
    StageIncoming: "Save incoming message",
    ValidateAndCommit: "Validate and commit",
    DeadlinePasses: "Deadline passes",
  })[a] ?? null;
