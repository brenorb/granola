export const title = "What evidence is needed to mark a swap filled?";
export const state = ({ s }) =>
  s.phase === "filled"
    ? "Filled"
    : s.fill === "staged"
      ? "Maker prepared fill"
      : s.spentOffer
        ? "Both spends verified"
        : s.offerClaim
          ? "Claiming offer"
          : s.spentPayment
            ? "Payment spent and witness received"
            : s.payClaim
              ? "Claiming payment"
              : s.wire === 3
                ? "Both locks exchanged"
                : s.payment
                  ? "Payment lock ready"
                  : s.wire === 2
                    ? "Reservation accepted"
                    : s.offer
                      ? "Offer lock ready"
                      : s.reserve
                        ? "Order reserved"
                        : s.wire === 1
                          ? "Proposal sent"
                          : "Negotiating";
export const step = (a) =>
  ({
    Propose: "Propose reservation",
    StageReserve: "Reserve",
    OfferLockReady: "Lock offer",
    Accept: "Send acceptance",
    PaymentLockReady: "Lock payment",
    SendPayment: "Send payment lock",
    StartPaymentClaim: "Claim payment",
    ObservePaymentSpent: "Verify payment spend",
    StartOfferClaim: "Use witness",
    ObserveOfferSpent: "Verify offer spend",
    StageFill: "Stage result [maker]",
    ConfirmPublicFill: "Confirm public fill",
    CompleteDirect: "Complete directly",
  })[a];
