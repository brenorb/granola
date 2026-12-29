import { describe, expect, it, vi } from "vitest";

import { addProofs, createEmptyWallet } from "../core/wallet.js";
import {
  MemoryStorageDriver,
  IndexedDbStorageDriver,
  WalletRepository
} from "./wallet-repository.js";

describe("wallet repository", () => {
  it("holds storage maintenance ownership through checking and deleting", async () => {
    const driver = new MemoryStorageDriver();
    await driver.set("wallet", "offline-wallet-marker");
    let release!: () => void;
    let checked!: () => void;
    const started = new Promise<void>(resolve => { checked = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const clearing = driver.deleteManyIf(["wallet"], async snapshot => {
      expect(snapshot).toEqual([["wallet", "offline-wallet-marker"]]);
      checked();
      await gate;
    });
    await started;
    let wrote = false;
    const writing = driver.set("new-journal", "offline-journal-marker").then(() => { wrote = true; });
    await Promise.resolve();
    expect(wrote).toBe(false);
    release();
    await clearing;
    await writing;
    expect(await driver.entries()).toEqual([["new-journal", "offline-journal-marker"]]);
  });

  it("leaves the profile intact after a rejected maintenance check and invalidates queued work after reset", async () => {
    const driver = new MemoryStorageDriver();
    await driver.set("wallet", "offline-wallet-marker");
    await expect(driver.resetDatabase(async () => { throw new Error("unresolved recovery"); }))
      .rejects.toThrow("unresolved recovery");
    expect(await driver.get("wallet")).toBe("offline-wallet-marker");
    expect(driver.invalidationSignal.aborted).toBe(false);
    const resetting = driver.resetDatabase(async () => {});
    const staleWrite = driver.set("stale", "offline-stale-marker");
    await resetting;
    await expect(staleWrite).rejects.toThrow("reload this profile");
  });

  it("reads all IndexedDB keys and values in one committed snapshot", async () => {
    const getAllKeys = vi.fn(() => ({ result: ["one", "two"] }));
    const getAll = vi.fn(() => ({ result: ["first", "second"] }));
    const transaction = { objectStore: () => ({ getAllKeys, getAll }), oncomplete: () => {} };
    const database = { transaction: vi.fn(() => transaction) };
    const request = { result: database, onsuccess: () => {} };
    vi.stubGlobal("indexedDB", { open: () => { queueMicrotask(() => request.onsuccess()); return request; } });
    try {
      const driver = new IndexedDbStorageDriver("snapshot-profile");
      let finished = false;
      const snapshot = driver.entries().then(entries => { finished = true; return entries; });
      await vi.waitFor(() => expect(getAll).toHaveBeenCalledOnce());
      expect(database.transaction).toHaveBeenCalledExactlyOnceWith("private-wallet", "readonly", undefined);
      expect(getAllKeys).toHaveBeenCalledOnce();
      expect(finished).toBe(false);
      transaction.oncomplete();
      await expect(snapshot).resolves.toEqual([["one", "first"], ["two", "second"]]);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([false, true])("encrypts fresh proofs and cleans migrated plaintext (legacy=%s)", async legacy => {
    const driver = new MemoryStorageDriver();
    const repository = new WalletRepository(driver);
    const state = addProofs(createEmptyWallet(), { mintUrl: "https://mint.test", unit: "sat",
      proofs: [{ amount: "1", id: "keyset", secret: "offline-encrypted-wallet-marker", C: "offline-signature" }] });
    if (legacy) await driver.set("granola.wallet.v1", state);
    else await repository.save(state);
    expect(await new WalletRepository(driver).load()).toEqual(state);
    expect(await driver.get("granola.wallet.v1")).toBeUndefined();
    expect(JSON.stringify(await driver.get("granola-wallet.data.granola.wallet.v1"))).not.toContain("offline-encrypted-wallet-marker");
  });

  it.each([true, false])("rejects stale saves through separate connections (unkeyed adapters=%s)", async unkeyed => {
    const driver = new MemoryStorageDriver();
    const connect = () => new WalletRepository(unkeyed ? {
      get: driver.get.bind(driver), set: driver.set.bind(driver), delete: driver.delete.bind(driver)
    } : driver);
    const repositories = [connect(), connect()];
    const inputs = await Promise.all(repositories.map(repository => repository.load()));
    const states = inputs.map((state, index) => addProofs(state, {
      mintUrl: "https://mint.test", unit: "sat",
      proofs: [{ amount: "1", id: "keyset", secret: `synthetic-${index}`, C: "synthetic-signature" }]
    }));
    const results = await Promise.allSettled(repositories.map((repository, index) => repository.save(states[index]!)));
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((await repositories[0]!.load()).pockets[0]!.proofs[0]!.secret).toBe("synthetic-0");
    // Exact retries are safe; different content at that revision is not.
    await expect(repositories[1]!.save(states[0]!)).resolves.toBeUndefined();
    await expect(repositories[1]!.save(states[1]!)).rejects.toThrow("revision changed");
  });

  it.each(["pocket", "proof", "unit", "mint", "id", "secret", "C"] as const)(
    "rejects noncanonical or duplicate %s identities on save and load", async field => {
      const driver = new MemoryStorageDriver();
      const repository = new WalletRepository(driver);
      const state = addProofs(createEmptyWallet(), { mintUrl: "https://mint.test", unit: "sat",
        proofs: [{ amount: "1", id: "keyset", secret: "offline-proof-marker", C: "offline-point-marker" }] });
      const pocket = state.pockets[0]!;
      if (field === "pocket") state.pockets.push(structuredClone(pocket));
      else if (field === "proof") pocket.proofs.push(structuredClone(pocket.proofs[0]!));
      else if (field === "unit") pocket.unit = "SAT";
      else if (field === "mint") pocket.mintUrl += "/";
      else pocket.proofs[0]![field] = "";
      await expect(repository.save(state)).rejects.toThrow();
      await driver.set("granola.wallet.v1", state);
      await expect(repository.load()).rejects.toThrow();
    }
  );

  it("commits wallet and quote writes together and aborts if either put throws", async () => {
    const put = vi.fn();
    const transactions: Array<{ oncomplete?: () => void; onabort?: () => void; abort: () => void }> = [];
    const database = {
      transaction: vi.fn(() => {
        const transaction = {
          objectStore: () => ({ put }),
          abort: vi.fn(() => queueMicrotask(() => transactions.at(-1)?.onabort?.()))
        };
        transactions.push(transaction);
        return transaction;
      })
    };
    const request: { result: typeof database; onsuccess?: () => void } = { result: database };
    vi.stubGlobal("indexedDB", { open: () => {
      queueMicrotask(() => request.onsuccess?.());
      return request;
    } });
    try {
      const driver = new IndexedDbStorageDriver("funding-profile");
      const entries = [["wallet", "proofs"], ["quotes", "credited"]] as const;
      let committed = false;
      const commit = driver.setMany(entries).then(() => { committed = true; });
      await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(2));
      expect(put.mock.calls).toEqual([["proofs", "wallet"], ["credited", "quotes"]]);
      expect(database.transaction).toHaveBeenCalledExactlyOnceWith(
        "private-wallet", "readwrite", { durability: "strict" }
      );
      expect(committed).toBe(false);
      transactions[0]!.oncomplete?.();
      await commit;

      const rejected = new Error("Quote could not be written");
      put.mockImplementationOnce(() => undefined).mockImplementationOnce(() => { throw rejected; });
      await expect(driver.setMany(entries)).rejects.toBe(rejected);
      expect(transactions[1]!.abort).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it("compares and deletes legacy JSON in one transaction and waits for commit", async () => {
    const transactions: Array<{ oncomplete?: (() => void) | undefined; onabort?: () => void; error?: Error }> = [];
    let stored: unknown = { credit: "new" };
    const remove = vi.fn(() => ({}));
    const database = {
      close: vi.fn(),
      transaction: vi.fn(() => {
        const transaction = { oncomplete: undefined as (() => void) | undefined, objectStore: () => ({
          get: () => {
            const request = { result: stored, onsuccess: () => {} };
            queueMicrotask(() => request.onsuccess());
            return request;
          }, delete: remove
        }) };
        transactions.push(transaction);
        return transaction;
      })
    };
    const request = { result: database, onsuccess: () => {} };
    vi.stubGlobal("indexedDB", { open: () => {
      queueMicrotask(() => request.onsuccess());
      return request;
    } });
    try {
      const driver = new IndexedDbStorageDriver("conditional-cleanup");
      const conflict = driver.deleteIfUnchanged("legacy", { credit: "old" });
      await vi.waitFor(() => expect(transactions).toHaveLength(1));
      expect(remove).not.toHaveBeenCalled();
      transactions[0]!.oncomplete?.();
      expect(await conflict).toBe(false);

      stored = { credit: "old", optional: undefined };
      let settled = false;
      const cleanup = driver.deleteIfUnchanged("legacy", { credit: "old" }).then(result => { settled = true; return result; });
      await vi.waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith("legacy"));
      expect(settled).toBe(false);
      transactions[1]!.oncomplete?.();
      expect(await cleanup).toBe(true);
      expect(database.transaction).toHaveBeenLastCalledWith("private-wallet", "readwrite", { durability: "strict" });

      const aborted = expect(driver.deleteIfUnchanged("legacy", { credit: "old" })).rejects.toThrow("cleanup aborted");
      await vi.waitFor(() => expect(transactions).toHaveLength(3));
      transactions[2]!.error = new Error("cleanup aborted");
      transactions[2]!.onabort?.();
      await aborted;
    } finally { vi.unstubAllGlobals(); }
  });

  it("shares an open connection, waits for commit and closes on cross-tab invalidation", async () => {
    const transactions: Array<{ oncomplete?: (() => void) | undefined; onabort?: () => void; error?: Error }> = [];
    const database = {
      onversionchange: () => {},
      onclose: () => {},
      close: vi.fn(),
      transaction: vi.fn(() => {
        const transaction = {
          oncomplete: undefined as (() => void) | undefined,
          objectStore: () => ({ get: () => ({ result: "stored" }) })
        };
        transactions.push(transaction);
        return transaction;
      })
    };
    const request = { result: database, onsuccess: () => {} };
    const open = vi.fn(() => { queueMicrotask(() => request.onsuccess()); return request; });
    vi.stubGlobal("indexedDB", { open });
    try {
      const driver = new IndexedDbStorageDriver("test-profile");
      const first = driver.get("one"), second = driver.get("two");
      await vi.waitFor(() => expect(transactions).toHaveLength(2));
      let settled = false;
      void first.then(() => { settled = true; });
      await Promise.resolve();
      expect(settled).toBe(false);
      transactions[0]!.oncomplete?.();
      transactions[1]!.error = new Error("commit aborted");
      transactions[1]!.onabort?.();
      await expect(first).resolves.toBe("stored");
      await expect(second).rejects.toThrow(/commit aborted/);
      expect(open).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledWith("test-profile", 3);
      expect(database.close).not.toHaveBeenCalled();
      database.onversionchange();
      await Promise.resolve();
      expect(database.close).toHaveBeenCalledTimes(1);
      expect(driver.invalidationSignal.aborted).toBe(true);
      await expect(driver.get("one")).rejects.toThrow(/reload/);
    } finally { vi.unstubAllGlobals(); }
  });

  it("invalidates the old driver before reset and allows a fresh driver to reopen", async () => {
    const deleted = { onsuccess: () => {} };
    const deleteDatabase = vi.fn(() => { queueMicrotask(() => deleted.onsuccess()); return deleted; });
    vi.stubGlobal("indexedDB", { deleteDatabase });
    try {
      const driver = new IndexedDbStorageDriver("test-profile");
      const invalidated = vi.fn();
      driver.invalidationSignal.addEventListener("abort", invalidated);
      await driver.resetDatabase();
      expect(deleteDatabase).toHaveBeenCalledWith("test-profile");
      expect(invalidated).toHaveBeenCalledTimes(1);
      await expect(driver.set("key", "value")).rejects.toThrow(/reload/);
      expect(new IndexedDbStorageDriver("test-profile").invalidationSignal.aborted).toBe(false);
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([1, 2])("upgrades v%s tabs without deleting records and rejects a rollback", async oldVersion => {
    type Request = {
      result?: FakeDatabase;
      error?: DOMException;
      onblocked?: () => void;
      onerror?: () => void;
      onsuccess?: () => void;
      onupgradeneeded?: () => void;
    };
    type FakeDatabase = {
      version: number;
      data: Map<string, unknown>;
      close: () => void;
      createObjectStore: () => void;
      objectStoreNames: { contains: () => boolean };
      onversionchange?: () => void;
      transaction: (name: string, mode: IDBTransactionMode) => FakeTransaction;
    };
    type FakeTransaction = {
      error?: Error;
      onabort?: () => void;
      oncomplete?: () => void;
      objectStore: () => {
        delete: (key: string) => { result?: unknown };
        get: (key: string) => { result?: unknown };
        put: (value: unknown, key: string) => { result?: unknown };
      };
    };

    const record: { version: number; connections: Set<FakeDatabase>; data: Map<string, unknown> } = {
      version: oldVersion,
      connections: new Set(),
      data: new Map([["kept", "legacy-record"]])
    };
    const open = vi.fn((name: string, requestedVersion = 1): Request => {
      expect(name).toBe("cutover-profile");
      const request: Request = {};
      queueMicrotask(() => {
        const database: FakeDatabase = {
          version: record.version,
          data: record.data,
          close: vi.fn(),
          createObjectStore: vi.fn(),
          objectStoreNames: { contains: () => true },
          transaction: (_storeName, _mode) => {
            const transaction: FakeTransaction = {
              objectStore: () => ({
                get: (key) => {
                  const result = { result: record.data.get(key) };
                  queueMicrotask(() => transaction.oncomplete?.());
                  return result;
                },
                put: (value, key) => {
                  record.data.set(key, value);
                  const result = {};
                  queueMicrotask(() => transaction.oncomplete?.());
                  return result;
                },
                delete: (key) => {
                  record.data.delete(key);
                  const result = {};
                  queueMicrotask(() => transaction.oncomplete?.());
                  return result;
                }
              })
            };
            return transaction;
          }
        };
        request.result = database;
        if (requestedVersion < record.version) {
          request.error = new DOMException("Database version is newer", "VersionError");
          request.onerror?.();
          return;
        }
        if (requestedVersion > record.version) {
          for (const connection of record.connections) connection.onversionchange?.();
          if (record.connections.size > 0) {
            request.onblocked?.();
            return;
          }
          record.version = requestedVersion;
          database.version = record.version;
          request.onupgradeneeded?.();
        }
        record.connections.add(database);
        request.result = database;
        request.onsuccess?.();
      });
      return request;
    });
    vi.stubGlobal("indexedDB", { open });
    try {
      const oldRequest = open("cutover-profile", oldVersion);
      let oldDatabase: FakeDatabase | undefined;
      const oldInvalidated = vi.fn(() => {
        oldDatabase?.close();
        if (oldDatabase) record.connections.delete(oldDatabase);
      });
      oldRequest.onsuccess = () => {
        oldDatabase = oldRequest.result;
        oldDatabase!.onversionchange = oldInvalidated;
      };
      await vi.waitFor(() => expect(oldDatabase).toBeDefined());

      const upgraded = new IndexedDbStorageDriver("cutover-profile");
      expect(await upgraded.get("kept")).toBe("legacy-record");
      expect(oldInvalidated).toHaveBeenCalledTimes(1);
      expect(record.version).toBe(3);

      const rollback = open("cutover-profile", oldVersion);
      const rollbackError = new Promise<DOMException>((resolve) => {
        rollback.onerror = () => resolve(rollback.error!);
      });
      await expect(rollbackError).resolves.toMatchObject({ name: "VersionError" });
      expect(record.data.get("kept")).toBe("legacy-record");
    } finally { vi.unstubAllGlobals(); }
  });

  it("rejects a blocked upgrade and closes a late connection", async () => {
    const database = {
      close: vi.fn(),
      objectStoreNames: { contains: () => true },
      createObjectStore: vi.fn()
    };
    const request: {
      result: typeof database;
      onblocked?: () => void;
      onerror?: () => void;
      onsuccess?: () => void;
      onupgradeneeded?: () => void;
      error?: Error;
    } = { result: database };
    const open = vi.fn(() => {
      queueMicrotask(() => request.onblocked?.());
      queueMicrotask(() => request.onsuccess?.());
      return request;
    });
    vi.stubGlobal("indexedDB", { open });
    try {
      await expect(new IndexedDbStorageDriver("blocked-profile").get("key"))
        .rejects.toThrow(/close or reload other profile tabs/);
      await vi.waitFor(() => expect(database.close).toHaveBeenCalledTimes(1));
    } finally { vi.unstubAllGlobals(); }
  });

  it("starts empty and round-trips bearer proofs without losing amount precision", async () => {
    const driver = new MemoryStorageDriver();
    const repository = new WalletRepository(driver);

    expect(await repository.load()).toEqual(createEmptyWallet());

    const state = addProofs(createEmptyWallet(), {
      mintUrl: "https://mint.test",
      unit: "usd",
      proofs: [
        {
          amount: "9007199254740993",
          id: "usd-keyset",
          secret: "persisted-secret",
          C: "persisted-signature"
        }
      ]
    });
    await repository.save(state);

    const restored = await repository.load();
    expect(restored).toEqual(state);
    expect(restored).not.toBe(state);
  });

  it("refuses unknown schema versions instead of discarding wallet data", async () => {
    const driver = new MemoryStorageDriver();
    await driver.set("granola.wallet.v1", { version: 2, revision: 0, pockets: [] });

    await expect(new WalletRepository(driver).load()).rejects.toThrow(
      "Unsupported wallet schema version"
    );
  });

  it("clears persisted proofs only when explicitly called", async () => {
    const driver = new MemoryStorageDriver();
    const repository = new WalletRepository(driver);
    const state = addProofs(createEmptyWallet(), {
      mintUrl: "https://mint.test",
      unit: "sat",
      proofs: [
        { amount: "1", id: "keyset", secret: "secret", C: "signature" }
      ]
    });
    await repository.save(state);

    await repository.clear();

    expect(await repository.load()).toEqual(createEmptyWallet());
  });
});
