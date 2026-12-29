import {
  createEmptyProofReservations,
  releaseProofReservations,
  reserveProofs,
  type ProofReservationState,
  type ReleaseProofReservationsInput,
  type ReserveProofsInput
} from "../core/proof-reservations.js";
import { normalizeMintUrl } from "../core/wallet.js";
import type { StorageDriver } from "./wallet-repository.js";
import { withStorageLock } from "./mutation-lock.js";
import { EncryptedStorageDriver } from "./encrypted-storage.js";
import { loadPrivateValue } from "./private-migration.js";
import { pendingImportReservations } from "./token-import-state.js";

const PROOF_RESERVATIONS_KEY = "granola.proof-reservations.v1";
const SESSION_ID = /^[0-9a-f]{64}$/;

function reservationKey(item: { mintUrl: string; proofSecret: string }): string {
  return JSON.stringify([item.mintUrl, item.proofSecret]);
}

function assertState(value: unknown): asserts value is ProofReservationState {
  if (!value || typeof value !== "object") {
    throw new Error("Proof reservation storage is corrupt");
  }
  const state = value as Partial<ProofReservationState>;
  if (
    state.version !== 1 ||
    !Number.isSafeInteger(state.revision) ||
    (state.revision ?? -1) < 0 ||
    !Array.isArray(state.reservations)
  ) {
    throw new Error("Proof reservation storage is corrupt");
  }
  const seen = new Set<string>();
  for (const item of state.reservations) {
    if (
      !item ||
      typeof item.proofSecret !== "string" ||
      !item.proofSecret ||
      seen.has(reservationKey(item)) ||
      typeof item.sessionId !== "string" ||
      !SESSION_ID.test(item.sessionId) ||
      typeof item.mintUrl !== "string" ||
      typeof item.unit !== "string" ||
      !/^[a-z][a-z0-9_-]{0,15}$/.test(item.unit) ||
      !Number.isSafeInteger(item.reservedAt) ||
      item.reservedAt < 0
    ) {
      throw new Error("Proof reservation storage is corrupt");
    }
    let normalized: string;
    try {
      normalized = normalizeMintUrl(item.mintUrl);
    } catch {
      throw new Error("Proof reservation storage is corrupt");
    }
    if (normalized !== item.mintUrl) {
      throw new Error("Proof reservation storage is corrupt");
    }
    seen.add(reservationKey(item));
  }
}

/**
 * Revision checks and durable writes share one storage lock, even for direct
 * callers. Higher-level wallet decisions use the profile operation lock too.
 */
export class ProofReservationRepository {
  private readonly encrypted: EncryptedStorageDriver;
  constructor(private readonly driver: StorageDriver) {
    this.encrypted = new EncryptedStorageDriver(driver, "granola-proof-reservations",
      action => withStorageLock(driver, "reservation-encryption-key", action));
  }

  async load(): Promise<ProofReservationState> {
    return withStorageLock(this.driver, "proof-reservations", async () => this.withImports(await this.loadUnlocked()));
  }

  private async withImports(state: ProofReservationState): Promise<ProofReservationState> {
    const allocated = new Set(state.reservations.map(reservationKey));
    const imports = (await pendingImportReservations(this.driver)).filter(item => {
      if (allocated.has(reservationKey(item))) return false;
      allocated.add(reservationKey(item));
      return true;
    });
    // Legacy overlapping allocations stay recoverable; neither journal is discarded.
    return { ...state, reservations: [...state.reservations, ...imports] };
  }

  private async loadUnlocked(): Promise<ProofReservationState> {
    const stored = await loadPrivateValue(this.encrypted, this.driver, PROOF_RESERVATIONS_KEY, assertState);
    if (stored === undefined || stored === null) return createEmptyProofReservations();
    return structuredClone(stored);
  }

  async reserve(
    expectedRevision: number,
    input: ReserveProofsInput
  ): Promise<ProofReservationState> {
    return withStorageLock(this.driver, "bearer-input-allocation", async () => {
      const mintUrl = normalizeMintUrl(input.mintUrl);
      const pending = new Set((await pendingImportReservations(this.driver))
        .filter(item => item.mintUrl === mintUrl).map(item => item.proofSecret));
      if (input.proofSecrets.some(secret => pending.has(secret))) {
        throw new Error("Selected proof is already reserved");
      }
      return this.update(expectedRevision, (state) => reserveProofs(state, input));
    });
  }

  async release(
    expectedRevision: number,
    input: ReleaseProofReservationsInput
  ): Promise<ProofReservationState> {
    return this.update(expectedRevision, (state) => releaseProofReservations(state, input));
  }

  private async update(
    expectedRevision: number,
    mutate: (state: ProofReservationState) => ProofReservationState
  ): Promise<ProofReservationState> {
    return withStorageLock(this.driver, "proof-reservations", async () => {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw new Error("Expected proof reservation revision is invalid");
      }
      const current = await this.loadUnlocked();
      if (current.revision !== expectedRevision) {
        throw new Error("Proof reservation revision changed");
      }
      const next = mutate(current);
      if (next === current) return this.withImports(current);
      assertState(next);
      await this.encrypted.set(PROOF_RESERVATIONS_KEY, structuredClone(next));
      return this.withImports(structuredClone(next));
    });
  }
}
