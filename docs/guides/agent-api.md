# Browser agent API

The static app exposes the same wallet used by the human interface as
`window.granola`. It is intentionally small. Read methods return summaries;
bearer secrets are returned only by the explicit private backup/export methods.

## One shared page and optional local workspaces

The deployed site is one shared page. Maker and taker are ephemeral roles tied
to individual orders and sessions; the same browser wallet can publish orders
and take other orders concurrently.

For isolated local fixtures only, choose a storage workspace with the URL query
parameter:

```text
https://brenorb.com/granola/?wallet=maker
https://brenorb.com/granola/?wallet=taker
```

Workspace names are 1–32 lowercase letters, numbers, or hyphens. Each
workspace gets a separate IndexedDB database. A workspace is not a protocol
role, and mutations sharing it are serialized with the Web Locks API.

Direct `GranolaApi` instances serialize funding, claims, imports and clearing
inside the SDK. Trade effects share the wallet repository's operation lock.
Repository saves also check revisions under a storage lock, so stale snapshots
must be reloaded and recomputed. Custom persistent `StorageDriver` adapters must
provide the same `coordinationKey` for connections to the same backing store;
the built-in IndexedDB driver supplies it automatically. Browser writes require
Web Locks, including when using the SDK directly.
Default trade timing uses the non-regressing host clock. A correctly set host
clock and sufficiently aligned mint clocks are operational assumptions; the
optional NUT-06 `time` field is not required. Strict deployments may set
`TradeApiOptions.mintClockPolicy = "required"` and pass `"required"` as the third
CashuTradeClient constructor argument, or set `mintClockPolicy` once on the
browser runtime. Strict mode retains the five-second sample limits and
30-second drift bound. Both modes enforce claim cutoffs, order expiry, refund
grace and exact-output recovery.
Custom atomic storage adapters must also provide committed `entries()` snapshots
and exclusive `setManyIf`, `deleteManyIf` and `resetDatabase` maintenance
operations. Their checks and mutations must exclude all competing store access;
reset must invalidate existing connections. The built-in drivers implement this
lifecycle boundary.

Public SDK calls and the browser facade rebuild exceptions as
`PublicOperationError` (`name: "GranolaError"`). Only exact approved static
messages pass through; other text becomes a generic retry/recovery message.
Original causes, stacks, request bodies and extra error fields are excluded.
`code: "recovery_pending"` preserves a retryable recovery wait; other failures
use `code: "operation_failed"`. Relay receipts expose acknowledgement status
and fixed messages, with remote detail omitted. Browser status and activity
errors apply the same containment policy. A typed exhaustive method map makes
new SDK methods require explicit boundary review; new public validation text
must be deliberately approved in the static message catalog.

`TradeApi` requires a reservation reader and `runFundingExclusive`, supplied by
the browser runtime from the same wallet operation lock. Admission excludes
reserved proofs and checks exact NUT-07 states before estimating fees. A stale
pocket containing spent or pending proofs is refused. Admission is a snapshot;
outgoing lock execution rechecks its selected inputs before submission.

## Methods

These are individual API examples, not a script to execute from top to bottom.
Cancellation requires an order owned by this wallet; taking requires a current
counterparty order and sufficient funds. Inspect the book before either action.
Protocol v1 trades support SAT/USD: base amounts are satoshis, quote amounts are
USD cents, and prices are cents per BTC. Other wallet units may be imported or
exported, but cannot be selected as a trade market.

```ts
const state = await window.granola.getState();
const mint = await window.granola.inspectMint("https://testnut.cashu.space");
const token = window.granola.inspectToken("cashuB...");

const quote = await window.granola.requestMint({
  mintUrl: "https://testnut.cashu.space",
  unit: "sat",
  amount: "100"
});
const next = await window.granola.claimMint(quote.ref);

await window.granola.receiveToken("cashuB...");
await window.granola.recoverTokenImports();

const makerKeys = await window.granola.getMakerPublicKeys();
const { book, rejected } = await window.granola.getOrderBook();
const publication = await window.granola.publishOrder({
  side: "sell",
  amount: "2000", // base SAT
  priceCentsPerBtc: "5050000",
  execution: "all_or_none"
});
const pending = await window.granola.getPendingOrderPublications();
if (pending[0]) {
  await window.granola.retryOrderPublication(pending[0].orderId);
}
await window.granola.cancelOrder({
  address: book.topAsk.address,
  expectedProjectionId: book.topAsk.eventId,
  expectedRevision: book.topAsk.state.revision
});

await window.granola.enableMaker();
const trades = await window.granola.listTrades();
const started = await window.granola.takeOrder({
  requestId: crypto.randomUUID(),
  address: book.topAsk.address,
  expectedProjectionId: book.topAsk.eventId,
  expectedRevision: book.topAsk.state.revision,
  fillBaseAmount: book.topAsk.state.remaining_amount
});
const nextCheckpoint = await window.granola.advanceTrade(started.sessionId);
const settled = await window.granola.runUntilSettled(started.sessionId);
const currentTrade = await window.granola.getTrade(started.sessionId);

const recoveryBackup = await window.granola.createRecoveryBackup();
const recoveryStatus = await window.granola.getRecoveryStatus();
```

Amounts are canonical integer strings in the Cashu unit’s minor denomination:
`sat` is satoshis, `usd` and `eur` are cents, and `btc` has eight decimals.
Never convert these strings through JavaScript `number` when exactness matters.

`getState()` reports totals by unit and pockets by mint/unit, including proof
counts, denominations, and keyset IDs. It never returns proof secrets, curve
points, encoded tokens, or mint quote IDs. A returned quote has a local `ref`;
use that reference with `claimMint`.

`receiveToken` persists an encrypted checkpoint containing its exact inputs and
blinded outputs before submitting the mint swap. The wallet proofs and import
completion receipt commit atomically. Retrying the same token reuses this
checkpoint; retrying a completed import cannot credit it twice or resurrect
proofs subsequently spent. Reload automatically attempts pending imports, and
`recoverTokenImports()` retries them without needing the original token again.
Partial, duplicate or mismatched mint restores stay pending. These operations
require the saved profile key/data and the mint's exact-output restore support.
`createRecoveryBackup()` is the explicit private-material export: it includes
wallet proofs, exact funding/import preparations, proof reservations, order and
per-session keys, trade transcripts/outboxes and pending public publications.
Keep the complete file private. Its fingerprint detects accidental edits; it
does not authenticate who supplied a file. `createBackup()` remains a wallet-token
export and explicitly excludes pending swaps and recovery keys.

Restore a saved full archive with `restoreRecoveryBackup(archive,
"RESTORE GRANOLA RECOVERY BACKUP")` in a new empty `?wallet=...` profile. It
validates every known store and commits encrypted records atomically. It never
merges over an existing profile. Stop the original profile before restoring;
the archive preserves a snapshot, and recovery still depends on mint access,
the saved data and the financial deadlines. A failed write can be retried.

`clearWallet("DELETE TEST WALLET")` blocks pending imports, funding, trades,
reservations, order keys and pending announcements. `resetProfile("RESET GRANOLA PROFILE")` also blocks
unresolved state. Its deliberate override requires a current full archive and
`resetProfile("RESET GRANOLA PROFILE " + archive.fingerprint.slice(0, 12),
archive)`. The archive must still match the complete profile at deletion time;
any intervening change requires a new backup. Browser buttons require typed
confirmation and show obligation counts. A storage lifecycle lock prevents
another tab from writing between the check and deletion, and reset invalidates
existing connections.

Custom `CashuPort.receiveToken` implementations must accept the checkpoint
argument, persist preparation through `savePrepared` before spending, and reuse
`checkpoint.prepared` on retry. The API rejects results without a matching
durable checkpoint. The built-in SDK holds wallet ownership internally; custom
trade adapters must share that operation lock through durable admission.

`createBackup()` and `createRecoveryBackup()` are deliberate private-material
exports. Do not log, paste, publish, or commit their return values.

`enableMaker()` publishes each active order's authenticated order-key inbox
registration and keeps the NIP-17 subscriptions open for the life of the page.
The human page calls it automatically on startup and after publishing an order;
call it manually only to retry synchronization. `takeOrder()` accepts only a
verified current buy or sell projection for the configured SAT/USD issuer pair. Its
lowercase UUIDv4 `requestId` is an idempotency key: reuse that exact ID,
address, projection ID, revision, and fill amount if the caller did not receive
the first result.

`advanceTrade(sessionId)` performs at most one planned action. Call it again
only after inspecting its returned phase. Live inbox messages wake one such
step automatically, while explicit calls remain useful for local staging,
relay publication, Cashu execution, and mint observation. `listTrades()` and
`getTrade()` return only public views: phases, exact amounts, issuer URLs,
commitments, public projection IDs and revisions, and redacted mint evidence. They never
return proofs, encoded tokens, private keys, preimages, witnesses, private
message bodies, or mint quote IDs.

Agents should normally run `runUntilSettled(sessionId)` on the same shared page
for each local session. It repeatedly invokes the same one-action coordinator,
waits when the peer has not delivered the next private message, and returns at
`filled`. It throws on a terminal error or its bounded action/peer-wait limit;
the persisted session remains available for recovery. It does not skip durable checkpoints.
Its result contains only session ID, final phase, and redacted
revision/phase/role checkpoints.

Browser automation running in an isolated script world can set
`document.documentElement.dataset.granolaRunSession`, dispatch
`granola:run-until-settled`, and poll `data-granola-run-status`. A filled run
places the same redacted JSON result in `data-granola-run-result`; failures put
only a sanitized message in `data-granola-run-error`.

If the browser sandbox cannot mutate page DOM, navigate the profile page with
`runUntilSettled=<session-id>` in the query string. The page starts the same
executor on load and exposes the same redacted status/result attributes.

With `debug=performance`, the normal interface remains unchanged and a bounded,
secret-free timeline is available at `#granola-performance`:

```js
JSON.parse(document.querySelector("#granola-performance").textContent)
```

It contains coordinator actions, inbox waits, take/filled marks, and sanitized
external HTTP timings. Network entries retain only the origin, operation class,
and timing fields; URL paths, query strings, mint quote IDs, and bearer material
are never copied.

`getMakerPublicKeys()` returns the public keys for active orders. Each order has
one ephemeral secret signing key in the private IndexedDB store; it is erased
after an acknowledged terminal projection and is never exposed by this API.
`publishOrder()` signs one parameterized replaceable kind `30078`
projection containing the complete current state. One acknowledgement from any
configured public relay is sufficient. Its return value contains the
projection ID, revision, and per-relay receipts, never key material.
`getOrderBook()` verifies signatures and schema, selects the newest event at
each address, and returns canonical integer `price_cents_per_btc` values.

Before making a relay request, the browser persists the already-signed
projection in a private-profile outbox. If publication receives no
acknowledgement,
`publishOrder()` rejects with a `PendingPublicationError` whose `publication`
contains the public order ID, projection ID, revision, and receipts. Call
`getPendingOrderPublications()` to inspect the outbox and
`retryOrderPublication(orderId)` to retry that exact signed event. A retry never
re-signs or creates another event ID. The publication is marked committed only
after an acknowledged update is locally committed. Initial creation commits
automatically on acknowledgement; other stages can be advanced by retry.
The human UI exposes the same
recovery action.

The prototype market is issuer-specific: SAT from
`https://testnut.cashu.space` against USD cents from
`https://testnut.cashudevkit.org`. `amount` is always base SAT. For a buy,
the offered asset is USD; for a sell, it is SAT. The human form accepts USD/BTC
and converts it to integer `priceCentsPerBtc` for the agent API. Settlement uses
`quote_cents = (base_sats * price_cents_per_btc) / 100_000_000`, truncating the
remainder and rejecting a zero-cent result.

That is the browser demo's configured market. The core SDK accepts other
canonical Cashu unit pairs. For those markets, `createOrderState` and
`OrderApi.publishOrder` accept `priceQuoteAtomsPer100MBaseAtoms`: an integer count
of quote mint atoms per 100,000,000 base mint atoms. Settlement always computes
`floor(baseAtoms * price / 100000000)` without guessing the assets' precision.
For example, 200 EUR-cent atoms at a price of `125000000` settle for 250 USD-cent
atoms. A price of `5000` per 100,000,000 MSAT atoms settles that amount for 5,000
USD-cent atoms; it is not a BTC-priced input applied to millisatoshis.

Use exactly one price input. The older `priceCentsPerBtc` convenience input is
retained for a `sat` base. The signed v1 field remains named
`price_cents_per_btc`; it carries the same fixed-scale integer price for every
market, so existing SAT/USD events and transcript hashes remain unchanged.

## Fake mint behavior

The default Testnut mints automatically mark fake BOLT11 quotes paid. Call
`claimMint(ref)` until the public quote's `walletCredit` is `credited`.
One-second polling with a bounded timeout is sufficient for tests. After an
interruption, retry the same local reference. A `recoverable` quote has a
saved issuance attempt, and `unknown` means the mint reported `ISSUED`
without a local credit record or saved recovery data.

The public app has a fixed network allowlist matching its Content Security
Policy: `https://testnut.cashu.space` and
`https://testnut.cashudevkit.org`. `inspectMint`, `requestMint`, and
`receiveToken` reject every other issuer before making a network request.
Nostr connections are limited to `wss://nos.lol`,
`wss://relay.primal.net`, `wss://offchain.pub`, the local mesh relay
`ws://localhost:4870`, and the authenticated private inbox
`wss://budabit.nostr1.com`; matching HTTPS origins are allowed only for
NIP-11 capability documents. Public order events and kind `10050` inbox
registrations still require acknowledgement/readback evidence because relay
capability metadata can be incomplete.
