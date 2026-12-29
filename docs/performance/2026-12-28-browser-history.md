# Browser refresh and settlement costs, 2026-12-28

Compared [480e782](https://github.com/brenorb/granola/commit/480e782076279bcefdcb3f0a996e59e806f034b0)
with the local working tree on that revision. The production JS bundle has SHA-256
`f4e9db0c131f985cc30057585b666da758d107a3d6e0e18dd93ac2847bd8a570`.
Both variants used the same Node 24.22.1 installation and dependencies.

The measurements and validation below predate the design checks. Subsequent
changes recheck custom verifier policy on retained orders, reject unknown
reservation fields and give the aggregate transport stress tests 15 seconds.
Later stress tests also changed order publication and reconciliation, required
fresh validation of unresolved recovery work and delayed routine inbox closure.
The timings apply to the bundle identified above.

## Local browser results

Chromium 153.0.8010.12, disposable profile, external requests blocked. Each row
is the median of seven timed calls after a warmup. The book starts populated.
The workload generates ephemeral signing keys in memory, uses native Web Locks
and encrypted IndexedDB, and supplies a cloned relay response. DOM timings
cover JavaScript and DOM mutations only. The tasks overlap in the real app,
so adding them would overstate the improvement.

| Operation | Before (ms) | After (ms) | Speedup |
| --- | ---: | ---: | ---: |
| Insert 120 activity entries, retaining the latest 100 | 628.2 | 1.3 | 483× |
| Refresh an unchanged book of 120 signed orders | 178.4 | 1.0 | 178× |
| Read 120 maker public keys | 33.8 | 1.9 | 17.8× |
| Read one active session with 119 frozen sessions | 84.1 | 5.6 | 15.0× |
| Clone 120 public views and refresh one changed card | 6.2 | 1.2 | 5.2× |

The book timing starts at the order service. WebSocket transport, cold signature
verification, first paint and live network latency lie outside that interval.
At these durations, tenths of a millisecond materially affect the ratios.

<details>
<summary>Raw samples in milliseconds</summary>

| Operation | Before | After |
| --- | --- | --- |
| Activity | 581.5, 578, 628.2, 554, 679.2, 643.4, 697.7 | 1.3, 1.3, 1.4, 2.5, 1.3, 1.1, 1.6 |
| Book | 178.6, 195.6, 178.4, 165.6, 167.6, 159, 179 | 1, 0.8, 1, 1, 1, 0.9, 1.1 |
| Authorities | 31.7, 34.4, 33.4, 33.8, 33.8, 33.5, 34.4 | 2, 2.2, 1.8, 1.9, 1.4, 1.8, 2 |
| Journal | 83.4, 87, 83, 85.4, 80.1, 84.1, 85 | 6.6, 5.7, 5.6, 5.6, 5.2, 4.7, 4.5 |
| Cards | 6.9, 6.2, 6.1, 6.2, 5.8, 5.6, 6.2 | 1.5, 1.2, 1.2, 1.2, 1.3, 1.1, 1.2 |

</details>

## Complete simulated swaps

Used the integration suite's two sell scenarios with in-memory mints and relays.
Each run completed 36 actions and three private messages. Process order was
baseline, candidate, candidate, baseline. System load was high and variable.
Two observations per variant do not establish a reliable end-to-end speedup.
The second two-mint comparison was slower. No live settlement, mint WebSocket
notification, or release validation is claimed.

| Scenario | Before (ms) | After (ms) |
| --- | --- | --- |
| Two mints | 2935.34, 2973.66 | 2813.41, 4469.20 |
| One mint | 3727.26, 4681.45 | 3186.91, 1892.13 |

## What changed

- The activity log prepends one row and drops the oldest. Unchanged trade
  cards keep their DOM nodes, focus and open transcripts.
- Each book refresh queries the relays and reconciles replacement order and
  expiry. A cache hit requires equality of all seven event fields and every
  ordered tag item. Public relay and outbox signature caches have independent
  size bounds. Returned order rows are detached from retained projections.
- Maker startup reads the authority map once. Every subsequent lookup reads
  encrypted storage under lock. An in-memory SHA-256 digest binds the derived
  public map to every order ID and key. A change in another tab forces derivation.
- The journal reads and decrypts fresh data. A digest of every field of filled,
  released and frozen rows allows reuse of successful validation across reads.
  Any change rechecks the whole group. Other rows, request bindings and ID
  uniqueness are checked on every read. Writes validate the new snapshot,
  revision, transition and global bindings. Legacy migration validates both
  plaintext and encrypted readback before conditional cleanup.
- Completed sessions no longer start private subscriptions. Frozen sessions
  with obligations still resume. Pending public announcements remain independent.
- Quick funding checks immediately, then waits one second between checks.
  In a separate Chrome check against the production build, a simulated pending
  quote triggered the first check at 2.6 ms and a retry after 1000.8 ms.

## Reproduction

Use the same [runner](../../scripts/profile-local-browser.mjs) and
[workload](../../scripts/local-browser-workload.ts) in each checkout. Copy both
into the baseline's scripts directory. With Playwright and Chromium available,
run each variant separately.

```sh
PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node scripts/profile-local-browser.mjs
GRANOLA_E2E_PROFILE=1 node_modules/.bin/vitest run src/trade/happy-path.integration.test.ts \
  --disableConsoleIntercept -t 'settles the configured two-mint|settles a one-mint'
```

## Validation

- Production build including typecheck passed. Vite reported a 720.26 kB
  minified JavaScript chunk (211.01 kB gzip).
- The first unrestricted suite run timed out on a transport stress case.
  The final run with `npm test -- --maxWorkers=4 --testTimeout=30000` passed
  831 tests across 73 files, with three skipped. No project timeout was changed.
- Chrome 159 passed the production preview's controlled WebSocket reconnect,
  cancellation and stale-replay checks. All eight migration scenarios passed
  against the final working tree with the production CSP.
- No external order, inbox or mint traffic was required for these checks.

## Follow-up stress tests, 2026-12-28

The working tree on [480e782](https://github.com/brenorb/granola/commit/480e782076279bcefdcb3f0a996e59e806f034b0)
produced JS bundle SHA-256
`42669c9fc8f70f4df4f2acfe0ea43f77bb75a3e489050d86b49dcdf9aa08fb96`.
The performance measurements above apply to the earlier build.

Four failures reproduced locally. An older listing could reappear after a
cancellation observed only during an action or only through a publication
acknowledgement. During a relay query, revoking the verifier policy or mutating
the caller's order could also result in an incorrect publication.
The service now retains replacement heads from both sources, detaches the
publication before waiting and rechecks custom policy before sending.
The public cache is local and bounded. At capacity it retains replacements for
known addresses and lets recovery record receipts for uncached addresses.
There is no persistent protection against a relay omitting history after restart
from this cache alone.

| Test | Cases | Outcome after fixes |
| --- | ---: | --- |
| Signed event field mutations | 1,024 | Fresh signature verification and warm cache agreed |
| Policy changes and relay omissions | 1,024 | Book and current-order checks followed policy |
| Cancellation replay | 1,024 | Older listings and publication attempts blocked |
| Encrypted maker-key replacements | 1,024 | New and reused readers matched expected authority or rejection |
| Encrypted journal changes | 1,024 | New and reused readers matched expected rows or rejection |

Run `npm test -- -t '1,024'` to repeat these related variations. Unresolved
sessions still undergo validation even on a history cache hit. The full
`npm run check` passed with 852 tests, three existing skips and a successful
production build. All eight offline Chrome 159 migration scenarios passed.

Routine inbox closure now waits a random 60–180 seconds after inactivity.
Tests cover late starts, disconnect, reactivation for recovery and shutdown.
The connection and its temporary authentication material can live longer,
especially when browsers suspend timers. Relays can still correlate traffic
or observe page exit. These tests establish neither live unlinkability nor
release readiness. No live mint or relay was contacted.
