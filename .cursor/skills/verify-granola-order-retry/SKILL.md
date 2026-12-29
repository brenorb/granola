---
name: verify-granola-order-retry
description: "Recheck Granola publication races when changing order retries, relay acknowledgements, cancellation, cache limits or the final send."
---

# Verify order retries

Once the service has processed a verified cancellation acknowledgement, an
older publication must never start a relay send. Otherwise a relay can receive
an obsolete listing even though local storage shows the cancellation.

## Reproduce

From the repository root use Node 24 with the locked dependencies. This
offline replay uses generated signing keys, an in-memory outbox and a fake
relay. A send after an acknowledgement exits 1. A missing checkpoint or unexpected
failure requires investigation.

```sh
node --import tsx .cursor/skills/verify-granola-order-retry/replay.mjs
```

Set `TLA2TOOLS` to the official TLA+ 1.7.4 jar and `JAVA` to Java 17. The
repository runner checks the jar hash and stops at the first violation.

```sh
bash scripts/verification/check-model.sh .cursor/skills/verify-granola-order-retry/model/OrderRetry.tla
```

Read every result with pstack `/statechart` using the adjacent view. Check
each shortest path against [the report](../../../docs/verification/order-retry.md).
All five invariants must hold. The four pre-dispatch cases must block.
The control with an acknowledgement after dispatch must send.

## Source mapping and bounds

Source sync commit `14a759a0f2ace8d63c66d3a3bfa851f9fa54b07a`.
Checked 2026-12-28 with 18 states and 24 transitions.

| Step | Implementation | Blob |
| --- | --- | --- |
| Setup | `src/api/order-api.ts` publishOrder, retryOrderPublication, cancelOrder, publishNextStage | `6bd011cefb65604b11373c5470ca66adf085576a` |
| RecordAck | `src/order/service.ts` publishNextStage and rememberActionHead, with and without capacity | `6609ba4ef73e13c94d79962742265249b07e45ff` |
| SelectHead, HandOff | Same service, currentProjection after parsing and synchronous beforeSend in publishNextStage | Same blob |
| Blocked | `src/order/pending-publications.ts` begin before validation, observe even at capacity, assertCurrent before dispatch | `92173101dd8fb13ed64ab2dc43464f9f5b43b78c` |
| Send | `src/nostr/relay.ts` publish rechecks after ensureRelay, immediately before connection.publish | `d6d92747bc81208d13736c2f4abd27b1d13af4f9` |
| Replay postcondition | `src/storage/order-outbox.ts` recordProgress keeps the later revision | `a94e4b33c3a9116fa41453a1e0d41c5196d7c5b5` |

One service, one target order, two signed revisions, one pending open
attempt, a successful retry and one pending cancellation acknowledgement.
Other addresses occupy either all slots or none. Empty query, stable policy,
one representative connection, no expiry or restart. Stop at dispatch or refusal. The model assumes valid
signatures and abstracts setup and outbox persistence. The replay exercises
those paths. Neither establishes relay replacement, settlement or fund loss.

## Recheck changes

Compare the current files with the recorded blobs using `git hash-object`.
Check the await boundaries and the replay's synchronous observation of
`rememberActionHead`. Confirm the cancellation is processed before any stale
send. If the trace diverges, inspect the actual ordering before revising the
model. Keep the safety rule when a fix changes the allowed transitions.

In a disposable copy disable the throw in `PendingPublications.assertCurrent`.
All four pre-dispatch scenarios must now send. With `--mutant` the runner
must report a violation. Inspect all four broken safety rules with pstack
`/statechart` and `Broken = TRUE`. Restore the copy and rerun both checks.
Update the sync commit and blob IDs only after validating the mapping.
Use pstack `/maintain-formal-verification-skill` after drift.
