# Granola agent notes

- Treat old worktrees and experiment branches as historical drafts, not protocol
  requirements. Keep only measured improvements that serve the current simple
  three-message swap; accepted and rejected decisions are consolidated in
  `docs/performance/consolidation.md`.

- Distinguish protocol requirements, deployment policy and environmental
  assumptions. Default compatibility must accept optional mint metadata being
  absent. Admission budgets count unresolved work; completed financial history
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
