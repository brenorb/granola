import { withSharedLock } from "../core/lock.js";
import type { StorageDriver } from "./wallet-repository.js";

const memoryScopes = new WeakMap<StorageDriver, string>();

/** Persistent custom drivers must identify their shared backing store. */
export function withStorageLock<T>(driver: StorageDriver, resource: string, action: () => Promise<T>, mode: "exclusive" | "shared" = "exclusive"): Promise<T> {
  let scope = driver.coordinationKey ?? memoryScopes.get(driver);
  if (!scope) {
    scope = crypto.randomUUID();
    memoryScopes.set(driver, scope);
  }
  return withSharedLock(`granola-storage-${scope}-${resource}`, action, undefined, mode);
}
