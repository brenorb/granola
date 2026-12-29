import { CheckStateEnum, hashToCurve, type Proof, type ProofState, type Wallet } from "@cashu/cashu-ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForProofsSpent } from "./proof-subscription.js";
import { TEST_MARKET } from "../api/order-api.js";
import { TRADE_INBOX_RELAY } from "../browser/trade-runtime.js";
import { LOCAL_MESH_RELAY, PUBLIC_RELAYS } from "../nostr/relay.js";
import html from "../../index.html?raw";

function harness(supported = true) {
  const proofs = [{ secret: "synthetic-ws-one" }, { secret: "synthetic-ws-two" }] as Proof[];
  const ys = proofs.map(p => hashToCurve(new TextEncoder().encode(p.secret)).toHex(true));
  let update!: (state: ProofState) => void;
  let fail!: (error: Error) => void;
  const cancel = vi.fn();
  const disconnect = vi.fn();
  const subscribe = vi.fn(async (_proofs, onUpdate, onError): Promise<() => void> => {
    update = onUpdate;
    fail = onError;
    return cancel;
  });
  const wallet = {
    unit: "sat",
    getMintInfo: () => ({ cache: { nuts: { "17": { supported: supported
      ? [{ unit: "sat", commands: ["proof_state"] }] : [] } } } }),
    on: { proofStateUpdates: subscribe },
    mint: { disconnectWebSocket: disconnect }
  } as unknown as Wallet;
  return { wallet, proofs, ys, subscribe, cancel, disconnect,
    emit: (Y: string, state: ProofState["state"] = CheckStateEnum.SPENT) => update({ Y, state, witness: null }),
    fail: () => fail(new Error("socket closed")) };
}

describe("proof-state subscription wakeup", () => {
  it("limits CSP connections to the app, local mesh and configured HTTPS/WSS pairs", () => {
    const shell = new DOMParser().parseFromString(html, "text/html");
    const policy = shell.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute("content")!;
    const connect = policy.split(";").find(part => part.trim().startsWith("connect-src "))!.trim().split(/\s+/);
    const allowed = new Set(["'self'", LOCAL_MESH_RELAY]);
    for (const mint of [TEST_MARKET.baseMint, TEST_MARKET.quoteMint]) {
      expect(mint).toMatch(/^https:\/\//);
      allowed.add(new URL(mint).origin);
      allowed.add(new URL(mint).origin.replace(/^https:/, "wss:"));
    }
    for (const relay of [...PUBLIC_RELAYS, TRADE_INBOX_RELAY]) {
      if (relay === LOCAL_MESH_RELAY) continue;
      expect(relay).toMatch(/^wss:\/\//);
      allowed.add(new URL(relay).origin);
      allowed.add(new URL(relay).origin.replace(/^wss:/, "https:"));
    }
    expect(connect.slice(1).sort()).toEqual([...allowed].sort());
  });
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits for all expected proofs, ignoring duplicates, foreign IDs and pending states", async () => {
    const h = harness();
    let done = false;
    const wait = waitForProofsSpent(h.wallet, h.proofs).then(() => { done = true; });
    h.emit(h.ys[0]!, CheckStateEnum.UNSPENT);
    h.emit(h.ys[1]!, CheckStateEnum.PENDING);
    h.emit(h.ys[0]!);
    h.emit(h.ys[0]!);
    h.emit("unrelated");
    await Promise.resolve();
    expect(done).toBe(false);
    h.emit(h.ys[1]!);
    await wait;
    expect(h.cancel).toHaveBeenCalled();
    expect(h.disconnect).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("falls through to HTTP when unsupported or when the stream fails", async () => {
    const unsupported = harness(false);
    await waitForProofsSpent(unsupported.wallet, unsupported.proofs);
    expect(unsupported.subscribe).not.toHaveBeenCalled();
    const h = harness();
    const wait = waitForProofsSpent(h.wallet, h.proofs);
    h.fail();
    await wait;
    expect(h.disconnect).toHaveBeenCalled();
    h.subscribe.mockRejectedValueOnce(new Error("connection refused"));
    await waitForProofsSpent(h.wallet, h.proofs);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let a delayed pending update erase a spent wakeup", async () => {
    const h = harness();
    const wait = waitForProofsSpent(h.wallet, h.proofs);
    h.emit(h.ys[0]!);
    h.emit(h.ys[0]!, CheckStateEnum.PENDING);
    h.emit(h.ys[0]!, CheckStateEnum.UNSPENT);
    h.emit(h.ys[1]!);
    await wait;
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.disconnect).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds missing notifications and cleans up a subscription that connects late", async () => {
    const h = harness();
    let connected!: (stop: () => void) => void;
    h.subscribe.mockImplementationOnce(() => new Promise(resolve => { connected = resolve; }));
    const wait = waitForProofsSpent(h.wallet, h.proofs);
    await vi.advanceTimersByTimeAsync(5_000);
    await wait;
    expect(h.disconnect).toHaveBeenCalledOnce();
    connected(h.cancel);
    await Promise.resolve();
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.disconnect).toHaveBeenCalledTimes(2);
  });
});
