/** Protocol v1 pricing is USD cents per BTC, with base amounts in satoshis. */
export function assertSupportedTradeUnits(baseUnit: unknown, quoteUnit: unknown): void {
  if (baseUnit !== "sat" || quoteUnit !== "usd") {
    throw new Error("Protocol v1 supports SAT/USD trades only");
  }
}
