import type { GranolaApi } from "../api/granola-api.js";
import type { RecoveryBackup } from "../storage/profile-recovery.js";

export async function confirmProfileDeletion(
  action: "wallet" | "profile",
  api: Pick<GranolaApi, "getRecoveryStatus" | "clearWallet" | "resetProfile">,
  backup: RecoveryBackup | undefined,
  prompt: (message: string) => string | null
): Promise<boolean> {
  const state = await api.getRecoveryStatus();
  if (action === "wallet" && !state.canErase) {
    throw new Error("Recover pending funding, trades, imports and orders before clearing the wallet");
  }
  if (action === "profile" && !state.canErase && backup?.fingerprint !== state.fingerprint) {
    throw new Error("Download a current full recovery backup before erasing this profile's unresolved obligations");
  }
  const expected = action === "wallet" ? "DELETE TEST WALLET" : state.canErase ? "RESET GRANOLA PROFILE"
    : `RESET GRANOLA PROFILE ${state.fingerprint.slice(0, 12)}`;
  const confirmation = prompt([
    `Erase ${action === "wallet" ? "wallet tokens" : "this profile"}, including ${state.walletProofs} wallet proofs?`,
    `Unresolved: ${state.activeTrades} trades, ${state.pendingImports} imports, ${state.pendingFunding} funding quotes, ${state.reservedProofs} reserved proofs and ${state.orderKeys} order keys.`,
    `Pending announcements: ${state.pendingPublications} publications and ${state.pendingReplies} private replies.`,
    state.canErase ? "Keep any needed backup before deletion." : "Confirm that you saved the current full recovery backup. This profile will stop; recovery requires restoring that file.",
    `Type ${expected} to continue.`
  ].join("\n\n"));
  if (confirmation === null) return false;
  if (confirmation !== expected) throw new Error("Deletion confirmation did not match; nothing was erased");
  if (action === "wallet") await api.clearWallet(confirmation);
  else await api.resetProfile(confirmation, backup);
  return true;
}
