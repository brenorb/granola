import { slotLeg } from "./model.js";
import type { TradeSession } from "./session.js";
import { noFundsCommitted, requiresFrozenRecovery } from "./session.js";

export type CoordinatorAction =
  | { kind: "complete_settlement" }
  | { kind: "publish_order_projection" }
  | { kind: "commit_order_publication" }
  | { kind: "clear_order_publication" }
  | { kind: "stage_inbox_registration" }
  | { kind: "publish_inbox_registration" }
  | { kind: "verify_inbox_registration" }
  | { kind: "deliver_outbox" }
  | { kind: "commit_outbox" }
  | { kind: "validate_incoming" }
  | { kind: "commit_incoming" }
  | { kind: "reserve_cashu_inputs" }
  | { kind: "execute_cashu_operation" }
  | { kind: "recover_cashu_operation" }
  | { kind: "reconcile_recovery_operation" }
  | { kind: "finish_recovery" }
  | { kind: "reconcile_wallet" }
  | { kind: "clear_cashu_operation" }
  | { kind: "stage_reserve_propose" }
  | { kind: "stage_order_reserve" }
  | { kind: "stage_reserve_accept" }
  | { kind: "poll_inbox" }
  | { kind: "stage_session_ack" }
  | { kind: "prepare_base_lock" }
  | { kind: "stage_base_lock" }
  | { kind: "stage_base_lock_ack" }
  | { kind: "prepare_quote_lock" }
  | { kind: "stage_quote_lock" }
  | { kind: "stage_quote_lock_ack" }
  | { kind: "prepare_quote_claim" }
  | { kind: "stage_claim_notice" }
  | { kind: "observe_quote" }
  | { kind: "prepare_base_claim" }
  | { kind: "stage_fill_request" }
  | { kind: "observe_base" }
  | { kind: "stage_order_fill" }
  | { kind: "verify_order_fill" }
  | { kind: "stage_order_release" }
  | { kind: "stage_settlement_ack" }
  | { kind: "prepare_quote_refund" }
  | { kind: "prepare_base_refund" }
  | { kind: "enter_recovery" }
  | { kind: "none" };

function safeNow(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Coordinator time must be a Unix timestamp");
  }
  return value;
}

const HEX_32 = /^[0-9a-f]{64}$/;

function legSlot(session: TradeSession, leg: "base" | "quote"): "base" | "quote" {
  return slotLeg(session, "base") === leg ? "base" : "quote";
}

function independentlySpent(session: TradeSession, leg: "base" | "quote"): boolean {
  const evidence = session.evidence.legs[leg];
  if (
    evidence.mintState !== "SPENT" ||
    evidence.observedAt === null ||
    evidence.proofCount === null ||
    evidence.proofCount < 1 ||
    evidence.spendCommitment === null ||
    !HEX_32.test(evidence.spendCommitment)
  ) return false;
  return session.privateState.legs[leg].observations.some((observation) =>
    observation.state === "SPENT" &&
    observation.observedAt === evidence.observedAt &&
    observation.proofCount === evidence.proofCount &&
    observation.witnessCommitment !== null &&
    HEX_32.test(observation.witnessCommitment) &&
    observation.witnessCommitment === evidence.spendCommitment
  );
}

export function bothLegsSpent(session: TradeSession): boolean {
  return independentlySpent(session, "base") && independentlySpent(session, "quote");
}

function hasCommittedPublication(
  session: TradeSession,
  operation: "reserve" | "fill" | "release",
  projectionId: string | null = null
): boolean {
  const publication = session.pendingOrderPublication;
  return publication !== null &&
    publication.operation === operation &&
    publication.status === "committed" &&
    (projectionId === null || publication.projection.id === projectionId);
}

function exactCommittedFill(session: TradeSession): boolean {
  return session.fillProjectionId !== null &&
    session.evidence.fillProjectionId === session.fillProjectionId &&
    hasCommittedPublication(session, "fill", session.fillProjectionId);
}

function exactVerifiedTakerFill(session: TradeSession): boolean {
  return session.fillProjectionId !== null &&
    session.evidence.fillProjectionId === session.fillProjectionId;
}

function exactCommittedRelease(session: TradeSession): boolean {
  return hasCommittedPublication(session, "release");
}

export function usesDirectRouting(session: TradeSession): boolean {
  const choreography = session.privateState.transcript.choreography;
  return choreography.takerResponseRelays !== undefined ||
    (session.role === "taker" && choreography.phase === "awaiting_reserve_propose" &&
      (session.privateState.outbox === null || session.privateState.outbox.message.body.response_relays !== undefined));
}

function terminal(session: TradeSession): boolean {
  if (usesDirectRouting(session) && session.phase === "filled") return bothLegsSpent(session);
  if (session.privateState.transcript.choreography.phase === "settled") {
    const authoritativeFill = session.role === "maker"
      ? exactCommittedFill(session)
      : exactVerifiedTakerFill(session);
    return bothLegsSpent(session) && authoritativeFill;
  }
  if (session.phase === "released") return exactCommittedRelease(session);
  if (session.phase === "frozen") {
    return session.reserveProjectionId === null &&
      session.privateState.legs.base.token === null &&
      session.privateState.legs.quote.token === null;
  }
  return false;
}

function lockReady(session: TradeSession, leg: "base" | "quote"): boolean {
  const actualLeg = slotLeg(session, leg);
  const privateLeg = session.privateState.legs[actualLeg];
  const evidence = session.evidence.legs[actualLeg];
  const expected = privateLeg.expected;
  if (
    privateLeg.token === null ||
    expected === null ||
    evidence.tokenCommitment === null ||
    evidence.validationCommitment === null ||
    session.privateState.htlcHash === null ||
    session.privateState.settlementTranscriptHash === null
  ) return false;
  const base = actualLeg === "base";
  return expected.leg === actualLeg &&
    expected.mintUrl === (base ? session.terms.baseMint : session.terms.quoteMint) &&
    expected.unit === (base ? session.terms.baseUnit : session.terms.quoteUnit) &&
    expected.amount === (base ? session.terms.baseAmount : session.terms.quoteAmount) &&
    expected.hash === session.privateState.htlcHash &&
    expected.locktime === (leg === "base" ? session.plan.longLocktime : session.plan.shortLocktime) &&
    expected.binding.sessionId === session.sessionId &&
    expected.binding.reservationId === session.reservationId &&
    expected.binding.transcriptHash === session.privateState.settlementTranscriptHash;
}

function walletAppliedRefund(
  session: TradeSession,
  leg: "base" | "quote"
): boolean {
  const operation = session.privateState.cashuOperation;
  return operation !== null &&
    operation.status === "wallet_applied" &&
    operation.kind === "refund" &&
    operation.leg === leg &&
    operation.result !== null &&
    operation.artifact.operationCommitment ===
      session.evidence.legs[leg].refundOperationCommitment;
}

function hasPostExpiryUnspentObservation(
  session: TradeSession,
  leg: "base" | "quote",
  eligibleAfter: number
): boolean {
  const evidence = session.evidence.legs[leg];
  return (
    evidence.mintState === "UNSPENT" &&
    evidence.observedAt !== null &&
    evidence.observedAt > eligibleAfter &&
    evidence.proofCount !== null &&
    evidence.proofCount > 0 &&
    session.privateState.legs[leg].observations.some((observation) =>
      observation.state === "UNSPENT" &&
      observation.observedAt === evidence.observedAt &&
      observation.proofCount === evidence.proofCount
    )
  );
}

function unsafePreparedOperation(session: TradeSession, now: number): boolean {
  const operation = session.privateState.cashuOperation;
  if (!operation || operation.status !== "prepared") return false;
  if (operation.kind === "refund") {
    const locktime = legSlot(session, operation.leg) === "base"
      ? session.plan.longLocktime
      : session.plan.shortLocktime;
    return now <= locktime + session.plan.refundGuardSeconds;
  }
  const cutoff = operation.kind === "claim" && legSlot(session, operation.leg) === "base"
    ? session.plan.takerClaimCutoff
    : session.plan.makerClaimCutoff;
  return now >= cutoff;
}

function unsafeStagedDelivery(session: TradeSession, now: number): boolean {
  const outbox = session.privateState.outbox;
  if (!outbox || outbox.status !== "staged") return false;
  if (Number.isSafeInteger(outbox.message.expires_at) && now >= outbox.message.expires_at) {
    return true;
  }
  if ([
    "reserve_propose",
    "reserve_accept",
    "session_ack",
    "base_lock",
    "base_lock_ack",
    "quote_lock",
    "quote_lock_ack"
  ].includes(outbox.message.type)) {
    return now >= session.plan.makerClaimCutoff;
  }
  if (outbox.message.type === "fill_request") {
    return now >= session.plan.takerClaimCutoff;
  }
  return false;
}

function recoveryAction(session: TradeSession, now: number): CoordinatorAction | undefined {
  const makerOfferLeg = slotLeg(session, "base");
  const takerPaymentLeg = slotLeg(session, "quote");
  const base = session.privateState.legs[makerOfferLeg];
  const quote = session.privateState.legs[takerPaymentLeg];
  const baseSpent = independentlySpent(session, makerOfferLeg);
  const quoteSpent = independentlySpent(session, takerPaymentLeg);
  const guard = session.plan.refundGuardSeconds;

  const quoteExpiryGuard = session.plan.shortLocktime + guard;
  if (session.role === "taker" && quote.token !== null && !quoteSpent && now >= quoteExpiryGuard) {
    return hasPostExpiryUnspentObservation(session, takerPaymentLeg, quoteExpiryGuard)
      ? { kind: "prepare_quote_refund" }
      : { kind: "observe_quote" };
  }
  const baseExpiryGuard = session.plan.longLocktime + guard;
  if (session.role === "maker" && base.token !== null && !baseSpent && now >= baseExpiryGuard) {
    return hasPostExpiryUnspentObservation(session, makerOfferLeg, baseExpiryGuard)
      ? { kind: "prepare_base_refund" }
      : { kind: "observe_base" };
  }

  const phase = session.privateState.transcript.choreography.phase;
  if (
    session.role === "maker" &&
    ["awaiting_reserve_accept", "settling"].includes(phase) &&
    now >= session.plan.makerClaimCutoff
  ) {
    return { kind: "enter_recovery" };
  }
  if (session.role === "taker" && phase === "settling" &&
    now >= session.plan.takerClaimCutoff) {
    return { kind: "enter_recovery" };
  }
  return undefined;
}

/**
 * Chooses at most one durable or external effect. The executor must persist the
 * corresponding journal transition before asking for another action.
 */
export function nextCoordinatorAction(
  session: TradeSession,
  currentTime: number
): CoordinatorAction {
  const now = safeNow(currentTime);

  const cashu = session.privateState.cashuOperation;
  const publication = session.pendingOrderPublication;
  if (cashu?.status === "completed") return { kind: "reconcile_wallet" };
  if (requiresFrozenRecovery(session)) return { kind: "enter_recovery" };
  const recovering = session.privateState.transcript.choreography.phase === "refunding";
  if (recovering && session.role === "maker" && session.reserveProjectionId !== null && noFundsCommitted(session)) {
    if (exactCommittedRelease(session)) return { kind: "none" };
    if (now < session.plan.reservationExpiresAt) return { kind: "none" };
    if (publication?.operation === "release") return { kind: publication.status === "staged"
      ? "publish_order_projection" : "commit_order_publication" };
    if (publication !== null && !usesDirectRouting(session)) return { kind: publication.status === "committed"
      ? "clear_order_publication" : publication.status === "staged" ? "publish_order_projection" : "commit_order_publication" };
    return { kind: "stage_order_release" };
  }
  if (session.phase === "frozen" && terminal(session)) return { kind: "none" };
  const deferred = session.privateState.recoveryOperation;
  const pendingRecovery = deferred !== undefined && !deferred.cancelled &&
    deferred.operation.status !== "wallet_applied";
  const deferredAction: CoordinatorAction = deferred?.operation.status === "completed"
    ? { kind: "reconcile_recovery_operation" } : { kind: "recover_cashu_operation" };
  if (recovering && deferred?.operation.status === "completed") return deferredAction;
  if (recovering && bothLegsSpent(session) && !pendingRecovery && cashu?.status !== "prepared") {
    if (terminal(session)) return { kind: "none" };
    if (usesDirectRouting(session)) {
      return session.role === "maker" && session.fillProjectionId === null
        ? { kind: "stage_order_fill" } : { kind: "complete_settlement" };
    }
    if (session.role === "taker") return { kind: "verify_order_fill" };
    if (publication?.operation === "reserve") {
      return { kind: publication.status === "committed" ? "clear_order_publication"
        : publication.status === "staged" ? "publish_order_projection" : "commit_order_publication" };
    }
    if (session.fillProjectionId === null) return { kind: "stage_order_fill" };
    return { kind: publication?.status === "committed" ? "complete_settlement"
      : publication?.status === "acknowledged" ? "commit_order_publication" : "publish_order_projection" };
  }
  if (recovering && cashu?.status === "prepared") {
    if (cashu.kind !== "refund") return { kind: "enter_recovery" };
    if (unsafePreparedOperation(session, now)) return { kind: "none" };
    return { kind: cashu.inputsReserved ? "execute_cashu_operation" : "reserve_cashu_inputs" };
  }
  if (recovering && cashu?.status === "wallet_applied" && cashu.kind !== "refund") {
    return { kind: "clear_cashu_operation" };
  }
  if (recovering && cashu?.status === "wallet_applied" && cashu.kind === "refund") {
    if (pendingRecovery) return deferredAction;
    if (session.role === "taker" || session.reserveProjectionId === null) {
      return { kind: session.phase === "released" ? "none" : "finish_recovery" };
    }
  }
  if (recovering && cashu?.status !== "prepared" &&
    !(cashu?.status === "wallet_applied" && cashu.kind === "refund")) {
    if (exactCommittedRelease(session)) return { kind: "none" };
    if (deferred?.operation.status === "wallet_applied" && deferred.operation.kind === "claim" &&
      !independentlySpent(session, deferred.operation.leg)) {
      return { kind: legSlot(session, deferred.operation.leg) === "base" ? "observe_base" : "observe_quote" };
    }
    const due = recoveryAction(session, now);
    if (due) return due;
    if (deferred?.cancelled && session.privateState.legs[slotLeg(session, session.role === "maker" ? "base" : "quote")].token === null) {
      return { kind: session.phase === "frozen" ? "none" : "finish_recovery" };
    }
    return pendingRecovery ? deferredAction : { kind: "none" };
  }
  if (!recovering && (unsafeStagedDelivery(session, now) ||
    (session.privateState.pendingIncoming !== null &&
      (now >= session.plan.makerClaimCutoff || now >= session.privateState.pendingIncoming.message.expires_at)))) {
    return { kind: "enter_recovery" };
  }
  const awaitingClaim = session.role === "taker" &&
    ["settling", "awaiting_fill_request", "awaiting_settlement_ack"].includes(session.privateState.transcript.choreography.phase);
  if (!recovering && session.privateState.inbox.status !== "registered" &&
    now >= (awaitingClaim ? session.plan.takerClaimCutoff : session.plan.makerClaimCutoff)) {
    return { kind: "enter_recovery" };
  }
  if (cashu?.status === "wallet_applied" && cashu.kind === "refund") {
    const releasableRefund =
      session.role === "maker" &&
      session.reserveProjectionId !== null &&
      walletAppliedRefund(session, slotLeg(session, "base"));
    if (!releasableRefund) return { kind: "clear_cashu_operation" };
    if (publication === null) return { kind: "stage_order_release" };
    if (publication.operation !== "release") {
      if (usesDirectRouting(session) && publication.operation === "reserve") return { kind: "stage_order_release" };
      return publication.operation === "reserve" &&
        publication.status === "committed"
        ? { kind: "clear_order_publication" }
        : { kind: "enter_recovery" };
    }
    if (publication.status === "committed") {
      return { kind: "clear_cashu_operation" };
    }
  }

  if (publication !== null && publication.status !== "committed" &&
    (!usesDirectRouting(session) || publication.operation === "release")) {
    switch (publication.status) {
      case "staged":
        return { kind: "publish_order_projection" };
      case "acknowledged":
        return { kind: "commit_order_publication" };
    }
  }

  switch (session.privateState.inbox.status) {
    case "unregistered":
      return { kind: "stage_inbox_registration" };
    case "staged":
      if (!usesDirectRouting(session)) return { kind: "publish_inbox_registration" };
      break;
    case "acknowledged":
      if (!usesDirectRouting(session)) return { kind: "verify_inbox_registration" };
      break;
    case "registered":
      break;
  }

  const outbox = session.privateState.outbox;
  if (outbox?.status === "acknowledged") return { kind: "commit_outbox" };
  if (outbox?.status === "staged") {
    return unsafeStagedDelivery(session, now)
      ? { kind: "enter_recovery" }
      : { kind: "deliver_outbox" };
  }

  if (cashu?.status === "prepared") {
    if (unsafePreparedOperation(session, now)) return { kind: "enter_recovery" };
    return cashu.inputsReserved
      ? { kind: "execute_cashu_operation" }
      : { kind: "reserve_cashu_inputs" };
  }

  const incoming = session.privateState.pendingIncoming;
  if (incoming !== null) {
    switch (incoming.validation.status) {
      case "unvalidated":
        return { kind: "validate_incoming" };
      case "validated":
        return { kind: "commit_incoming" };
      case "rejected":
        return { kind: "enter_recovery" };
    }
  }

  if (terminal(session)) return { kind: "none" };
  if (session.privateState.transcript.choreography.phase === "settled") {
    return { kind: "enter_recovery" };
  }
  const recovery = recoveryAction(session, now);
  if (recovery) return recovery;

  const phase = session.privateState.transcript.choreography.phase;
  if (phase !== "refunding" && now >= session.plan.reservationExpiresAt) {
    return { kind: "enter_recovery" };
  }
  if (publication?.status === "committed" && !usesDirectRouting(session)) {
    if (publication.operation === "reserve") {
      return { kind: "clear_order_publication" };
    }
    if (publication.operation === "fill") {
      return { kind: "enter_recovery" };
    }
    if (publication.operation === "release") return { kind: "none" };
  }
  switch (phase) {
    case "awaiting_reserve_propose":
      if (now >= session.plan.makerClaimCutoff) return { kind: "enter_recovery" };
      return session.role === "taker"
        ? { kind: "stage_reserve_propose" }
        : { kind: "poll_inbox" };
    case "awaiting_reserve_accept":
      if (now >= session.plan.makerClaimCutoff) return { kind: "enter_recovery" };
      return session.role === "maker"
        ? session.reserveProjectionId === null
          ? { kind: "stage_order_reserve" }
          : session.privateState.legs[slotLeg(session, "base")].token === null
            ? { kind: "prepare_base_lock" }
            : lockReady(session, "base")
              ? { kind: "stage_reserve_accept" }
              : { kind: "enter_recovery" }
        : { kind: "poll_inbox" };
    case "awaiting_session_ack":
      if (now >= session.plan.makerClaimCutoff) return { kind: "enter_recovery" };
      return session.role === "taker"
        ? { kind: "stage_session_ack" }
        : { kind: "poll_inbox" };
    case "awaiting_base_lock":
      if (now >= session.plan.makerClaimCutoff) return { kind: "enter_recovery" };
      return session.role === "maker"
        ? session.privateState.legs[slotLeg(session, "base")].token === null
          ? { kind: "prepare_base_lock" }
          : lockReady(session, "base")
            ? { kind: "stage_base_lock" }
            : { kind: "enter_recovery" }
        : { kind: "poll_inbox" };
    case "awaiting_base_lock_ack":
      return session.role === "taker"
        ? { kind: "stage_base_lock_ack" }
        : { kind: "poll_inbox" };
    case "awaiting_quote_lock":
      if (now >= session.plan.makerClaimCutoff) return { kind: "enter_recovery" };
      return session.role === "taker"
        ? session.privateState.legs[slotLeg(session, "quote")].token === null
          ? { kind: "prepare_quote_lock" }
          : lockReady(session, "quote")
            ? { kind: "stage_quote_lock" }
            : { kind: "enter_recovery" }
        : { kind: "poll_inbox" };
    case "awaiting_quote_lock_ack":
      return session.role === "maker"
        ? { kind: "stage_quote_lock_ack" }
        : { kind: "poll_inbox" };
    case "awaiting_claim_notice":
      if (session.role === "taker") return { kind: "poll_inbox" };
      if (now >= session.plan.makerClaimCutoff) return { kind: "enter_recovery" };
      if (!lockReady(session, "quote")) return { kind: "enter_recovery" };
      return session.evidence.legs[slotLeg(session, "quote")].claimOperationCommitment === null
        ? { kind: "prepare_quote_claim" }
        : independentlySpent(session, slotLeg(session, "quote"))
          ? { kind: "stage_claim_notice" }
          : { kind: "observe_quote" };
    case "awaiting_fill_request":
      if (session.role === "maker") return { kind: "poll_inbox" };
      if (now >= session.plan.takerClaimCutoff) return { kind: "enter_recovery" };
      if (
        !independentlySpent(session, slotLeg(session, "quote")) ||
        session.privateState.preimage === null
      ) {
        return { kind: "observe_quote" };
      }
      if (session.evidence.legs[slotLeg(session, "base")].claimOperationCommitment === null) {
        return { kind: "prepare_base_claim" };
      }
      if (!independentlySpent(session, slotLeg(session, "base"))) {
        return { kind: "observe_base" };
      }
      return { kind: "stage_fill_request" };
    case "awaiting_settlement_ack":
      if (session.role === "taker") return { kind: "poll_inbox" };
      if (!independentlySpent(session, slotLeg(session, "quote"))) {
        return { kind: "observe_quote" };
      }
      if (!independentlySpent(session, slotLeg(session, "base"))) {
        return { kind: "observe_base" };
      }
      return session.fillProjectionId === null
        ? { kind: "stage_order_fill" }
        : { kind: "enter_recovery" };
    case "settling": {
      const offerLeg = slotLeg(session, "base");
      const paymentLeg = slotLeg(session, "quote");
      if (!independentlySpent(session, paymentLeg)) {
        if (
          session.role === "maker" &&
          session.evidence.legs[paymentLeg].claimOperationCommitment === null
        ) return { kind: "prepare_quote_claim" };
        return { kind: "observe_quote" };
      }
      if (session.role === "taker" && session.privateState.preimage === null) {
        return { kind: "observe_quote" };
      }
      if (!independentlySpent(session, offerLeg)) {
        if (
          session.role === "taker" &&
          session.evidence.legs[offerLeg].claimOperationCommitment === null
        ) return { kind: "prepare_base_claim" };
        return { kind: "observe_base" };
      }
      if (usesDirectRouting(session)) {
        return session.role === "maker" && session.fillProjectionId === null
          ? { kind: "stage_order_fill" }
          : { kind: "complete_settlement" };
      }
      return session.role === "maker"
        ? session.fillProjectionId === null
          ? { kind: "stage_order_fill" }
          : { kind: "enter_recovery" }
        : { kind: "verify_order_fill" };
    }
    case "refunding":
      return { kind: "none" };
    case "failed":
      return { kind: "none" };
  }
}
