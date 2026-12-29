# Invariant remediation ledger

Baseline: `efa0c86`. The original 28-row audit is in
`output/invariant-audit/report.md`. This ledger tracks implementation and regression
evidence; a passing suite alone does not close an item.

**Integration validated on December 28, 2026.** [Tested source](https://github.com/brenorb/granola/commit/37b29217718b59be8e15c84eda291a08671a13c1)
and [sanitized evidence](evidence/2026-12-28-integration.json). The earlier
December 7 findings and unsuccessful runs below remain historical evidence.

- Chrome 159 passed all eight upgrade and interruption scenarios from
  `efa0c86`. Reconnect retained the book and applied the cancellation.
- The former inbox returned HTTP 410. A candidate with a proof-of-work
  requirement passed a single probe but failed two-wallet tests in negotiation.
  The replacement `wss://budabit.nostr1.com` passed concurrent authenticated
  readback and recipient-exclusion checks. Its operator can observe encrypted
  traffic timing. Existing orders tied to the retired route may be unreachable.
- On the final production build, 2/2 cross-mint Testnut swaps reached Filled
  in both wallets. Sell took 14.88 s and buy took 14.27 s. Both had three
  authenticated private acknowledgements, distinct keysets, spent notifications
  from both mints under the page CSP, correct wallet deltas after reload
  and no filled order left in the book. These are individual observations.
- `npm run check` passed 860 tests with three existing skips, plus API
  replay, type checking and build. The [retry model](../verification/order-retry.md)
  passed five invariants. Both publication counterexamples were reproduced
  before correction and blocked after correction.

| ID | Status | Implementation and evidence |
| --- | --- | --- |
| I01 | Fixed | Recovery bypasses stale messages, retains interrupted operations and restores exact outputs. Planner, effects, storage and controller regressions. |
| I02 | Fixed | Refund waits yield without consuming the progress budget; mint failures retry. Controller and planner regressions. |
| I03 | Fixed | Encrypted import preparation precedes mint submission and reserves its inputs across reload. Wallet-owned inputs are replaced in the atomic wallet/receipt commit; legacy credited self-imports can be repaired using their original token and receipt. Five interruption points, mixed inputs, legacy repair, allocation races and restore-integrity regressions. |
| I04 | Fixed | New acceptances use the bounded 10/20/30-minute profile, original signed order expiry, and saved negotiation horizon. Wire and model regressions reject excessive or late deadlines. |
| I05 | Policy corrected | Default admission/submission use monotonic host time without requiring optional NUT-06 time. Accurate host time and aligned mint clocks remain explicit assumptions. Strict mint sampling is opt-in at admission and execution; strict mode retains origin-bound evidence, five-second sample limits, drift validation and conservative claim/refund bounds. Both modes retain cutoff, expiry, refund and exact-output recovery guards. |
| I06 | Fixed | Fresh clock checks after awaited restore and immediately before SDK swap submission; chosen claim cutoff is committed. Late lock/claim regressions prove zero submissions while accepted outputs still restore. |
| I07 | Fixed | Recovery runtime and resumption do not await relay probes or subscriptions. Stalled/failed probe and subscription regressions. |
| I08 | Fixed | Rejected startup promises clear; relay probes retry independently. Runtime retry regression. |
| I09 | Fixed | Mandatory NUT-12 preflight on both mints and mandatory per-proof DLEQ verification. Regressions reject arbitrary signatures with UNSPENT, missing capabilities and invalid/missing DLEQ; positive fixtures carry genuine offline signatures. |
| I10 | Fixed | Explicit admission/redemption validation separates active output issuance from old input redemption. Rotation regression covers claim/refund preparation, spend observation, and rejection of new inactive-keyset admission. |
| I11 | Fixed | Shared maker ownership predicate releases only no-funds frozen attempts; admission and busy responses agree. Reload regressions accept a fresh taker after no-funds failure and reject one while a lock remains. |
| I12 | Fixed | Browser mutations fail before entering protected work when native Web Locks are absent; the local queue is limited to non-browser hosts. Regression proves wallet, outbox and session writes never enter the unsafe fallback. |
| I13 | Fixed | Separate unkeyed adapters share a conservative lock per resource. Two concurrent saves previously both succeeded and lost a credit. The repository test requires one revision conflict and a preserved credit. Use one coordination key consistently across connections for independent stores. |
| I14 | Fixed | Independent mints may issue distinct proofs with matching secrets. Wallet, recovery, reservations and import tests cover issuer isolation across reload and retry. An identical signed bearer cannot move to another pocket. Missing optional DLEQ is tolerated on replay. Conflicting evidence fails closed. |
| I15 | Fixed | Financial terms, side, authority and local keys are immutable; only authenticated acceptance may update the bounded plan. Load checks arithmetic, independent identities and local participant/HTLC key bindings. Seven mutation cases plus restored-key mismatch regressions; happy-path integration covers valid negotiation. |
| I16 | Fixed | Filled snapshots require both matching mint spends, settled choreography and reconciled journals. Save/load and public-view regressions reject an announced but unevidenced fill; evidenced recovery completion still persists. |
| I17 | Fixed | Wallet proofs, mint issuance quotes/preparation, reservation secrets and maker order keys now use AES-GCM like trade/import journals. Reads migrate under store locks, verify durable decrypt/readback in JSON's representation (including optional undefined fields), then delete legacy plaintext; interrupted cleanup resumes. Wallet/receipt atomic commits still use one raw transaction. Store-specific and interrupted-migration regressions. |
| I18 | Fixed | Exhaustive typed method maps protect all wallet/order/trade SDK and browser facade exits. Errors are rebuilt from exact approved static text, with unknown strings, causes, extra fields and original stacks dropped. Controller callbacks and DOM/activity errors use the same policy; publication receipts omit remote detail. Public trade views select nested fields explicitly, including legacy extension-bearing state. Sentinel regressions cover SDK errors, nested data, receipts and maker callbacks; recovery-pending codes still retry. |
| I19 | Fixed | Count/byte/work gates precede relay buffering, custom-port cloning, JSONInt/CBOR decoding and signature work. HTTP admission/deadlines and shared WebSocket frame/window/socket budgets prevent queued financial submissions and stalled-slot leaks. New trade/import/quote/order admission and preparation have count/byte budgets, with exact retries and existing recovery retained. Transcript and observation growth, live heads/IDs/queues and metadata/probe caches are bounded. Overflow fails explicitly or requests authenticated backfill; financial journals and current cancellation heads are never silently evicted. The sections below record ceilings and legacy exceptions. The pinned-SDK socket test receives a NUT-17 notification; HTTPS/WSS CSP origins stay paired, with no new transport/origin. |
| I20 | Fixed | Order construction/signed ingress reject Unix timestamps outside JavaScript's date range; book filtering and per-row rendering isolate corrupt cached rows. Domain and mixed-row UI regressions. |
| I21 | Fixed | Trade API and both session factories admit a current partially-filled projection with positive unreserved remainder. Strict revision, amount, partial execution, minimum and dust guards remain; paired maker/taker regressions exercise a subsequent fill. |
| I22 | Fixed | Canonical negotiated Cashu unit pairs are supported across orders, market IDs, API, wire, storage and session factories. Pricing is an explicit integer quote-atom ratio with a fixed 100,000,000-base-atom scale; the BTC-named convenience input requires a sat base. Generic SDK input avoids inferring currency precision. MSAT/EUR three-message buy/sell settlement and MSAT/USD and fiat pricing regressions cover the correction. |
| I23 | Fixed | Take requires a final confirmation of exact integer settlement amounts, price, issuers/active-keyset policy, fees and bounded 10/20/30-minute deadlines with at most 5-minute negotiation shift. The returned intent uses the displayed immutable projection/revision; API stale-head and accepted-plan guards enforce it. Confirmation/cancellation and changing-record regressions. |
| I24 | Fixed | Initial publication, retry and cancellation use shared feedback requiring non-staged status plus a positive relay ACK before saying published. Zero-ACK/staged regressions show a local-save/pending message. |
| I25 | Fixed | Full portable archives include proofs, exact issuance/import preparations, reservations, order/session keys, private journals and pending publications. Semantic validation precedes atomic restore into an empty encrypted profile. A lifecycle gate makes deletion checks exclusive; wallet clearing blocks obligations, and unresolved profile reset requires a current archive plus typed state-specific confirmation. Regressions restore lost mint outputs and a mid-swap locked HTLC after deleting the original profile, reject stale/edited archives and test cancellation/override UI paths. |
| I26 | Fixed | Admission holds the wallet operation lock through funding inspection and durable session creation, excluding all allocated secrets. Spendability requires fresh, exact NUT-07 UNSPENT evidence; new outgoing submissions recheck their selected inputs after restore. Regressions cover lock ownership through persistence, both admission roles, spent/pending/missing/mismatched states and an intervening external spend. |
| I27 | Fixed | Exact prepared output secrets plus fixed-width signature/DLEQ placeholders bound the future Cashu token before mint submission. Effects budget the complete lock/accept message before reservation; NIP-44 double-padding/base64 calculation and wrapping enforce the receiver's 32 KiB cap. Oversized maker/taker output regressions prove zero reservation/submission; permitted previews round-trip through the receiver. |
| I28 | Fixed | Whole mint HTTP and NIP-11 deadlines include body reads; relay acquisition, AUTH and publications are bounded. Tests cover ignored abort, stalled bodies, caller cancellation and late socket cleanup. Ambiguous acceptance retains exact journals. |

Mint/relay URLs are bounded to 2 KiB both before parsing and after canonical URL
expansion. Orders accept at most eight requested-mint entries before normalization
or market-ID hashing, including direct indexing calls. URL expansion/padding and
excessive-fanout regressions cover those boundaries.

Direct order-projection ingress and private-message parsing enforce event/JSON
budgets before signature hashing or recursive canonical serialization, including
custom transport paths. Outgoing state and capacity previews reject cycles and
excessive nesting before serialization. Regressions cover pre-verification
rejection and a valid signed envelope carrying excessively nested plaintext.

The live transport buffer caps recipients (64), events (512), and bytes (2 MiB)
in aggregate as well as 64 events per recipient. Overflow forces authenticated
relay backfill instead of silently shifting away the oldest message. Buffer reads
release capacity; no durable message cursor or financial journal advances from
these hints. Signature verification uses a fresh snapshot before ID deduplication.
Count/byte/recipient overflow and forged-cache-flag regressions exercise the path.

Mint polling retains the latest eight observations per leg, including repeated or
oscillating UNSPENT/PENDING responses. A rolling update must preserve the exact
previous tail; SPENT state, witness commitment and proof count cannot change.
Legacy larger histories remain readable and compact on the next observation;
unchanged legacy histories do not block other recovery updates. Regressions cover
100 effect polls, encrypted save/reload through multiple window rotations, legacy
compaction, and rejection of retained-history/SPENT-evidence rewrites.

New trade admission is capped at eight unresolved sessions and an 8 MiB charged
active-work budget. Each unresolved session is charged at least
512 KiB to leave growth headroom. Completed sessions and retained request bindings
do not consume admission capacity and have no lifetime record-count ceiling. New
sessions fit within 512 KiB and new transcript growth stops at 64 accepted tuples.
Exact request/proposal retries bypass admission checks. Existing financial
checkpoints and legacy larger histories remain writable for recovery; no journal
or idempotency binding is silently evicted. These are admission ceilings, not a
promise that old recovery material will be discarded to make an oversized profile
fit. The full-profile backup/reset workflow remains the way to retire a retained
profile when explicitly requested. Regressions cover all three creation paths,
headroom accounting, active limits, admission beyond 128 completed sessions,
exact retries and encrypted financial-recovery updates.

New Cashu swap checkpoints retain selected inputs and exact new outputs without
copying the unused wallet into `unselectedProofs`. The pinned SDK spends only
selected inputs and echoes untouched proofs in its return value when supplied;
wallet reconciliation already retains those unrelated proofs. This keeps one
small swap from duplicating a large wallet into its recovery journal. Legacy
checkpoints still deserialize the optional field and filter echoed change.
Serialization and normal/restored change regressions cover both representations.

The order service applies raw result count/byte budgets even to custom relay ports,
before deep clones or signature work; duplicate IDs do not hide repeated bytes.
Its live head cache reserves one maximum-size event per slot (170 slots within
8 MiB), so cancellation/revision replacements still fit at capacity. New addresses
fail explicitly when full; current heads are never silently evicted. Expired
entries release slots using a non-regressing display-time floor, retaining the
largest observed signed expiry for each address. Regressions cover both query
paths, pre-verification rejection, full-cache cancellations, stale relay responses,
expiry reclamation and clock rollback.

New token decoding has a 1 MiB raw-text ceiling, JSON literal/depth/structure
limits, and an iterative CBOR framing check before the SDK's recursive decoder.
Declared container/string sizes, depth, truncated/trailing frames and node work
are bounded without rounding financial integers. Hash-based lookup has a 64 MiB
public ceiling; exact previously persisted larger checkpoints remain eligible.
Prepared import recovery reads its authenticated private input manifest instead
of decoding the original token under new admission limits. Legacy credited
receipts may still authorize their offline stale-input repair. Regressions cover
JSON/CBOR bounds, supported URI forms, exact large integers, zero mint/checkpoint
work on refusal, and full-backup restoration of an older oversized checkpoint.

Import-journal admission limits pending imports to eight without a lifetime record ceiling.
New token-plus-preparation records fit within 512 KiB, and each unresolved import
charges at least that much against an 8 MiB active-work budget. Receipts remain durable
for idempotency without consuming admission capacity; new imports are refused
before submission when pending-work capacity is full.
Exact retries and atomic credit of existing/legacy larger journals bypass new
admission limits. Regressions cover admission beyond 512 receipts, pending/byte ceilings, retained receipts,
pending-slot release, oversized manifest refusal before mint submission, and
unchanged legacy checkpoint recovery.

Funding-quote admission is capped at eight uncredited quotes
and an 8 MiB active-work budget with 512 KiB reserved per uncredited quote.
Completed quotes have no lifetime count ceiling and do not consume admission capacity. The
API checks capacity before requesting an invoice; both repository insertion paths
also check new records. New issuance preparations fit within 128 KiB before the
checkpoint callback and mint submission. Existing quote updates and exact-output
recovery remain writable, including legacy larger records. Tests cover pre-network
refusal, both insertion paths, oversized new preparation and recovery at capacity.

Order-key creation has no lifetime authority count ceiling; existing
signing/retry/explicit retirement remains available. Public projection outboxes
limit uncommitted work to 128 entries and charge
128 KiB per uncommitted entry against an 8 MiB budget. Committed entries have no
lifetime count ceiling and do not consume admission capacity. New signed entries fit in
128 KiB, while existing exact artifacts, acknowledgements and successor updates
remain writable. The repository owns a storage mutation lock in addition to its
caller lock, so competing direct admissions cannot overrun the last slot. New
reply wrappers and compatibility serialization have pre-validation work gates.
Tests cover both outbox quotas, direct admission races, acknowledgements releasing
reserved capacity, oversized refusal and existing/legacy order-key access.

Attested inbox-relay probe evidence is capped at 32 routes. Existing-route refresh
uses its slot; a full cache first reclaims evidence older than its 24-hour validity
window and otherwise refuses another route. An offline authenticated-probe
regression covers constructor admission, refresh, refusal and an expired-slot
replacement that successfully publishes through the newly verified route.

New trade Cashu artifacts fit within 128 KiB both before commitment hashing and
after the commitment is added. Funding pockets pass count/byte/decimal work gates
before SDK decoding or mint acquisition. These limits apply during preparation,
before a journal is submitted; completion/restore reads existing exact artifacts
without imposing the new admission ceiling. Regressions reject oversized selected
input journals before commitment/submission and complete a larger legacy artifact
with untouched-wallet data through both normal and restored reconciliation.

The final skipped-test audit re-enabled monotonic CAS/unevidenced-fill and signed
maker-publication authority regressions. It also found a persisted inbox quorum
gap: restoration counted ACKs and readbacks independently. A registered journal
now requires a quorum on the same acknowledged relays and readbacks no older than
the staged signed event. Independent split-quorum and stale-evidence regressions
are active; historical two-target registration remains readable.

The skipped privacy test exposed whole-object copying in the public trade view.
Public terms, deadlines, projection metadata and leg evidence now select their
approved fields explicitly; receipt messages use static acknowledgement text.
Unknown fields in legacy private roots/terms/plans remain recoverable without
escaping through the public view. The active regression covers encrypted migration
and direct projection of tainted nested metadata while preserving public IDs and
financial amounts.

## Final verification — 2026-12-03

All 28 original audit rows were checked against their guards and active regression
coverage. The review included the coupled wallet/import/reservation paths, restored
financial obligations, legacy retention exceptions, and the seven originally
skipped storage tests. Four of those tests are now active: monotonic CAS/terminal
evidence, maker publication authority, same-relay fresh inbox quorum, and private
extension-field projection. The last two exposed additional fixes above.

Final validation: **798 passed, 3 skipped across 72 test files**; production build,
TypeScript checking and `git diff --check` passed. Vite still reports its existing
large-bundle advisory. This remediation used offline mint/relay fixtures and a
pinned-SDK socket integration; it did not publish events or perform a new live
funded swap. Prior live evidence remains in the performance reports and is not
represented as fresh verification of remote services.

The three retained historical skips in
[trade-session.test.ts](../../src/storage/trade-session.test.ts) are not closure
evidence or new runtime requirements:

| Historical proposal | Current boundary and coverage |
| --- | --- |
| Recompute every archived transcript/pending digest and replay choreography at load. | Live NIP-17 ingress verifies signatures, rumor hashes, predecessor hashes, recipients and choreography before committing; storage pins exact retry artifacts and transcript heads. Legacy snapshots can contain opaque accepted tuples. Full cryptographic replay of every retained legacy snapshot is not claimed. See [message validation tests](../../src/trade/messages.test.ts) and [atomic choreography tests](../../src/trade/atomic-messages.test.ts). |
| Require a particular archived acknowledgement tuple, every peer-key binding and every operation timestamp lower bound. | The old negative fixture assigns its settlement hash to the value it already contains, so that case is not a mutation. Active tests cover immutable terms/plans, local private/public key separation, matching mint evidence, and fresh execution-time lock/claim/refund cutoffs. See [storage regressions](../../src/storage/trade-session.test.ts) and [Cashu execution tests](../../src/cashu/trade-client.test.ts). The old combined test is not treated as a specification for the current three-message protocol. |
| Reopen archived proposal/abort seals and prove their complete transcript provenance during storage load. | Current received messages authenticate type, session, recipient, author, sequence and predecessor before persistence; storage verifies retained seal signatures/counterparty identity and protects revision transitions. Full semantic re-decryption/replay of arbitrary edited private archives is not claimed. See [message tests](../../src/trade/messages.test.ts) and [effect tests](../../src/trade/effects.test.ts). |

Recovery archives have integrity fingerprints, not an independent authenticity
signature: the operator must trust their source, and their holder already controls
the contained bearer material and keys. Storage survival, honest and reachable
mints, secure entropy, trusted same-origin code/custom ports, relay disclosure,
and an online recovery actor remain environmental assumptions. Admission budgets
do not discard older financial material or guarantee that a previously oversized
profile fits a new ceiling. Retiring retained private state uses the existing
full-profile backup/reset workflow.

Financial integer strings and protocol counters are capped at 32 decimal digits
before BigInt/SDK conversion; settlement arithmetic must produce a result within
that cap. This applies consistently to order/wallet/trade admission, wire fields,
durable validators and UI inputs. Private scalars and hashes retain their own
formats. Boundary regressions retain exact values above JavaScript's safe integer
range and reject oversized values without truncation or mint submission.

Mint honesty, endpoint integrity, RNG integrity, storage survival, relay disclosure,
and an online recovery actor remain explicit environmental assumptions. They are
not unconditional client guarantees. Ambiguous submitted operations keep their
exact journals and reservations until mint evidence resolves them.

Token-import reconciliation removes matching wallet-owned inputs while crediting
the exact replacement outputs and completion receipt atomically. Mixed imports
leave unrelated proofs untouched; optional DLEQ metadata does not change input
bearer identity. Regressions cover fresh imports, lost mint responses, and failures
before and after the atomic wallet commit. Minimal receipts from older, already
credited imports do not retain the input manifest. Re-importing the original token
with its existing receipt now removes only matching stale inputs locally, without
mint submission or re-crediting missing outputs. This offline repair matches exact
secret/signature/amount and mint/unit; unrelated compact keysets need not be
available. Tests cover outputs still held or already spent, unknown external
keysets, and integers above JavaScript's safe range. The original token is required
for repairing old minimal receipts; they cannot reconstruct a discarded manifest.

Pending token-import journals also reserve their input secrets. Wallet funding
selection sees these allocations after reload; direct trade reservations and new
import checkpoints serialize through one storage allocation lock and reject
overlap in either order, including matching owner IDs. Derived import allocations
cannot be released as trade reservations and disappear only when the atomic
wallet/receipt commit retires their journal. Exact checkpoint retries remain
available. Tests cover both allocation race orders, reserved-input import rejection
before mint submission, restored-profile visibility and recovery-to-credit.

## Sequence-diagram review correction — 2026-12-06

The protocol-wide SAT/USD restriction recorded in the initial I22 remediation
was too broad and has been removed. The demo configuration remains SAT/USD;
core orders, market IDs, wire terms, session factories, storage and APIs accept
other canonical unit pairs. An explicit SDK atom-price input preserves correct
integer arithmetic without treating another base unit as satoshis. The v1 wire
field and the default three-message sequence remain unchanged. Final take
confirmation labels generic unit pairs using the actual negotiated mint units.
Regression coverage includes MSAT/USD and EUR/USD pricing and complete MSAT/EUR
swaps for both order sides, preserving exactly `reserve_propose`, `reserve_accept`,
and `quote_lock`.

Resource admission ceilings and mandatory NUT-06 clock responses are implementation
policies added during remediation, not requirements derived from the original
sequence diagram. They remain separately reviewable policy choices. Payload/work
budgets protect the process; retained-record ceilings also limit workload and need
an explicit deployment/retention policy. Existing financial material is preserved.

Peer-HTLC authenticity is part of the diagram's verify-before-counter-lock step.
Cashu NUT-12 is optional generally, but the current implementation requires DLEQ
as its mechanism for authenticating an offered locked proof before exchanging
funds. NUT-07 UNSPENT alone cannot perform that authentication. Removing this
requirement safely needs an equivalent authenticity check, not only an optional
flag on the current check.

Correction validation: 808 tests passed, three historical tests skipped;
production build/typecheck and `git diff --check` passed. The currency correction
does not change the currently implemented clock, DLEQ or retention policies.

## Mixed-version migration correction — 2026-12-07

An open version-2 client could write new plaintext after encrypted migration.
The next load previously deleted that divergent record. Migration now uses a
single readwrite transaction to compare the legacy JSON value with verified
ciphertext before deleting it. A conflict preserves both records and blocks
loads/writes, logical backups and erasure. Quote saves no longer repeat an
unconditional legacy deletion. Custom legacy drivers must provide atomic cleanup.

Database version 3 fences version-1/2 writers before migration: existing tabs
receive versionchange and close; reopening older code fails with VersionError.
Unit regressions cover divergent credits, a write racing cleanup, interrupted
cleanup, backup/reset preservation, and upgrades from both old schema versions.

Validation: 817 tests passed and three historical tests skipped; production
build/typecheck passed. Real Chrome 157 with native IndexedDB/Web Locks and the
production CSP passed all eight migration scenarios. The same runner failed
on the unfixed `75db3fe` at the old-tab write check. Reproduction commands and
the separate live settlement gate are in [browser-e2e.md](../guides/browser-e2e.md).

The final source revision `f365683` passed all eight Chrome scenarios again
([before](evidence/migration-before.json), [after](evidence/migration-after.json)).
Two production-browser live attempts stopped during first-wallet USD funding,
before creating its quote or starting either swap. Both configured mints returned
HTTP 200 for capability discovery; SAT funding succeeded. A separate adapter
probe classified its USD attempt as `Mint request timed out`. Sanitized
[live retry evidence](evidence/migration-live-retry.json) preserves only fixed
endpoint names/statuses and funding states, with no quote IDs or invoices.
Neither cross-mint settlement direction nor successful mint WebSocket
notifications was validated in these attempts. This live merge gate remains
incomplete; the branch has not been merged.

## First policy-correction batch — 2026-12-07

Mint-clock sampling is now explicit opt-in. Default admission and financial
submission use the monotonic host clock, retain expiry/cutoff/refund guards, and
do not request optional mint time. Strict deployments can retain the original
mint-clock evidence policy consistently at admission and execution. The default
assumes an accurate host clock, including after an offline restart; monotonic
elapsed time alone cannot repair an incorrect host clock across that restart.
Regression coverage includes maker/taker admission without a provider, all three
financial submission kinds without a provider, refund grace, strict-mode
unavailability, stale/skewed evidence and rollback protection. Validation at this
step: 823 tests passed, three historical tests skipped; typecheck passed.

Funding/import admission now counts only unresolved work. The former 128-quote
and 512-import lifetime ceilings and completed-history byte charges are removed;
completion receipts are retained, not pruned. Pending-count, active-work byte and
new-preparation payload limits remain. Regressions fund/credit/retry beyond 128
completed quotes and import/credit beyond 512 receipts, preserving all prior
records. The older quota descriptions above are historical and superseded by
this correction. Targeted funding/import validation: 20 tests passed.

Trade admission now charges only unresolved sessions and the new session, not
completed sessions or historical request bindings. Order publication admission
charges only uncommitted entries. Order-authority creation has no lifetime key
count ceiling. Nothing is automatically deleted or merged: old signing keys,
completed sessions, exact request bindings and committed publications survive.
The previous 128-record/authority policy descriptions are superseded. Tests
admit new work beyond 128 old sessions/publications/authorities, preserve exact
retries and old signing authority, and retain unresolved-work byte/count limits
and competing-admission serialization. Targeted trade/order validation: 66 tests
passed, three historical tests skipped; typecheck passed.

Final first-batch validation on source revision `eb55ece`: **823 tests passed,
three historical tests skipped across 72 files**; production build/typecheck and
`git diff --check` passed. All eight native Chrome migration scenarios passed
again ([actual browser report](evidence/first-batch-migration.json)). The fresh
live two-direction run under production CSP failed at first-wallet USD funding
with the public error `Mint request timed out`; SAT funding succeeded and both
mint capability endpoints responded HTTP 200. No swap or mint subscription
notification was validated ([actual live report](evidence/first-batch-live.json)).
The live failure's precise cause is not established by HTTP response status or a
timeout alone. There is no release-readiness claim, push or merge. I13/I14 remain
reopened for the later three reproduced findings outside this first batch.
