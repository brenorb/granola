import { protectPublicMethods } from "../core/public-error.js";
import type {
  CashuQuote,
  MintIssuanceCheckpoint,
  MintCapabilities,
  PreparedMintIssuance,
  TokenSummary
} from "../cashu/client.js";
import { tokenFingerprint, type TokenReceiveCheckpoint } from "../cashu/client.js";
import { preparedTokenSummary, tokenImportInputs } from "../cashu/import-inputs.js";
import { RESOURCE_LIMITS, ResourceLimitError, boundedJsonBytes, boundedTextBytes } from "../core/resource-limits.js";
import { TOKEN_DECODE_LIMIT } from "../cashu/token-budget.js";
import { TokenImportRepository } from "../storage/token-import-repository.js";
import { EncryptedStorageDriver } from "../storage/encrypted-storage.js";
import { loadPrivateValue } from "../storage/private-migration.js";
import { withStorageLock } from "../storage/mutation-lock.js";
import { ProfileRecoveryRepository } from "../storage/profile-recovery.js";
import {
  getWalletView,
  normalizeMintUrl,
  type WalletPocket,
  type WalletState,
  type WalletView
} from "../core/wallet.js";
import type { StoredProof } from "../core/wallet.js";
import type {
  AtomicStorageDriver,
  WalletRepository
} from "../storage/wallet-repository.js";
import { reconcileExactProofOutputs, reconcileTokenImport, removeCreditedTokenInputs } from "../trade/wallet-reconcile.js";

const QUOTE_KEY = "granola.quotes.v1";
const ALLOWED_TEST_MINTS = new Set([
  "https://testnut.cashu.space",
  "https://testnut.cashudevkit.org"
]);

function allowedTestMint(mintUrl: string): string {
  const normalized = normalizeMintUrl(mintUrl);
  if (!ALLOWED_TEST_MINTS.has(normalized)) {
    throw new Error("Mint is not allowed in this test wallet");
  }
  return normalized;
}

interface StoredQuote {
  ref: string;
  quote: CashuQuote;
  prepared?: PreparedMintIssuance;
  credited?: true;
}

export const QUOTE_RETENTION = Object.freeze({ records: 128, pending: 8,
  bytes: RESOURCE_LIMITS.privateStoreBytes, recordBytes: RESOURCE_LIMITS.sessionBytes });

function assertQuoteAdmission(current: readonly StoredQuote[], additions: readonly (StoredQuote | undefined)[]): void {
  if (!additions.length) return;
  if (current.length + additions.length > QUOTE_RETENTION.records ||
    current.filter(item => !item.credited).length + additions.filter(item => !item?.credited).length > QUOTE_RETENTION.pending) {
    throw new ResourceLimitError();
  }
  let charged = 2048;
  for (const record of [...current, ...additions]) {
    const size = record ? boundedJsonBytes(record, additions.includes(record) ? QUOTE_RETENTION.recordBytes : QUOTE_RETENTION.bytes) : 0;
    charged += record?.credited ? size : Math.max(size, QUOTE_RETENTION.recordBytes);
    if (charged > QUOTE_RETENTION.bytes) throw new ResourceLimitError();
  }
}

export interface PublicQuote {
  ref: string;
  request: string;
  mintUrl: string;
  unit: string;
  amount: string;
  state: CashuQuote["state"];
  walletCredit: "pending" | "recoverable" | "credited" | "unknown";
  expiry: number | null;
}

export interface GranolaState {
  wallet: WalletView;
  quotes: PublicQuote[];
}

export interface CashuPort {
  inspectMint(mintUrl: string): Promise<MintCapabilities>;
  createMintQuote(input: {
    mintUrl: string;
    unit: string;
    amount: string;
  }): Promise<CashuQuote>;
  checkAndMint(quote: CashuQuote, checkpoint: MintIssuanceCheckpoint): Promise<{
    quote: CashuQuote;
    batch?: WalletPocket;
  }>;
  inspectToken(token: string, creditedReceipt?: boolean): TokenSummary;
  inspectTokenInputs(token: string, candidates: readonly StoredProof[]): WalletPocket;
  receiveToken(token: string, checkpoint: TokenReceiveCheckpoint): Promise<WalletPocket>;
  encodeToken(pocket: WalletPocket, memo?: string): string;
}

function toPublicQuote(stored: StoredQuote): PublicQuote {
  const { quote } = stored;
  const walletCredit = stored.credited ? "credited"
    : stored.prepared ? "recoverable"
    : quote.state === "ISSUED" ? "unknown" : "pending";
  return {
    ref: stored.ref,
    request: quote.request,
    mintUrl: quote.mintUrl,
    unit: quote.unit,
    amount: quote.amount,
    state: quote.state,
    walletCredit,
    expiry: quote.expiry
  };
}

function assertStoredQuotes(value: unknown): asserts value is StoredQuote[] {
  if (!Array.isArray(value)) throw new Error("Quote storage is corrupt");
  for (const item of value) {
    if (
      !item ||
      typeof item.ref !== "string" ||
      !item.quote ||
      typeof item.quote.quoteId !== "string" ||
      typeof item.quote.request !== "string" ||
      typeof item.quote.mintUrl !== "string" ||
      typeof item.quote.unit !== "string" ||
      typeof item.quote.amount !== "string" ||
      !["UNPAID", "PAID", "ISSUED"].includes(item.quote.state) ||
      (item.credited !== undefined &&
        (item.credited !== true || item.quote.state !== "ISSUED" || item.prepared !== undefined)) ||
      (item.prepared !== undefined && (
        !item.prepared ||
        typeof item.prepared.keysetId !== "string" ||
        !Array.isArray(item.prepared.outputs) ||
        item.prepared.outputs.length === 0
      ))
    ) {
      throw new Error("Quote storage is corrupt");
    }
  }
}

export class QuoteRepository {
  private readonly encrypted: EncryptedStorageDriver;
  constructor(private readonly driver: AtomicStorageDriver) {
    this.encrypted = new EncryptedStorageDriver(driver, "granola-quotes",
      action => withStorageLock(driver, "quote-encryption-key", action));
  }

  tokenImports(): TokenImportRepository { return new TokenImportRepository(this.driver); }
  profileRecovery(): ProfileRecoveryRepository { return new ProfileRecoveryRepository(this.driver); }

  async assertNewQuoteAdmission(): Promise<void> {
    assertQuoteAdmission(await this.load(), [undefined]);
  }

  async load(): Promise<StoredQuote[]> {
    return withStorageLock(this.driver, "quotes", async () => {
      const value = await loadPrivateValue(this.encrypted, this.driver, QUOTE_KEY, assertStoredQuotes);
      if (value === undefined || value === null) return [];
      assertStoredQuotes(value);
      return structuredClone(value);
    });
  }

  async save(quotes: StoredQuote[]): Promise<void> {
    assertStoredQuotes(quotes);
    await withStorageLock(this.driver, "quotes", async () => {
      const current = await loadPrivateValue(this.encrypted, this.driver, QUOTE_KEY, assertStoredQuotes) ?? [];
      assertStoredQuotes(current);
      const refs = new Set(current.map(item => item.ref));
      assertQuoteAdmission(current, quotes.filter(item => !refs.has(item.ref)));
      await this.encrypted.set(QUOTE_KEY, quotes);
      await this.driver.delete(QUOTE_KEY);
    });
  }

  async saveWithWallet(
    quotes: StoredQuote[],
    wallet: WalletRepository,
    state: WalletState
  ): Promise<void> {
    assertStoredQuotes(quotes);
    await withStorageLock(this.driver, "quotes", async () => {
      const current = await loadPrivateValue(this.encrypted, this.driver, QUOTE_KEY, assertStoredQuotes) ?? [];
      assertStoredQuotes(current);
      const refs = new Set(current.map(item => item.ref));
      assertQuoteAdmission(current, quotes.filter(item => !refs.has(item.ref)));
      await wallet.saveAlongside(state, this.driver, await this.encrypted.prepareSet(QUOTE_KEY, quotes));
      await this.driver.delete(QUOTE_KEY);
    });
  }

  async clear(): Promise<void> {
    await withStorageLock(this.driver, "quotes", async () => {
      await this.encrypted.delete(QUOTE_KEY);
      await this.driver.delete(QUOTE_KEY);
    });
  }
}

export class GranolaApi {
  private readonly imports: TokenImportRepository;
  constructor(
    private readonly wallets: WalletRepository,
    private readonly quotes: QuoteRepository,
    private readonly cashu: CashuPort,
    private readonly createRef: () => string = () => crypto.randomUUID()
  ) {
    this.imports = quotes.tokenImports();
    protectPublicMethods<GranolaApi>(this, {
      getState: true, inspectMint: true, inspectToken: true, requestMint: true, claimMint: true,
      receiveToken: true, recoverTokenImports: true, createBackup: true, clearWallet: true,
      createRecoveryBackup: true, getRecoveryStatus: true, restoreRecoveryBackup: true, resetProfile: true
    });
  }

  async getState(): Promise<GranolaState> {
    const [wallet, quotes] = await Promise.all([
      this.wallets.load(),
      this.quotes.load()
    ]);
    return {
      wallet: getWalletView(wallet),
      quotes: quotes.map(toPublicQuote)
    };
  }

  async inspectMint(mintUrl: string): Promise<MintCapabilities> {
    return await this.cashu.inspectMint(allowedTestMint(mintUrl));
  }

  inspectToken(token: string): TokenSummary {
    return this.cashu.inspectToken(token);
  }

  async requestMint(input: {
    mintUrl: string;
    unit: string;
    amount: string;
  }): Promise<PublicQuote> {
    return this.wallets.runExclusive(() => this.requestMintUnlocked(input));
  }

  private async requestMintUnlocked(input: { mintUrl: string; unit: string; amount: string }): Promise<PublicQuote> {
    await this.quotes.assertNewQuoteAdmission();
    const quote = await this.cashu.createMintQuote({
      ...input,
      mintUrl: allowedTestMint(input.mintUrl)
    });
    const stored: StoredQuote = { ref: this.createRef(), quote };
    const quotes = await this.quotes.load();
    if (quotes.some((item) => item.ref === stored.ref)) {
      throw new Error("Local quote reference collision");
    }
    await this.quotes.save([...quotes, stored]);
    return toPublicQuote(stored);
  }

  async claimMint(ref: string): Promise<GranolaState> {
    return this.wallets.runExclusive(() => this.claimMintUnlocked(ref));
  }

  private async claimMintUnlocked(ref: string): Promise<GranolaState> {
    const quotes = await this.quotes.load();
    const index = quotes.findIndex((item) => item.ref === ref);
    const stored = quotes[index];
    if (!stored) throw new Error("Unknown local quote reference");
    if (stored.credited) return this.getState();

    const result = await this.cashu.checkAndMint(stored.quote, {
      ...(stored.prepared ? { prepared: stored.prepared } : {}),
      savePrepared: async (quote, prepared) => {
        if (!stored.prepared) boundedJsonBytes(prepared, RESOURCE_LIMITS.cashuPreparationBytes);
        quotes[index] = { ref, quote, prepared };
        await this.quotes.save(quotes);
      }
    });
    if (!result.batch) {
      quotes[index] = { ...quotes[index]!, quote: result.quote };
      await this.quotes.save(quotes);
      return this.getState();
    }

    const { batch } = result;
    const amount = batch.proofs.reduce((sum, proof) => sum + BigInt(proof.amount), 0n);
    if (
      !quotes[index]?.prepared || result.quote.state !== "ISSUED" ||
      batch.mintUrl !== stored.quote.mintUrl || batch.unit !== stored.quote.unit ||
      amount.toString() !== stored.quote.amount
    ) throw new Error("Mint result does not match the prepared funding quote");
    const wallet = reconcileExactProofOutputs(await this.wallets.load(), batch);
    quotes[index] = { ref, quote: result.quote, credited: true };
    await this.quotes.saveWithWallet(quotes, this.wallets, wallet);
    return this.getState();
  }

  async receiveToken(token: string): Promise<GranolaState> {
    return this.wallets.runExclusive(() => this.receiveTokenUnlocked(token));
  }

  private async receiveTokenUnlocked(token: string): Promise<GranolaState> {
    return this.imports.runExclusive(async () => {
      // Hash work has a finite public ceiling. An exact older checkpoint remains
      // recoverable even if it predates current admission limits.
      const legacy = token.length > 64 * 1024 * 1024
        ? (await this.imports.pending()).find(record => record.token === token) : undefined;
      if (!legacy) boundedTextBytes(token, 64 * 1024 * 1024);
      const id = legacy?.id ?? await tokenFingerprint(token);
      const stored = legacy ?? await this.imports.get(id);
      if (!stored) boundedTextBytes(token, TOKEN_DECODE_LIMIT);
      const summary = stored?.status === "prepared" ? preparedTokenSummary(stored.prepared)
        : this.cashu.inspectToken(token, stored?.status === "credited");
      allowedTestMint(summary.mintUrl);
      if (stored?.status === "credited") {
        const current = await this.wallets.load();
        const candidates = current.pockets.filter(pocket => pocket.mintUrl === summary.mintUrl && pocket.unit === summary.unit)
          .flatMap(pocket => pocket.proofs);
        if (candidates.length) {
          const next = removeCreditedTokenInputs(current, this.cashu.inspectTokenInputs(token, candidates));
          if (next !== current) await this.wallets.save(next);
        }
        return this.getState();
      }
      const batch = await this.cashu.receiveToken(token, {
        ...(stored?.status === "prepared" ? { prepared: stored.prepared } : {}),
        savePrepared: prepared => this.imports.savePrepared(id, token, prepared)
      });
      const pending = await this.imports.get(id);
      const amount = batch.proofs.reduce((sum, proof) => sum + BigInt(proof.amount), 0n).toString();
      if (pending?.status !== "prepared" || batch.mintUrl !== summary.mintUrl || batch.unit !== summary.unit ||
        amount !== pending.prepared.preview.amount) {
        throw new Error("Token import result does not match its durable checkpoint");
      }
      const wallet = reconcileTokenImport(await this.wallets.load(), tokenImportInputs(pending.prepared), batch);
      await this.imports.credit(id, this.wallets, wallet);
      return this.getState();
    });
  }

  /** Resume from private checkpoints without asking the user for the old token. */
  async recoverTokenImports(): Promise<GranolaState> {
    let pending = 0;
    for (const record of await this.imports.pending()) {
      try { await this.receiveToken(record.token); }
      catch { pending++; }
    }
    if (pending) throw new Error("Some token imports are still pending; retry token import recovery");
    return this.getState();
  }

  async createBackup(): Promise<{
    createdAt: string;
    warning: string;
    tokens: Array<{
      mintUrl: string;
      unit: string;
      amount: string;
      token: string;
    }>;
  }> {
    const wallet = await this.wallets.load();
    return {
      createdAt: new Date().toISOString(),
      warning: "Wallet-token export only; it excludes pending swaps and recovery keys. Anyone with these tokens can spend them.",
      tokens: wallet.pockets.map((pocket) => ({
        mintUrl: pocket.mintUrl,
        unit: pocket.unit,
        amount: pocket.proofs
          .reduce((sum, proof) => sum + BigInt(proof.amount), 0n)
          .toString(),
        token: this.cashu.encodeToken(pocket, "Granola test wallet backup")
      }))
    };
  }

  async clearWallet(confirmation: string): Promise<void> {
    return this.wallets.runExclusive(() => this.clearWalletUnlocked(confirmation));
  }

  private async clearWalletUnlocked(confirmation: string): Promise<void> {
    if (confirmation !== "DELETE TEST WALLET") {
      throw new Error("Type DELETE TEST WALLET to clear bearer tokens");
    }
    if ((await this.imports.pending()).length) throw new Error("Recover pending token imports before clearing the wallet");
    await this.quotes.profileRecovery().clearWallet(confirmation);
  }

  createRecoveryBackup() { return this.quotes.profileRecovery().createBackup(); }
  getRecoveryStatus() { return this.quotes.profileRecovery().status(); }
  restoreRecoveryBackup(backup: unknown, confirmation: string): Promise<void> {
    return this.wallets.runExclusive(() => this.quotes.profileRecovery().restore(backup, confirmation));
  }
  resetProfile(confirmation: string, currentBackup?: unknown): Promise<void> {
    return this.wallets.runExclusive(() => this.quotes.profileRecovery().reset(confirmation, currentBackup));
  }
}
