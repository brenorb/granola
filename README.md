# Granola

Granola is a decentralized exchange layer on top of Cashu. It connects Cashu
wallets across mints and coordinates atomic swaps over Nostr. Nostr carries
public orders and private coordination; Cashu mints issue and settle the ecash.
Granola adds no custodian or additional settlement party.

> **Status:** testnet proof of concept. Use Testnut only; do not use real funds.

The implementer-facing contract is the [protocol specification v0.1](docs/protocol%20spec%20v0.1.md).
The ADRs remain background rationale.

## Protocol flow

The same hash links both Cashu legs. One participant claims the first leg and
reveals the preimage; the counterparty uses that preimage to claim the second
leg. Nostr is the rendezvous and coordination layer, not a transaction ledger.

```mermaid
sequenceDiagram
    actor Alice
    participant Nostr
    actor Carol
    participant Mint

    Alice-->>Nostr: Generate new \n ephemeral PubKey
    Alice->>Nostr: Publish Order

    Nostr->>Carol: Reads kind 30078 order projections
    Carol-->>Nostr: Generate new \n ephemeral PubKey
    Carol->>Alice: Sends DM \n with pay request \n via Nostr
    Alice->>Carol: Generates H\n sends HTLC_c to PubKey
    Carol-->>Mint: Verify HTLC_c
    Carol->>Alice: Sends HTLC_a with the same H
    Carol-->>Mint: Subscribe \n to HTLC_a
    Alice->>Mint: Swaps HTLC_a token revealing preimage
    Mint-->>Carol: State change with preimage
    Carol->>Mint: Swaps HTLC_c token
```

The diagram compresses the mint side into one participant. A settlement may
use one mint or two; in the cross-mint case, each leg is verified against its
own mint and keyset. The protocol's recovery path is bounded by the negotiated
locktimes and refund conditions.

## Testnet wallet

The static wallet runs entirely in the browser with `@cashu/cashu-ts`. It can
mint Testnut `sat` and `usd` tokens, receive encoded Cashu tokens, show
balances by unit and mint, download explicit bearer backups, and expose the same
operations to agents through `window.granola`.

The page also verifies and displays a public, issuer-specific SAT/USD Nostr
order book with an exchange-style best bid, best ask, and spread. Test makers
can sign and publish limit orders priced in integer cents per BTC through the
UI or agent API. Quote settlement truncates to whole cents without changing
the requested SAT amount.

```bash
npm ci
npm test
npm run dev
```

Run `npm run benchmark:nip17-profile` to print the happy path's click-to-wallet
time, Cashu time, non-mint coordination time, action totals, and private relay
operation counts. The profiler uses deterministic in-memory test keys and never
prints messages, proofs, preimages, or private keys. Prefix the command with
`GRANOLA_FAKE_RELAY_MS=25` to add a controlled delay to every simulated relay
operation.

Open `http://localhost:5173/`. One page supports both sides of the exchange:
publishing an order creates an ephemeral maker role for that order, while
taking an order creates an ephemeral taker session. The same browser wallet can
hold both roles concurrently without a reload. The optional `?wallet=<name>`
query is only a local storage namespace for isolated test fixtures; it does not
select a maker or taker role. Follow the
[manual shared-page testnet tutorial](docs/guides/manual-testnet-swap.md) to
reproduce the demonstrated swap. The
[agent API](docs/guides/agent-api.md) documents exact amounts, trust prompts,
and the methods that can return bearer material.

Production builds use `npm run build` and write the static site to `dist/`.

### Header profile npub

The header shows a compact, copyable npub for the active local wallet profile.
It is stable across reloads and isolated between `?wallet=maker` and
`?wallet=taker` (both profiles still support maker and taker on the same page).
Its secret is stored through the existing encrypted IndexedDB driver; only the
public NIP-19 npub reaches the header or clipboard. A denied clipboard operation
reveals a selectable public value for manual copying.

This is a local profile identifier, not the order-authority or reservation inbox
key. It is not published to relays or included in trade messages. Orders and
reservations retain their independent keys from ADR 0003. Resetting the full
browser profile creates a new identifier; wallet-proof backups do not export this
profile identity.

## What the protocol treats as authoritative

- Public Nostr events advertise orders and support rendezvous; they do not
  contain proofs, preimages, private keys, or other spendable bearer material.
- Private Nostr messages bind the reservation, settlement terms, mint/keyset
  identities, expiry, and transcript so a message cannot be replayed in another
  session.
- Cashu mint observations decide whether each leg was accepted. A spent proof's
  verified witness supplies the shared preimage needed to claim the other leg.
- Fresh per-reservation keys and a bounded timeout/refund path contain peer
  disconnects and mint outages.

Atomic settlement still depends on the participating mints honestly enforcing
the advertised Cashu capabilities and remaining reachable during the settlement
and recovery windows. See the [security invariants](docs/protocol/security-invariants.md)
and [Cashu HTLC ADR](docs/adr/0004-cashu-htlc-settlement.md) for the exact
assumptions and failure boundaries.

## Documentation

- [Manual shared-page testnet swap](docs/guides/manual-testnet-swap.md)
- [Browser agent API](docs/guides/agent-api.md)
- [Testnet wallet notes](docs/guides/testnet-wallet.md)
- [NIP-17 coordination latency report](docs/performance/nip17-latency.md)
- [SDK boundary](docs/guides/sdk.md)
- [Protocol specification v0.1](docs/protocol%20spec%20v0.1.md)
- [Full documentation index](docs/README.md)
