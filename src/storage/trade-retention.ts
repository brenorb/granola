import { RESOURCE_LIMITS, ResourceLimitError, boundedJsonBytes } from "../core/resource-limits.js";
import { requiresFrozenRecovery, type TradeSession } from "../trade/session.js";

export const TRADE_RETENTION_LIMITS = Object.freeze({ active: RESOURCE_LIMITS.activeTradeSessions, bytes: RESOURCE_LIMITS.privateStoreBytes,
  sessionBytes: RESOURCE_LIMITS.sessionBytes });

export function hasUnresolvedWork(session: TradeSession): boolean {
  const operation = session.privateState.cashuOperation;
  const recovery = session.privateState.recoveryOperation;
  if ((operation && operation.status !== "wallet_applied") ||
    (recovery && !recovery.cancelled && recovery.operation.status !== "wallet_applied")) return true;
  return session.phase === "frozen" ? requiresFrozenRecovery(session)
    : session.phase !== "filled" && session.phase !== "released";
}

/** Admission quota only: existing exact-output recovery must remain writable, including legacy profiles. */
export function assertTradeAdmission(
  current: readonly TradeSession[], next: TradeSession, _bindings: readonly unknown[],
  limits: Readonly<{ active: number; bytes: number; sessionBytes: number }> = TRADE_RETENTION_LIMITS
): void {
  if (Object.values(limits).some(value => !Number.isSafeInteger(value) || value < 1)) throw new ResourceLimitError();
  const active = current.filter(hasUnresolvedWork);
  if (active.length + Number(hasUnresolvedWork(next)) > limits.active) throw new ResourceLimitError();
  // Completed sessions and idempotency bindings remain durable without charging active work.
  let charged = 2048;
  for (const session of [...active, next]) {
    const bytes = boundedJsonBytes(session, session === next ? limits.sessionBytes : limits.bytes);
    charged += hasUnresolvedWork(session) ? Math.max(bytes, limits.sessionBytes) : bytes;
    if (charged > limits.bytes) throw new ResourceLimitError();
  }
}
