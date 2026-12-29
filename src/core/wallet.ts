import { POSITIVE_INTEGER_TEXT, boundedUrlText } from "./resource-limits.js";
import { canonicalJson } from "./canonical-json.js";

export interface StoredProof {
  amount: string;
  id: string;
  secret: string;
  C: string;
  dleq?: unknown;
}

export interface WalletPocket {
  mintUrl: string;
  unit: string;
  proofs: StoredProof[];
}

export interface WalletState {
  version: 1;
  revision: number;
  pockets: WalletPocket[];
}

export interface WalletBalanceView {
  unit: string;
  amount: string;
  mintCount: number;
  proofCount: number;
}

export interface WalletPocketView {
  mintUrl: string;
  unit: string;
  amount: string;
  proofCount: number;
  denominations: string[];
  keysetIds: string[];
}

export interface WalletView {
  revision: number;
  balances: WalletBalanceView[];
  pockets: WalletPocketView[];
}

export function createEmptyWallet(): WalletState {
  return { version: 1, revision: 0, pockets: [] };
}

export function normalizeMintUrl(mintUrl: string): string {
  const url = new URL(boundedUrlText(mintUrl).trim());
  if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost")) {
    throw new Error("Mint URL must use HTTPS");
  }
  if (url.username || url.password) throw new Error("Mint URL must be credential-free");
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  return boundedUrlText(url.toString().replace(/\/$/, ""));
}

function asPositiveAmount(amount: string): bigint {
  if (!POSITIVE_INTEGER_TEXT.test(amount)) {
    throw new Error("Proof amount must be a canonical positive integer string");
  }
  return BigInt(amount);
}

function validateProof(proof: StoredProof): void {
  if (!proof || typeof proof.amount !== "string" || typeof proof.id !== "string" ||
    typeof proof.secret !== "string" || typeof proof.C !== "string") {
    throw new Error("Proof bearer-token fields have invalid types");
  }
  asPositiveAmount(proof.amount);
  if (!proof.id || !proof.secret || !proof.C) {
    throw new Error("Proof is missing bearer-token fields");
  }
}

// An encoder may omit DLEQ. Keep the durable evidence and reject conflicting
// metadata when both copies carry it. This only compares already accepted proofs.
export function sameProof(left: StoredProof, right: StoredProof): boolean {
  const { dleq: a, ...first } = left;
  const { dleq: b, ...second } = right;
  return canonicalJson(first) === canonicalJson(second) &&
    (a === undefined || b === undefined || canonicalJson(a) === canonicalJson(b));
}

function signedBearer(proof: StoredProof): string {
  return JSON.stringify([proof.secret, proof.C]);
}

export function assertWalletState(value: unknown): asserts value is WalletState {
  if (!value || typeof value !== "object") {
    throw new Error("Wallet storage is corrupt");
  }
  const candidate = value as Partial<WalletState>;
  if (candidate.version !== 1) {
    throw new Error("Unsupported wallet schema version");
  }
  if (!Number.isSafeInteger(candidate.revision) || (candidate.revision ?? -1) < 0) {
    throw new Error("Wallet storage has an invalid revision");
  }
  if (!Array.isArray(candidate.pockets)) {
    throw new Error("Wallet storage has invalid pockets");
  }
  const pockets = new Set<string>();
  const byMint = new Map<string, Set<string>>();
  const bearers = new Set<string>();
  for (const pocket of candidate.pockets) {
    if (
      !pocket ||
      typeof pocket.mintUrl !== "string" ||
      typeof pocket.unit !== "string" ||
      !Array.isArray(pocket.proofs)
    ) {
      throw new Error("Wallet storage has an invalid pocket");
    }
    const identity = `${pocket.mintUrl}|${pocket.unit}`;
    if (normalizeMintUrl(pocket.mintUrl) !== pocket.mintUrl ||
      !/^[a-z][a-z0-9_-]{0,15}$/.test(pocket.unit) || pockets.has(identity)) {
      throw new Error("Wallet storage has non-canonical or duplicate pockets");
    }
    pockets.add(identity);
    const secrets = byMint.get(pocket.mintUrl) ?? new Set<string>();
    byMint.set(pocket.mintUrl, secrets);
    for (const proof of pocket.proofs) {
      if (
        !proof ||
        typeof proof.amount !== "string" ||
        !POSITIVE_INTEGER_TEXT.test(proof.amount) ||
        typeof proof.id !== "string" ||
        typeof proof.secret !== "string" ||
        typeof proof.C !== "string" || !proof.id || !proof.secret || !proof.C ||
        secrets.has(proof.secret) || bearers.has(signedBearer(proof))
      ) {
        throw new Error("Wallet storage has an invalid or duplicate proof");
      }
      secrets.add(proof.secret);
      bearers.add(signedBearer(proof));
    }
  }
}


export function addProofs(
  state: WalletState,
  input: WalletPocket
): WalletState {
  assertWalletState(state);
  const mintUrl = normalizeMintUrl(input.mintUrl);
  const unit = input.unit.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,15}$/.test(unit)) {
    throw new Error("Cashu unit is required");
  }

  input.proofs.forEach(validateProof);
  const pocketIndex = state.pockets.findIndex(
    (pocket) => pocket.mintUrl === mintUrl && pocket.unit === unit
  );
  const currentProofs = pocketIndex >= 0
    ? state.pockets[pocketIndex]?.proofs ?? []
    : [];
  const seen = new Map<string, { proof: StoredProof; unit: string }>();
  const otherBearers = new Set<string>();
  for (const pocket of state.pockets) {
    for (const proof of pocket.proofs) {
      if (pocket.mintUrl === mintUrl) seen.set(proof.secret, { proof, unit: pocket.unit });
      else otherBearers.add(signedBearer(proof));
    }
  }
  const additions = input.proofs.filter((item) => {
    if (otherBearers.has(signedBearer(item))) {
      throw new Error("Wallet proof already exists in a different pocket");
    }
    const existing = seen.get(item.secret);
    if (existing) {
      if (existing.unit !== unit || !sameProof(existing.proof, item)) {
        throw new Error("Wallet proof secret has conflicting data or pocket identity");
      }
      return false;
    }
    seen.set(item.secret, { proof: item, unit });
    return true;
  });

  if (additions.length === 0) return state;

  const nextPocket: WalletPocket = {
    mintUrl,
    unit,
    proofs: [...currentProofs, ...additions]
  };
  const pockets = [...state.pockets];
  if (pocketIndex >= 0) pockets[pocketIndex] = nextPocket;
  else pockets.push(nextPocket);

  return {
    version: 1,
    revision: state.revision + 1,
    pockets
  };
}

export function replaceProofs(
  state: WalletState,
  input: WalletPocket & { spentSecrets: string[] }
): WalletState {
  assertWalletState(state);
  const mintUrl = normalizeMintUrl(input.mintUrl);
  const unit = input.unit.trim().toLowerCase();
  if (!unit) throw new Error("Cashu unit is required");
  if (input.spentSecrets.length === 0) throw new Error("At least one spent proof is required");
  const spent = new Set<string>();
  for (const secret of input.spentSecrets) {
    if (!secret || spent.has(secret)) throw new Error("Spent proof secrets must be unique");
    spent.add(secret);
  }
  input.proofs.forEach(validateProof);

  const pocketIndex = state.pockets.findIndex(
    (pocket) => pocket.mintUrl === mintUrl && pocket.unit === unit
  );
  const pocket = state.pockets[pocketIndex];
  if (!pocket) throw new Error("Spent proof pocket is not in the wallet");
  const present = new Set(pocket.proofs.map((proof) => proof.secret));
  for (const secret of spent) {
    if (!present.has(secret)) throw new Error("Spent proof is not in the wallet");
  }

  const retained = pocket.proofs.filter((proof) => !spent.has(proof.secret));
  const nextSecrets = new Set(retained.map((proof) => proof.secret));
  for (const proof of input.proofs) {
    if (nextSecrets.has(proof.secret)) throw new Error("Replacement proof secret already exists");
    nextSecrets.add(proof.secret);
  }
  const nextProofs = [...retained, ...input.proofs];
  const pockets = state.pockets.map((item) => ({ ...item, proofs: [...item.proofs] }));
  if (nextProofs.length === 0) pockets.splice(pocketIndex, 1);
  else pockets[pocketIndex] = { mintUrl, unit, proofs: nextProofs };

  const next: WalletState = { version: 1, revision: state.revision + 1, pockets };
  assertWalletState(next);
  return next;
}

function sumProofs(proofs: StoredProof[]): string {
  return proofs
    .reduce((sum, proof) => sum + asPositiveAmount(proof.amount), 0n)
    .toString();
}

export function getWalletView(state: WalletState): WalletView {
  assertWalletState(state);
  const pockets = state.pockets
    .map<WalletPocketView>((pocket) => ({
      mintUrl: pocket.mintUrl,
      unit: pocket.unit,
      amount: sumProofs(pocket.proofs),
      proofCount: pocket.proofs.length,
      denominations: pocket.proofs
        .map((proof) => proof.amount)
        .sort((a, b) => {
          const left = BigInt(a);
          const right = BigInt(b);
          return left < right ? -1 : left > right ? 1 : 0;
        }),
      keysetIds: [...new Set(pocket.proofs.map((proof) => proof.id))].sort()
    }))
    .sort((a, b) =>
      a.mintUrl.localeCompare(b.mintUrl) || a.unit.localeCompare(b.unit)
    );

  const grouped = new Map<
    string,
    Omit<WalletBalanceView, "amount"> & { amount: bigint; mints: Set<string> }
  >();
  for (const pocket of pockets) {
    const balance = grouped.get(pocket.unit) ?? {
      unit: pocket.unit,
      amount: 0n,
      mintCount: 0,
      proofCount: 0,
      mints: new Set<string>()
    };
    balance.amount += BigInt(pocket.amount);
    balance.proofCount += pocket.proofCount;
    balance.mints.add(pocket.mintUrl);
    balance.mintCount = balance.mints.size;
    grouped.set(pocket.unit, balance);
  }

  const balances = [...grouped.values()]
    .map(({ mints: _mints, amount, ...balance }) => ({
      ...balance,
      amount: amount.toString()
    }))
    .sort((a, b) => a.unit.localeCompare(b.unit));

  return { revision: state.revision, balances, pockets };
}
