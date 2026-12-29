export const colors = { progress: "blue", review: "orange", confirmed: "teal" };
export function phase(label) {
  if (
    /stale retry blocked|order sent|cancellation retained|wallet credited|both.*verified|both.*filled|order released|payment returned|swap filled|exchange complete|order acknowledged|cancellation acknowledged|wallet written|application recorded|both relays listening|follow-up queued|last good book|^filled$|^listening$|ready for wallet work|discovered route saved/i.test(
      label,
    )
  )
    return "confirmed";
  if (
    /ACK |cancellation selected|pending|interrupted|time[ds] out|stale|invalidated|refund|unavailable|failed|frozen|lost|recovery|retry|stopped|no snapshot|not available|changed|restore required/i.test(
      label,
    )
  )
    return "review";
  return "progress";
}
