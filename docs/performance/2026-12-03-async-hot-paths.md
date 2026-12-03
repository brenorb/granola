# Async hot-path audit — 2026-12-03

Reviewed the current checkout at `14c2e50163abbacf9ce2ea5503e0530277f5211c`.
Inventoried all 55 tracked production TypeScript modules under `src`, searched
their async/await calls and promise chains, and traced the browser/SDK paths
through order selection, mint preflight, message transport, settlement and
recovery. Historical branches and unrelated untracked directories were excluded.
This is a code and offline scheduling audit; it does not measure live mints,
relays, deployed browser/CSP behavior, or complete-swap latency.

## Coverage

| Source area | Modules | Review outcome |
| --- | ---: | --- |
| Entry points and SDK | 3 | Page startup and refresh already fan out; settlement awaits the created session. |
| API | 3 | Overlap maker authority and pending-publication reads; keep exact-order/preflight/funding/persistence dependencies. |
| Browser | 6 | Resume and maker subscriptions already fan out; action queues, subscription deduplication and reconnect backoff remain ordered. |
| Cashu | 5 | Overlap token commitment with fresh mint validation; retain recovery, checkpoint and observation ordering. |
| Core | 4 | Amount/proof calculations are synchronous; shared lock acquisition/release remains ordered. |
| Nostr | 6 | Overlap connection/capability lookup, probe operations and relay subscription starts; retain event ordering and signed readback rules. |
| Order | 5 | Validate independent candidates in bounded batches and retain their checked results. |
| Storage | 5 | Preserve locked read/modify/write, revision checks, atomic funding credit and lazy encryption-key creation. |
| Trade | 10 | Overlap independent wallet/reservation reads and outgoing terms hashing/discovery; keep financial effects and transcript transitions ordered. |
| UI | 8 | Rendering is synchronous; button feedback awaits the operation it represents. |

## Changes

| Path | Previously sequential | Updated behavior |
| --- | --- | --- |
| `GranolaCoordinatorEffects.externalFingerprintMaterial` | Wallet load, then reservation load | Both reads start under the existing wallet lock. |
| `GranolaCoordinatorEffects.prepareCashu` | Wallet snapshot, then reservation snapshot | Both reads start together; artifact preparation still waits for both, and the post-preparation wallet check remains. |
| `GranolaCoordinatorEffects.reconcileWallet` | Wallet load/save, then reservation load | Read wallet and reservations together; save reconciled outputs before releasing reservations. |
| `OrderApi.loadMakerProjection` | Authority lookup, then pending outbox read | Start both after parsing and binding the projection. |
| `GranolaCoordinatorEffects.stageOutgoing` | Inbox discovery, then terms hashing | Overlap independent discovery/hash work; preserve prefetch expiry, transcript checks and persisted-envelope delivery. |
| Outgoing message body | Async function without awaited work | Build the body synchronously. |
| `CashuTradeClient.openValidated` | Mint snapshot/validation, then token hash | Hash the token during the fresh snapshot; return only after validating the snapshot. |
| `NostrToolsInboxRelayPort.open` | Socket connection, then NIP-11 capability fetch | Start both together, settle both, close acquired sockets on capability failure, then authenticate. |
| `probeInboxRelayLive` | Five serial publication/query operations | Two concurrent publications, followed by three concurrent readbacks. |
| `startTradeSubscription` | Open each relay in sequence | Start the configured 1–3 relays together; drain all starts and close every acquired subscription on failure. |
| Order book/current projection | Parse each candidate in sequence | At most 32 candidates per concurrent batch, preserving input order and waiting for every candidate before selection. |
| Order-book retention | Reparse/reverify every selected candidate | Retain the already-validated, privately cloned event and record from that load. External `rememberProjection` still validates its input. |

Concurrency is confined to independent reads, hashing and isolated transport
connections. Probe and subscription startup use `Promise.allSettled` so an
early error cannot clear AUTH keys while a sibling is still using them. Socket
setup also drains both branches so a late connection cannot escape cleanup.
Subscription cleanup tracks each socket's actual relay even when starts finish
out of order. Event deduplication and serialized callbacks remain unchanged.

## Measurements

Run the offline harness with:

```sh
node --import tsx scripts/async-hot-path-benchmark.ts
```

The same harness ran against a temporary source snapshot of the baseline commit
and then the candidate, with one warmup and seven measured samples per path on
Node v24.22.1. Transport operations each simulate 20 ms; signing, AUTH and result
validation still run. Order-book samples create a fresh service and stub
signature verification to isolate parsing/index hashing. Events are generated
with temporary keys in memory; nothing is published or printed except timings.

| Path | Baseline median | Candidate median | Reduction |
| --- | ---: | ---: | ---: |
| Cold socket + capability lookup | 42.672 ms | 21.237 ms | 50.2% |
| Recipient-only startup probe | 132.316 ms | 59.092 ms | 55.3% |
| Three relay subscriptions | 75.579 ms | 27.355 ms | 63.8% |
| 50-order snapshot parsing | 3.066 ms | 1.377 ms | 55.1% |
| 500-order snapshot parsing | 29.034 ms | 12.098 ms | 58.3% |

[Raw samples and method](2026-12-03-async-hot-paths.json) accompany the
[harness](../../scripts/async-hot-path-benchmark.ts). These are isolated local
results, not a measured improvement to a complete swap. The wallet/hash changes
are verified with gates that prove independent work starts while its sibling
is pending; no wall-clock saving is attributed to those sites.

## Required sequencing retained

- Exact order selection precedes mint/keyset preflight; session creation uses
  those exact results, funding checks precede session persistence.
- Prepared artifacts and reserved inputs precede mint spending. Restore/recover
  precedes an alternative completion attempt. Wallet output persistence precedes
  reservation release; reads after network funding/import still read fresh state.
- Received envelopes validate identity, terms and choreography before deriving
  the expected Cashu lock. Financial completion still requires fresh NUT-07
  evidence and valid NUT-14 preimage witnesses for both legs.
- An initial proof observation precedes subscription, and a notification precedes
  the fresh authoritative check. No speculative poll race was added.
- Inbox registration still publishes before exact signed readback and preserves
  quorum/reconciliation rules. Current-order and book queries still await the
  complete snapshot so a late cancellation cannot be hidden by a fast stale head.
- Incoming subscription callbacks and coordinator/session/store mutations remain
  serialized. Inbox scanning stops at the first valid next transcript message.
- Background rejected-proposal retries remain paced and sequential; they are
  outside active settlement and avoid unbounded AUTH/publication fanout.

## Validation

Regressions cover delayed sibling operations, failed NIP-11/socket lookup,
late successful subscription cleanup after another start fails, valid AUTH keys
through probe failure, bounded projection validation, invalid candidates,
cancellation retention, and wallet save-before-reservation-release ordering.
Existing replay, expiry, wrong-mint/unit, already-spent proof, duplicate
reservation, disconnect/outage, abort, reload and integration regressions run in
the complete suite. No new transport, CSP origin or protocol message was added.

Final check results are recorded in the accompanying consolidation entry.

Harness notes: use Node's `--import tsx` entry point in restricted environments;
the `tsx` CLI attempts to open an IPC socket. Benchmark one variant to completion
before starting the next to avoid contention between variants. Profiling tests
import Vitest and must run through `npm test -- scripts/lib/live-profile.test.mjs`,
not Node's built-in test runner.
