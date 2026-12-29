import { assertWalletState, createEmptyWallet, type WalletState } from "../core/wallet.js";
import { canonicalJson } from "../core/canonical-json.js";
import { withStorageLock } from "./mutation-lock.js";
import { EncryptedStorageDriver } from "./encrypted-storage.js";
import { loadPrivateValue, samePrivateValue } from "./private-migration.js";

const WALLET_KEY = "granola.wallet.v1";

export interface StorageDriver {
  /** Use the same key on all connections to a store, or omit it on all of them. */
  readonly coordinationKey?: string;
  readonly invalidationSignal?: AbortSignal;
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Atomically remove an absent or matching JSON value; preserve divergent data. */
  deleteIfUnchanged?(key: string, expected: unknown): Promise<boolean>;
}

export type StorageEntry = readonly [key: string, value: unknown];
export type StorageCheck = (entries: readonly StorageEntry[]) => Promise<void>;

export interface AtomicStorageDriver extends StorageDriver {
  setMany(entries: readonly StorageEntry[]): Promise<void>;
  entries(): Promise<StorageEntry[]>;
  deleteManyIf(keys: readonly string[], check: StorageCheck): Promise<void>;
  setManyIf(entries: readonly StorageEntry[], check: StorageCheck): Promise<void>;
  resetDatabase(check?: StorageCheck): Promise<void>;
}


export class WalletRepository {
  private readonly encrypted: EncryptedStorageDriver;
  constructor(private readonly driver: StorageDriver) {
    this.encrypted = new EncryptedStorageDriver(driver, "granola-wallet",
      action => withStorageLock(driver, "wallet-encryption-key", action));
  }

  runExclusive<T>(action: () => Promise<T>): Promise<T> {
    return withStorageLock(this.driver, "wallet-operation", action);
  }

  private async assertNext(state: WalletState): Promise<void> {
    assertWalletState(state);
    const current = await this.loadUnlocked();
    if (state.revision === current.revision && canonicalJson(state) === canonicalJson(current)) return;
    if (state.revision !== current.revision + 1) throw new Error("Wallet revision changed; reload before retrying");
  }

  async load(): Promise<WalletState> {
    return withStorageLock(this.driver, "wallet-commit", () => this.loadUnlocked());
  }

  private async loadUnlocked(): Promise<WalletState> {
    const stored = await loadPrivateValue(this.encrypted, this.driver, WALLET_KEY, assertWalletState);
    if (stored === undefined || stored === null) return createEmptyWallet();
    return structuredClone(stored);
  }

  async save(state: WalletState): Promise<void> {
    return withStorageLock(this.driver, "wallet-commit", async () => {
      await this.assertNext(state);
      await this.encrypted.set(WALLET_KEY, structuredClone(state));
    });
  }

  async saveAlongside(
    state: WalletState,
    driver: AtomicStorageDriver,
    entry: StorageEntry
  ): Promise<void> {
    if (driver !== this.driver) throw new Error("Wallet and funding quotes must share storage");
    return withStorageLock(this.driver, "wallet-commit", async () => {
      await this.assertNext(state);
      await driver.setMany([await this.encrypted.prepareSet(WALLET_KEY, state), entry]);
    });
  }

  async clear(): Promise<void> {
    await withStorageLock(this.driver, "wallet-commit", async () => {
      await this.encrypted.delete(WALLET_KEY);
      await this.driver.delete(WALLET_KEY);
    });
  }
}

export class MemoryStorageDriver implements AtomicStorageDriver {
  readonly coordinationKey = crypto.randomUUID();
  private readonly values = new Map<string, unknown>();
  private readonly invalidation = new AbortController();
  readonly invalidationSignal = this.invalidation.signal;

  private live(): void { this.invalidationSignal.throwIfAborted(); }

  private access<T>(action: () => Promise<T>): Promise<T> {
    return withStorageLock(this, "lifecycle", async () => { this.live(); return action(); }, "shared");
  }

  async get(key: string): Promise<unknown> {
    return this.access(async () => {
      const value = this.values.get(key);
      return value === undefined ? undefined : structuredClone(value);
    });
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.access(async () => { this.values.set(key, structuredClone(value)); });
  }

  async setMany(entries: readonly StorageEntry[]): Promise<void> {
    await this.access(async () => { for (const [key, value] of structuredClone(entries)) this.values.set(key, value); });
  }

  async delete(key: string): Promise<void> {
    await this.access(async () => { this.values.delete(key); });
  }

  async entries(): Promise<StorageEntry[]> {
    return this.access(async () => structuredClone([...this.values.entries()]));
  }

  async deleteIfUnchanged(key: string, expected: unknown): Promise<boolean> {
    return withStorageLock(this, "lifecycle", async () => {
      this.live();
      if (this.values.has(key) && !samePrivateValue(this.values.get(key), expected)) return false;
      this.values.delete(key);
      return true;
    });
  }

  async deleteManyIf(keys: readonly string[], check: StorageCheck): Promise<void> {
    await withStorageLock(this, "lifecycle", async () => {
      this.live();
      await check(structuredClone([...this.values.entries()]));
      for (const key of keys) this.values.delete(key);
    });
  }

  async setManyIf(entries: readonly StorageEntry[], check: StorageCheck): Promise<void> {
    await withStorageLock(this, "lifecycle", async () => {
      this.live();
      await check(structuredClone([...this.values.entries()]));
      const cloned = structuredClone(entries);
      for (const [key, value] of cloned) this.values.set(key, value);
    });
  }

  async resetDatabase(check?: StorageCheck): Promise<void> {
    await withStorageLock(this, "lifecycle", async () => {
      this.live();
      await check?.(structuredClone([...this.values.entries()]));
      this.values.clear();
      this.invalidation.abort(new Error("Wallet database was invalidated; reload this profile"));
    });
  }
}

export class IndexedDbStorageDriver implements AtomicStorageDriver {
  readonly coordinationKey: string;
  private database: Promise<IDBDatabase> | undefined;
  private readonly invalidation = new AbortController();
  readonly invalidationSignal = this.invalidation.signal;

  private invalidate(): void {
    this.invalidation.abort(new Error("Wallet database was invalidated; reload this profile"));
    void this.database?.then(database => database.close(), () => undefined);
    this.database = undefined;
  }

  constructor(
    private readonly databaseName = "granola-wallet",
    private readonly storeName = "private-wallet"
  ) { this.coordinationKey = JSON.stringify([databaseName, storeName]); }

  private open(): Promise<IDBDatabase> {
    this.invalidationSignal.throwIfAborted();
    return this.database ??= new Promise<IDBDatabase>((resolve, reject) => {
      let blocked = false;
      // Fence plaintext writers before any encrypted-store migration starts.
      const request = indexedDB.open(this.databaseName, 3);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(this.storeName)) {
          request.result.createObjectStore(this.storeName);
        }
      };
      request.onsuccess = () => {
        const database = request.result;
        if (blocked || this.invalidationSignal.aborted) {
          database.close();
          if (blocked) return;
          reject(this.invalidationSignal.reason);
          return;
        }
        database.onversionchange = () => this.invalidate();
        database.onclose = () => this.invalidate();
        resolve(database);
      };
      request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
      request.onblocked = () => {
        blocked = true;
        reject(new Error("IndexedDB upgrade is blocked; close or reload other profile tabs"));
      };
    }).catch(error => {
      this.database = undefined;
      throw error;
    });
  }

  private transact<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => () => T,
    options?: IDBTransactionOptions
  ): Promise<T> {
    return withStorageLock(this, "lifecycle", () => this.transactUnlocked(mode, operation, options), "shared");
  }

  private async transactUnlocked<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => () => T,
    options?: IDBTransactionOptions
  ): Promise<T> {
    const database = await this.open();
    this.invalidationSignal.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(this.storeName, mode, options);
      let result: () => T;
      // Resolve only after commit: an IDB request can succeed before its transaction aborts.
      transaction.oncomplete = () => {
        try { resolve(result()); } catch (error) { reject(error); }
      };
      transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB aborted"));
      try {
        result = operation(transaction.objectStore(this.storeName));
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    });
  }

  private request<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    return this.transact(mode, (store) => {
      const request = operation(store);
      return () => request.result;
    });
  }

  async get(key: string): Promise<unknown> {
    return this.request("readonly", (store) => store.get(key));
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.request("readwrite", (store) => store.put(value, key));
  }

  async setMany(entries: readonly StorageEntry[]): Promise<void> {
    await this.transact("readwrite", (store) => {
      for (const [key, value] of entries) store.put(value, key);
      return () => undefined;
    }, { durability: "strict" });
  }

  async delete(key: string): Promise<void> {
    await this.request("readwrite", (store) => store.delete(key));
  }

  async deleteIfUnchanged(key: string, expected: unknown): Promise<boolean> {
    return this.transact("readwrite", store => {
      let removed = false;
      const request = store.get(key);
      request.onsuccess = () => {
        if (request.result === undefined || samePrivateValue(request.result, expected)) {
          store.delete(key);
          removed = true;
        }
      };
      return () => removed;
    }, { durability: "strict" });
  }

  private entriesUnlocked(): Promise<StorageEntry[]> {
    return this.transactUnlocked("readonly", store => {
      const keys = store.getAllKeys();
      const values = store.getAll();
      return () => keys.result.map((key, index) => {
        if (typeof key !== "string") throw new Error("Unknown profile storage key");
        return [key, values.result[index]] as const;
      });
    });
  }

  async entries(): Promise<StorageEntry[]> {
    return withStorageLock(this, "lifecycle", () => this.entriesUnlocked(), "shared");
  }

  async deleteManyIf(keys: readonly string[], check: StorageCheck): Promise<void> {
    await withStorageLock(this, "lifecycle", async () => {
      await check(await this.entriesUnlocked());
      await this.transactUnlocked("readwrite", store => {
        for (const key of keys) store.delete(key);
        return () => undefined;
      }, { durability: "strict" });
    });
  }

  async setManyIf(entries: readonly StorageEntry[], check: StorageCheck): Promise<void> {
    await withStorageLock(this, "lifecycle", async () => {
      await check(await this.entriesUnlocked());
      await this.transactUnlocked("readwrite", store => {
        for (const [key, value] of entries) store.put(value, key);
        return () => undefined;
      }, { durability: "strict" });
    });
  }

  async resetDatabase(check?: StorageCheck): Promise<void> {
    await withStorageLock(this, "lifecycle", async () => {
      if (check) await check(await this.entriesUnlocked());
      this.invalidate();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(this.databaseName);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error ?? new Error("IndexedDB delete failed"));
        request.onblocked = () => reject(new Error("IndexedDB reset is blocked by another open profile tab"));
    });
    });
  }
}
