import type { PreparedTokenReceive } from "../cashu/client.js";
import { tokenImportInputs } from "../cashu/import-inputs.js";
import type { ProofReservation } from "../core/proof-reservations.js";
import { EncryptedStorageDriver } from "./encrypted-storage.js";
import { normalizeMintUrl } from "../core/wallet.js";
import type { StorageDriver } from "./wallet-repository.js";

export const IMPORTS_KEY = "granola.token-imports.v1";
export type PendingImport = { id: string; status: "prepared"; token: string; prepared: PreparedTokenReceive };
export type ImportRecord = PendingImport | { id: string; status: "credited" };

export async function loadTokenImports(driver: StorageDriver): Promise<ImportRecord[]> {
  const stored = await new EncryptedStorageDriver(driver, "granola-token-imports").get(IMPORTS_KEY);
  if (stored === undefined || stored === null) return [];
  if (!Array.isArray(stored)) throw new Error("Token import storage is corrupt");
  const seen = new Set<string>();
  for (const item of stored) {
    if (!item || !/^[0-9a-f]{64}$/.test(item.id) || seen.has(item.id) ||
      !["prepared", "credited"].includes(item.status) ||
      (item.status === "prepared" && (typeof item.token !== "string" || !item.token ||
        item.prepared?.version !== 1 || item.prepared.tokenHash !== item.id ||
        typeof item.prepared.mintUrl !== "string" || typeof item.prepared.unit !== "string" ||
        !item.prepared.preview || !Array.isArray(item.prepared.preview.inputs)))) {
      throw new Error("Token import storage is corrupt");
    }
    seen.add(item.id);
  }
  return stored as ImportRecord[];
}

/** Derived from the journal, so allocation and exact-output recovery cannot diverge. */
export async function pendingImportReservations(driver: StorageDriver): Promise<ProofReservation[]> {
  return (await loadTokenImports(driver)).flatMap(record => record.status === "credited" ? [] :
    tokenImportInputs(record.prepared).proofs.map(proof => ({
      proofSecret: proof.secret, sessionId: record.id,
      mintUrl: normalizeMintUrl(record.prepared.mintUrl), unit: record.prepared.unit, reservedAt: 0
    })));
}
