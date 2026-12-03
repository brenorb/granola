import type { TakeOrderInput } from "../api/trade-api.js";
import { assertSupportedTradeUnits } from "../core/market.js";
import { isAvailableOrderState, type ExactMarket, type OrderRecord } from "../order/model.js";
import { settlementAmounts } from "../trade/model.js";

/** The returned intent is the same immutable snapshot shown in the confirmation. */
export function confirmTakeOrder(
  order: OrderRecord,
  fillBaseAmount: string,
  market: ExactMarket,
  confirm: (message: string) => boolean
): Omit<TakeOrderInput, "requestId"> | undefined {
  const snapshot = structuredClone(order);
  const state = snapshot.state;
  assertSupportedTradeUnits(market.baseUnit, market.quoteUnit);
  if (!snapshot.verified || !isAvailableOrderState(state) ||
    state.base_unit !== market.baseUnit || state.quote_unit !== market.quoteUnit ||
    (state.side === "sell" ? state.offered.mint !== market.baseMint || !state.requested.acceptable_mints.includes(market.quoteMint)
      : state.offered.mint !== market.quoteMint || !state.requested.acceptable_mints.includes(market.baseMint))) {
    throw new Error("Cannot confirm an unavailable or different market");
  }
  const amounts = settlementAmounts({ remainingBaseAmount: state.remaining_amount, fillBaseAmount,
    priceCentsPerBtc: state.price_cents_per_btc, execution: state.execution, minimumFillAmount: state.minimum_fill_amount });
  const intent = { address: snapshot.address, expectedProjectionId: snapshot.eventId,
    expectedRevision: state.revision, fillBaseAmount: amounts.base };
  const accepted = confirm([
    `${state.side === "sell" ? "Buy" : "Sell"} ${amounts.base} SAT for exactly ${amounts.quote} USD cents?`,
    `Limit: ${state.price_cents_per_btc} USD cents per BTC. Mint fees are additional.`,
    `SAT issuer: ${market.baseMint}`,
    `USD issuer: ${market.quoteMint}`,
    "Authorize the active, verified keysets of these issuers.",
    "Your lock: 10 minutes. Maker lock: 20 minutes. Claims stop 2 minutes before each lock expires.",
    "Reservation: 30 minutes. Negotiation may shift the start by at most 5 minutes (clock tolerance: 30 seconds).",
    "Refunds become eligible 1 minute after lock expiry and require mint availability and this wallet's recovery data.",
    `Order: ${state.order_id}, revision ${state.revision}. Confirm to settle automatically.`
  ].join("\n\n"));
  return accepted ? intent : undefined;
}
