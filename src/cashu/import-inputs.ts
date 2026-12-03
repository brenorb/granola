import { deserializeProofs } from "@cashu/cashu-ts";
import type { PreparedTokenReceive, TokenSummary } from "./client.js";
import type { WalletPocket } from "../core/wallet.js";

/** Decode the durable input manifest without rounding SDK integer amounts. */
export function tokenImportInputs(prepared: PreparedTokenReceive): WalletPocket {
  return {
    mintUrl: prepared.mintUrl,
    unit: prepared.unit,
    proofs: deserializeProofs(prepared.preview.inputs).map(proof => ({
      ...proof, amount: proof.amount.toString()
    }))
  };
}

/** Recovery already has its exact input manifest; it need not decode the old token again. */
export function preparedTokenSummary(prepared: PreparedTokenReceive): TokenSummary {
  const inputs = tokenImportInputs(prepared);
  return { mintUrl: inputs.mintUrl, unit: inputs.unit,
    amount: inputs.proofs.reduce((sum, proof) => sum + BigInt(proof.amount), 0n).toString() };
}
