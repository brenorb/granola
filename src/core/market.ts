/** Currency identifiers are negotiated terms, not a protocol-wide allowlist. */
export function assertCanonicalTradeUnits(baseUnit: unknown, quoteUnit: unknown): void {
  const unit = /^[a-z][a-z0-9_-]{0,15}$/;
  if (typeof baseUnit !== "string" || typeof quoteUnit !== "string" || !unit.test(baseUnit) || !unit.test(quoteUnit)) {
    throw new Error("Trade units must be canonical Cashu units");
  }
}
