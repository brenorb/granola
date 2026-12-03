import { POSITIVE_INTEGER_TEXT, RESOURCE_LIMITS, ResourceLimitError, boundedJsonBytes } from "../core/resource-limits.js";
import { assertTokenDecodeBudget } from "./token-budget.js";
import { preparedTokenSummary } from "./import-inputs.js";
import { MintClockSampler, type MintClockSample } from "./mint-clock.js";
import {
  Amount,
  deserializeProofs,
  getEncodedToken,
  getTokenMetadata,
  MintQuoteState,
  OutputData,
  type MintPreview,
  type SerializedOutputData,
  type Wallet,
  type GetInfoResponse,
  type MintQuoteBolt11Response,
  type Proof
} from "@cashu/cashu-ts";

import {
  normalizeMintUrl,
  type StoredProof,
  type WalletPocket
} from "../core/wallet.js";
import { loadMintWallet } from "./mint-wallet.js";
import { assertUnspentProofs, deserializeSwapPreview, serializeSwapPreview, type SerializedSwapPreview } from "./htlc.js";

export interface Bolt11Capability {
  unit: string;
  minAmount: string | null;
  maxAmount: string | null;
}

export interface MintCapabilities {
  mintUrl: string;
  name: string;
  version: string;
  bolt11: Bolt11Capability[];
  supports: {
    nut07: boolean;
    nut10: boolean;
    nut11: boolean;
    nut12: boolean;
    nut14: boolean;
  };
}

export interface TradeMintPreflight {
  mintUrl: string;
  unit: string;
  keysetId: string;
  inputFeePpk: number;
  supportsDleq: boolean;
}

export interface TradeSpendability {
  mintUrl: string;
  unit: string;
  faceAmount: string;
  spendableAmount: string;
  inputFee: string;
  proofCount: number;
}

export interface CashuQuote {
  quoteId: string;
  request: string;
  mintUrl: string;
  unit: string;
  amount: string;
  state: "UNPAID" | "PAID" | "ISSUED";
  expiry: number | null;
}

export interface PreparedMintIssuance {
  keysetId: string;
  outputs: SerializedOutputData[];
}

export interface MintIssuanceCheckpoint {
  prepared?: PreparedMintIssuance;
  savePrepared(quote: CashuQuote, prepared: PreparedMintIssuance): Promise<void>;
}

export interface TokenSummary {
  mintUrl: string;
  unit: string;
  amount: string;
  memo?: string;
}

/** Private exact-output checkpoint; never expose through the browser facade. */
export interface PreparedTokenReceive {
  version: 1;
  tokenHash: string;
  mintUrl: string;
  unit: string;
  preview: SerializedSwapPreview;
}

export interface TokenReceiveCheckpoint {
  prepared?: PreparedTokenReceive;
  savePrepared(prepared: PreparedTokenReceive): Promise<void>;
}

export async function tokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token.trim()));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function amountString(value: unknown): string {
  if (value instanceof Amount) return value.toString();
  if (value && typeof value === "object" && "toString" in value) {
    return String(value);
  }
  return Amount.from(value as string | number | bigint).toString();
}

function optionalAmount(value: unknown): string | null {
  return value === null || value === undefined ? null : amountString(value);
}

function toStoredProof(proof: Proof): StoredProof {
  return {
    amount: proof.amount.toString(),
    id: proof.id,
    secret: proof.secret,
    C: proof.C,
    ...(proof.dleq ? { dleq: proof.dleq } : {})
  };
}

function quoteFromResponse(
  mintUrl: string,
  response: MintQuoteBolt11Response
): CashuQuote {
  return {
    quoteId: response.quote,
    request: response.request,
    mintUrl,
    unit: response.unit,
    amount: response.amount.toString(),
    state: response.state,
    expiry: response.expiry
  };
}

async function restoreMintProofs(wallet: Wallet, preview: MintPreview): Promise<Proof[]> {
  const expected = preview.payload.outputs;
  const { outputs, signatures } = await wallet.mint.restore({ outputs: expected });
  if (outputs.length !== expected.length || signatures.length !== expected.length) {
    throw new Error("Mint did not restore the complete funding issuance");
  }
  const indexByPoint = new Map(outputs.map((output, index) => [output.B_, index]));
  const keyset = wallet.getKeyset(preview.keysetId);
  return preview.outputData.map((data) => {
    const output = data.blindedMessage;
    const index = indexByPoint.get(output.B_);
    const restored = index === undefined ? undefined : outputs[index];
    const signature = index === undefined ? undefined : signatures[index];
    if (
      restored?.id !== output.id || restored.amount.toString() !== output.amount.toString() ||
      signature?.id !== output.id || signature.amount.toString() !== output.amount.toString()
    ) {
      throw new Error("Mint restored signatures for different funding outputs");
    }
    return data.toProof(signature, keyset);
  });
}

function capabilitiesFromInfo(
  mintUrl: string,
  info: GetInfoResponse
): MintCapabilities {
  const methods = info.nuts["4"].disabled ? [] : info.nuts["4"].methods;
  return {
    mintUrl,
    name: info.name,
    version: info.version,
    bolt11: methods
      .filter((method) => method.method === "bolt11")
      .map((method) => ({
        unit: method.unit.toLowerCase(),
        minAmount: optionalAmount(method.min_amount),
        maxAmount: optionalAmount(method.max_amount)
      }))
      .sort((a, b) => a.unit.localeCompare(b.unit)),
    supports: {
      nut07: info.nuts["7"]?.supported === true,
      nut10: info.nuts["10"]?.supported === true,
      nut11: info.nuts["11"]?.supported === true,
      nut12: info.nuts["12"]?.supported === true,
      nut14: info.nuts["14"]?.supported === true
    }
  };
}

export class CashuClient {
  private readonly clockSampler = new MintClockSampler();

  sampleMintClock(mintUrl: string): Promise<MintClockSample> {
    return this.clockSampler.sample(mintUrl);
  }

  private wallet(mintUrl: string, unit = "sat", refresh = false): Promise<Wallet> {
    return loadMintWallet(mintUrl, unit, refresh);
  }

  async inspectMint(mintUrl: string): Promise<MintCapabilities> {
    const normalized = normalizeMintUrl(mintUrl);
    const wallet = await this.wallet(normalized);
    return capabilitiesFromInfo(normalized, wallet.getMintInfo().cache);
  }

  async inspectTradeMint(
    mintUrl: string,
    unitValue: string
  ): Promise<TradeMintPreflight> {
    const normalized = normalizeMintUrl(mintUrl);
    const unit = unitValue.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,15}$/.test(unit)) {
      throw new Error("Trade mint unit is invalid");
    }
    const wallet = await this.wallet(normalized, unit, true);
    const info = wallet.getMintInfo();
    for (const nut of [7, 10, 11, 12, 14] as const) {
      if (!info.isSupported(nut).supported) {
        throw new Error(`Trade mint does not support required NUT-${nut}`);
      }
    }
    const keyset = wallet.keyChain.getCheapestKeyset();
    if (
      !keyset.isActive ||
      keyset.unit !== unit ||
      !/^[0-9a-f]{16,66}$/.test(keyset.id) ||
      !Number.isSafeInteger(keyset.fee) ||
      keyset.fee < 0
    ) {
      throw new Error("Trade mint has no usable active keyset for the selected unit");
    }
    return {
      mintUrl: normalized,
      unit,
      keysetId: keyset.id,
      inputFeePpk: keyset.fee,
      supportsDleq: info.isSupported(12).supported
    };
  }

  async inspectTradeSpendability(
    pocket: WalletPocket
  ): Promise<TradeSpendability> {
    boundedJsonBytes(pocket, RESOURCE_LIMITS.privateStoreBytes);
    const mintUrl = normalizeMintUrl(pocket.mintUrl);
    const unit = pocket.unit.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,15}$/.test(unit) || pocket.proofs.length === 0) {
      throw new Error("Trade funding pocket is invalid");
    }
    const face = pocket.proofs.reduce((sum, proof) => {
      if (!POSITIVE_INTEGER_TEXT.test(proof.amount)) {
        throw new Error("Trade funding proof amount is invalid");
      }
      return sum + BigInt(proof.amount);
    }, 0n);
    let proofs: Proof[];
    try {
      proofs = deserializeProofs(
        pocket.proofs.map((proof) => JSON.stringify(proof))
      );
    } catch {
      throw new Error("Trade funding proofs are invalid");
    }
    const wallet = await this.wallet(mintUrl, unit);
    assertUnspentProofs(proofs, await wallet.checkProofsStates(proofs));
    const spendable = BigInt(wallet.maxSpendableAfterFees(proofs).toString());
    if (spendable < 0n || spendable > face) {
      throw new Error("Trade funding spendability result is invalid");
    }
    return {
      mintUrl,
      unit,
      faceAmount: face.toString(),
      spendableAmount: spendable.toString(),
      inputFee: (face - spendable).toString(),
      proofCount: proofs.length
    };
  }

  async createMintQuote(input: {
    mintUrl: string;
    unit: string;
    amount: string;
  }): Promise<CashuQuote> {
    const mintUrl = normalizeMintUrl(input.mintUrl);
    const unit = input.unit.trim().toLowerCase();
    const amount = Amount.from(input.amount);
    if (amount.isZero()) throw new Error("Mint amount must be positive");

    const wallet = await this.wallet(mintUrl, unit);
    const capabilities = capabilitiesFromInfo(mintUrl, wallet.getMintInfo().cache);
    const method = capabilities.bolt11.find((item) => item.unit === unit);
    if (!method) throw new Error(`Mint does not advertise BOLT11 minting for ${unit}`);
    if (method.minAmount !== null && amount.lessThan(method.minAmount)) {
      throw new Error(`Amount is below mint minimum ${method.minAmount} ${unit}`);
    }
    if (method.maxAmount !== null && amount.greaterThan(method.maxAmount)) {
      throw new Error(`Amount is above mint maximum ${method.maxAmount} ${unit}`);
    }

    const response = await wallet.createMintQuoteBolt11(
      amount,
      "Granola fake testnet tokens"
    );
    return quoteFromResponse(mintUrl, response);
  }

  async checkAndMint(quote: CashuQuote, checkpoint?: MintIssuanceCheckpoint): Promise<{
    quote: CashuQuote;
    batch?: WalletPocket;
  }> {
    const wallet = await this.wallet(quote.mintUrl, quote.unit);
    const checked = await wallet.checkMintQuoteBolt11(quote.quoteId);
    const current = quoteFromResponse(quote.mintUrl, checked);
    if (current.quoteId !== quote.quoteId || current.unit !== quote.unit || current.amount !== quote.amount) {
      throw new Error("Mint returned a different funding quote");
    }
    const paid = checked.state === MintQuoteState.PAID;
    const restoring = checked.state === MintQuoteState.ISSUED && checkpoint?.prepared !== undefined;
    if (!paid && !restoring) return { quote: current };

    const proofs = checkpoint
      ? await this.completeFundingIssuance(wallet, checked, current, checkpoint)
      : await wallet.mintProofsBolt11(checked.amount, checked);
    return {
      quote: { ...current, state: MintQuoteState.ISSUED },
      batch: {
        mintUrl: quote.mintUrl,
        unit: quote.unit,
        proofs: proofs.map(toStoredProof)
      }
    };
  }

  private async completeFundingIssuance(
    wallet: Wallet,
    checked: MintQuoteBolt11Response,
    quote: CashuQuote,
    checkpoint: MintIssuanceCheckpoint
  ): Promise<Proof[]> {
    const prepared = checkpoint.prepared;
    if (!prepared) {
      const preview = await wallet.prepareMint("bolt11", checked.amount, checked);
      const preparation = {
        keysetId: preview.keysetId,
        outputs: preview.outputData.map((output) => OutputData.serialize(output))
      };
      boundedJsonBytes(preparation, RESOURCE_LIMITS.cashuPreparationBytes);
      await checkpoint.savePrepared(quote, preparation);
      return wallet.completeMint(preview);
    }

    const outputData = prepared.outputs.map((output) => OutputData.deserialize(output));
    const outputs = outputData.map(({ blindedMessage }) => blindedMessage);
    if (
      new Set(outputs.map(({ B_ }) => B_)).size !== outputs.length ||
      outputs.some(({ id }) => id !== prepared.keysetId) ||
      OutputData.sumOutputAmounts(outputData).toString() !== quote.amount
    ) {
      throw new Error("Prepared funding outputs do not match the quote");
    }
    const preview = {
      method: "bolt11",
      quote: checked,
      keysetId: prepared.keysetId,
      payload: { quote: quote.quoteId, outputs },
      outputData
    };
    return checked.state === MintQuoteState.ISSUED
      ? restoreMintProofs(wallet, preview)
      : wallet.completeMint(preview);
  }

  inspectToken(token: string, creditedReceipt = false): TokenSummary {
    if (!creditedReceipt) assertTokenDecodeBudget(token);
    const metadata = getTokenMetadata(token.trim());
    if (!creditedReceipt && !POSITIVE_INTEGER_TEXT.test(metadata.amount.toString())) throw new ResourceLimitError();
    return {
      mintUrl: normalizeMintUrl(metadata.mint),
      unit: metadata.unit.toLowerCase(),
      amount: metadata.amount.toString(),
      ...(metadata.memo ? { memo: metadata.memo } : {})
    };
  }

  /** Internal bearer view for repairing legacy credited imports; never a browser result. */
  inspectTokenInputs(token: string, candidates: readonly StoredProof[]): WalletPocket {
    const metadata = getTokenMetadata(token.trim());
    const bySecret = new Map(candidates.map(proof => [proof.secret, proof]));
    // Legacy receipts authenticate the original token. Match its signature,
    // amount and secret to local candidates without requiring unrelated compact
    // keyset IDs to be expanded (those keys may no longer be available offline).
    return { mintUrl: normalizeMintUrl(metadata.mint), unit: metadata.unit.toLowerCase(),
      proofs: metadata.incompleteProofs.filter(proof => bySecret.has(proof.secret))
        .map(proof => ({ ...proof, id: bySecret.get(proof.secret)!.id, amount: proof.amount.toString() })) };
  }

  async receiveToken(token: string, checkpoint: TokenReceiveCheckpoint): Promise<WalletPocket> {
    const summary = checkpoint.prepared ? preparedTokenSummary(checkpoint.prepared) : this.inspectToken(token);
    const wallet = await this.wallet(summary.mintUrl, summary.unit);
    const tokenHash = await tokenFingerprint(token);
    let prepared = checkpoint.prepared;
    if (!prepared) {
      const requireDleq = wallet.getMintInfo().isSupported(12).supported;
      const preview = await wallet.prepareSwapToReceive(token.trim(), { requireDleq });
      prepared = { version: 1, tokenHash, mintUrl: summary.mintUrl, unit: summary.unit, preview: serializeSwapPreview(preview) };
      await checkpoint.savePrepared(prepared);
    }
    if (prepared.version !== 1 || prepared.tokenHash !== tokenHash ||
      prepared.mintUrl !== summary.mintUrl || prepared.unit !== summary.unit) {
      throw new Error("Prepared token import does not match the token");
    }
    const preview = deserializeSwapPreview(prepared.preview);
    const outputs = preview.keepOutputs ?? [];
    if (outputs.length === 0 || (preview.sendOutputs?.length ?? 0) !== 0 ||
      new Set(outputs.map(output => output.blindedMessage.B_)).size !== outputs.length ||
      outputs.some(output => output.blindedMessage.id !== preview.keysetId) ||
      OutputData.sumOutputAmounts(outputs).toString() !== preview.amount.toString() ||
      preview.inputs.reduce((sum, proof) => sum + BigInt(proof.amount.toString()), 0n).toString() !== summary.amount ||
      BigInt(preview.amount.toString()) + BigInt(preview.fees.toString()) !== BigInt(summary.amount)) {
      throw new Error("Prepared token import outputs do not match its inputs");
    }
    let proofs: Proof[] | undefined;
    if (checkpoint.prepared) {
      const restored = await wallet.mint.restore({ outputs: outputs.map(output => output.blindedMessage) });
      if (restored.outputs.length !== 0 || restored.signatures.length !== 0) {
        if (restored.outputs.length !== outputs.length || restored.signatures.length !== outputs.length ||
          new Set(restored.outputs.map(output => output.B_)).size !== outputs.length) {
          throw new Error("Token import restore returned partial or duplicate outputs");
        }
        const signatures = new Map(restored.outputs.map((output, index) => [output.B_, { output, signature: restored.signatures[index] }]));
        proofs = outputs.map(output => {
          const restored = signatures.get(output.blindedMessage.B_);
          const signature = restored?.signature;
          if (!signature || restored?.output.id !== output.blindedMessage.id ||
            restored.output.amount.toString() !== output.blindedMessage.amount.toString() ||
            signature.id !== preview.keysetId ||
            signature.amount.toString() !== output.blindedMessage.amount.toString()) {
            throw new Error("Token import restore returned different outputs");
          }
          return output.toProof(signature, wallet.keyChain.getKeyset(signature.id));
        });
      }
    }
    proofs ??= (await wallet.completeSwap(preview)).keep;
    if (proofs.reduce((sum, proof) => sum + BigInt(proof.amount.toString()), 0n).toString() !== preview.amount.toString()) {
      throw new Error("Token import returned an incorrect credit amount");
    }
    return {
      mintUrl: summary.mintUrl,
      unit: summary.unit,
      proofs: proofs.map(toStoredProof)
    };
  }

  encodeToken(pocket: WalletPocket, memo?: string): string {
    const proofs = deserializeProofs(
      pocket.proofs.map((proof) => JSON.stringify(proof))
    );
    return getEncodedToken({
      mint: normalizeMintUrl(pocket.mintUrl),
      unit: pocket.unit,
      proofs,
      ...(memo ? { memo } : {})
    });
  }
}
