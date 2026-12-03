# State machine verification review — December 3, 2026

Reviewed main at `b12b9a3d47a868f1f67c427dc446697b0d6a4487` against
the source revisions recorded by all seven verification skills. The review
inventoried every checked-in TLA+ module, configuration, skill, flow view,
generated chart, and checker report under `.cursor/skills` and
`docs/verification`, together with `scripts/verification/check-model.sh`.

The changes since the recorded source revisions are the funding fix
`f918068` and the independent async work in `b12b9a3`. The intervening
verification commits change the artifacts. The earlier canonical URL change
affects page metadata.

## Source reconciliation

| Subsystem | Outcome | Source changes reviewed | Verification action |
| --- | --- | --- | --- |
| Settlement | In sync | Wallet/reservation reads overlap inside the wallet lock. Writes, claim cutoffs, spend evidence and refund decisions keep their dependencies. | Keep the model and bounds. Advance the source revision after rechecking. |
| Messages | In sync | Inbox discovery and terms hashing overlap. Body construction is synchronous. The envelope is still staged before delivery, and successful fallback still persists its route. | Keep the model. Hashing and discovery internals are abstracted. |
| Orders | In sync | Projection parsing now uses batches of at most 32, with input order retained and complete-snapshot selection. Retention reuses validated event/record pairs. Authority and pending-publication reads overlap. | Add the new parsing and retention functions to the source mapping. Keep the head-selection model. |
| Cashu | In sync | Token commitment is computed during fresh mint validation. Wallet/reservation reads overlap under the shared lock. Wallet save still precedes reservation release. Funding recovery and its atomic commit are unchanged since their recorded revision. | Keep both invariants and current bounds. |
| Storage | In sync | The funding fix introduced `transact` and `setMany`. Session compare-and-swap and external-result compatibility gates are unchanged. | Map the new transaction boundary and identify Cashu as the owner of the funding atomicity check. |
| Transport | Updated | Relay subscription starts run concurrently and use `Promise.allSettled` before closing acquired subscriptions and zeroizing retained AUTH keys. Socket/capability lookup and probe operations also drain concurrent branches. | Add `SubscriptionStartup` with two independently completing relay starts and failure cleanup. Keep the existing generation/reconnect model. |
| Browser | In sync | Funding selects a saved recoverable quote and reports success from `walletCredit`. Refresh coalescing and the settlement runner are unchanged. | Document delegation of funding behavior to the Cashu model and funding chart. |

The previous transport check passed because it represents one subscription and
abstracts its startup work. It gave no evidence about the new concurrent-start
cleanup. The added model makes that dependency explicit. All source sync
revisions now point to the reviewed commit.

## Check results

All eight subsystem models and four flow models pass with TLC 1.7.4 and Java 17.
The new startup model also has a checked terminal stutter and passes the
deadlock check. Existing subsystem configurations disable deadlock checking and
establish their configured safety invariants.

| Model | Distinct reachable states | Configured invariants |
| --- | ---: | --- |
| Browser | 6,794 | DirtyRefreshSchedulesRead |
| Cashu | 97 | WalletResultAppliedOnce, FundingCommitIsAtomic |
| Messages | 110 | DiscoveredRouteIsSaved |
| Orders | 10,772 | HeadNeverRegresses |
| Settlement | 620 | FilledNeedsEvidence |
| Storage | 424 | NoStaleFinancialMerge |
| Transport | 2,388 | StoppedGenerationStaysStopped |
| SubscriptionStartup | 14 | CleanupDrainsStarts |
| FundWallet | 9 | IssuedQuoteHasWalletCredit |
| PostOrder | 8 | ConfirmedOrderHasAck |
| RecoverSwap | 30 | RefundNeedsFreshUnspent, ReleaseNeedsAppliedRefund |
| TakeOrder | 18 | FilledNeedsBothSpends |

Each deliberately broken subsystem model still produces its expected invariant
violation, including the separate funding atomicity variant. Nine implementation
mutation checks pass on clean source, fail on the broken source, and pass after
restoration in disposable copies.

| Implementation regression | Deliberate break caught |
| --- | --- |
| Settlement planner | Skip observation of the unconfirmed offered leg |
| Message effects | Keep the old relay list after fallback discovery |
| Order service | Drop the retained newer head when an old relay event arrives |
| Wallet reconciliation | Change the wallet on an already-applied exact-output retry |
| Coordinator merge | Bypass snapshot/action/fingerprint compatibility checks |
| Controller reconnect | Install a subscription after its generation stops |
| Refresh coalescing | Drop the second pass requested during a read |
| Concurrent subscription startup | Reject on the first failed sibling and leave the delayed successful connection unclosed |
| Funding commit | Write the credit marker separately before the wallet transaction |

The new model's deliberate failure reaches cleanup after one relay fails while
the other remains pending. With the corresponding fail-fast implementation,
the existing late-connection regression detects that the acquired subscription
was never closed. Restoring `Promise.allSettled` makes it pass again.

The full application suite reports **476 passed and 7 skipped** in 52 files.
TypeScript type-checking passes. This review uses local fake transport and mint
regressions. Live USD Testnut recovery remains outside the evidence gathered
here.

## Scope and reproducibility

These are finite model checks with implementation regression evidence.
There are no checked-in proof-assistant proofs or implementation refinement
proofs. Each invariant covers the bound and assumptions recorded in its skill.
The concurrency addition preserves every previous model and bound.

The startup check models two relay starts. Probe publication/readback draining,
socket plus NIP-11 cleanup, and the 32-candidate projection batches have
implementation regressions in `inbox.test.ts`, `inbox-relay.test.ts` and
`order/service.test.ts`. They are abstracted by the current models. More than
two starts, cryptography, network fairness, browser/CSP behavior, and arbitrary
numbers of concurrent sessions remain outside this review's formal bounds.

Set `TLA2TOOLS` to the pinned 1.7.4 release jar and `JAVA` to the Java binary.
From the repository root, run every checked-in model with:

~~~sh
for model in .cursor/skills/verify-granola-*/model/*.tla docs/verification/flows/*/*.tla; do
  bash scripts/verification/check-model.sh "$model" || exit 1
done
~~~

Run each subsystem model with `--mutant` to obtain the expected counterexample.
For the funding variant, copy `Cashu.tla` and `Cashu.cfg` to scratch and set
`BreakFunding = TRUE` in that copy. The skills list the implementation tests.

The four user-flow charts were regenerated with the pinned pstack runner and
compared with the checked-in charts and reports. Their user-visible transitions
are unchanged. The startup chart below hides terminal stuttering and internal
completion steps that keep the same label.

```mermaid
---
title: "Concurrent relay startup cleanup"
---
stateDiagram-v2
  s0: Starting relay connections
  s1: One relay failed#59; waiting for its sibling
  s2: Relay starts settled
  s3: Startup failed and connections closed
  s4: Both relays listening
  s5: Subscriptions stopped
  [*] --> s0
  s0 --> s1: A relay start finishes
  s1 --> s2: A relay start finishes
  s0 --> s2: A relay start finishes
  s2 --> s3: Close acquired connections and clear the AUTH key
  s2 --> s4: Both starts succeed
  s4 --> s5: Stop listening
```

To regenerate this chart, copy the startup model, config, and view into a new
scratch directory and run pstack `/statechart` there. Set `PSTACK_STATECHART`
to the installed skill's `scripts/statechart.ts` and use the same checker
environment as above.

~~~sh
scratch=$(mktemp -d)
cp .cursor/skills/verify-granola-transport/model/SubscriptionStartup.{tla,cfg,view.mjs} "$scratch/"
node "$PSTACK_STATECHART" "$scratch/SubscriptionStartup.tla" \
  --view "$scratch/SubscriptionStartup.view.mjs" --out "$scratch/result"
~~~
