export const title = "When can a wallet count a mint result?";
export function state({ s }) {
  if (s.kind === "fund")
    return s.credited
      ? "Wallet credited"
      : s.fundingResult
        ? "Proofs ready"
        : s.mintIssued
          ? s.inFlight
            ? "Mint issued"
            : "Restore required"
          : s.inFlight
            ? "Request sent"
            : s.prepared
              ? "Outputs saved"
              : s.quote === "PAID"
                ? "Quote paid"
                : s.quote === "UNPAID"
                  ? "Awaiting payment"
                  : "New deposit";
  if (s.journal === "cleared") return "Refund journal cleared";
  if (s.journal === "wallet_applied") return "Application recorded";
  if (s.walletSaved) return s.owner === "session" ? "Wallet written once" : "Inputs released";
  if (s.journal === "completed") return "Mint result saved";
  if (s.mintIssued) return "Mint completed";
  if (s.journal === "inputs_reserved") return "Reservation saved";
  if (s.owner === "session") return "Inputs reserved";
  return s.journal === "empty" ? "New swap operation" : "Operation prepared";
}
export const step = (a) =>
  ({
    Prepare: "Prepare",
    ReserveInputs: "Reserve",
    SaveReservationCheckpoint: "Checkpoint inputs",
    MintCompletes: "Mint executes",
    SaveMintResult: "Record result",
    SaveWallet: "Apply once",
    ReleaseInputs: "Release",
    SaveWalletCheckpoint: "Checkpoint wallet",
    ClearOperation: "Clear refund",
    MintQuote: "Request quote",
    MarkPaid: "Payment arrives",
    PrepareFunding: "Save outputs",
    SubmitFunding: "Submit",
    IssueQuote: "Issue",
    ReceiveFunding: "Receive proofs",
    InterruptFunding: "Interrupted",
    RestoreFunding: "Restore same outputs",
    CommitFunding: "Save proofs and credit together",
  })[a] ?? null;
