import type { PreparedTokenReceive } from "../cashu/client.js";
import { canonicalJson } from "../core/canonical-json.js";
import { withSharedLock } from "../core/lock.js";
import type { WalletState } from "../core/wallet.js";
import { EncryptedStorageDriver } from "./encrypted-storage.js";
import type { AtomicStorageDriver, WalletRepository } from "./wallet-repository.js";

const IMPORTS_KEY = "granola.token-imports.v1";
type PendingImport = { id: string; status: "prepared"; token: string; prepared: PreparedTokenReceive };
type ImportRecord = PendingImport | { id: string; status: "credited" };

/** Private checkpoints and completion receipts share the wallet's atomic driver. */
export class TokenImportRepository {
  private readonly encrypted: EncryptedStorageDriver;

  constructor(private readonly driver: AtomicStorageDriver) {
    this.encrypted = new EncryptedStorageDriver(driver, "granola-token-imports",
      action => withSharedLock("granola-token-imports-key-write", action));
  }

  runExclusive<T>(action: () => Promise<T>): Promise<T> {
    return withSharedLock("granola-token-imports-write", action);
  }

  private async load(): Promise<ImportRecord[]> {
    const stored = await this.encrypted.get(IMPORTS_KEY);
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

  async get(id: string): Promise<ImportRecord | undefined> {
    return (await this.load()).find(item => item.id === id);
  }

  async pending(): Promise<PendingImport[]> {
    return (await this.load()).filter((item): item is PendingImport => item.status === "prepared");
  }

  async savePrepared(id: string, token: string, prepared: PreparedTokenReceive): Promise<void> {
    if (prepared.tokenHash !== id) throw new Error("Token import checkpoint has a different fingerprint");
    const records = await this.load();
    const existing = records.find(item => item.id === id);
    const record: PendingImport = { id, status: "prepared", token: token.trim(), prepared };
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(record)) throw new Error("Token import checkpoint changed");
      return;
    }
    await this.encrypted.set(IMPORTS_KEY, [...records, record]);
  }

  async credit(id: string, wallet: WalletRepository, state: WalletState): Promise<void> {
    const records = await this.load();
    const index = records.findIndex(item => item.id === id && item.status === "prepared");
    if (index < 0) throw new Error("Token import credit lacks a prepared checkpoint");
    records[index] = { id, status: "credited" };
    // The encrypted receipt and wallet proofs must become durable together.
    const entry = await this.encrypted.prepareSet(IMPORTS_KEY, records);
    await wallet.saveAlongside(state, this.driver, entry);
  }

  async clear(): Promise<void> { await this.encrypted.delete(IMPORTS_KEY); }
}
