import { describe, expect, it } from "vitest";
import { finalizeEvent, getEventHash, getPublicKey, nip44 } from "nostr-tools";
import { ResourceLimitError } from "../core/resource-limits.js";
import { assertTradeMessageCapacity, MAX_ENCODED_TRADE_BYTES } from "./message-capacity.js";

import {
  createTradeRumor,
  termsHash,
  unwrapInitialReserveProposal,
  unwrapInitialReserveProposalForMaker,
  unwrapReserveAcceptance,
  unwrapTradeMessage,
  wrapTradeRumor,
  type GranolaTradeMessage,
  type GranolaTradeTerms
} from "./messages.js";

const key = (last: number): Uint8Array => {
  const bytes = new Uint8Array(32);
  bytes[31] = last;
  return bytes;
};

const makerKey = key(1);
const takerKey = key(2);
const wrapperKeyA = key(3);
const wrapperKeyB = key(4);
const maker = getPublicKey(makerKey);
const taker = getPublicKey(takerKey);
const now = 1_800_000_000;

const terms: GranolaTradeTerms = {
  base_unit: "sat",
  base_mint: "https://testnut.cashu.space",
  base_keyset: "0184237e63ce3423df7db2dcedc7329cff722a12b90206db53185fc31a4ca5ed96",
  quote_unit: "usd",
  quote_mint: "https://testnut.cashudevkit.org",
  quote_keyset: "00ba2e3e5779e035",
  base_amount: "1000",
  quote_amount: "20",
  price_cents_per_btc: "2000000"
};

async function proposal(overrides: Partial<GranolaTradeMessage> = {}): Promise<GranolaTradeMessage> {
  return {
    schema: "granola/dm/v1",
    deployment: "cashu-testnet-v1",
    type: "reserve_propose",
    message_id: "11111111-1111-4111-8111-111111111111",
    session_id: "55".repeat(32),
    reservation_id: "22222222-2222-4222-8222-222222222222",
    order_address: `30078:${maker}:granola:order:v1:33333333-3333-4333-8333-333333333333`,
    order_projection_id: "44".repeat(32),
    order_revision: "0",
    maker_order_pubkey: maker,
    author_pubkey: taker,
    recipient_pubkey: maker,
    sequence: "0",
    previous_message_id: null,
    previous_transcript_hash: null,
    sent_at: now - 10,
    expires_at: now + 120,
    terms_hash: await termsHash(terms),
    terms,
    body: { taker_cashu_pubkey: "02" + "66".repeat(32) },
    ...overrides
  };
}

const wrapOptions = (ephemeralSecretKey: Uint8Array, nonceByte: number) => ({
  ephemeralSecretKey,
  sealCreatedAt: now - 20,
  wrapperCreatedAt: now - 30,
  outerExpiration: now + 120 + 3600,
  sealNonce: new Uint8Array(32).fill(nonceByte),
  wrapperNonce: new Uint8Array(32).fill(nonceByte + 1)
});

function expected(message: GranolaTradeMessage, extra: Partial<Parameters<typeof unwrapTradeMessage>[2]> = {}) {
  return {
    now,
    expectedAuthorPubkey: taker,
    expectedOrderAddress: message.order_address,
    expectedOrderProjectionId: message.order_projection_id,
    expectedOrderRevision: "0",
    expectedTermsHash: message.terms_hash,
    ...extra
  };
}

describe("strict Granola NIP-17 messages", () => {
  it("bounds cyclic and deeply nested bodies before outgoing canonical serialization", async () => {
    const body = { loop: null as unknown };
    body.loop = body;
    const message = await proposal({ body: body as GranolaTradeMessage["body"] });
    await expect(createTradeRumor(message, takerKey)).rejects.toThrow(ResourceLimitError);
    expect(() => assertTradeMessageCapacity(message)).toThrow(ResourceLimitError);
  });

  it("bounds decrypted JSON structure from an otherwise valid signed envelope", async () => {
    let body: unknown = 0;
    for (let i = 0; i < 65; i++) body = [body];
    const message = await proposal();
    const normal = await createTradeRumor(message, takerKey);
    const nested = { ...normal, content: JSON.stringify({ ...message, body }) };
    nested.id = getEventHash(nested);
    const { wrapper } = wrapTradeRumor(nested, takerKey, wrapOptions(wrapperKeyA, 10));
    await expect(unwrapTradeMessage(wrapper, makerKey, expected(message))).rejects.toThrow("plaintext is not valid JSON");
  });

  it("rejects oversized financial values and counters while preserving scalar/hash strings", async () => {
    await expect(termsHash({ ...terms, base_amount: "9".repeat(33) })).rejects.toThrow("canonical positive integer");
    for (const field of ["sequence", "order_revision"] as const) {
      await expect(createTradeRumor(await proposal({ [field]: "9".repeat(33) }), takerKey)).rejects.toThrow("is invalid");
    }
    await expect(createTradeRumor(await proposal({ body: { scalar: "9".repeat(78) } }), takerKey)).resolves.toMatchObject({ kind: 14 });
  });
  it("rejects oversized mint URL terms before hashing", async () => {
    await expect(termsHash({ ...terms, base_mint: "https://offline.invalid/" + "x".repeat(2048) }))
      .rejects.toThrow("Resource limit");
  });
  it("rejects an oversized outgoing envelope before encryption or publication", async () => {
    const message = await proposal({ body: { cashu_token: `cashuB${"A".repeat(18_000)}` } });
    expect(() => assertTradeMessageCapacity(message)).toThrow("transport capacity");
    const rumor = await createTradeRumor(message, takerKey);
    expect(() => wrapTradeRumor(rumor, takerKey, wrapOptions(wrapperKeyA, 10))).toThrow("transport capacity");
  });

  it.each([100, 5000, 8000, 12000])("fits the receiver after a conservative %s-byte preview", async bytes => {
    const message = await proposal({ body: { marker: "A".repeat(bytes) } });
    assertTradeMessageCapacity(message);
    const rumor = await createTradeRumor(message, takerKey);
    const { wrapper } = wrapTradeRumor(rumor, takerKey, wrapOptions(wrapperKeyA, 10));
    expect(new TextEncoder().encode(wrapper.content).length).toBeLessThanOrEqual(MAX_ENCODED_TRADE_BYTES);
    await expect(unwrapInitialReserveProposal(wrapper, makerKey, { now,
      expectedOrderAddress: message.order_address, expectedOrderProjectionId: message.order_projection_id,
      expectedOrderRevision: message.order_revision, expectedTermsHash: message.terms_hash
    })).resolves.toHaveProperty("message");
  });

  it("binds the integer BTC price to the truncated quote amount", async () => {
    await expect(termsHash({ ...terms, base_unit: "msat", quote_unit: "eur" })).resolves.toMatch(/^[0-9a-f]{64}$/);
    await expect(termsHash({ ...terms, base_unit: "usd", quote_unit: "eur" })).resolves.toMatch(/^[0-9a-f]{64}$/);
    await expect(termsHash({ ...terms, base_unit: "msat/usd" })).rejects.toThrow();
    await expect(termsHash({
      ...terms,
      base_amount: "200",
      quote_amount: "9",
      price_cents_per_btc: "4950000"
    })).resolves.toMatch(/^[0-9a-f]{64}$/);
    await expect(termsHash({
      ...terms,
      base_amount: "200",
      quote_amount: "10",
      price_cents_per_btc: "4950000"
    })).rejects.toThrow("truncated settlement");
  });

  it("authenticates an initially unknown taker only for a sequence-zero proposal", async () => {
    const message = await proposal();
    const rumor = await createTradeRumor(message, takerKey);
    const wrapped = wrapTradeRumor(rumor, takerKey, wrapOptions(wrapperKeyA, 8));

    const opened = await unwrapInitialReserveProposal(wrapped.wrapper, makerKey, {
      now,
      expectedOrderAddress: message.order_address,
      expectedOrderProjectionId: message.order_projection_id,
      expectedOrderRevision: "0",
      expectedTermsHash: message.terms_hash
    });

    expect(opened.message.author_pubkey).toBe(taker);
    expect(opened.seal.pubkey).toBe(taker);

    await expect(unwrapInitialReserveProposal(wrapped.wrapper, makerKey, {
      now,
      expectedOrderAddress: message.order_address,
      expectedOrderProjectionId: message.order_projection_id,
      expectedOrderRevision: "1",
      expectedTermsHash: message.terms_hash
    })).rejects.toThrow(/revision/i);

    const later = await proposal({
      type: "ack",
      sequence: "1",
      previous_message_id: message.message_id,
      previous_transcript_hash: "88".repeat(32)
    });
    delete later.terms;
    const laterRumor = await createTradeRumor(later, takerKey, rumor.id);
    const laterWrap = wrapTradeRumor(laterRumor, takerKey, wrapOptions(wrapperKeyB, 9));
    await expect(unwrapInitialReserveProposal(laterWrap.wrapper, makerKey, {
      now,
      expectedOrderAddress: message.order_address,
      expectedOrderProjectionId: message.order_projection_id,
      expectedOrderRevision: "0",
      expectedTermsHash: message.terms_hash
    })).rejects.toThrow();
  });

  it("opens a maker order-key inbox proposal before its encrypted order fields are known", async () => {
    const message = await proposal();
    const rumor = await createTradeRumor(message, takerKey);
    const wrapped = wrapTradeRumor(rumor, takerKey, wrapOptions(wrapperKeyA, 18));

    const opened = await unwrapInitialReserveProposalForMaker(
      wrapped.wrapper,
      makerKey,
      { now }
    );

    expect(opened.message.order_address).toBe(message.order_address);
    expect(opened.message.order_projection_id).toBe(message.order_projection_id);
    expect(opened.message.terms_hash).toBe(message.terms_hash);
    expect(opened.message.recipient_pubkey).toBe(maker);
  });

  it("learns a maker-signed reserve head only from its bound acceptance body", async () => {
    const first = await proposal();
    const firstRumor = await createTradeRumor(first, takerKey);
    const firstTranscript = await (await import("./messages.js")).transcriptHash(null, firstRumor.id);
    const reserveHead = "ab".repeat(32);
    const acceptance: GranolaTradeMessage = {
      ...first,
      type: "reserve_accept",
      message_id: "99999999-9999-4999-8999-999999999999",
      author_pubkey: maker,
      recipient_pubkey: taker,
      sequence: "1",
      previous_message_id: first.message_id,
      previous_transcript_hash: firstTranscript,
      order_projection_id: reserveHead,
      order_revision: "1",
      body: {
        reserve_projection_id: reserveHead,
        reserve_revision: "1"
      }
    };
    const rumor = await createTradeRumor(acceptance, makerKey, firstRumor.id);
    const wrapped = wrapTradeRumor(rumor, makerKey, wrapOptions(wrapperKeyA, 11));

    const opened = await unwrapReserveAcceptance(wrapped.wrapper, takerKey, {
      now,
      expectedAuthorPubkey: maker,
      expectedOrderAddress: first.order_address,
      expectedTermsHash: first.terms_hash,
      expectedPreviousRumorId: firstRumor.id,
      expectedPreviousMessageId: first.message_id,
      expectedPreviousTranscriptHash: firstTranscript
    });
    expect(opened.message.order_projection_id).toBe(reserveHead);

    const substituted = {
      ...acceptance,
      body: {
        reserve_projection_id: "cd".repeat(32),
        reserve_revision: "1"
      }
    };
    const substitutedRumor = await createTradeRumor(substituted, makerKey, firstRumor.id);
    const substitutedWrap = wrapTradeRumor(substitutedRumor, makerKey, wrapOptions(wrapperKeyB, 12));
    await expect(unwrapReserveAcceptance(substitutedWrap.wrapper, takerKey, {
      now,
      expectedAuthorPubkey: maker,
      expectedOrderAddress: first.order_address,
      expectedTermsHash: first.terms_hash,
      expectedPreviousRumorId: firstRumor.id,
      expectedPreviousMessageId: first.message_id,
      expectedPreviousTranscriptHash: firstTranscript
    })).rejects.toThrow(/reserve projection/i);
  });

  it("wraps one exact rumor into distinct authenticated delivery copies", async () => {
    const message = await proposal();
    const rumor = await createTradeRumor(message, takerKey);
    const first = wrapTradeRumor(rumor, takerKey, wrapOptions(wrapperKeyA, 10));
    const second = wrapTradeRumor(rumor, takerKey, wrapOptions(wrapperKeyB, 20));

    expect(first.rumor.id).toBe(second.rumor.id);
    expect(first.wrapper.id).not.toBe(second.wrapper.id);

    for (const wrapped of [first, second]) {
      const opened = await unwrapTradeMessage(wrapped.wrapper, makerKey, expected(message, {
        expectedType: "reserve_propose"
      }));
      expect(opened.rumor.id).toBe(rumor.id);
      expect(opened.seal.pubkey).toBe(taker);
      expect(opened.message).toEqual(message);
    }
  });

  it("rejects an invalid outer signature before trusting ciphertext", async () => {
    const rumor = await createTradeRumor(await proposal(), takerKey);
    const { wrapper } = wrapTradeRumor(rumor, takerKey, wrapOptions(wrapperKeyA, 30));
    const tampered = { ...wrapper, sig: "00".repeat(64) };
    await expect(unwrapTradeMessage(tampered, makerKey, expected(await proposal())))
      .rejects.toThrow(/outer event signature/i);
  });

  it("rejects a wrapper addressed to another recipient", async () => {
    const rumor = await createTradeRumor(await proposal(), takerKey);
    const wrapped = wrapTradeRumor(rumor, takerKey, wrapOptions(wrapperKeyA, 40));
    const wrong = finalizeEvent({
      kind: 1059,
      created_at: wrapped.wrapper.created_at,
      tags: [["p", taker], wrapped.wrapper.tags[1]!],
      content: wrapped.wrapper.content
    }, wrapperKeyA);
    await expect(unwrapTradeMessage(wrong, makerKey, expected(await proposal())))
      .rejects.toThrow(/recipient/i);
  });

  it("freshly verifies the encrypted seal signature", async () => {
    const message = await proposal();
    const rumor = await createTradeRumor(message, takerKey);
    const wrapped = wrapTradeRumor(rumor, takerKey, wrapOptions(wrapperKeyA, 42));
    const tamperedSeal = { ...wrapped.seal, sig: "00".repeat(64) };
    const wrapper = finalizeEvent({
      kind: 1059,
      created_at: wrapped.wrapper.created_at,
      tags: wrapped.wrapper.tags,
      content: nip44.v2.encrypt(
        JSON.stringify(tamperedSeal),
        nip44.v2.utils.getConversationKey(wrapperKeyA, maker),
        new Uint8Array(32).fill(44)
      )
    }, wrapperKeyA);

    await expect(unwrapTradeMessage(wrapper, makerKey, expected(message)))
      .rejects.toThrow(/seal signature/i);
  });

  it("rejects a valid seal whose signer differs from the rumor author", async () => {
    const message = await proposal();
    const rumor = await createTradeRumor(message, takerKey);
    const seal = finalizeEvent({
      kind: 13,
      created_at: now - 20,
      tags: [],
      content: nip44.v2.encrypt(
        JSON.stringify(rumor),
        nip44.v2.utils.getConversationKey(makerKey, maker),
        new Uint8Array(32).fill(45)
      )
    }, makerKey);
    const wrapper = finalizeEvent({
      kind: 1059,
      created_at: now - 30,
      tags: [["p", maker], ["expiration", String(message.expires_at + 3600)]],
      content: nip44.v2.encrypt(
        JSON.stringify(seal),
        nip44.v2.utils.getConversationKey(wrapperKeyA, maker),
        new Uint8Array(32).fill(46)
      )
    }, wrapperKeyA);

    await expect(unwrapTradeMessage(wrapper, makerKey, expected(message)))
      .rejects.toThrow(/seal and rumor authors/i);
  });

  it("rejects an oversized encoded outer payload before decryption", async () => {
    const wrapper = finalizeEvent({
      kind: 1059,
      created_at: now,
      tags: [["p", maker], ["expiration", String(now + 3600)]],
      content: "A".repeat(32 * 1024 + 1)
    }, wrapperKeyA);
    await expect(unwrapTradeMessage(wrapper, makerKey, expected(await proposal())))
      .rejects.toThrow(/32 KiB/i);
  });

  it("rejects clock and outer-expiration policy violations", async () => {
    const rumor = await createTradeRumor(await proposal(), takerKey);
    const expired = wrapTradeRumor(rumor, takerKey, {
      ...wrapOptions(wrapperKeyA, 50),
      outerExpiration: now
    }).wrapper;
    await expect(unwrapTradeMessage(expired, makerKey, expected(await proposal())))
      .rejects.toThrow(/outer expiration/i);
  });

  it("rejects future encrypted timestamps and non-hour expiration jitter", async () => {
    const future = await proposal({ sent_at: now + 301, expires_at: now + 600 });
    const futureRumor = await createTradeRumor(future, takerKey);
    const futureWrapper = wrapTradeRumor(futureRumor, takerKey, {
      ...wrapOptions(wrapperKeyA, 52),
      sealCreatedAt: future.sent_at,
      wrapperCreatedAt: future.sent_at,
      outerExpiration: future.expires_at + 3600
    }).wrapper;
    await expect(unwrapTradeMessage(futureWrapper, makerKey, expected(future)))
      .rejects.toThrow(/future/i);

    const message = await proposal();
    const rumor = await createTradeRumor(message, takerKey);
    const jittered = wrapTradeRumor(rumor, takerKey, {
      ...wrapOptions(wrapperKeyB, 54),
      outerExpiration: message.expires_at + 3601
    }).wrapper;
    await expect(unwrapTradeMessage(jittered, makerKey, expected(message)))
      .rejects.toThrow(/expiration jitter/i);
  });

  it("rejects non-canonical Granola plaintext", async () => {
    const message = await proposal();
    const rumor = await createTradeRumor(message, takerKey);
    const noncanonical = {
      ...rumor,
      content: JSON.stringify(message, null, 2)
    };
    noncanonical.id = (await import("nostr-tools")).getEventHash(noncanonical);

    const seal = finalizeEvent({
      kind: 13,
      created_at: now - 20,
      tags: [],
      content: nip44.v2.encrypt(
        JSON.stringify(noncanonical),
        nip44.v2.utils.getConversationKey(takerKey, maker),
        new Uint8Array(32).fill(60)
      )
    }, takerKey);
    const wrapper = finalizeEvent({
      kind: 1059,
      created_at: now - 30,
      tags: [["p", maker], ["expiration", String(message.expires_at + 3600)]],
      content: nip44.v2.encrypt(
        JSON.stringify(seal),
        nip44.v2.utils.getConversationKey(wrapperKeyA, maker),
        new Uint8Array(32).fill(61)
      )
    }, wrapperKeyA);

    await expect(unwrapTradeMessage(wrapper, makerKey, expected(message)))
      .rejects.toThrow(/canonical/i);
  });

  it("rejects a changed terms hash", async () => {
    const message = await proposal({ terms_hash: "99".repeat(32) });
    await expect(createTradeRumor(message, takerKey)).rejects.toThrow(/terms hash/i);
  });

  it("requires an exact predecessor for later transcript messages", async () => {
    const message = await proposal({
      type: "ack",
      message_id: "77777777-7777-4777-8777-777777777777",
      sequence: "1",
      previous_message_id: "11111111-1111-4111-8111-111111111111",
      previous_transcript_hash: "88".repeat(32)
    });
    delete message.terms;
    const rumor = await createTradeRumor(message, takerKey, "77".repeat(32));
    const { wrapper } = wrapTradeRumor(rumor, takerKey, wrapOptions(wrapperKeyA, 70));
    await expect(unwrapTradeMessage(wrapper, makerKey, expected(message, {
      expectedPreviousRumorId: "66".repeat(32),
      expectedPreviousMessageId: message.previous_message_id!,
      expectedPreviousTranscriptHash: message.previous_transcript_hash!,
      expectedSequence: "1"
    }))).rejects.toThrow(/predecessor rumor/i);
  });
});
