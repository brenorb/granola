# Performance decisions consolidated in main

## Local browser performance awaiting merge — 2026-12-28

On the recovery branch, refreshes reuse unchanged DOM nodes and exact
validated public projections. Maker authorities and historical sessions reuse
validation only when the corresponding stored data matches. Session inboxes
close after settlement and frozen recovery remains active when required.
Quick funding checks the saved quote immediately.

With 120 entries in Chromium, the median activity update took 628.2 → 1.3 ms,
an unchanged order snapshot took 178.4 → 1.0 ms and a journal lookup took
84.1 → 5.6 ms. Complete simulated swap measurements were mixed under high
host load. See the [browser measurements and raw samples](2026-12-28-browser-history.md).
Live settlement and mint WebSocket validation remain outstanding.

## Policy corrections awaiting merge — 2026-12-07

The invariant-remediation branch preserves the three-message swap. Strict mint
clock sampling is explicit opt-in; ordinary swaps use the monotonic host clock
and do not require optional NUT-06 `time`. Correct host time and aligned mint
clocks remain operational assumptions, including after an offline restart.

Admission budgets count unresolved financial/publication work and new payloads.
Completed trades, funding records, import receipts, request bindings, committed
publications and order-authority keys have no lifetime operation-count quota.
They remain durable; there is no automatic pruning or mandatory profile reset
to continue normal use. Browser storage capacity is finite.

The mixed-version migration data-loss fix remains in place. Audit closure was
premature: custom-driver coordination and proof-identity findings are reopened,
and the branch remains unmerged until fresh browser settlement and mint
WebSocket checks pass. The [remediation ledger](../maintenance/invariant-fixes.md)
records tested revisions and current evidence. These decisions supersede the
earlier mandatory-clock and retained-record admission policies.

## Independent async work audit — 2026-12-03

Reviewed all 55 tracked production TypeScript modules and overlapped independent
wallet/reservation and authority/outbox reads, outgoing terms hashing/discovery,
token hashing/mint validation, cold socket/NIP-11 lookup, startup probe operations,
and relay subscription starts. Order candidates validate in batches of at most
32; retention reuses the checked snapshot instead of repeating verification.
Financial mutations, transcript processing, signed readback and reconciliation
retain their ordering. Concurrent startup failures drain siblings before AUTH
key cleanup and close late sockets/subscriptions.

Offline medians versus `14c2e50` were 42.672 → 21.237 ms for cold relay setup,
132.316 → 59.092 ms for the startup probe, 75.579 → 27.355 ms for three relay
subscriptions, and 29.034 → 12.098 ms for a 500-order parse. Transport operations
simulate 20 ms, and order-book signature checks are stubbed. These measurements
do not establish a live complete-swap speedup. See the
[coverage, dependency review and reproducible benchmark](2026-12-03-async-hot-paths.md)
and [raw samples](2026-12-03-async-hot-paths.json).

Validation: 476 tests passed, seven skipped; production build/typecheck and
`git diff --check` passed. No live-network swap benchmark was run.

## Relay-wait review and rejected observation races — 2026-10-11

No additional runtime optimization accepted. First public ACK return with
durable completion and continued replication was tested in 16 interleaved real
swaps. Observed medians were 9.690 → 9.613 seconds across distinct mints and
10.205 → 9.972 seconds with one mint; each topology had two faster and two slower
matched pairs. Public reserve/fill fanout is already background work, and the
current private transport has one verified inbox relay. These differences do
not demonstrate a reproducible critical-path improvement, so the prototype was
removed. Keep reconciliation for current-order, order-book and inbox-discovery
queries; a fast stale projection must not hide a cancellation. Preserve the
existing first ACK plus exact signed-readback quorum for inbox registration.

Also reject fixed-delay and RTT-paced extra NUT-07 observations: separate
four-pair real comparisons increased complete-swap medians from 9.289 to 9.782
seconds and from 9.063 to 9.387 seconds. Their extra polling machinery was removed.
An unmeasured combined incoming-validation/claim-preparation draft is not retained.

Retain the profiling corrections and regressions for stale signed readbacks,
conflicting inbox lists and delayed signed cancellation. Final production JS
matches the previous validated baseline exactly. See
[relay report, acknowledgements and raw evidence](2026-10-11-relay-waits.md).
Validation: 458 passing tests, seven skipped; production build/typecheck and
controlled browser reconnect checks passed.

## Measured trading-speed update — 2026-10-10

Accepted: fresh NUT-07 observation before opening a subscription for an already
spent leg, and terminal SPENT wakeup hints that delayed PENDING updates cannot
erase. Financial completion still requires fresh mint evidence and verified
preimage witnesses. The three private messages, isolated reservation keys,
metadata preflight freshness and durable recovery operations remain.

Four interleaved real pairs per topology measured median time from Take to both
wallets Filled: 14.35 → 9.94 seconds with one mint (30.7% reduction), and
11.64 → 9.45 seconds with distinct public test mints (18.8% reduction). Every
matched candidate was faster; the samples are small and network-dependent.
See [report and raw evidence](2026-10-10-trading-speed.md) for attribution,
directions, subscription outcomes, balance/reload assertions and limitations.

Replace the unreachable configured USD mint with `testnut.cashudevkit.org`,
paired in HTTPS/WSS CSP origins and the fixed allowlist. It passed actual spent
witness retrieval and browser subscription notifications. Reject
`testnut.cashu.exchange`: advertised NUT-07/NUT-14 alone was insufficient;
its spent witness failed validation. No weaker settlement validation was adopted.

The sections below record earlier consolidation and historical experiments.

Reviewed on 2026-09-17 against `cd439c4` and the September 5–6 task
**Audit Granola overengineering** (`01a071be-5c39-79b3-a9be-76b101d87157`).
The task ended with deployment of `e25a4ec`; that commit is already an ancestor
of main. Worktree age and unmerged commit IDs alone do not identify missing work:
some experiments were rejected and others were integrated under different commits.

## Accepted work already present

| Decision | Main commit / evidence |
| --- | --- |
| Remove unused coordination layers and fold redundant checkpoints, retaining pre-effect persistence | `2cd89cf`, `ce52c16`; [simplification report](../maintenance/2026-09-05-simplification.md) |
| Reuse mint metadata; wake proof observers over WebSockets, then validate fresh NUT-07 evidence | `677e75b`, `2cfb390`; [mint results](2026-09-06-mint-optimization.md) |
| Reuse profile database/non-extractable encryption key and registration publish/readback connections | `0d5b00e`, `4de4618`; [client results](2026-09-06-client-optimizations.md) |
| Prepare isolated relay connections while browsing | `d1d7cb4`, `d036e9b`; [warmup results](2026-09-06-relay-warmup.md) |
| Communicate authenticated response routes; persist and publish announcements independently of settlement | `58cd999`, `2a0f8bc`, `75ee7c1`; [routing results](2026-09-06-direct-routing-profile.md) |
| Reply durably to stale/competing proposals and serialize actions across tabs | `8e1c0ce`, `ae25679`; [coordination contract](../protocol/async-settlement.md) |
| Prefetch discovery without delaying financial checkpoints | `ff5a823`; [prefetch results](2026-09-06-inbox-prefetch.md) |
| Reuse the committed session within an action; store encrypted bytes as Uint8Array | `6919f2b`, `0b96a42`; [local results](2026-09-06-local-performance.md) |

`perf/journal-reads` and `perf/proof-observers` are patch-equivalent to integrated
commits. The storage branch's production files and benchmark scripts match main;
main additionally contains the completed browser measurements. Main's mint-prewarm
report contains the later, more precise distinction between a freshness policy
choice and an unavoidable mint requirement. None needs another code merge.

## Rejected experiments and remaining opportunities

- **Order-key reuse:** keep fresh per-reservation identities. The isolated offline
  experiment at `perf/order-key-experiment`, commit `8f71648`, measured three fresh
  keys at about 0.278 ms versus 0.269 ms with Nostr reused in memory: approximately
  0.009 ms saved. Real key lookup added storage work (about 0.5 ms including key
  preparation with one stored order). Three live pairs did not demonstrate the
  requested 0.5-second saving. The user explicitly chose to retain isolation if
  that target was not met. The experimental identity changes must not be merged.
  Reproduction and raw measurements remain at that commit under
  `docs/performance/2026-09-06-isolated-key-profile.md` and its linked JSON files.
- **Additional metadata warmup:** rejected because explicit preflight refresh
  would still issue 12 post-click requests and warmup would add traffic. Changing
  the freshness policy remains open, with active-keyset rotation, ambiguous mint
  responses and recovery tests required. See [review](2026-09-06-mint-prewarm.md).
- **Shared proof-observer registry:** prototype removed; no reachable concurrent
  duplicate proof set was found. Notifications remain wakeup hints, not spend
  evidence. See [review](2026-09-06-proof-observers.md).
- **Attribution:** fewer requests, CPU operations or checkpoints do not alone
  prove a faster complete swap. The final local optimizations removed 40–41
  IndexedDB operations/decryptions in the observed swaps, but historical versus
  candidate median wall time increased from 13.90 to 16.54 seconds. The samples
  were not a contemporaneous randomized A/B. Do not sum overlapping wallet, CPU,
  storage and network intervals, or call unclassified residual time local CPU.
  Request count and sequencing remain our responsibility even when requests
  wait on third-party mints and relays.

## Contract consolidation

The later SDK/specification commit reintroduced outdated descriptions. The
protocol reference now reflects three private messages, authenticated direct
routes, asynchronous durable announcements, financial completion based on mint
evidence, and the 10/20/30-minute profile generated by the implementation.
Settlement evidence remains private. No runtime rollback to the older described
protocol is needed.

The redundant public `expires_at` tag is removed from the PoC wire format.
The order body's deadline and its standard NIP-40 `expiration` tag remain bound
and validated. Existing builds that require both tags need updating.

Validation of this consolidation: 443 tests passed, seven skipped; typecheck,
production build and `git diff --check` passed. The new regression covers the
single-tag output and rejects missing, duplicated or mismatched expiration.
No new live-network benchmark was run; performance numbers above are historical.

## Worktree cleanup — 2026-09-17

Reviewed every registered checkout and removed all 15 side registrations: 14
existing directories moved to macOS Trash and one already-missing temporary
relay-review checkout pruned. Only the main checkout remains. No side checkout
had tracked edits; six contained an untracked symlink to main's dependencies.

- `ephemeral`, `nip17-profile`, `local-performance`: already incorporated.
- `journal-reads`, `storage-binary`, `nip17-subscription`: accepted changes
  incorporated under other commits; old snapshots add nothing.
- `nip17-before`, `nip17-discovery`, `nip17-quorum`, `nip17-routing`: completed
  diagnostic experiments, superseded by the decisions above.
- `nip17-pool`: reverted experiment with no net change.
- `mint-prewarm`, `proof-observers`, `order-key-experiment`: rejected approaches;
  conclusions retained above, experimental implementations discarded.

Deleted the six local `perf/*` branches and the obsolete local
`feat/order-state-badges` and `fix/first-valid-ack-readback` branches. The former's
wakeup fix is patch-equivalent to main; the latter's useful inbox behavior was
integrated as `14c4395`, while its old UI copy was rejected. Existing archive
tags and remote refs were not changed. Trashed files remain recoverable, but
their old worktree registrations have been removed.

## Order-book transport rollback — 2026-09-24

The browser order book again calls `OrderApi.getOrderBook()` →
`NostrOrderService.loadBook()` → `RelayClient.queryProjections()` using the
existing nostr-tools SimplePool WebSockets, as before `b043b62`. Applesauce was
never installed; that change adopted some of its design ideas.

Removed the presentation-only streaming feed, its subscribeProjections adapter,
and the 60-second close/reopen timer. The timer rebuilt an empty in-memory feed;
connection-close callbacks replaced the entire visible book with an error.
Snapshots now reuse the order service's existing validated latest projections,
including cancellation tombstones. A refresh leaves the displayed book intact
while pending or failed. Successful snapshots still filter expiry and validate
signatures, market and replacement order. Refreshes happen on startup, explicit
Refresh orders, and existing publish/cancel/settlement actions; unsolicited
remote updates no longer stream into the page. Cached presentation never bypasses
the existing action-time checks. No new persistent browser cache was added.

Retained unrelated improvements: refresh coalescing, row/input preservation,
and exact validated inbox readbacks. Financial messages and settlement transport
are unchanged. Regression tests cover empty relay responses, recovery with a
cancellation, delayed old events, and expiry of retained orders.

Validation: 443 tests passed (7 skipped), production build/typecheck passed.
A Chrome production-preview check with intercepted WebSocket relays verified
retention after socket closure, no reset after 61 seconds, cancellation on
reconnect/refresh, and no stale reopening. This is controlled browser/network
validation, not a new live Testnut swap. Reproduce after starting `vite preview`
on port 5182 with `PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs npx tsx
scripts/check-orderbook-reconnect.mjs`. The check publishes nothing externally.
