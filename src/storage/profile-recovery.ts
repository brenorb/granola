import { QuoteRepository } from "../api/granola-api.js";
import { OutputData } from "@cashu/cashu-ts";
import { tokenFingerprint } from "../cashu/client.js";
import { deserializeSwapPreview } from "../cashu/htlc.js";
import { canonicalJson } from "../core/canonical-json.js";
import { MakerIdentity } from "../nostr/identity.js";
import { requiresFrozenRecovery } from "../trade/session.js";
import { EncryptedStorageDriver } from "./encrypted-storage.js";
import { withStorageLock } from "./mutation-lock.js";
import { samePrivateValue } from "./private-migration.js";
import { OrderOutboxRepository } from "./order-outbox.js";
import { ProofReservationRepository } from "./proof-reservation-repository.js";
import { TokenImportRepository } from "./token-import-repository.js";
import { TradeSessionRepository } from "./trade-session.js";
import { MemoryStorageDriver, WalletRepository, type AtomicStorageDriver, type StorageEntry } from "./wallet-repository.js";

const PRIVATE_STORES: Readonly<Record<string, string>> = {
  "granola.wallet.v1": "granola-wallet",
  "granola.quotes.v1": "granola-quotes",
  "granola.proof-reservations.v1": "granola-proof-reservations",
  "granola.nostr.order-keys.v1": "granola-order-keys",
  "granola.trade-sessions.v2": "granola-trade-sessions",
  "granola.token-imports.v1": "granola-token-imports"
};
const PLAIN_STORES = ["granola.order-outbox.v3", "granola.order-outbox.replies.v1"];
const LOGICAL_KEYS = [...Object.keys(PRIVATE_STORES), ...PLAIN_STORES];
const RAW_KEYS = new Set([...LOGICAL_KEYS, ...Object.entries(PRIVATE_STORES).flatMap(([key, namespace]) =>
  [`${namespace}.key`, `${namespace}.data.${key}`])]);
const WARNING = "Private recovery backup: anyone with this file can spend your funds and control your orders. Stop the original profile before restoring. Keep it private.";

export interface RecoveryBackup {
  schema: "granola/recovery-backup/v1";
  createdAt: string;
  warning: string;
  fingerprint: string;
  entries: StorageEntry[];
}

export interface RecoveryStatus {
  activeTrades: number;
  pendingImports: number;
  pendingFunding: number;
  reservedProofs: number;
  orderKeys: number;
  pendingPublications: number;
  pendingReplies: number;
  walletProofs: number;
  canErase: boolean;
  fingerprint: string;
}

async function fingerprint(entries: readonly StorageEntry[]): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(entries)));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function assertEntries(value: unknown): asserts value is StorageEntry[] {
  if (!Array.isArray(value) || value.length > LOGICAL_KEYS.length) throw new Error("Recovery backup entries are invalid");
  const seen = new Set<string>();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" ||
      !LOGICAL_KEYS.includes(entry[0]) || seen.has(entry[0]) || entry[1] === undefined || entry[1] === null) {
      throw new Error("Recovery backup entries are invalid");
    }
    seen.add(entry[0]);
  }
  if (canonicalJson(value).length > 64 * 1024 * 1024) throw new Error("Recovery backup is too large");
}

async function decodeSnapshot(raw: readonly StorageEntry[]): Promise<StorageEntry[]> {
  if (raw.some(([key]) => !RAW_KEYS.has(key))) throw new Error("Profile contains unsupported recovery data; preserve the profile");
  const snapshot = new MemoryStorageDriver();
  await snapshot.setMany(raw);
  const entries: StorageEntry[] = [];
  for (const key of LOGICAL_KEYS.slice().sort()) {
    const namespace = PRIVATE_STORES[key];
    const encrypted = namespace ? await new EncryptedStorageDriver(snapshot, namespace).get(key) : undefined;
    const plaintext = await snapshot.get(key);
    if (encrypted !== undefined && encrypted !== null && plaintext !== undefined && !samePrivateValue(encrypted, plaintext)) {
      throw new Error("Private storage migration conflict; preserve this profile");
    }
    const value = encrypted ?? plaintext;
    if (value !== undefined && value !== null) entries.push([key, JSON.parse(JSON.stringify(value))]);
  }
  assertEntries(entries);
  return entries;
}

/** Validate using isolated repositories; never take live profile locks inside maintenance. */
async function inspect(entries: StorageEntry[]): Promise<RecoveryStatus> {
  assertEntries(entries);
  const memory = new MemoryStorageDriver();
  await memory.setMany(entries);
  for (const [key, value] of entries) {
    const namespace = PRIVATE_STORES[key];
    if (namespace) {
      await new EncryptedStorageDriver(memory, namespace).set(key, value);
      await memory.delete(key);
    }
  }
  const sessions = new TradeSessionRepository(memory, action => withStorageLock(memory, "recovery-validation", action));
  const outbox = new OrderOutboxRepository(memory);
  const [wallet, quotes, reservations, orders, imports, trades, publications, replies] = await Promise.all([
    new WalletRepository(memory).load(), new QuoteRepository(memory).load(),
    new ProofReservationRepository(memory).load(), new MakerIdentity(memory).listOrderIds(),
    new TokenImportRepository(memory).pending(), sessions.list(), outbox.list(), outbox.listReplies()
  ]);
  const counts = {
    activeTrades: trades.filter(trade => trade.phase === "frozen" ? requiresFrozenRecovery(trade)
      : trade.phase !== "filled" && trade.phase !== "released").length,
    pendingImports: imports.length, pendingFunding: quotes.filter(quote => !quote.credited).length,
    reservedProofs: reservations.reservations.length, orderKeys: orders.length,
    pendingPublications: publications.filter(entry => entry.status !== "committed").length,
    pendingReplies: replies.filter(reply => !reply.delivered).length,
    walletProofs: wallet.pockets.reduce((sum, pocket) => sum + pocket.proofs.length, 0)
  };
  for (const record of imports) {
    const preview = deserializeSwapPreview(record.prepared.preview);
    if (record.id !== await tokenFingerprint(record.token) || !preview.inputs.length || !preview.keepOutputs?.length ||
      preview.keepOutputs.reduce((sum, output) => sum + BigInt(output.blindedMessage.amount.toString()), 0n).toString() !== preview.amount.toString()) {
      throw new Error("Recovery backup has an inconsistent import checkpoint");
    }
  }
  for (const record of quotes) {
    if (!record.prepared) continue;
    const outputs = record.prepared.outputs.map(output => OutputData.deserialize(output));
    if (outputs.some(output => output.blindedMessage.id !== record.prepared!.keysetId) ||
      outputs.reduce((sum, output) => sum + BigInt(output.blindedMessage.amount.toString()), 0n).toString() !== record.quote.amount) {
      throw new Error("Recovery backup has an inconsistent funding checkpoint");
    }
  }
  return { ...counts, canErase: !counts.activeTrades && !counts.pendingImports && !counts.pendingFunding &&
    !counts.reservedProofs && !counts.orderKeys && !counts.pendingPublications && !counts.pendingReplies,
    fingerprint: await fingerprint(entries) };
}

async function validateBackup(value: unknown): Promise<RecoveryBackup> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Recovery backup is invalid");
  const candidate = value as Partial<RecoveryBackup>;
  if (Object.keys(candidate).sort().join(",") !== "createdAt,entries,fingerprint,schema,warning") throw new Error("Recovery backup is invalid");
  if (candidate.schema !== "granola/recovery-backup/v1" || typeof candidate.createdAt !== "string" ||
    !Number.isFinite(Date.parse(candidate.createdAt)) || typeof candidate.warning !== "string" ||
    typeof candidate.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(candidate.fingerprint)) throw new Error("Recovery backup is invalid");
  assertEntries(candidate.entries);
  if (candidate.fingerprint !== await fingerprint(candidate.entries)) throw new Error("Recovery backup integrity check failed");
  await inspect(candidate.entries);
  return structuredClone(candidate as RecoveryBackup);
}

export class ProfileRecoveryRepository {
  constructor(private readonly driver: AtomicStorageDriver) {}

  async createBackup(): Promise<RecoveryBackup> {
    const entries = await decodeSnapshot(await this.driver.entries());
    const status = await inspect(entries);
    return { schema: "granola/recovery-backup/v1", createdAt: new Date().toISOString(), warning: WARNING,
      fingerprint: status.fingerprint, entries };
  }

  async status(): Promise<RecoveryStatus> {
    return inspect(await decodeSnapshot(await this.driver.entries()));
  }

  async restore(value: unknown, confirmation: string): Promise<void> {
    if (confirmation !== "RESTORE GRANOLA RECOVERY BACKUP") throw new Error("Type RESTORE GRANOLA RECOVERY BACKUP to restore private state");
    const backup = await validateBackup(value);
    const entries: StorageEntry[] = [];
    for (const [key, value] of backup.entries) {
      const namespace = PRIVATE_STORES[key];
      entries.push(namespace ? await new EncryptedStorageDriver(this.driver, namespace).prepareSet(key, value) : [key, value]);
    }
    await this.driver.setManyIf(entries, async raw => {
      // Generated profile encryption keys alone do not constitute wallet state.
      if (raw.some(([key]) => !Object.values(PRIVATE_STORES).some(namespace => key === `${namespace}.key`))) {
        throw new Error("Restore requires a new empty wallet profile; existing data was preserved");
      }
    });
  }

  async clearWallet(confirmation: string): Promise<void> {
    if (confirmation !== "DELETE TEST WALLET") throw new Error("Type DELETE TEST WALLET to clear bearer tokens");
    const keys = ["granola.wallet.v1", "granola.quotes.v1", "granola.token-imports.v1"];
    await this.driver.deleteManyIf(keys.flatMap(key => [key, `${PRIVATE_STORES[key]}.data.${key}`]), async raw => {
      const status = await inspect(await decodeSnapshot(raw));
      if (!status.canErase) throw new Error("Recover pending imports, funding, trades and orders before clearing the wallet");
    });
  }

  async reset(confirmation: string, currentBackup?: unknown): Promise<void> {
    const backup = currentBackup === undefined ? undefined : await validateBackup(currentBackup);
    await this.driver.resetDatabase(async raw => {
      const entries = await decodeSnapshot(raw);
      const status = await inspect(entries);
      if (status.canErase) {
        if (confirmation !== "RESET GRANOLA PROFILE") throw new Error("Type RESET GRANOLA PROFILE to erase this profile");
      } else {
        if (!backup || backup.fingerprint !== status.fingerprint) throw new Error("Unresolved recovery requires a current full recovery backup before profile deletion");
        if (confirmation !== `RESET GRANOLA PROFILE ${status.fingerprint.slice(0, 12)}`) {
          throw new Error("Type the profile-specific reset confirmation after saving the recovery backup");
        }
      }
    });
  }
}
