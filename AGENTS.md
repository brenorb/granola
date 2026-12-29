# Granola agent notes

## What success means

People can exchange value privately and independently, with as little trust,
delay and effort as possible. Judge the whole exchange from order discovery
through settlement or recovery. A faster component earns credit for the part
of that journey it measurably improves.

Protect funds first. Financial safety, recoverability, user control, trust
minimization and privacy are constraints. Within them, improve compatibility,
simplicity, performance, usability and scale. Evaluate each constraint
separately. A gain elsewhere can never offset a violation.

## Design principles

- **Protect funds first.** Preserve the user's ability to recover every
  outstanding obligation. Keep durable recovery material intact across
  disconnects, cleanup, migrations, retries and restarts. Revalidate
  unresolved work even when the stored history appears unchanged.
- **Minimize trust.** Keep settlement noncustodial and decentralized. Reliability
  improvements must preserve the existing trust model. Keep coordination free
  of new trusted intermediaries or mandatory central services.
- **Build in privacy.** Minimize disclosure and linkability across trades.
  Keep private material on the user's device and minimize extra copies.
- **Protect timing privacy.** Treat the user's device as relatively trusted.
  Give priority to preventing remote observers from correlating trades over
  shortening the lifetime of a necessary local copy. Review what relays and
  mints can infer from connection starts, retries, polling and disconnects.
  Decouple routine connection cleanup from settlement. Preserve explicit
  shutdown and recovery, and document which timing signals remain observable.
- **Keep the protocol simple.** Prefer the three-message swap. Justify each
  additional message, dependency, abstraction or synchronization step by the
  user benefit it provides and the maintenance cost it adds.
- **Protect financial correctness.** Require verified mint evidence for
  settlement. Preserve signature checks, atomicity, replay protection and
  recovery across crashes, disconnects and restarts. Scale without losing
  unresolved work, financial history or idempotency guarantees.
- **Preserve interoperability.** Follow existing standards and support
  compliant implementations without unnecessary extensions. Maintain protocol
  invariants when an implementation lacks a required capability.
- **Remove wasted work.** Eliminate redundant computation, serialization and
  round trips. Overlap independent operations while preserving required ordering.
  Reuse validation only when all relevant inputs and assumptions still match,
  including the verifier's current policy.
- **Keep decisions valid until use.** Work from an immutable snapshot.
  After asynchronous work, recheck the latest verified revision and current
  policy immediately before publishing. A cancellation learned from a query
  or an acknowledgement must prevent an older retry from leaving. Preserve
  that guarantee under cache pressure without blocking financial recovery.
- **Measure real outcomes.** Compare against the current baseline under the
  same workload. Separate local improvements from end-to-end results. Report
  regressions, uncertainty and untested paths alongside gains.
- **Keep users in control.** Preserve control of funds, keys, data and recovery.
  Keep consent informed and financial status accurate, including when an
  operation is pending, ambiguous or recoverable.

When goals conflict, first look for a design that improves both. If a trade-off
remains, quantify the benefit and cost, identify who bears the cost, and bring
any proposed change to a core guarantee to Breno before implementing it.

## Success criteria

These are acceptance targets. Report observed results and gaps for the tested
revision. Apply the [security invariants](docs/protocol/security-invariants.md)
and state the assumptions about mint availability, clocks and relay access.

### Whole project

| Outcome | How to measure success |
| --- | --- |
| Safe exchange | Zero unexplained loss, duplicate credit, over-allocation or false completion. Reconcile both wallets per mint and unit against agreed transfers and authorized fees, including after reload. Account separately for locked value. |
| Reliable completion | In healthy reference scenarios, 100% of valid confirmed Takes reach verified Filled on both sides within the agreed deadlines. Report completed / attempted, pending, failed, refunded and aborted counts. Count retries of one intent once. |
| Independent recovery | In every injected interruption, account for 100% of committed value. After the stated mint and locktime conditions hold, recover the correct claim or refund without peer cooperation. Report unresolved amount, oldest outstanding age and time from eligibility to recovery. |
| Sovereignty and trust | Zero actions outside confirmed terms, zero new custodians or mandatory trusted services, zero new parties able to spend or block recovery. List required actors and repeat the flow with an alternate compatible relay. |
| Privacy | Zero secret disclosures, reused reservation identities or unnecessary public fields. Compare destinations, requests per trade and settlement-to-disconnect delays. Count routine closes within one second of settlement / completed sessions with an active inbox. Target zero and report shutdowns and network drops separately. Flag any new correlation signal. |
| Speed, usability and scale | Reduce time and user actions from discovery to confirmed Take and from Take to both wallets Filled. Preserve completion, safety and recovery as history and concurrent work grow. Report the slowest cases and costs on each device, including network calls and peak memory. |

### Subsystems

For each affected row, check the target and the cost another subsystem could
bear. For timing, effort and resource use, lower is better at equal outcomes.
For completion, coverage and compatibility, higher is better. Target no
regression against the matched baseline. A zero or 100% target applies to
every relevant scenario tested. An untested scenario has unknown status.

| Subsystem | Success measure | Check for harm elsewhere |
| --- | --- | --- |
| Order book | 100% agreement with the newest valid eligible heads in controlled snapshots. Zero stale sends, expired accepts or resurrected cancellations. Measure refresh to usable book in ms. | Delay or omit a relay reply, fill the cache and race a retry. Count eligible orders still discoverable through surviving relays and check publication at dispatch. |
| Settlement | Both legs have verified mint evidence in every fill. Measure completion rate, Take-to-Filled time and logical private messages per happy-path swap (target 3). | Check both wallet deltas, remaining claim/refund time and recovery after each interruption. Count retries and mint calls separately. |
| Recovery | Every eligible claim/refund succeeds exactly once after restart, disconnect and restore. Measure time to spendable funds and manual steps. | Check repeat recovery, lost acknowledgements and peer absence for duplicate effects, lost history or extra disclosure. |
| Wallet | Zero balance discrepancy in integer units per mint. Zero spends of unavailable proofs or duplicate credits per request. | Reconcile after concurrent tabs, failed writes and restarts. Verify fees, reserved value and restored outputs. |
| Communication | Every required message reaches its intended recipient under supported fallback conditions. Zero invalid accepts or duplicate effects. Measure delivery ms and attempts. | Compare bytes, authenticated socket-seconds, reconnects and immediate closes per trade. Check recovery and explicit shutdown independently. |
| Storage | All acknowledged writes, unresolved journals and idempotency bindings survive restart and migration. Zero stale overwrites. Measure read/write ms and stored bytes. | Test interrupted commits, concurrent writers and full admission budgets. Existing recovery must remain writable. |
| Interface | All scripted tasks show the correct terms, status and next action. Zero misleading success states or unintended approvals. Measure task completion, actions and input-to-feedback ms. | Check stale data, double taps, reloads and pending outcomes against actual ledger state. Distinguish rendered feedback from settlement. |
| Architecture | Preserve all supported compatibility cases. Count mandatory services, runtime dependencies, protocol steps and synchronization points added or removed. Target zero unjustified additions. | Record user benefit and maintenance cost for each addition. Test one and two mints, required capability failures and compatible optional omissions. |
| Verification | Map each critical guarantee to a runnable check. Target zero new skips, zero unresolved safety counterexamples and detection of every deliberately broken guard tested. | Report checks run / applicable, bounds, surviving mutations, untested paths and CI time. Replay model failures in code. Run the [order retry replay](docs/verification/order-retry.md) in CI. |

### Compare a change

1. Before testing, name the user outcome, the metric expected to improve,
   the affected rows and the most plausible harm to another row. Record the
   baseline and candidate revisions or build hashes. Define start and stop
   events, timeout and acceptable measurement noise up front. Use repeated
   baseline runs to estimate noise. Safety violations have zero tolerance.
2. Alternate matched runs with the same device, workload, network conditions
   and failure schedule. Separate cold and warm runs, buy and sell, one and
   two mints, and simulated and live results. For scale changes compare a
   small profile, the [120-record workload](docs/performance/2026-12-28-browser-history.md)
   and the affected [capacity boundary](src/core/resource-limits.ts).
3. Use the [comparison table](.github/pull_request_template.md). Report
   absolute deltas in native units, counts with denominators, sample size,
   median and range. Include p95 when supported by the sample. Show failed
   and timed-out attempts alongside successful timings. Use redacted evidence.
4. **Block** a change that violates a constraint. **Report a trade-off** when
   any other measure reproducibly worsens beyond baseline variation. Show
   who pays and how much. **Mark inconclusive** when evidence is missing,
   noisy or mixed. **Claim an overall improvement** only when the user
   outcome improves and affected guarantees and other measures hold.

For example, the [relay experiment](docs/performance/2026-10-11-relay-waits.md)
lowered median swap time but improved only two of four matched pairs per
topology. The speed benefit was inconclusive. A single verified stale send
would independently fail the order-book criterion.

## Implementation and validation

- Run `npm run check` before submitting changes. For each optimization, test
  the guarantee most likely to regress. See [design checks](CONTRIBUTING.md#design-checks)
  for local privacy checks, CI coverage and release evidence.
- Before relying on a cache affecting money or verification, run at least
  1,000 adversarial cases per affected path against fresh validation and
  expected outcomes. Cover stale, changed and missing inputs, recovery and
  retries. Keep counterexamples as regression tests and rerun after fixes.
  Passing the cases is a minimum check. Preserve all financial guarantees.
- When a race is found, vary the ordering of reads, acknowledgements,
  retries and sends, including empty relay responses and a full cache.
  Use bounded model checking for high-impact interleavings, replay traces
  against the implementation and verify the check catches a deliberately
  broken guard. Record the bounds and keep unresolved findings visible.
  See the [order retry counterexamples](docs/verification/order-retry.md).
- Keep recovery available through reviewed storage and network adapters.
  When lint blocks a legitimate recovery flow, test the flow and narrow the
  rule while preserving checks against disclosure.

- Treat old worktrees and experiment branches as historical drafts, not protocol
  requirements. Keep only measured improvements that serve the current simple
  three-message swap; accepted and rejected decisions are consolidated in
  `docs/performance/consolidation.md`.

- Distinguish protocol requirements, deployment policy and environmental
  assumptions. Default compatibility accepts an absent optional NUT-06 `time`
  field. Admission budgets count unresolved work; completed financial history
  and idempotency receipts remain durable without lifetime operation quotas.
- Record validation against the tested revision and reopen findings when new
  evidence contradicts closure. Release readiness requires fresh real-browser
  settlement and successful mint WebSocket notifications under production CSP.

- Keep configured mint HTTPS and WSS origins paired in the page CSP. Validate
  new transports under the deployed CSP, including a successful subscription
  notification; a successful HTTP fallback alone does not validate WebSockets.

- Settlements may use one mint or two. A cross-mint test requires distinct mint
  URLs and keysets. Every participating mint must advertise and correctly
  implement NUT-07 and NUT-14, including retrieval of the spent proof's
  preimage witness.
- Use the order-authority key only for rendezvous and acceptance; use fresh,
  persisted per-reservation keys for bearer-material messages (ADR 0003).
- Bind each private message to protocol version, network, order ID, session ID,
  expiry, the mint/keyset identity for each settlement leg, negotiated terms,
  and transcript hash.
- Never expose an `nsec`, private key, spendable proof, wallet backup, or
  unreleased preimage in commands, fixtures, logs, screenshots, or docs.
- Publish with test keys only; verify the signer first, then record relay URLs,
  acknowledgements, and event IDs.
- Negative tests must cover replay, expiry, wrong mint/unit, already-spent proof,
  duplicate reservation, disconnect, mint outage, and mid-swap abort.
- `nostr-tools@2.23.3` NIP-17 unwrap only decrypts; validate both signatures,
  both kinds, tags, rumor hash, recipient, and seal/rumor author match yourself.
- Granola is privacy-first: use ephemeral per-reservation keys and Cashu's
  blinded-signature model so relays and counterparties learn as little as the
  protocol requires.
- Public Nostr data is an ephemeral order-book rendezvous, not a transaction
  ledger. Do not add receipt histories, bearer material, payment proofs,
  preimages, or unnecessary identity/linkability metadata to public events.
