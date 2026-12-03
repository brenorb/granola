import * as order from "../order/model.js";
import * as atomic from "../trade/atomic-messages.js";
import * as messages from "../trade/messages.js";
import * as settlement from "../trade/model.js";
import { canonicalJson as canonical } from "../core/canonical-json.js";
import { protectPublicMethods } from "../core/public-error.js";

const functions = {
  createOrderState: order.createOrderState, quoteAmountForSettlement: order.quoteAmountForSettlement,
  cancelOrder: order.cancelOrder, expireOrder: order.expireOrder, fillOrder: order.fillOrder,
  releaseOrder: order.releaseOrder, reserveOrder: order.reserveOrder,
  advanceAtomicSwapChoreography: atomic.advanceAtomicSwapChoreography,
  initialAtomicSwapChoreography: atomic.initialAtomicSwapChoreography, validateAtomicSwapMessage: atomic.validateAtomicSwapMessage,
  canonicalJson: canonical, termsHash: messages.termsHash, transcriptHash: messages.transcriptHash,
  createSettlementPlan: settlement.createSettlementPlan, settlementAmounts: settlement.settlementAmounts
};
protectPublicMethods<typeof functions>(functions, {
  createOrderState: true, quoteAmountForSettlement: true, cancelOrder: true, expireOrder: true,
  fillOrder: true, releaseOrder: true, reserveOrder: true, advanceAtomicSwapChoreography: true,
  initialAtomicSwapChoreography: true, validateAtomicSwapMessage: true, canonicalJson: true,
  termsHash: true, transcriptHash: true, createSettlementPlan: true, settlementAmounts: true
});

export const { createOrderState, quoteAmountForSettlement, cancelOrder, expireOrder, fillOrder,
  releaseOrder, reserveOrder, advanceAtomicSwapChoreography, initialAtomicSwapChoreography,
  validateAtomicSwapMessage, canonicalJson, termsHash, transcriptHash, createSettlementPlan, settlementAmounts } = functions;
