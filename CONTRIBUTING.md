# Contributing

1. Read the [protocol specification](docs/protocol%20spec%20v0.1.md) and
   [security invariants](docs/protocol/security-invariants.md).
2. Keep protocol changes minimal, typed, and covered by a focused test or safe
   deterministic vector.
3. Never commit private keys, spendable proofs/tokens, wallet backups,
   unreleased preimages, relay credentials, or raw private message payloads.
4. Run `npm run check` before opening a change.
5. If a wire field, tag, hash domain, message type, or settlement rule changes,
   update the normative spec, schemas, vectors, and changelog together.

Architecture decisions belong in `docs/adr/` as rationale. The normative
contract belongs in the protocol specification.

## Design checks

The [design principles](AGENTS.md#design-principles) apply to optimizations too.
Add a regression test for the guarantee at risk. For example, change verifier
policy between two identical order reads and check both display and publication.

- `npm run lint:privacy` is the quick local check. It scans application code in
  `src/` for direct console and debugger use, browser storage and network APIs.
  It reports locations without printing the source. Review data flowing through
  allowed adapters, dependencies, dynamic access and connection timing separately.
  Recovery ports can expose their own methods. Keep direct browser access in
  reviewed adapters. Change the lint rule with a recovery regression test if
  it blocks a necessary restore path.
- `npm run check` includes the [order retry replay](docs/verification/order-retry.md),
  that scan, the full test suite, type checking and a production build. Focused tests and new skips fail the run. The three existing
  [trade-session exceptions](scripts/verification/no-new-skips.mjs) cover transcript
  hashes, settlement bindings and reservation evidence. Remove each exception
  when its test is restored. Use `npm test -- <path>` for targeted runs.
- Run `npm test -- -t '1,024'` to repeat the five offline stress tests for
  signatures, policy changes, cancellation replay, maker identities and
  encrypted journals. These repeatable scenarios include related variations.
  They do not estimate the probability of a loss.
- Pull requests, the merge queue and Pages use the same command. Require
  **Granola checks** on the protected branch to block merges on failure.
  Review changes to the checks themselves and any proposed change to a core
  guarantee with Breno.

For inbox changes, run `npm run probe:inbox` with disposable keys. Check that
ordinary events need no payment or proof of work. Verify recipient readback
and exclusion of another authenticated key. Confirm delivery with two isolated
browser wallets in both directions. A single event can pass a relay's
admission policy by chance.

Release evidence still requires a fresh real-browser settlement and a successful
mint WebSocket notification under production CSP on the tested revision.
