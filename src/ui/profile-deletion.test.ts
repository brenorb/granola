import { describe, expect, it, vi } from "vitest";
import type { RecoveryBackup, RecoveryStatus } from "../storage/profile-recovery.js";
import { confirmProfileDeletion } from "./profile-deletion.js";

const state: RecoveryStatus = { activeTrades: 1, pendingImports: 2, pendingFunding: 3, reservedProofs: 4,
  orderKeys: 5, walletProofs: 6, pendingPublications: 1, pendingReplies: 0, canErase: false, fingerprint: "ab".repeat(32) };
const backup: RecoveryBackup = { schema: "granola/recovery-backup/v1", warning: "offline", createdAt: new Date(0).toISOString(),
  fingerprint: state.fingerprint, entries: [] };
function api(status = state) { return { getRecoveryStatus: vi.fn(async () => status),
  clearWallet: vi.fn(async (_value: string) => {}), resetProfile: vi.fn(async (_value: string, _backup?: unknown) => {}) }; }

describe("deliberate profile deletion", () => {
  it("requires a current backup before offering an unresolved profile override", async () => {
    const methods = api();
    const prompt = vi.fn(() => "RESET GRANOLA PROFILE");
    await expect(confirmProfileDeletion("profile", methods, undefined, prompt)).rejects.toThrow("current full recovery backup");
    expect(prompt).not.toHaveBeenCalled();
    expect(methods.resetProfile).not.toHaveBeenCalled();
  });

  it.each([null, "RESET GRANOLA PROFILE"])("does not erase when the state-specific confirmation is %s", async answer => {
    const methods = api();
    const prompt = vi.fn((_message: string) => answer);
    const operation = confirmProfileDeletion("profile", methods, backup, prompt);
    if (answer === null) await expect(operation).resolves.toBe(false);
    else await expect(operation).rejects.toThrow("did not match");
    expect(methods.resetProfile).not.toHaveBeenCalled();
    expect(prompt.mock.calls[0]![0]).toContain("1 trades, 2 imports, 3 funding quotes, 4 reserved proofs and 5 order keys");
  });

  it("passes only the user's exact typed state-aware authorization to reset", async () => {
    const methods = api();
    const typed = `RESET GRANOLA PROFILE ${state.fingerprint.slice(0, 12)}`;
    await expect(confirmProfileDeletion("profile", methods, backup, () => typed)).resolves.toBe(true);
    expect(methods.resetProfile).toHaveBeenCalledExactlyOnceWith(typed, backup);
  });

  it("never offers partial wallet erasure while obligations remain", async () => {
    const methods = api();
    const prompt = vi.fn(() => "DELETE TEST WALLET");
    await expect(confirmProfileDeletion("wallet", methods, backup, prompt)).rejects.toThrow("Recover pending");
    expect(prompt).not.toHaveBeenCalled();
    expect(methods.clearWallet).not.toHaveBeenCalled();
  });
});
