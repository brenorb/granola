import { describe, expect, it, vi } from "vitest";

import {
  withOrderOutboxLock,
  withTradeSessionLock,
  withTradeSessionStorageLock,
  withWalletLock,
  type LockPort
} from "./lock.js";

describe("wallet mutation lock", () => {
  it("serializes work under an exclusive profile-scoped Web Lock", async () => {
    const request = vi.fn(async (
      _name: string,
      _options: { mode: "exclusive" },
      callback: () => Promise<unknown>
    ) => callback());
    const locks: LockPort = { request };

    await expect(withWalletLock("maker", async () => "done", locks)).resolves.toBe("done");
    expect(request).toHaveBeenCalledWith(
      "granola-wallet-maker-write",
      { mode: "exclusive" },
      expect.any(Function)
    );
  });

  it("serializes isolated non-browser work when Web Locks are unavailable", async () => {
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("navigator", undefined);
    try {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = withWalletLock("fallback", async () => {
      events.push("first-start");
      await firstStarted;
      events.push("first-end");
      return "first";
    }, undefined);
    const second = withWalletLock("fallback", async () => {
      events.push("second");
      return "second";
    }, undefined);

    await Promise.resolve();
    expect(events).toEqual(["first-start"]);
    releaseFirst();
    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
    expect(events).toEqual(["first-start", "first-end", "second"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never enters a browser mutation without cross-tab locks", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("navigator", {});
    const action = vi.fn(async () => "unsafe write");
    try {
      await expect(withWalletLock("unsupported", action)).rejects.toThrow("require Web Locks");
      await expect(withOrderOutboxLock("unsupported", action)).rejects.toThrow("require Web Locks");
      await expect(withTradeSessionStorageLock("unsupported", action)).rejects.toThrow("require Web Locks");
      expect(action).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("order outbox mutation lock", () => {
  it("uses a separate exclusive profile-scoped Web Lock", async () => {
    const request = vi.fn(async (
      _name: string,
      _options: { mode: "exclusive" },
      callback: () => Promise<unknown>
    ) => callback());
    const locks: LockPort = { request };

    await expect(withOrderOutboxLock("maker", async () => "done", locks)).resolves.toBe("done");
    expect(request).toHaveBeenCalledWith(
      "granola-order-outbox-maker-write",
      { mode: "exclusive" },
      expect.any(Function)
    );
  });
});

describe("trade session mutation lock", () => {
  it("uses an exclusive profile- and session-scoped Web Lock", async () => {
    const request = vi.fn(async (
      _name: string,
      _options: { mode: "exclusive" },
      callback: () => Promise<unknown>
    ) => callback());
    const locks: LockPort = { request };
    const sessionId = "ab".repeat(32);

    await expect(withTradeSessionLock(
      "maker",
      sessionId,
      async () => "done",
      locks
    )).resolves.toBe("done");
    expect(request).toHaveBeenCalledWith(
      `granola-trade-maker-${sessionId}-write`,
      { mode: "exclusive" },
      expect.any(Function)
    );
  });

  it("rejects malformed profile or session lock names", async () => {
    const locks: LockPort = { request: vi.fn() };

    await expect(withTradeSessionLock("../maker", "ab".repeat(32), async () => {}, locks))
      .rejects.toThrow("profile");
    await expect(withTradeSessionLock("maker", "not-a-session", async () => {}, locks))
      .rejects.toThrow("session");
    expect(locks.request).not.toHaveBeenCalled();
  });
});

describe("trade session storage lock", () => {
  it("uses one global profile-scoped lock for the shared session array", async () => {
    const request = vi.fn(async (
      _name: string,
      _options: { mode: "exclusive" },
      callback: () => Promise<unknown>
    ) => callback());
    const locks: LockPort = { request };

    await expect(withTradeSessionStorageLock(
      "maker",
      async () => "done",
      locks
    )).resolves.toBe("done");
    expect(request).toHaveBeenCalledWith(
      "granola-trade-maker-storage-write",
      { mode: "exclusive" },
      expect.any(Function)
    );
  });
});
