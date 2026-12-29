import { createHTLCHash, getPubKeyFromPrivKey } from "@cashu/cashu-ts";
import { finalizeEvent, getEventHash, getPublicKey } from "nostr-tools";
import { describe, expect, it } from "vitest";

import { createOrderState, type OrderRecord } from "../order/model.js";
import { publicTradeView, type TradeSession } from "../trade/session.js";
import type { GranolaTradeMessage } from "../trade/messages.js";
import { appendMintObservation } from "../trade/mint-observations.js";
import { RESOURCE_LIMITS, ResourceLimitError } from "../core/resource-limits.js";
import { assertTradeAdmission } from "./trade-retention.js";
import {
  createTakerSession,
  type SessionFactoryEntropy
} from "../trade/session-factory.js";
import { EncryptedStorageDriver } from "./encrypted-storage.js";
import { MemoryStorageDriver } from "./wallet-repository.js";
import {
  TradeSessionRepository,
  type TakerStartIntent,
  type TradeSessionExclusiveRunner
} from "./trade-session.js";

function fixedKey(byte: number): Uint8Array {
  return new Uint8Array(32).fill(byte);
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const makerSecret = fixedKey(2);
const sessionSecret = fixedKey(1);
const outerSecret = fixedKey(3);
const remoteSecret = fixedKey(4);
const incomingOuterSecret = fixedKey(5);
const maker = getPublicKey(makerSecret);
const sessionPubkey = getPublicKey(sessionSecret);
const remotePubkey = getPublicKey(remoteSecret);
const sessionPrivateKey = hex(sessionSecret);
const sessionId = "11".repeat(32);
const reservationId = "11111111-1111-4111-8111-111111111111";
const messageId = "33333333-3333-4333-8333-333333333333";
const acceptedMessageId = "55555555-5555-4555-8555-555555555555";
const acceptedRumorId = "19".repeat(32);
const orderId = "22222222-2222-4222-8222-222222222222";
const offeredProjectionId = "33".repeat(32);
const operationId = "44444444-4444-4444-8444-444444444444";
const htlcMaterial = createHTLCHash("04".repeat(32));
const orderAddress = `30078:${maker}:granola:order:v1:${orderId}`;
const publicationRelays = [
  "wss://discovery-one.example",
  "wss://discovery-two.example"
];
const inboxRelays = [
  "wss://inbox-one.example",
  "wss://inbox-two.example"
];
const registration = structuredClone(finalizeEvent({
  kind: 10050,
  created_at: 1_700_000_000,
  tags: inboxRelays.map((relay) => ["relay", relay]),
  content: ""
}, sessionSecret));
const wrongRegistrationSigner = structuredClone(finalizeEvent({
  kind: 10050,
  created_at: 1_700_000_000,
  tags: inboxRelays.map((relay) => ["relay", relay]),
  content: ""
}, makerSecret));
const projection = structuredClone(finalizeEvent({
  kind: 30078,
  created_at: 1_700_000_005,
  tags: [["d", `granola:order:v1:${orderId}`]],
  content: "exact-signed-order-projection"
}, makerSecret));
const wrapper = structuredClone(finalizeEvent({
  kind: 1059,
  created_at: 1_700_000_000,
  tags: [["p", "55".repeat(32)], ["expiration", "1700007200"]],
  content: "encrypted-private-wrapper"
}, outerSecret));
const seal = structuredClone(finalizeEvent({
  kind: 13,
  created_at: 1_700_000_000,
  tags: [],
  content: "encrypted-private-seal"
}, sessionSecret));
const outboxMessage: GranolaTradeMessage = {
  schema: "granola/dm/v1",
  deployment: "cashu-testnet-v1",
  type: "base_lock",
  message_id: messageId,
  session_id: sessionId,
  reservation_id: reservationId,
  order_address: orderAddress,
  order_projection_id: projection.id,
  order_revision: "1",
  maker_order_pubkey: maker,
  author_pubkey: sessionPubkey,
  recipient_pubkey: "55".repeat(32),
  sequence: "1",
  previous_message_id: acceptedMessageId,
  previous_transcript_hash: "05".repeat(32),
  sent_at: 1_700_000_000,
  expires_at: 1_700_003_600,
  terms_hash: "07".repeat(32),
  body: { cashu_token: "cashu-private-token" }
};
const rumorTemplate = {
  pubkey: sessionPubkey,
  created_at: 1_700_000_000,
  kind: 14 as const,
  tags: [
    ["p", "55".repeat(32)],
    ["e", acceptedRumorId, "", "reply"]
  ],
  content: JSON.stringify(outboxMessage)
};
const rumor = { ...rumorTemplate, id: getEventHash(rumorTemplate) };
const incomingMessage: GranolaTradeMessage = {
  ...outboxMessage,
  message_id: "77777777-7777-4777-8777-777777777777",
  author_pubkey: remotePubkey,
  recipient_pubkey: sessionPubkey
};
const incomingRumorTemplate = {
  pubkey: remotePubkey,
  created_at: incomingMessage.sent_at,
  kind: 14 as const,
  tags: [
    ["p", sessionPubkey],
    ["e", acceptedRumorId, "", "reply"]
  ],
  content: JSON.stringify(incomingMessage)
};
const incomingRumor = {
  ...incomingRumorTemplate,
  id: getEventHash(incomingRumorTemplate)
};
const incomingSeal = structuredClone(finalizeEvent({
  kind: 13,
  created_at: 1_700_000_000,
  tags: [],
  content: "encrypted-incoming-seal"
}, remoteSecret));
const incomingWrapper = structuredClone(finalizeEvent({
  kind: 1059,
  created_at: 1_700_000_000,
  tags: [["p", sessionPubkey], ["expiration", "1700007200"]],
  content: "encrypted-incoming-wrapper"
}, incomingOuterSecret));

const session: TradeSession = {
  schema: "granola/trade-session/v2",
  revision: 0,
  sessionId,
  reservationId,
  role: "maker",
  phase: "base_locked",
  orderAddress,
  offeredProjectionId,
  offeredProjectionRevision: "0",
  reserveProjectionId: projection.id,
  reserveProjectionRevision: "1",
  fillProjectionId: null,
  fillProjectionRevision: null,
  pendingOrderPublication: {
    operation: "reserve",
    orderId,
    projection,
    receipts: publicationRelays.map((relay) => ({ relay, ok: true, message: "stored" })),
    status: "acknowledged",
    stagedAt: 1_700_000_005,
    acknowledgedAt: 1_700_000_006,
    committedAt: null
  },
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_010,
  terms: {
    baseMint: "https://testnut.cashu.space",
    baseUnit: "sat",
    baseKeyset: "00deadbeefcafeee",
    baseAmount: "20",
    quoteMint: "https://testnut.cashudevkit.org",
    quoteUnit: "usd",
    quoteKeyset: "00deadbeefcafeff",
    quoteAmount: "1",
    priceCentsPerBtc: "5000000"
  },
  plan: {
    anchor: 1_700_000_000,
    shortLocktime: 1_700_000_600,
    makerClaimCutoff: 1_700_000_480,
    longLocktime: 1_700_001_200,
    takerClaimCutoff: 1_700_001_080,
    reservationExpiresAt: 1_700_001_800,
    refundGuardSeconds: 60
  },
  evidence: {
    makerPubkey: maker,
    commitments: [htlcMaterial.hash],
    mintStates: ["base:UNSPENT"],
    reserveProjectionId: projection.id,
    reserveProjectionRevision: "1",
    fillProjectionId: null,
    fillProjectionRevision: null,
    reservation: {
      proposalSealId: seal.id,
      takerCommitment: "18".repeat(32),
      abortSeal: null
    },
    legs: {
      base: {
        tokenCommitment: "ee".repeat(32),
        validationCommitment: "ff".repeat(32),
        keysetId: "00deadbeefcafeee",
        proofCount: 2,
        fee: "1",
        mintState: "UNSPENT",
        observedAt: 1_700_000_009,
        spendCommitment: null,
        claimOperationCommitment: null,
        refundOperationCommitment: null
      },
      quote: {
        tokenCommitment: null,
        validationCommitment: null,
        keysetId: "00deadbeefcafeff",
        proofCount: null,
        fee: null,
        mintState: "UNKNOWN",
        observedAt: null,
        spendCommitment: null,
        claimOperationCommitment: null,
        refundOperationCommitment: null
      }
    }
  },
  privateState: {
    nostrPrivateKey: sessionPrivateKey,
    cashuPrivateKey: "07".repeat(32),
    refundPrivateKey: "03".repeat(32),
    preimage: htlcMaterial.preimage,
    htlcHash: htlcMaterial.hash,
    settlementTranscriptHash: "05".repeat(32),
    inbox: {
      status: "registered",
      quorum: 2,
      event: registration,
      discoveryRelays: publicationRelays,
      inboxRelays,
      receipts: publicationRelays.map((relay) => ({
        relay,
        ok: true,
        message: "stored"
      })),
      readbacks: publicationRelays.map((relay) => ({
        relay,
        found: true,
        event: registration,
        observedAt: 1_700_000_003
      })),
      stagedAt: 1_700_000_000,
      acknowledgedAt: 1_700_000_002,
      registeredAt: 1_700_000_003
    },
    pendingIncoming: null,
    transcript: {
      choreography: {
        phase: "awaiting_base_lock_ack",
        participants: { makerOrderPubkey: maker },
        refundedLegs: []
      },
      nextSequence: "1",
      lastRumorId: acceptedRumorId,
      lastMessageId: acceptedMessageId,
      lastTranscriptHash: "05".repeat(32),
      accepted: [{
        sequence: "0",
        messageId: acceptedMessageId,
        rumorId: acceptedRumorId,
        transcriptHash: "05".repeat(32)
      }]
    },
    outbox: {
      message: outboxMessage,
      rumor,
      seal,
      wrapper,
      recipientInboxListId: "08".repeat(32),
      recipientRelays: ["wss://auth.example"],
      receipts: [{ relay: "wss://auth.example", ok: true, message: "stored" }],
      nextChoreography: {
        phase: "awaiting_base_lock_ack",
        participants: { makerOrderPubkey: maker },
        refundedLegs: []
      },
      status: "acknowledged"
    },
    cashuOperation: {
      operationId,
      leg: "base",
      kind: "outgoing-lock",
      status: "completed",
      preparedAt: 1_700_000_004,
      inputsReserved: true,
      artifact: {
        version: 1,
        kind: "outgoing-lock",
        mintUrl: "https://testnut.cashu.space",
        unit: "sat",
        preview: {
          amount: "20",
          fees: "1",
          keysetId: "00deadbeefcafeee",
          inputs: ["serialized-private-input"],
          sendOutputs: [{ private: "blinding-material" } as never]
        },
        spentSecrets: ["proof-secret"],
        expected: {
          mintUrl: "https://testnut.cashu.space",
          unit: "sat",
          binding: {
            protocolVersion: "1",
            network: "cashu-testnet-v1",
            orderId,
            reservationId,
            sessionId,
            direction: "base",
            transcriptHash: "05".repeat(32)
          },
          amount: "20",
          hash: htlcMaterial.hash,
          receiverPubkey: `02${"0b".repeat(32)}`,
          refundPubkey: hex(getPubKeyFromPrivKey(fixedKey(3))),
          locktime: 1_700_001_200,
          leg: "base",
          refundHorizon: 1_700_001_260,
          deadlines: { short: 1_700_000_600, long: 1_700_001_200, minimumGap: 600 }
        },
        operationCommitment: "0d".repeat(32)
      },
      result: {
        walletMutation: "replace",
        mintUrl: "https://testnut.cashu.space",
        unit: "sat",
        proofs: [],
        lockedToken: "cashu-private-token",
        amount: "20",
        proofCount: 2
      }
    },
    legs: {
      base: {
        token: "cashu-private-token",
        expected: null,
        observations: [{
          observedAt: 1_700_000_009,
          state: "UNSPENT",
          proofCount: 2,
          witnessCommitment: null
        }]
      },
      quote: { token: null, expected: null, observations: [] }
    }
  }
};

function takerEntropy(id = "12".repeat(32)): SessionFactoryEntropy {
  return {
    sessionId: () => id,
    reservationId: () => "88888888-8888-4888-8888-888888888888",
    privateKey: (purpose) => ({
      nostr: "06".repeat(32),
      cashu: "07".repeat(32),
      refund: "08".repeat(32)
    })[purpose],
    htlcMaterial: () => createHTLCHash("09".repeat(32))
  };
}

async function revisionZeroTaker(id = "12".repeat(32)): Promise<TradeSession> {
  const state = createOrderState({
    orderId,
    createdAt: 1_699_999_900,
    expiresAt: 1_700_777_600,
    side: "sell",
    baseUnit: "sat",
    quoteUnit: "usd",
    offered: { unit: "sat", mint: "https://testnut.cashu.space" },
    requested: {
      unit: "usd",
      acceptableMints: ["https://testnut.cashudevkit.org"]
    },
    amount: "20",
    priceCentsPerBtc: "5000000"
  });
  const record: OrderRecord = {
    address: orderAddress,
    eventId: offeredProjectionId,
    makerPubkey: maker,
    verified: true,
    state
  };
  return createTakerSession({
    order: record,
    expectedOrderProjectionId: offeredProjectionId,
    expectedOrderRevision: "0",
    market: {
      baseMint: state.offered.mint,
      baseUnit: state.base_unit,
      baseKeyset: "00deadbeefcafeee",
      quoteMint: state.requested.acceptable_mints[0]!,
      quoteUnit: state.quote_unit,
      quoteKeyset: "00deadbeefcafeff"
    },
    fillBaseAmount: "20",
    clocks: {
      localNow: 1_700_000_000,
      baseMintNow: 1_700_000_000,
      quoteMintNow: 1_700_000_000
    }
  }, takerEntropy(id));
}

const takerStartIntent: TakerStartIntent = {
  requestId: "99999999-9999-4999-8999-999999999999",
  address: orderAddress,
  expectedProjectionId: offeredProjectionId,
  expectedRevision: "0",
  fillBaseAmount: "20"
};

describe("trade session v2 repository", () => {
  it("matches fresh validation across 1,024 encrypted journal mutations and restores", async () => {
    const raw = new MemoryStorageDriver();
    const writer = new EncryptedStorageDriver(raw, "granola-trade-sessions");
    const warm = new TradeSessionRepository(raw);
    // Only compare booleans in assertions. Failure output must never dump a journal.
    const matches = async (repo: TradeSessionRepository, expected: TradeSession) => {
      try {
        const rows = await repo.list();
        return rows.length === 1 && JSON.stringify(rows[0]) === JSON.stringify(expected);
      } catch { return null; }
    };
    for (let i = 0; i < 128; i++) {
      const archived = await revisionZeroTaker((i + 256).toString(16).padStart(64, "0"));
      archived.phase = "frozen";
      archived.privateState.transcript.choreography.phase = "failed";
      if (i % 2) archived.privateState.legs.quote.token = "cashuBoffline-marker";
      const binding = { ...takerStartIntent, sessionId: archived.sessionId };
      const write = (sessions: TradeSession[], takerStarts = [binding]) =>
        writer.set("granola.trade-sessions.v2", { schema: "granola/trade-session-store/v1", sessions, takerStarts });
      await write([archived]);
      const returned = await warm.get(archived.sessionId);
      returned!.phase = "filled";
      for (let scenario = 0; scenario < 8; scenario++) {
        const row = structuredClone(archived);
        const rows = [row];
        const bindings = [{ ...binding }];
        switch (scenario) {
          case 0: break; // caller mutation, identical re-encryption
          case 1: row.privateState.cashuPrivateKey = row.privateState.nostrPrivateKey; break;
          case 2: bindings[0]!.fillBaseAmount = "30"; break;
          case 3: rows.push(row); break;
          case 4: row.terms.quoteAmount = "0"; break;
          case 5: row.updatedAt = row.createdAt - 1; break;
          case 6: row.phase = "filled"; break;
          case 7: row.updatedAt++; break; // valid replacement at the same revision
        }
        await write(rows, bindings);
        const expected = scenario === 0 || scenario === 7 ? true : null;
        const label = `journal ${i}/${scenario}`;
        expect(await matches(warm, row), label).toBe(expected);
        expect(await matches(new TradeSessionRepository(raw), row), label).toBe(expected);
      }
      const restored = await new TradeSessionRepository(raw).getTakerForRequest(takerStartIntent);
      expect(restored?.sessionId === archived.sessionId).toBe(true);
      expect(publicTradeView(restored!).recoveryRequired === true).toBe(i % 2 === 1);
    }
  }, 60_000);

  it("reserves admission headroom for unresolved journals without charging resolved history", async () => {
    const pending = structuredClone(session);
    const next = await revisionZeroTaker();
    const limits = { active: 8, bytes: 256 * 1024, sessionBytes: 128 * 1024 };
    expect(() => assertTradeAdmission([pending], next, [], limits)).toThrow(ResourceLimitError);
    expect(() => assertTradeAdmission([pending], next, [], { ...limits, bytes: 512 * 1024 })).not.toThrow();
    const inactive = await revisionZeroTaker("13".repeat(32));
    inactive.phase = "frozen";
    inactive.privateState.transcript.choreography.phase = "failed";
    Object.assign(inactive.privateState, { syntheticHistory: "x".repeat(limits.bytes + 1) });
    expect(() => assertTradeAdmission([inactive], next, [], limits)).not.toThrow();
    expect(() => assertTradeAdmission([inactive], next, Array(4097).fill("synthetic-retained-binding"), limits)).not.toThrow();
    pending.phase = "frozen"; // A frozen financial journal still needs its entire recovery allowance.
    expect(() => assertTradeAdmission([pending], next, [], limits)).toThrow(ResourceLimitError);
    expect(() => assertTradeAdmission([], next, [], { ...limits, sessionBytes: 1 })).toThrow(ResourceLimitError);
  });

  it("bounds new transcript history without truncating legacy recovery records", async () => {
    const candidate = await revisionZeroTaker();
    const history = (count: number) => Array.from({ length: count }, (_, i) => ({ sequence: String(i),
      messageId: `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`,
      rumorId: (i + 1).toString(16).padStart(64, "0"), transcriptHash: (i + 256).toString(16).padStart(64, "0") }));
    const setHistory = (value: TradeSession, count: number) => {
      const entries = history(count);
      Object.assign(value.privateState.transcript, { accepted: entries, nextSequence: String(count),
        lastMessageId: entries.at(-1)!.messageId, lastRumorId: entries.at(-1)!.rumorId, lastTranscriptHash: entries.at(-1)!.transcriptHash });
    };
    setHistory(candidate, RESOURCE_LIMITS.transcriptEntries);
    const raw = new MemoryStorageDriver();
    const repository = new TradeSessionRepository(raw);
    await repository.save(candidate, null);
    const oversized = structuredClone(candidate);
    oversized.revision++; oversized.updatedAt++;
    setHistory(oversized, RESOURCE_LIMITS.transcriptEntries + 1);
    await expect(repository.save(oversized, candidate.revision)).rejects.toThrow(ResourceLimitError);
    const legacyRaw = new MemoryStorageDriver();
    await legacyRaw.set("granola.trade-sessions.v2", [oversized]);
    const legacyRepository = new TradeSessionRepository(legacyRaw);
    const recovered = (await legacyRepository.get(oversized.sessionId))!;
    recovered.revision++; recovered.updatedAt++;
    await legacyRepository.save(recovered, oversized.revision);
    expect((await legacyRepository.get(recovered.sessionId))!.privateState.transcript.accepted).toEqual(oversized.privateState.transcript.accepted);
  });

  it("refuses all new-session paths at the active limit while keeping exact retries and financial recovery writable", async () => {
    const raw = new MemoryStorageDriver();
    const repository = new TradeSessionRepository(raw);
    const maker = structuredClone(session);
    await repository.createMakerForOrder(maker);
    const first = await revisionZeroTaker("21".repeat(32));
    await repository.createTakerForRequest(takerStartIntent, first);
    for (let i = 2; i < RESOURCE_LIMITS.activeTradeSessions; i++) {
      await repository.save(await revisionZeroTaker((i + 32).toString(16).padStart(64, "0")), null);
    }
    const candidate = await revisionZeroTaker("31".repeat(32));
    await expect(repository.save(candidate, null)).rejects.toThrow(ResourceLimitError);
    await expect(repository.createTakerForRequest({ ...takerStartIntent, requestId: "11111111-1111-4111-8111-111111111111" }, candidate))
      .rejects.toThrow(ResourceLimitError);
    const otherMaker = await revisionZeroTaker("41".repeat(32));
    otherMaker.role = "maker";
    otherMaker.orderAddress = otherMaker.orderAddress.replace(orderId, "33333333-3333-4333-8333-333333333333");
    await expect(repository.createMakerForOrder(otherMaker)).rejects.toThrow(ResourceLimitError);
    await expect(new TradeSessionRepository(raw).createMakerForOrder(maker)).resolves.toEqual(maker);
    await expect(repository.createTakerForRequest(takerStartIntent, first)).resolves.toEqual(first);
    const recovered = structuredClone(maker);
    recovered.revision++; recovered.updatedAt++;
    recovered.privateState.cashuOperation!.status = "wallet_applied";
    await repository.save(recovered, maker.revision);
    expect((await new TradeSessionRepository(raw).get(maker.sessionId))!.privateState.cashuOperation)
      .toEqual(recovered.privateState.cashuOperation);
    expect(await repository.get(candidate.sessionId)).toBeUndefined();
  });

  it("admits a new session beyond the former retained limit without pruning records or idempotency bindings", async () => {
    const raw = new MemoryStorageDriver();
    const history: TradeSession[] = [];
    for (let i = 0; i < 129; i++) {
      const archived = await revisionZeroTaker((i + 256).toString(16).padStart(64, "0"));
      archived.phase = "frozen";
      archived.privateState.transcript.choreography.phase = "failed";
      history.push(archived);
    }
    await raw.set("granola.trade-sessions.v2", history);
    const repository = new TradeSessionRepository(raw);
    const candidate = await revisionZeroTaker("51".repeat(32));
    await repository.createTakerForRequest(takerStartIntent, candidate);
    await expect(new TradeSessionRepository(raw).createTakerForRequest(takerStartIntent, candidate)).resolves.toEqual(candidate);
    expect((await repository.list()).map(item => item.sessionId)).toEqual([...history.map(item => item.sessionId), candidate.sessionId]);
    const next = structuredClone(history[0]!);
    next.revision++; next.updatedAt++;
    await repository.save(next, 0);
    expect((await repository.get(next.sessionId))!.revision).toBe(1);
  });
  it("rechecks historical contents and bindings when a second writer changes the journal at the same revision", async () => {
    const raw = new MemoryStorageDriver();
    const encrypted = new EncryptedStorageDriver(raw, "granola-trade-sessions");
    const repository = new TradeSessionRepository(raw);
    const archived = await revisionZeroTaker();
    archived.phase = "frozen";
    archived.privateState.transcript.choreography.phase = "failed";
    const binding = { ...takerStartIntent, sessionId: archived.sessionId };
    const write = (sessions: TradeSession[], takerStarts = [binding]) =>
      encrypted.set("granola.trade-sessions.v2", { schema: "granola/trade-session-store/v1", sessions, takerStarts });
    await write([archived]);
    const returned = (await repository.list())[0]!;
    returned.phase = "filled";
    expect((await repository.get(archived.sessionId))!.phase).toBe("frozen");
    await write([archived], [{ ...binding, fillBaseAmount: "30" }]);
    await expect(repository.list()).rejects.toThrow("conflicting or orphaned");
    await write([archived, archived]);
    await expect(repository.list()).rejects.toThrow("duplicate IDs");
    const changed = structuredClone(archived);
    changed.privateState.cashuPrivateKey = changed.privateState.nostrPrivateKey;
    await write([changed]);
    await expect(repository.list()).rejects.toThrow("lack independent identities");
    await expect(repository.list()).rejects.toThrow("lack independent identities");
  });

  it("persists a bounded rolling observation window without allowing retained evidence to change", async () => {
    const raw = new MemoryStorageDriver();
    const repository = new TradeSessionRepository(raw);
    let current = structuredClone(session);
    await repository.save(current, null);
    for (let i = 0; i < RESOURCE_LIMITS.mintObservations * 4; i++) {
      const next = structuredClone(current);
      next.revision++; next.updatedAt++;
      const observation = { observedAt: next.updatedAt, state: i % 2 === 0 ? "UNSPENT" as const : "PENDING" as const,
        proofCount: 2, witnessCommitment: null };
      next.privateState.legs.base.observations = appendMintObservation(current.privateState.legs.base.observations, observation);
      Object.assign(next.evidence.legs.base, { mintState: observation.state, observedAt: observation.observedAt });
      await repository.save(next, current.revision);
      current = (await new TradeSessionRepository(raw).get(next.sessionId))!;
      expect(current.privateState.legs.base.observations.length).toBeLessThanOrEqual(RESOURCE_LIMITS.mintObservations);
      expect(current.evidence.legs.base.observedAt).toBe(next.updatedAt);
    }
    const tampered = structuredClone(current);
    tampered.revision++; tampered.updatedAt++;
    tampered.privateState.legs.base.observations[0]!.proofCount++;
    await expect(repository.save(tampered, current.revision)).rejects.toThrow("mint evidence regressed");
    expect(await repository.get(current.sessionId)).toEqual(current);
  });

  it("keeps oversized legacy observation journals readable and compacts on the next recovery poll", async () => {
    const raw = new MemoryStorageDriver();
    const legacy = structuredClone(session);
    legacy.privateState.legs.base.observations = Array.from({ length: 100 }, () => ({ ...legacy.privateState.legs.base.observations[0]! }));
    await expect(new TradeSessionRepository(new MemoryStorageDriver()).save(legacy, null)).rejects.toThrow(ResourceLimitError);
    await raw.set("granola.trade-sessions.v2", [legacy]);
    const repository = new TradeSessionRepository(raw);
    const restored = (await repository.get(legacy.sessionId))!;
    expect(restored.privateState.legs.base.observations).toHaveLength(100);
    const next = structuredClone(restored);
    next.revision++; next.updatedAt++;
    const observation = { observedAt: next.updatedAt, state: "PENDING" as const, proofCount: 2, witnessCommitment: null };
    next.privateState.legs.base.observations = appendMintObservation(restored.privateState.legs.base.observations, observation);
    Object.assign(next.evidence.legs.base, { mintState: "PENDING", observedAt: next.updatedAt });
    await repository.save(next, restored.revision);
    expect(await new TradeSessionRepository(raw).get(next.sessionId)).toEqual(next);
    expect(next.privateState.legs.base.observations).toHaveLength(RESOURCE_LIMITS.mintObservations);
  });

  it("keeps SPENT witness and proof-count evidence immutable across later observations", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const spent = structuredClone(session);
    const observation = { observedAt: spent.updatedAt, state: "SPENT" as const, proofCount: 2, witnessCommitment: "12".repeat(32) };
    spent.privateState.legs.base.observations = appendMintObservation(spent.privateState.legs.base.observations, observation);
    Object.assign(spent.evidence.legs.base, { mintState: "SPENT", observedAt: spent.updatedAt, spendCommitment: observation.witnessCommitment });
    await repository.save(spent, null);
    for (const change of [{ witnessCommitment: "13".repeat(32) }, { proofCount: 3 }]) {
      const next = structuredClone(spent);
      next.revision++; next.updatedAt++;
      const changed = { ...observation, ...change, observedAt: next.updatedAt };
      next.privateState.legs.base.observations = appendMintObservation(spent.privateState.legs.base.observations, changed);
      Object.assign(next.evidence.legs.base, { observedAt: next.updatedAt, proofCount: changed.proofCount, spendCommitment: changed.witnessCommitment });
      await expect(repository.save(next, spent.revision)).rejects.toThrow(/observations|regressed/);
    }
  });
  it("migrates legacy session recovery material on read and removes its plaintext copy", async () => {
    const raw = new MemoryStorageDriver();
    const candidate = await revisionZeroTaker();
    await raw.set("granola.trade-sessions.v2", [candidate]);
    expect(await new TradeSessionRepository(raw).list()).toEqual([candidate]);
    expect(await raw.get("granola.trade-sessions.v2")).toBeUndefined();
    expect(JSON.stringify(await raw.get("granola-trade-sessions.data.granola.trade-sessions.v2")))
      .not.toContain(candidate.privateState.refundPrivateKey);
    expect(await new TradeSessionRepository(raw).get(candidate.sessionId)).toEqual(candidate);
  });

  it.each(["terms", "side", "key", "plan", "participant", "key reuse", "quote"] as const)(
    "rejects unauthorized %s changes across session revisions", async field => {
      const repository = new TradeSessionRepository(new MemoryStorageDriver());
      const initial = await revisionZeroTaker();
      await repository.save(initial, null);
      const changed = structuredClone(initial);
      changed.revision++;
      changed.updatedAt++;
      if (field === "terms") {
        changed.terms.priceCentsPerBtc = "10000000";
        changed.terms.quoteAmount = "2";
      } else if (field === "side") {
        changed.orderSide = "buy";
        changed.terms.makerSide = "buy";
      } else if (field === "key") changed.privateState.cashuPrivateKey = "09".repeat(32);
      else if (field === "key reuse") changed.privateState.cashuPrivateKey = changed.privateState.refundPrivateKey;
      else if (field === "quote") changed.terms.quoteAmount = "999";
      else if (field === "participant") changed.privateState.transcript.choreography.participants.takerCashuPubkey =
        hex(getPubKeyFromPrivKey(fixedKey(10)));
      else for (const key of ["anchor", "shortLocktime", "longLocktime", "makerClaimCutoff", "takerClaimCutoff", "reservationExpiresAt"] as const) changed.plan[key]++;
      await expect(repository.save(changed, initial.revision)).rejects.toThrow();
      expect((await repository.get(initial.sessionId))?.revision).toBe(initial.revision);
    }
  );

  it("rejects restored lock keys that no longer belong to the local refund identity", async () => {
    const candidate = structuredClone(session);
    candidate.privateState.cashuOperation!.artifact.expected.refundPubkey = hex(getPubKeyFromPrivKey(fixedKey(10)));
    const driver = new MemoryStorageDriver();
    await driver.set("granola.trade-sessions.v2", [candidate]);
    await expect(new TradeSessionRepository(driver).list()).rejects.toThrow(/lock keys/);
  });

  it.each([false, true])("releases frozen maker admission only when no locks remain (locked=%s)", async locked => {
    const driver = new MemoryStorageDriver();
    const repository = new TradeSessionRepository(driver);
    const failed = await revisionZeroTaker();
    failed.role = "maker";
    failed.phase = "frozen";
    failed.privateState.transcript.choreography.phase = "failed";
    if (locked) failed.privateState.legs.base.token = "cashuBoffline-marker";
    await repository.createMakerForOrder(failed);
    expect(publicTradeView(failed).recoveryRequired === true).toBe(locked);
    const fresh = await revisionZeroTaker("13".repeat(32));
    fresh.role = "maker";
    if (locked) await expect(repository.createMakerForOrder(fresh)).rejects.toThrow("already being taken");
    else await expect(new TradeSessionRepository(driver).createMakerForOrder(fresh)).resolves.toMatchObject({ sessionId: fresh.sessionId });
  });

  it("pins the original order expiry and rejects a recovery window beyond it", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const initial = await revisionZeroTaker();
    expect(initial.orderExpiresAt).toBeDefined();
    await repository.save(initial, null);
    const changed = structuredClone(initial);
    changed.revision++;
    changed.orderExpiresAt!++;
    await expect(repository.save(changed, initial.revision)).rejects.toThrow(/orderExpiresAt/);
    const tooShort = structuredClone(initial);
    tooShort.orderExpiresAt = initial.plan.reservationExpiresAt - 1;
    await expect(new TradeSessionRepository(new MemoryStorageDriver()).save(tooShort, null)).rejects.toThrow(/original order expiry/);
  });

  it("persists recovery completion only after matching spent observations for both legs", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const recovering = structuredClone(session);
    recovering.phase = "waiting_base_refund";
    recovering.privateState.transcript.choreography.phase = "refunding";
    recovering.privateState.outbox = null;
    recovering.privateState.cashuOperation = null;
    await repository.save(recovering, null);
    const next = structuredClone(recovering);
    next.revision++;
    next.updatedAt++;
    next.phase = "filled";
    next.privateState.transcript.choreography.phase = "settled";
    await expect(repository.save(next, recovering.revision)).rejects.toThrow(/mint evidence/i);
    for (const leg of ["base", "quote"] as const) {
      const evidence = next.evidence.legs[leg];
      evidence.mintState = "SPENT";
      evidence.proofCount = 1;
      evidence.observedAt = next.updatedAt;
      evidence.spendCommitment = "0e".repeat(32);
      next.privateState.legs[leg].observations.push({
        observedAt: next.updatedAt, state: "SPENT", proofCount: 1,
        witnessCommitment: evidence.spendCommitment
      });
    }
    await repository.save(next, recovering.revision);
    expect((await repository.get(sessionId))?.phase).toBe("filled");
  });

  it("retains an exact interrupted mint journal across recovery and rejects its loss or mutation", async () => {
    const driver = new MemoryStorageDriver();
    const repository = new TradeSessionRepository(driver);
    const prepared = structuredClone(session);
    prepared.privateState.outbox = null;
    prepared.privateState.cashuOperation!.status = "prepared";
    prepared.privateState.cashuOperation!.result = null;
    await repository.save(prepared, null);
    const recovering = structuredClone(prepared);
    recovering.revision++;
    recovering.updatedAt++;
    recovering.phase = "waiting_base_refund";
    recovering.privateState.transcript.choreography.phase = "refunding";
    recovering.privateState.recoveryOperation = {
      operation: structuredClone(prepared.privateState.cashuOperation!), cancelled: false
    };
    recovering.privateState.cashuOperation = null;
    await repository.save(recovering, prepared.revision);
    const restored = (await new TradeSessionRepository(driver).get(sessionId))!;
    expect(restored.privateState.recoveryOperation?.operation).toEqual(prepared.privateState.cashuOperation);
    for (const mutate of [
      (next: TradeSession) => { delete next.privateState.recoveryOperation; },
      (next: TradeSession) => { next.privateState.recoveryOperation!.operation.artifact.spentSecrets = ["changed-input"]; },
      (next: TradeSession) => { next.privateState.recoveryOperation!.cancelled = true; }
    ]) {
      const next = structuredClone(restored);
      next.revision++;
      next.updatedAt++;
      mutate(next);
      await expect(repository.save(next, restored.revision)).rejects.toThrow(/recovery/i);
    }
  });

  it("atomically persists and reloads an encrypted exact taker request binding", async () => {
    const raw = new MemoryStorageDriver();
    const repository = new TradeSessionRepository(raw);
    const candidate = await revisionZeroTaker();

    const created = await repository.createTakerForRequest(
      takerStartIntent,
      candidate
    );
    const reloaded = new TradeSessionRepository(raw);

    expect(created).toEqual(candidate);
    expect(await reloaded.getTakerForRequest(takerStartIntent))
      .toEqual(candidate);
    expect(await reloaded.list()).toEqual([candidate]);
    const decrypted = await new EncryptedStorageDriver(
      raw,
      "granola-trade-sessions"
    ).get("granola.trade-sessions.v2");
    expect(decrypted).toEqual({
      schema: "granola/trade-session-store/v1",
      sessions: [candidate],
      takerStarts: [{
        ...takerStartIntent,
        sessionId: candidate.sessionId
      }]
    });
    const rawText = JSON.stringify(
      await raw.get(
        "granola-trade-sessions.data.granola.trade-sessions.v2"
      )
    );
    expect(rawText).not.toContain(takerStartIntent.requestId);
    expect(rawText).not.toContain(candidate.privateState.nostrPrivateKey);
  });

  it("returns exact retries and rejects conflicting reuse of a durable request ID", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const first = await revisionZeroTaker();
    const retryCandidate = await revisionZeroTaker("13".repeat(32));

    await repository.createTakerForRequest(takerStartIntent, first);
    await expect(repository.createTakerForRequest(
      takerStartIntent,
      retryCandidate
    )).resolves.toEqual(first);
    await expect(repository.getTakerForRequest({
      ...takerStartIntent,
      fillBaseAmount: "19"
    })).rejects.toThrow(/request ID conflicts/i);
    await expect(repository.createTakerForRequest({
      ...takerStartIntent,
      fillBaseAmount: "19"
    }, retryCandidate)).rejects.toThrow(/request ID conflicts/i);
    expect(await repository.list()).toEqual([first]);
  });

  it("converges a true async request race under the shared storage lock", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const left = await revisionZeroTaker("14".repeat(32));
    const right = await revisionZeroTaker("15".repeat(32));

    const [first, second] = await Promise.all([
      repository.createTakerForRequest(takerStartIntent, left),
      repository.createTakerForRequest(takerStartIntent, right)
    ]);

    expect(first.sessionId).toBe(second.sessionId);
    expect(await repository.list()).toHaveLength(1);
    expect(await repository.getTakerForRequest(takerStartIntent))
      .toEqual(first);
  });

  it("idempotently returns one maker session for an exact proposal retry", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());

    const [first, retried] = await Promise.all([
      repository.createMakerForOrder(session),
      repository.createMakerForOrder(structuredClone(session))
    ]);

    expect(retried).toEqual(first);
    expect(await repository.list()).toEqual([session]);
  });

  it("rejects unknown or bearer fields in the exact request-binding store", async () => {
    const driver = new MemoryStorageDriver();
    const candidate = await revisionZeroTaker();
    await driver.set("granola.trade-sessions.v2", {
      schema: "granola/trade-session-store/v1",
      sessions: [candidate],
      takerStarts: [{
        ...takerStartIntent,
        sessionId: candidate.sessionId,
        bearer: "must-not-be-stored"
      }]
    });

    await expect(new TradeSessionRepository(driver).list())
      .rejects.toThrow(/unknown fields/i);
  });

  it("durably round-trips the complete crash-recovery journal", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());

    await repository.save(session, null);
    const restored = await repository.get(session.sessionId);

    expect(restored).toEqual(session);
    expect(restored).not.toBe(session);
  });

  it("rejects a filled snapshot without mint evidence even if a fill was announced", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const awaitingVerification = structuredClone(session);
    awaitingVerification.role = "taker";
    awaitingVerification.phase = "filled";
    awaitingVerification.fillProjectionId = "aa".repeat(32);
    awaitingVerification.evidence.fillProjectionId = null;
    awaitingVerification.pendingOrderPublication = null;
    awaitingVerification.privateState.outbox = null;
    awaitingVerification.privateState.cashuOperation = null;
    awaitingVerification.privateState.transcript.choreography.phase = "settled";

    await expect(repository.save(awaitingVerification, null)).rejects.toThrow(/mint evidence/);
    const driver = new MemoryStorageDriver();
    await driver.set("granola.trade-sessions.v2", [awaitingVerification]);
    await expect(new TradeSessionRepository(driver).get(awaitingVerification.sessionId)).rejects.toThrow(/mint evidence/);
    expect(() => publicTradeView(awaitingVerification)).toThrow(/mint evidence/);
  });

  it("round-trips SPENT evidence only when it is bound to a matching private observation", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const spent = structuredClone(session);
    spent.evidence.legs.base = {
      ...spent.evidence.legs.base,
      mintState: "SPENT",
      observedAt: 1_700_000_011,
      proofCount: 2,
      spendCommitment: "12".repeat(32)
    };
    spent.privateState.legs.base.observations.push({
      observedAt: 1_700_000_011,
      state: "SPENT",
      proofCount: 2,
      witnessCommitment: "12".repeat(32)
    });

    await repository.save(spent, null);

    expect(await repository.get(spent.sessionId)).toEqual(spent);
  });

  it("orders multiple mint observations made in the same wall-clock second", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const observedTwice = structuredClone(session);
    observedTwice.privateState.legs.base.observations.push({
      observedAt: 1_700_000_009,
      state: "UNSPENT",
      proofCount: 2,
      witnessCommitment: null
    });

    await repository.save(observedTwice, null);

    expect(await repository.get(observedTwice.sessionId)).toEqual(observedTwice);
  });

  it("round-trips each monotonic inbox registration checkpoint with the exact signed event", async () => {
    const checkpoints: TradeSession["privateState"]["inbox"][] = [
      {
        status: "unregistered",
        quorum: 2,
        event: null,
        discoveryRelays: [],
        inboxRelays: [],
        receipts: [],
        readbacks: [],
        stagedAt: null,
        acknowledgedAt: null,
        registeredAt: null
      },
      {
        status: "staged",
        quorum: 2,
        event: registration,
        discoveryRelays: publicationRelays,
        inboxRelays,
        receipts: [{
          relay: publicationRelays[0]!,
          ok: true,
          message: "stored below quorum"
        }],
        readbacks: [],
        stagedAt: 1_700_000_000,
        acknowledgedAt: null,
        registeredAt: null
      },
      {
        status: "acknowledged",
        quorum: 2,
        event: registration,
        discoveryRelays: publicationRelays,
        inboxRelays,
        receipts: publicationRelays.map((relay) => ({
          relay,
          ok: true,
          message: "stored"
        })),
        readbacks: [],
        stagedAt: 1_700_000_000,
        acknowledgedAt: 1_700_000_002,
        registeredAt: null
      },
      session.privateState.inbox
    ];

    for (const inbox of checkpoints) {
      const candidate = structuredClone(session);
      candidate.privateState.inbox = structuredClone(inbox);
      await new TradeSessionRepository(new MemoryStorageDriver()).save(candidate, null);
    }
  });

  it("revalidates a mutated event instead of trusting its cached signature", async () => {
    const driver = new EncryptedStorageDriver(
      new MemoryStorageDriver(),
      "trade-session-cache-test"
    );
    await new TradeSessionRepository(driver).save(session, null);

    const corrupt = structuredClone(session);
    const readback = corrupt.privateState.inbox.readbacks[0];
    expect(readback?.event).toBeTruthy();
    readback!.event = { ...readback!.event!, content: "different-signed-event" };
    expect(corrupt.privateState.inbox.readbacks[0]?.event?.content)
      .toBe("different-signed-event");
    await driver.set("granola.trade-sessions.v2", [corrupt]);

    await expect(new TradeSessionRepository(driver).list()).rejects.toThrow();
  });

  it("rejects a checkpointed local participant that disagrees with its key", async () => {
    const driver = new EncryptedStorageDriver(
      new MemoryStorageDriver(),
      "trade-session-participant-test"
    );
    const corrupt = structuredClone(session);
    const participants = {
      ...corrupt.privateState.transcript.choreography.participants,
      makerSessionPubkey: "aa".repeat(32)
    };
    corrupt.privateState.transcript.choreography.participants = participants;
    corrupt.privateState.outbox!.nextChoreography.participants = participants;
    await driver.set("granola.trade-sessions.v2", [corrupt]);

    await expect(new TradeSessionRepository(driver).list())
      .rejects.toThrow(/participant|session key/i);
  });

  it("round-trips an exact pending incoming wrapper and its validation decision", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const candidate = structuredClone(session);
    candidate.privateState.pendingIncoming = {
      wrapper: structuredClone(incomingWrapper),
      seal: structuredClone(incomingSeal),
      rumor: structuredClone(incomingRumor),
      message: structuredClone(incomingMessage),
      transcriptHash: "1a".repeat(32),
      receivedAt: 1_700_000_006,
      validation: {
        status: "validated",
        checkedAt: 1_700_000_007,
        error: null
      }
    };
    candidate.privateState.outbox = null;

    await repository.save(candidate, null);

    expect((await repository.get(candidate.sessionId))?.privateState.pendingIncoming)
      .toEqual(candidate.privateState.pendingIncoming);
  });

  it("accepts a durable staged release publication without regenerating the signed projection", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const candidate = structuredClone(session);
    const releaseProjection = structuredClone(finalizeEvent({
      kind: 30078,
      created_at: 1_700_000_005,
      tags: [["d", `granola:order:v1:${orderId}`]],
      content: "exact-signed-release-projection"
    }, makerSecret));
    candidate.pendingOrderPublication = {
      operation: "release",
      orderId,
      projection: releaseProjection,
      receipts: [{
        relay: publicationRelays[0]!,
        ok: false,
        message: "offline"
      }],
      status: "staged",
      stagedAt: 1_700_000_005,
      acknowledgedAt: null,
      committedAt: null
    };

    await repository.save(candidate, null);

    expect((await repository.get(candidate.sessionId))?.pendingOrderPublication)
      .toEqual(candidate.pendingOrderPublication);
  });

  it("persists an authenticated abort seal only when the counterparty signed it", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    const candidate = structuredClone(session);
    candidate.privateState.transcript.choreography.participants.takerSessionPubkey =
      remotePubkey;
    candidate.evidence.reservation.abortSeal = structuredClone(incomingSeal);

    await repository.save(candidate, null);

    expect((await repository.get(candidate.sessionId))?.evidence.reservation.abortSeal)
      .toEqual(incomingSeal);

    const corrupt = structuredClone(candidate);
    corrupt.evidence.reservation.abortSeal = structuredClone(seal);
    const driver = new MemoryStorageDriver();
    await driver.set("granola.trade-sessions.v2", [corrupt]);
    await expect(new TradeSessionRepository(driver).list())
      .rejects.toThrow(/counterparty author/i);
  });

  it("permits exact-spend outgoing locks with no wallet change but never an empty locked token", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    await repository.save(session, null);
    expect(session.privateState.cashuOperation?.result).toMatchObject({
      walletMutation: "replace",
      proofs: [],
      lockedToken: "cashu-private-token"
    });

    const corrupt = structuredClone(session);
    corrupt.privateState.cashuOperation!.result!.lockedToken = "";
    const driver = new MemoryStorageDriver();
    await driver.set("granola.trade-sessions.v2", [corrupt]);
    await expect(new TradeSessionRepository(driver).list())
      .rejects.toThrow(/locked token/i);
  });

  it("uses compare-and-swap revisions and rejects stale or skipped writes", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    await repository.save(session, null);
    const updated = { ...session, revision: 1, updatedAt: session.updatedAt + 1 };

    await repository.save(updated, 0);
    await expect(repository.save({ ...updated, revision: 2 }, 0))
      .rejects.toThrow("compare-and-swap");
    await expect(repository.save({ ...updated, revision: 3 }, 1))
      .rejects.toThrow("exactly one");
    await expect(repository.save(session, null))
      .rejects.toThrow("already exists");
  });

  it("keeps happy-path effect checkpoints monotonic and requires the timeout state before release", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    await repository.save(session, null);

    const inboxRegression = structuredClone(session);
    inboxRegression.revision = 1;
    inboxRegression.updatedAt += 1;
    inboxRegression.privateState.inbox = {
      ...inboxRegression.privateState.inbox,
      status: "acknowledged",
      readbacks: [],
      registeredAt: null
    };
    await expect(repository.save(inboxRegression, 0)).rejects.toThrow(/inbox.*regress/i);

    const outboxRegression = structuredClone(session);
    outboxRegression.revision = 1;
    outboxRegression.updatedAt += 1;
    outboxRegression.privateState.outbox!.status = "staged";
    await expect(repository.save(outboxRegression, 0)).rejects.toThrow(/outbox.*regress/i);

    const cashuRegression = structuredClone(session);
    cashuRegression.revision = 1;
    cashuRegression.updatedAt += 1;
    cashuRegression.privateState.cashuOperation!.status = "prepared";
    cashuRegression.privateState.cashuOperation!.result = null;
    await expect(repository.save(cashuRegression, 0)).rejects.toThrow(/cashu.*regress/i);

    const publicationRegression = structuredClone(session);
    publicationRegression.revision = 1;
    publicationRegression.updatedAt += 1;
    publicationRegression.pendingOrderPublication!.status = "staged";
    publicationRegression.pendingOrderPublication!.receipts = [];
    publicationRegression.pendingOrderPublication!.acknowledgedAt = null;
    await expect(repository.save(publicationRegression, 0))
      .rejects.toThrow(/publication.*regress/i);

    const earlyRelease = structuredClone(session);
    earlyRelease.revision = 1;
    earlyRelease.updatedAt += 1;
    earlyRelease.phase = "released";
    await expect(repository.save(earlyRelease, 0)).rejects.toThrow(/phase.*checkpoint/i);

    const timeoutCheckpoint = structuredClone(session);
    timeoutCheckpoint.revision = 1;
    timeoutCheckpoint.updatedAt += 1;
    timeoutCheckpoint.phase = "waiting_base_refund";
    await expect(repository.save(timeoutCheckpoint, 0)).resolves.toBeUndefined();
  });

  it("pins staged inbox and outbox retry artifacts across CAS revisions", async () => {
    const inboxRepository = new TradeSessionRepository(new MemoryStorageDriver());
    const stagedInbox = structuredClone(session);
    stagedInbox.privateState.inbox = {
      ...stagedInbox.privateState.inbox,
      status: "staged",
      receipts: [],
      readbacks: [],
      acknowledgedAt: null,
      registeredAt: null
    };
    await inboxRepository.save(stagedInbox, null);

    const retargetedInbox = structuredClone(stagedInbox);
    retargetedInbox.revision = 1;
    retargetedInbox.updatedAt += 1;
    retargetedInbox.privateState.inbox.discoveryRelays = [
      publicationRelays[0]!,
      "wss://different-discovery.example"
    ];
    await expect(inboxRepository.save(retargetedInbox, 0))
      .rejects.toThrow(/inbox.*retry artifact.*changed/i);

    const outboxRepository = new TradeSessionRepository(new MemoryStorageDriver());
    const stagedOutbox = structuredClone(session);
    stagedOutbox.privateState.outbox!.status = "staged";
    await outboxRepository.save(stagedOutbox, null);

    const retargetedOutbox = structuredClone(stagedOutbox);
    retargetedOutbox.revision = 1;
    retargetedOutbox.updatedAt += 1;
    retargetedOutbox.privateState.outbox!.recipientInboxListId = "09".repeat(32);
    await expect(outboxRepository.save(retargetedOutbox, 0))
      .rejects.toThrow(/outbox.*retry artifact.*changed/i);

    const droppedOutbox = structuredClone(stagedOutbox);
    droppedOutbox.revision = 1;
    droppedOutbox.updatedAt += 1;
    droppedOutbox.privateState.outbox = null;
    await expect(outboxRepository.save(droppedOutbox, 0))
      .rejects.toThrow(/outbox.*before acknowledgement/i);
  });

  it("durably abandons a staged outbox only when leaving negotiation for recovery", async () => {
    const driver = new MemoryStorageDriver();
    const repository = new TradeSessionRepository(driver);
    const staged = structuredClone(session);
    staged.privateState.outbox!.status = "staged";
    await repository.save(staged, null);
    const recovering = structuredClone(staged);
    recovering.revision++;
    recovering.updatedAt++;
    recovering.phase = "waiting_base_refund";
    recovering.privateState.transcript.choreography.phase = "refunding";
    recovering.privateState.outbox = null;
    await repository.save(recovering, staged.revision);
    const restored = await new TradeSessionRepository(driver).get(sessionId);
    expect(restored?.privateState.outbox).toBeNull();
    expect(restored?.privateState.legs).toEqual(staged.privateState.legs);
    expect(restored?.privateState.cashuOperation).toEqual(staged.privateState.cashuOperation);
    expect(restored?.privateState.transcript.accepted).toEqual(staged.privateState.transcript.accepted);
  });

  it("allows only the maker order key to sign the reserve acceptance handoff", async () => {
    const reserveAccept = structuredClone(session);
    reserveAccept.privateState.transcript.choreography.participants.takerSessionPubkey =
      reserveAccept.privateState.outbox!.message.recipient_pubkey;
    const message: GranolaTradeMessage = {
      ...reserveAccept.privateState.outbox!.message,
      type: "reserve_accept",
      author_pubkey: maker,
      body: {
        schema: "granola/atomic-swap-body/v1",
        taker_session_pubkey:
          reserveAccept.privateState.outbox!.message.recipient_pubkey,
          maker_session_pubkey: sessionPubkey,
        reserve_projection_id: projection.id,
        reserve_revision: "1"
      }
    };
    const rumorTemplate = {
      ...reserveAccept.privateState.outbox!.rumor,
      pubkey: maker,
      content: JSON.stringify(message)
    };
    const makerRumor = { ...rumorTemplate, id: getEventHash(rumorTemplate) };
    const makerSeal = structuredClone(finalizeEvent({
      kind: 13,
      created_at: message.sent_at,
      tags: [],
      content: "encrypted-order-key-reserve-accept"
    }, makerSecret));
    reserveAccept.privateState.outbox = {
      ...reserveAccept.privateState.outbox!,
      message,
      rumor: makerRumor,
      seal: makerSeal
    };

    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    await expect(repository.save(reserveAccept, null)).resolves.toBeUndefined();

    for (const mutate of [
      (candidate: TradeSession) => {
        candidate.privateState.outbox!.message.type = "base_lock";
      },
      (candidate: TradeSession) => {
        candidate.privateState.outbox!.message.body = {
          ...candidate.privateState.outbox!.message.body,
          maker_session_pubkey: remotePubkey
        };
      },
      (candidate: TradeSession) => {
        candidate.privateState.outbox!.message.body = {
          ...candidate.privateState.outbox!.message.body,
          reserve_projection_id: offeredProjectionId
        };
      }
    ]) {
      const corrupt = structuredClone(reserveAccept);
      mutate(corrupt);
      const driver = new MemoryStorageDriver();
      await driver.set("granola.trade-sessions.v2", [corrupt]);
      await expect(new TradeSessionRepository(driver).list()).rejects.toThrow();
    }
  });

  it("serializes different session IDs under one shared-array storage lock", async () => {
    let tail = Promise.resolve();
    const runExclusive: TradeSessionExclusiveRunner = async <T>(
      action: () => Promise<T>
    ): Promise<T> => {
      const previous = tail;
      let release = (): void => {};
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await action();
      } finally {
        release();
      }
    };
    const repository = new TradeSessionRepository(
      new MemoryStorageDriver(),
      runExclusive
    );
    const other: TradeSession = {
      ...structuredClone(session),
      sessionId: "10".repeat(32),
      reservationId: "99999999-9999-4999-8999-999999999999",
      privateState: {
        ...structuredClone(session.privateState),
        outbox: null,
        cashuOperation: null
      }
    };

    await Promise.all([
      repository.save(session, null),
      repository.save(other, null)
    ]);

    expect((await repository.list()).map((item) => item.sessionId).sort())
      .toEqual([other.sessionId, session.sessionId].sort());
  });

  it("produces a secret-free public view while retaining order lineage and leg evidence", () => {
    const withAbort = structuredClone(session);
    withAbort.evidence.reservation.abortSeal = incomingSeal;
    const view = publicTradeView(withAbort);
    const serialized = JSON.stringify(view);

    expect(view).toMatchObject({
      revision: 0,
      offeredProjectionId,
      reserveProjectionId: session.reserveProjectionId,
      reserveProjectionRevision: "1",
      evidence: {
        reservation: { abortSealId: incomingSeal.id },
        legs: session.evidence.legs
      }
    });
    for (const forbidden of [
      "privateState",
      "proof-secret",
      "cashu-private-token",
      "encrypted-private-wrapper",
      "canonical-private-message",
      "blinding-material",
      "nostrPrivateKey",
      "cashuOperation",
      incomingSeal.content,
      incomingSeal.sig
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("fails closed on corrupt nested journals and unsupported schemas", async () => {
    const corruptions = [
      { ...session, schema: "granola/trade-session/v1" },
      { ...session, revision: -1 },
      {
        ...session,
        privateState: {
          ...session.privateState,
          settlementTranscriptHash: session.privateState.htlcHash
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          inbox: {
            listEventId: "12".repeat(32),
            registeredAt: null,
            relays: ["wss://relay.example"]
          }
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          inbox: {
            ...session.privateState.inbox,
            inboxRelays: [...inboxRelays].reverse()
          }
        }
      },
      {
        ...session,
        evidence: {
          ...session.evidence,
          legs: {
            ...session.evidence.legs,
            base: {
              ...session.evidence.legs.base,
              mintState: "SPENT",
              spendCommitment: null
            }
          }
        }
      },
      {
        ...session,
        evidence: {
          ...session.evidence,
          legs: {
            ...session.evidence.legs,
            base: {
              ...session.evidence.legs.base,
              mintState: "SPENT",
              observedAt: 1_700_000_011,
              proofCount: 2,
              spendCommitment: "12".repeat(32)
            }
          }
        }
      },
      {
        ...session,
        evidence: {
          ...session.evidence,
          legs: {
            ...session.evidence.legs,
            base: {
              ...session.evidence.legs.base,
              mintState: "SPENT",
              observedAt: 1_700_000_011,
              proofCount: 2,
              spendCommitment: "12".repeat(32)
            }
          }
        },
        privateState: {
          ...session.privateState,
          legs: {
            ...session.privateState.legs,
            base: {
              ...session.privateState.legs.base,
              observations: [{
                observedAt: 1_700_000_011,
                state: "SPENT",
                proofCount: 2,
                witnessCommitment: "13".repeat(32)
              }]
            }
          }
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          inbox: {
            listEventId: null,
            registeredAt: null,
            relays: ["wss://relay.example"]
          }
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          transcript: {
            ...session.privateState.transcript,
            nextSequence: "2",
            lastRumorId: "1b".repeat(32),
            lastMessageId: acceptedMessageId,
            lastTranscriptHash: "1c".repeat(32),
            accepted: [
              ...session.privateState.transcript.accepted,
              {
                sequence: "1",
                messageId: acceptedMessageId,
                rumorId: "1b".repeat(32),
                transcriptHash: "1c".repeat(32)
              }
            ]
          }
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          outbox: { ...session.privateState.outbox!, wrapper: { ...wrapper, kind: 14 } }
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          cashuOperation: {
            ...session.privateState.cashuOperation!,
            status: "prepared",
            result: session.privateState.cashuOperation!.result
          }
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          cashuOperation: {
            ...session.privateState.cashuOperation!,
            inputsReserved: false
          }
        }
      },
      {
        ...session,
        evidence: {
          ...session.evidence,
          reservation: {
            ...session.evidence.reservation,
            takerCommitment: null
          }
        }
      },
      {
        ...session,
        evidence: {
          ...session.evidence,
          legs: {
            ...session.evidence.legs,
            base: {
              ...session.evidence.legs.base,
              keysetId: "00deadbeefcafeaa"
            }
          }
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          inbox: {
            ...session.privateState.inbox,
            readbacks: [{
              ...session.privateState.inbox.readbacks[0]!,
              event: {
                ...registration,
                content: "different-signed-event"
              }
            }]
          }
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          inbox: {
            ...session.privateState.inbox,
            receipts: session.privateState.inbox.receipts.slice(0, 1)
          }
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          inbox: {
            ...session.privateState.inbox,
            readbacks: session.privateState.inbox.readbacks.slice(0, 1)
          }
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          inbox: {
            ...session.privateState.inbox,
            event: wrongRegistrationSigner,
            readbacks: session.privateState.inbox.readbacks.map((readback) => ({
              ...readback,
              event: wrongRegistrationSigner
            }))
          }
        }
      },
      {
        ...session,
        pendingOrderPublication: {
          ...session.pendingOrderPublication!,
          operation: "fill"
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          preimage: "06".repeat(32)
        }
      },
      {
        ...session,
        privateState: {
          ...session.privateState,
          cashuOperation: {
            ...session.privateState.cashuOperation!,
            artifact: {
              ...session.privateState.cashuOperation!.artifact,
              expected: {
                ...session.privateState.cashuOperation!.artifact.expected,
                binding: {
                  ...session.privateState.cashuOperation!.artifact.expected.binding,
                  transcriptHash: "1d".repeat(32)
                }
              }
            }
          }
        }
      }
    ];

    for (const corrupt of corruptions) {
      const driver = new MemoryStorageDriver();
      await driver.set("granola.trade-sessions.v2", [corrupt]);
      await expect(new TradeSessionRepository(driver).list()).rejects.toThrow();
    }
  });

  it("keeps retained legacy extension fields and receipt details out of the public trade view", async () => {
    const sentinel = "synthetic-private-extension-sentinel";
    const tainted = structuredClone(session);
    Object.assign(tainted, { privateExtension: sentinel });
    Object.assign(tainted.terms, { bearerToken: sentinel });
    Object.assign(tainted.plan, { privateExtension: sentinel });
    tainted.pendingOrderPublication!.receipts[0]!.message = sentinel;
    const driver = new MemoryStorageDriver();
    await driver.set("granola.trade-sessions.v2", [tainted]);
    const restored = (await new TradeSessionRepository(driver).get(tainted.sessionId))!;
    expect(JSON.stringify(publicTradeView(restored))).not.toContain(sentinel);
    // The projection boundary also defends direct callers with tainted nested
    // values, even where the durable semantic validator would reject them.
    Object.assign(restored.pendingOrderPublication!, { privateExtension: sentinel });
    Object.assign(restored.pendingOrderPublication!.projection, { privateExtension: sentinel });
    Object.assign(restored.evidence.legs.base, { privateExtension: sentinel });
    const view = publicTradeView(restored);
    expect(JSON.stringify(view)).not.toContain(sentinel);
    expect(view.terms.baseAmount).toBe(restored.terms.baseAmount);
    expect(view.pendingOrderPublication?.projection.id).toBe(restored.pendingOrderPublication!.projection.id);
  });

  it("rejects monotonic CAS regressions, skipped phases, and an unevidenced fill", async () => {
    const repository = new TradeSessionRepository(new MemoryStorageDriver());
    await repository.save(session, null);

    const inboxRegression = structuredClone(session);
    inboxRegression.revision = 1;
    inboxRegression.updatedAt += 1;
    inboxRegression.privateState.inbox = {
      status: "unregistered",
      quorum: 2,
      event: null,
      discoveryRelays: [],
      inboxRelays: [],
      receipts: [],
      readbacks: [],
      stagedAt: null,
      acknowledgedAt: null,
      registeredAt: null
    };
    await expect(repository.save(inboxRegression, 0)).rejects.toThrow(/regress/i);

    const skipped = structuredClone(session);
    skipped.revision = 1;
    skipped.updatedAt += 1;
    skipped.phase = "filled";
    await expect(repository.save(skipped, 0)).rejects.toThrow(/phase|filled|evidence/i);

    const spentRepository = new TradeSessionRepository(new MemoryStorageDriver());
    const spent = structuredClone(session);
    spent.evidence.legs.base = {
      ...spent.evidence.legs.base,
      mintState: "SPENT",
      observedAt: 1_700_000_011,
      proofCount: 2,
      spendCommitment: "12".repeat(32)
    };
    spent.privateState.legs.base.observations.push({
      observedAt: 1_700_000_011,
      state: "SPENT",
      proofCount: 2,
      witnessCommitment: "12".repeat(32)
    });
    spent.updatedAt = 1_700_000_011;
    await spentRepository.save(spent, null);
    const unknown = structuredClone(spent);
    unknown.revision = 1;
    unknown.updatedAt += 1;
    unknown.evidence.legs.base = {
      ...unknown.evidence.legs.base,
      mintState: "UNKNOWN",
      observedAt: null,
      proofCount: null,
      spendCommitment: null
    };
    unknown.privateState.legs.base.observations = [];
    await expect(spentRepository.save(unknown, 0)).rejects.toThrow(/regress|spent/i);
  });

  it("binds pending order projections to maker authority and lineage", async () => {
    const attackerProjection = structuredClone(finalizeEvent({
      ...projection,
      tags: projection.tags.map((tag) => [...tag])
    }, remoteSecret));
    const attacker = structuredClone(session);
    attacker.pendingOrderPublication = {
      ...attacker.pendingOrderPublication!,
      projection: attackerProjection
    };

    for (const corrupt of [attacker]) {
      const driver = new MemoryStorageDriver();
      await driver.set("granola.trade-sessions.v2", [corrupt]);
      await expect(new TradeSessionRepository(driver).list())
        .rejects.toThrow(/authority|signer|artifacts disagree/i);
    }
  });

  it("requires a same-relay fresh ACK/readback quorum while retaining legacy discovery target counts", async () => {
    const split = structuredClone(session);
    split.privateState.inbox.discoveryRelays = [
      "wss://discovery-one.example",
      "wss://discovery-two.example",
      "wss://discovery-three.example"
    ];
    split.privateState.inbox.receipts = [
      { relay: split.privateState.inbox.discoveryRelays[0]!, ok: true, message: "stored" },
      { relay: split.privateState.inbox.discoveryRelays[1]!, ok: true, message: "stored" }
    ];
    split.privateState.inbox.readbacks = [
      {
        relay: split.privateState.inbox.discoveryRelays[1]!,
        found: true,
        event: registration,
        observedAt: 1_700_000_003
      },
      {
        relay: split.privateState.inbox.discoveryRelays[2]!,
        found: true,
        event: registration,
        observedAt: 1_700_000_003
      }
    ];
    const stale = structuredClone(split);
    stale.privateState.inbox.readbacks = structuredClone(session.privateState.inbox.readbacks).map(
      (readback) => ({ ...readback, observedAt: stale.createdAt - 1 })
    );
    const credentialed = structuredClone(split);
    credentialed.privateState.inbox.discoveryRelays[2] =
      "wss://user:pass@discovery-three.example";

    for (const corrupt of [split, stale, credentialed]) {
      const driver = new MemoryStorageDriver();
      await driver.set("granola.trade-sessions.v2", [corrupt]);
      await expect(new TradeSessionRepository(driver).list()).rejects.toThrow();
    }
    // The historical two-target quorum remains readable; new discovery
    // advertisements enforce their current three/four-target policy at ingress.
    await new TradeSessionRepository(new MemoryStorageDriver()).save(session, null);
  });

  it.skip("recomputes transcript and pending hashes and rejects unrelated message choreography", async () => {
    const badChain = structuredClone(session);
    badChain.privateState.transcript.accepted[0]!.transcriptHash = "ab".repeat(32);
    badChain.privateState.transcript.lastTranscriptHash = "ab".repeat(32);
    badChain.privateState.settlementTranscriptHash = "ab".repeat(32);
    badChain.privateState.cashuOperation!.artifact.expected.binding.transcriptHash =
      "ab".repeat(32);

    const unrelatedNext = structuredClone(session);
    unrelatedNext.privateState.outbox!.nextChoreography = {
      ...unrelatedNext.privateState.outbox!.nextChoreography,
      phase: "settled"
    };

    for (const corrupt of [badChain, unrelatedNext]) {
      const driver = new MemoryStorageDriver();
      await driver.set("granola.trade-sessions.v2", [corrupt]);
      await expect(new TradeSessionRepository(driver).list())
        .rejects.toThrow(/hash|choreography|transcript/i);
    }
  });

  it.skip("binds settlement to session acknowledgement, keys, locktimes, and session timestamps", async () => {
    const proposalHash = structuredClone(session);
    proposalHash.privateState.settlementTranscriptHash =
      proposalHash.privateState.transcript.accepted[0]!.transcriptHash;
    proposalHash.privateState.cashuOperation!.artifact.expected.binding.transcriptHash =
      proposalHash.privateState.settlementTranscriptHash;

    const wrongLock = structuredClone(session);
    wrongLock.privateState.cashuOperation!.artifact.expected.receiverPubkey =
      `02${"7f".repeat(32)}`;

    const zeroScalar = structuredClone(session);
    zeroScalar.privateState.cashuPrivateKey = "00".repeat(32);

    const predated = structuredClone(session);
    predated.privateState.cashuOperation!.preparedAt = predated.createdAt - 1;

    for (const corrupt of [proposalHash, wrongLock, zeroScalar, predated]) {
      const driver = new MemoryStorageDriver();
      await driver.set("granola.trade-sessions.v2", [corrupt]);
      await expect(new TradeSessionRepository(driver).list()).rejects.toThrow();
    }
  });

  it.skip("binds reservation proposal and abort evidence to the authenticated transcript", async () => {
    const wrongProposal = structuredClone(session);
    wrongProposal.evidence.reservation.proposalSealId = "ef".repeat(32);

    const unrelatedAbort = structuredClone(session);
    unrelatedAbort.privateState.transcript.choreography.participants.takerSessionPubkey =
      remotePubkey;
    unrelatedAbort.evidence.reservation.abortSeal = structuredClone(incomingSeal);

    for (const corrupt of [wrongProposal, unrelatedAbort]) {
      const driver = new MemoryStorageDriver();
      await driver.set("granola.trade-sessions.v2", [corrupt]);
      await expect(new TradeSessionRepository(driver).list())
        .rejects.toThrow(/proposal|abort|transcript|reservation/i);
    }
  });
});
