# Order publication after cancellation

**Fixed · December 28, 2026.** Before the fix, an older open event reached the
in-memory relay after the order service had processed the cancellation
acknowledgement. In both cases, the outbox retained the canceled state.
The checks stop at dispatch. They establish neither acceptance by a live
relay nor a completed trade or loss of funds.

## What happened

The first attempt to publish an open order waits for a relay query.
A second attempt succeeds and the maker cancels. The old query returns
nothing. The order service must prevent an obsolete send even if another
operation finishes between checks or the public book is full.

| Rule | Shortest path from the pending query | Original API replay |
| --- | --- | --- |
| `NoOvertakenSend` | 1. Empty reply. 2. Position check allows sending. 3. Cancellation acknowledged and retained. 4. Older event sent. | Reproduced |
| `NoForgottenCancellation` | 1. Cancellation acknowledged while unrelated orders fill the cache. 2. Empty reply. 3. Position check allows sending. 4. Older event sent. | Reproduced |
| `SelectedCancellationBlocks` | With room in the cache, the acknowledgement arrives before selection. The position check sees the cancellation. | Blocked as required |

The lesson for [design reviews](../../AGENTS.md#design-principles) is to check
the guarantee at the last point where the user can still be protected.
Keeping local history correct cannot retract an event already sent.
The service registers each attempt before its first await. A verified
newer head invalidates outstanding attempts for that address even when
the public cache cannot accept it. The service checks again synchronously
at handoff and the relay client repeats that check after connecting, just
before each write. A timeout prevents a later write. No lock spans network
I/O. Receipt persistence and recovery remain available at capacity.

## Evidence and limits

The [pstack verification skill](../../.cursor/skills/verify-granola-order-retry/SKILL.md)
records the source revision, blob IDs and rerun instructions.
TLC 1.7.4 distribution, Java 17 and pstack `/statechart` explored 18 states
and 24 steps for one order, one service, two revisions, an empty response and
two cache conditions. The chart merges equivalent labels and hides terminal
self-loops. The [model](../../.cursor/skills/verify-granola-order-retry/model/OrderRetry.tla)
covers scheduling through dispatch. It excludes restart, expiry, changing
verifier policy and live network behavior.

The [API replay](../../.cursor/skills/verify-granola-order-retry/replay.mjs)
uses the actual outbox repository over in-memory storage and generated test
keys. All four pre-dispatch cases block. The positive control sends before
the acknowledgement. Disabling the guard in a disposable copy allowed all
four obsolete sends and made the replay fail. The model mutation
(`Broken = TRUE`) violated both original rules, `SelectedCancellationBlocks`
and `NoStaleHandoff`. The unmodified model passed all five invariants,
including `NoSpuriousBlock`, without a deadlock. The separate Orders model
passed across 10,772 states. CI runs the API replay in `npm run check`.
The service suite also races 1,024 delayed attempts against acknowledged
cancellations and action queries. These checks are scoped to one service.
They cannot retract a write that began before the acknowledgement.

```sh
node --import tsx .cursor/skills/verify-granola-order-retry/replay.mjs
```

To regenerate the chart, set `PSTACK_STATECHART` to the pstack statechart
entry point and use the Java and TLC settings from the linked skill.

```sh
model=.cursor/skills/verify-granola-order-retry/model
scratch=$(mktemp -d)
cp "$model"/{OrderRetry.tla,OrderRetry.cfg,view.mjs} "$scratch/"
node "$PSTACK_STATECHART" "$scratch/OrderRetry.tla" --view "$scratch/view.mjs" --out "$scratch/result"
```

## Statechart

```mermaid
---
title: "Can an open order retry leave after its cancellation is acknowledged?"
---
stateDiagram-v2
  s0: Awaiting query
  s1: No cancellation selected
  s2: Awaiting query #183; cancellation retained
  s3: Awaiting query #183; cancellation outside cache
  s4: No cancellation selected #183; cancellation retained
  s5: Cancellation selected
  s6: Relay connecting
  s7: No cancellation selected #183; cancellation outside cache
  s8: Stale retry blocked
  s9: Relay connecting #183; cancellation retained
  s10: Open order sent
  s11: Relay connecting #183; cancellation outside cache
  [*] --> s0
  s0 --> s1: Relay returns nothing
  s0 --> s2: Cancellation ACK [space available]
  s0 --> s3: Cancellation ACK [cache full]
  s1 --> s4: Cancellation ACK [space available]
  s1 --> s6: Hand off to transport
  s2 --> s5: Relay returns nothing
  s1 --> s7: Cancellation ACK [cache full]
  s3 --> s7: Relay returns nothing
  s4 --> s8: Stop before relay handoff
  s5 --> s8: Stop before relay handoff
  s6 --> s9: Cancellation ACK [space available]
  s6 --> s10: Write to relay
  s7 --> s8: Stop before relay handoff
  s6 --> s11: Cancellation ACK [cache full]
  s9 --> s8: Stop at connection
  s11 --> s8: Stop at connection
```
