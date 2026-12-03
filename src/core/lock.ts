export interface LockPort {
  request(
    name: string,
    options: { mode: "exclusive" | "shared" },
    callback: () => Promise<unknown>
  ): Promise<unknown>;
}

const fallbackQueues = new Map<string, Promise<void>>();

export function hasNativeWebLocks(): boolean {
  return typeof navigator !== "undefined" &&
    navigator.locks !== undefined &&
    typeof navigator.locks.request === "function";
}

/** Browser mutations require origin-wide coordination. Memory-only hosts may queue locally. */
export async function withSharedLock<T>(
  name: string,
  action: () => Promise<T>,
  locks: LockPort | undefined = hasNativeWebLocks() ? navigator.locks : undefined,
  mode: "exclusive" | "shared" = "exclusive"
): Promise<T> {
  if (locks !== undefined) {
    return await locks.request(name, { mode }, action) as T;
  }

  if (typeof window !== "undefined") {
    throw new Error("Wallet writes require Web Locks. Use HTTPS and a browser with Web Locks support.");
  }

  // Non-browser hosts use isolated memory drivers; persistent browser writes never use this queue.
  const previous = fallbackQueues.get(name) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.then(() => current);
  fallbackQueues.set(name, queued);

  await previous;
  try {
    return await action();
  } finally {
    release();
    if (fallbackQueues.get(name) === queued) fallbackQueues.delete(name);
  }
}
