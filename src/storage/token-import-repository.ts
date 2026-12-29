import type { PreparedTokenReceive } from "../cashu/client.js";
import { canonicalJson } from "../core/canonical-json.js";
import { withSharedLock } from "../core/lock.js";
import { addProofs, createEmptyWallet, normalizeMintUrl, type WalletState } from "../core/wallet.js";
import { RESOURCE_LIMITS, ResourceLimitError, boundedJsonBytes, boundedTextBytes } from "../core/resource-limits.js";
import { EncryptedStorageDriver } from "./encrypted-storage.js";
import type { AtomicStorageDriver, WalletRepository } from "./wallet-repository.js";
import { IMPORTS_KEY, loadTokenImports, type ImportRecord, type PendingImport } from "./token-import-state.js";
import { ProofReservationRepository } from "./proof-reservation-repository.js";
import { withStorageLock } from "./mutation-lock.js";
import { tokenImportInputs } from "../cashu/import-inputs.js";

export const TOKEN_IMPORT_RETENTION = Object.freeze({
  pending: 8, bytes: RESOURCE_LIMITS.privateStoreBytes, recordBytes: RESOURCE_LIMITS.sessionBytes
});

function importRecordBytes(record: ImportRecord, ceiling: number): number {
  if (record.status === "credited") return boundedJsonBytes(record, ceiling);
  // Token text is an opaque blob with its own decoding ceiling, rather than an
  // ordinary JSON field. Charge both representations retained by the journal.
  return boundedTextBytes(record.token, ceiling) + boundedJsonBytes(record.prepared, ceiling) + 256;
}

function assertImportAdmission(records: ImportRecord[], record: PendingImport): void {
  const pending = records.filter(item => item.status === "prepared");
  if (pending.length >= TOKEN_IMPORT_RETENTION.pending ||
    importRecordBytes(record, TOKEN_IMPORT_RETENTION.recordBytes) > TOKEN_IMPORT_RETENTION.recordBytes) {
    throw new ResourceLimitError();
  }
  let charged = TOKEN_IMPORT_RETENTION.recordBytes + 2048;
  for (const item of pending) {
    const size = importRecordBytes(item, TOKEN_IMPORT_RETENTION.bytes);
    charged += Math.max(size, TOKEN_IMPORT_RETENTION.recordBytes);
    if (charged > TOKEN_IMPORT_RETENTION.bytes) throw new ResourceLimitError();
  }
}

/** Private checkpoints and completion receipts share the wallet's atomic driver. */
export class TokenImportRepository {
  private readonly encrypted: EncryptedStorageDriver;

  constructor(private readonly driver: AtomicStorageDriver) {
    this.encrypted = new EncryptedStorageDriver(driver, "granola-token-imports");
  }

  runExclusive<T>(action: () => Promise<T>): Promise<T> {
    return withSharedLock("granola-token-imports-write", action);
  }

  private async load(): Promise<ImportRecord[]> {
    return loadTokenImports(this.driver);
  }

  async get(id: string): Promise<ImportRecord | undefined> {
    return (await this.load()).find(item => item.id === id);
  }

  async pending(): Promise<PendingImport[]> {
    return (await this.load()).filter((item): item is PendingImport => item.status === "prepared");
  }

  async savePrepared(id: string, token: string, prepared: PreparedTokenReceive): Promise<void> {
    return withStorageLock(this.driver, "bearer-input-allocation", async () => {
      if (prepared.tokenHash !== id) throw new Error("Token import checkpoint has a different fingerprint");
      const records = await this.load();
      const existing = records.find(item => item.id === id);
      const record: PendingImport = { id, status: "prepared", token: token.trim(), prepared };
      if (existing) {
        if (canonicalJson(existing) !== canonicalJson(record)) throw new Error("Token import checkpoint changed");
        return;
      }
      assertImportAdmission(records, record);
      if (!/^[0-9a-f]{64}$/.test(id) || prepared.version !== 1 || !record.token) {
        throw new Error("Token import storage is corrupt");
      }
      const inputs = tokenImportInputs(prepared);
      if (!inputs.proofs.length || new Set(inputs.proofs.map(proof => proof.secret)).size !== inputs.proofs.length) {
        throw new Error("Token import storage is corrupt");
      }
      addProofs(createEmptyWallet(), inputs);
      const mintUrl = normalizeMintUrl(inputs.mintUrl);
      const allocated = new Set((await new ProofReservationRepository(this.driver).load()).reservations
        .filter(item => item.mintUrl === mintUrl).map(item => item.proofSecret));
      if (inputs.proofs.some(proof => allocated.has(proof.secret))) {
        throw new Error("Selected proof is already reserved");
      }
      await this.encrypted.set(IMPORTS_KEY, [...records, record]);
    });
  }

  async credit(id: string, wallet: WalletRepository, state: WalletState): Promise<void> {
    return withStorageLock(this.driver, "bearer-input-allocation", async () => {
      const records = await this.load();
      const index = records.findIndex(item => item.id === id && item.status === "prepared");
      if (index < 0) throw new Error("Token import credit lacks a prepared checkpoint");
      records[index] = { id, status: "credited" };
      // The encrypted receipt and wallet proofs must become durable together.
      const entry = await this.encrypted.prepareSet(IMPORTS_KEY, records);
      await wallet.saveAlongside(state, this.driver, entry);
    });
  }

  async clear(): Promise<void> { await this.encrypted.delete(IMPORTS_KEY); }
}
