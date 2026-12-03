import { deserializeProofs } from "@cashu/cashu-ts";
import type { PreparedTokenReceive } from "./client.js";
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
