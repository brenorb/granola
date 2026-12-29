import { withSharedLock } from "../core/lock.js";
import type { StorageDriver } from "./wallet-repository.js";

/** Unkeyed adapters may wrap the same store, even across browser tabs. */
export function withStorageLock<T>(driver: StorageDriver, resource: string, action: () => Promise<T>, mode: "exclusive" | "shared" = "exclusive"): Promise<T> {
  const scope = driver.coordinationKey || "unkeyed-adapters";
  return withSharedLock(`granola-storage-${scope}-${resource}`, action, undefined, mode);
}
