# Prioritize atomic settlement (2026-09-06)

## Accepted timing authorization

New acceptances use the 10/20/30-minute profile exactly. Their anchor may move
at most five minutes from the taker's proposed anchor, must not be more than
thirty seconds ahead of the receiver's clock, and must leave the entire recovery
window within the original signed order's expiry. The order deadline is saved
when the session is created and cannot change. Legacy sessions lacking this
field use their saved reservation deadline as a conservative authorization cap;
their existing journals remain available for recovery. Extended historical
profiles are readable but cannot be newly negotiated.

Session revisions cannot change financial terms, order side, order authority or
any local signing/refund key. Load validation checks quote arithmetic, side
interpretation, scalar validity, independent key identities and local participant/
HTLC key bindings. A plan change is accepted only while committing the exact
reserve acceptance, and must pass the saved timing authorization again.

By default, lock/claim completion checks the non-regressing local clock after
wallet loading and exact-output restoration, immediately before SDK submission.
Refund submission requires local time to exceed locktime plus 60 seconds.
This assumes an accurate host clock and sufficiently aligned mint clocks; a
monotonic clock prevents rollback during a run but cannot independently repair
an incorrect wall clock after the browser was closed. NUT-06 `time` is optional.
A claim's
chosen cutoff is part of its immutable prepared artifact and commitment. A lost
response can still restore accepted outputs after the cutoff; it cannot submit
a new late claim or lock. Refund submission likewise checks current eligibility.

Deployments can explicitly select `mintClockPolicy: "required"` on TradeApi and
`"required"` as CashuTradeClient's third constructor argument (or set the policy
once on the browser runtime). That policy samples each
mint at admission and immediately before financial submission. It applies the
existing five-second freshness/request and 30-second drift bounds. Lock/claim
uses the conservative upper bound and refund uses the lower bound. Missing,
stale, copied or wrong-origin samples then fail closed. These thresholds are
deployment policy, not protocol requirements.

Coordinator waits and inbox polls refresh scheduling outside the session lock.
In required mode, fresh mint time can repair an offline wall-clock reset; a
60-second elapsed-time cache bounds scheduling work and never authorizes a
financial submission. Incoming-message validation and commitment refresh the
configured clock and recheck expiry. Expired pending messages enter
recovery, and elapsed time is checked again after asynchronous choreography
validation. Custom coordinator effects must provide the clock-refresh port.

Exact-output recovery and wallet reconciliation run before clock refreshes.
Failures executing a prepared financial operation retain the exact journal and
use the pending-recovery retry path. A failed attempt forces a scheduling refresh
so the next step can select recovery instead of retrying a stale pre-cutoff action.

Inactive input keysets remain valid for redemption, refund preparation, output
restoration and spent observation. New incoming-lock admission still requires an
active keyset. The SDK chooses an active output keyset when preparing redemption;
the original input mint/keyset and all signature/lock checks remain bound.

Trade admission requires NUT-12 on both mints and a valid DLEQ proof on every
locked proof. UNSPENT is solely a spend-state observation. It is never evidence
that the mint issued a signature. Tests use an offline fake issuer to generate
real signatures and DLEQ evidence; arbitrary curve points and omitted/invalid
DLEQ proofs fail before the counterparty can commit its leg.

Mint HTTP calls have a ten-second deadline covering connection and response-body
reading. NIP-11, relay connection/AUTH and private publication steps use the
eight-second transport deadline; public publications use their configured wait.
Expiry aborts HTTP, rejects even a non-cooperating transport, and closes a socket
that arrives after its acquisition deadline. The SDK-compatible request adapter
preserves numeric mint error codes while keeping remote detail out of errors.
Retries belong to durable operation journals; timeout never implies mint rejection
and never permits discarding prepared inputs or outputs.

## Refund waiting

Filled snapshots are accepted only with matching SPENT observations for both
legs, settled choreography and reconciled financial journals. A public view also
rejects an unevidenced filled marker. Signed announcements alone cannot make a
restored session financially complete.

After entering recovery, a session waiting for its refund deadline is idle.
Advancing it before eligibility leaves its revision unchanged. The browser
waits for a settlement signal or the five-second watchdog before retrying;
idle polls do not consume its 200-action progress allowance. Once eligible,
refund preparation still requires a fresh post-expiry UNSPENT observation.
Reservation expiry does not restart an already-running recovery transition.

Regression tests cover both refund legs and more than 200 idle browser polls.

Recovery abandons unaccepted incoming messages and unsent private outboxes
without appending either to the accepted transcript. Incoming validation
failures become durable, redacted rejections. Late incoming checkpoints and
expired deliveries select recovery before discovery/publication work. Once
recovering, saved lock evidence drives observation/refund even if discovery
or an obsolete negotiation message is still pending. Prepared mint operations
remain subject to exact-output recovery; abandoning a message does not release
its financial inputs.

Storage regressions verify that dropping an outbox still fails during normal
negotiation, and succeeds during recovery while retaining lock and mint journals.

An unsafe prepared lock/claim moves into a separate encrypted recovery checkpoint.
The original artifact remains immutable and reserved. Recovery uses NUT-09 to
restore only those exact accepted outputs; it never submits a new swap or a
late preimage-bearing claim. Empty/failed restores yield and retry. A refund of
the independently owned leg takes precedence once eligible. Recovered outputs
use the same exact wallet reconciliation before their reservations are released.
Only operations lacking a persisted execution reservation can be cancelled and
have their reservations released without mint output recovery. An ambiguous
submitted request remains retained if the mint cannot establish its result.

A taker completes recovery after its refund reaches the wallet; it needs no
maker-authorized public release. Regression tests cover exact-journal retention
across reload, mutation/drop rejection, restore without resubmission, cancellation
before execution, refund precedence, and timed mint-evidence retries.

The browser also retries failures of due recovery actions through the existing
five-second watchdog. A failed attempt does not consume the progress allowance.
After restoring a claim response and crediting its exact outputs, recovery
collects fresh mint spend/witness evidence before reporting a filled settlement.
Mint output restoration alone is never treated as independent spend evidence.

## Recovery without relay readiness

Runtime construction exposes local journals and the coordinator immediately.
The recipient-only live relay probe runs independently, can be retried after a
failure, and refreshes before its evidence expires. Inbox setup, private message
transport and maker enablement still require that verified probe. Expired setup
selects recovery before attempting relay initialization. Mint observation,
exact-output restoration, refunds and wallet reconciliation do not require it.
Resuming a saved session starts financial recovery without awaiting subscription
startup; subscription failures remain separate, retryable transport work.

Regressions cover stalled/rejected probes, retry without rebuilding the runtime,
rejection of unattested probe evidence, expired setup, and settlement resumption
with a pending relay subscription.

## Durable public outbox

The existing per-order outbox stores the latest complete signed projection. Financial
session journals remain responsible for the reservation, prepared mint operation,
inputs, outputs, encrypted messages and transcript. A pending reserve announcement
may be superseded by its exact signed fill/release successor, atomically in the same
outbox storage lock. The complete successor is sufficient for the public book; no
public receipt history or distributed reservation service is added.

Publishing does not hold the local successor queue during network I/O. Delayed ACKs
for an older projection cannot overwrite or acknowledge the newer durable head.
Restart republishes the exact latest signed artifact. The maker reads its durable
local head when staging a successor; a mismatching local revision is rejected.
A public projection with an equal/higher conflicting revision, a conflicting exact
predecessor, or a non-advancing timestamp prevents stale publication.

The atomic-swap protocol must still validate all mint operations, preserve proof
reservations and reconcile durable results before updating wallet balances. Public
announcements are not reservation consensus, mint settlement evidence, or custody.

Validation: a regression blocks reserve publication, stages/persists its exact fill
successor before releasing the network gate, recreates the outbox repository, then
verifies that the delayed reserve ACK cannot regress or falsely acknowledge the fill.

## Receiving and settling independently of announcements

New sessions communicate the staged inbox route inside their authenticated proposal
and acceptance. The receiver subscribes as soon as the receiving identity and route
exist; the order receiver subscribes before launching its discovery announcement.
Session inbox and reserve/fill artifacts are persisted first, then retried in the
background by the existing coordinator. Listing recovered sessions restarts pending
announcements, including for financially completed sessions. Legacy sessions without
communicated routes retain their discovery gates. Refund/release gates remain intact.

Only announcement receipt fields may change concurrently with financial checkpoints.
The coordinator still rejects changed financial state, action identity, or wallet
fingerprints. A delayed publisher cannot overwrite phase, proofs, or transcript.
Both wallets complete only after independent validated SPENT observations with the
required witness evidence for both legs. Public fill ACK is tracked separately.

Tests exercise buy/sell, one/two mints, pending proof observations, and both wallets
settling while public and discovery publication are disconnected. Recreated
coordinators then publish their durable announcements without changing settlement.
The live book also rejects a lower revision even if it arrives with a later timestamp.

Session identities remain separate from order authority (ADR 0003). The safe timing
`granola:session-keys` measures creation/derivation of the three independent session
keys separately from registration; no key material is included in diagnostics.

## Stale and competing proposals

A frozen maker attempt without a reserve head, locked tokens, or an active mint
operation releases its local order allocation. A retained recovery operation
must first be cancelled with its never-submitted inputs released. Both maker
admission and encrypted busy responses use this ownership rule; a frozen attempt
with possible financial obligations continues to block a competing taker.
If a signed public reserve already exists, the no-funds maker stays active until
reservation expiry and publishes its exact release successor. No refund receipt
is fabricated for an attempt that never committed funds.
Legacy frozen journals with a remaining local lock, mint operation, or maker
reservation are marked as requiring recovery in the private profile's public
view and resumed through the same coordinator; the frozen label cannot hide
those obligations from the browser runner.

The maker validates its persisted signed head locally before mint preflight; an
unavailable public book does not delay that check. The storage reservation lock
still chooses one active maker session per order. Rejected competing or stale
proposals receive an order-authority-signed, encrypted, session/transcript-bound
`error` carrying the current signed projection and `preparing` or `changed`.
The receiver validates that projection's signature, address, maker and revision;
an authenticated refusal terminates the attempted negotiation before spending.
The verified projection updates the local book head, which does not regress to
older revisions delivered later. A retry is a new attempt against the new head.

The existing order outbox also persists exact encrypted refusals, bounded to 100
short-lived attempts. Repeated delivery of a proposal reuses its reply. Startup
resumes unacknowledged replies; ACK cannot acknowledge a different wrapper. These
messages contain no bearer material. The order's signed public head can remain
open while the separate authenticated availability says `preparing`; the local
reservation is the exclusivity mechanism, not the timelock or public timestamp.

## Multiple open tabs

A real four-page Testnut validation found that competing maker tabs could both run
an external action, then one would correctly reject a stale result but stop refreshing
its UI. Browser runtimes now use one native Web Lock per profile/session for the
whole coordinator action, separate from the short journal-write lock. A queued tab
loads the current checkpoint before executing the next action. Announcements remain
parallel; a closed/crashed tab releases its native lock. This is local coordination,
not distributed reservation consensus. Independent wallet instances still rely on
mint rejection of copied proofs and exact-output recovery.
