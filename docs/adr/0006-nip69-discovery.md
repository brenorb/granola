# ADR 0006 · Optional NIP-69 discovery on testnet

Proposed. The [NIP-69 draft](https://github.com/nostr-protocol/nips/blob/master/69.md)
can index a subset of [ADR 0001](0001-nostr-order-events.md) orders.
The latest valid kind 30078 head remains the sole authority. Never initiate
a reservation, update an order book or infer a payment from kind 38383.

| Input | Supported | Exclude |
| --- | --- | --- |
| Market | sat base, usd quote in cents, either maker side | Other units, reversed markets, ambiguous fiat precision |
| Network | Explicit testnet policy for a known HTTPS mint serving both units | Inferred networks, mainnet, cross-mint and multiple acceptable issuers |
| Keysets | Check actual authorized keysets and fees in the normal Granola flow | No claim about liquidity, active keysets or availability from the mirror |
| Price | Existing integer cents per BTC times sats divisible by 100,000,000 | Truncation, floating point and deferred API pricing |
| Size | Fixed original sat amount and exact two-decimal USD total | Partial execution and amount ranges |
| Lifetime | Source timestamp up to the exclusive order deadline | Future timestamps, stale reservations and expired orders |

## Wire contract

Use the same ephemeral order key and source timestamp. The d tag is the
order UUID. Use k for maker buy/sell, f USD, amt for sats and fa for the USD
total. Cashu is the payment method and cashu the layer. Network is testnet.
There is no separate premium or security bond, so both are zero. This makes
no claim about a market-price comparison or mint fees. Both expires_at and
expiration carry the original deadline. Platform y is granola and z is order.
Content is empty. The source is a nostr URI for the canonical address without
relay hints. The e tag identifies only the current public projection.
No reservation ID, proposal ID, counterparty, mint URL, keyset, payment
proof or stable maker identity is copied. Linking the two public events and
their timing increases visibility. Publish only to explicitly approved relays.

Open and released orders map to pending, reserved to in-progress, filled to
success and canceled to canceled. Expiry uses both deadline tags, with no
post-expiry publication. Stop showing mirrors at the deadline even when a
relay retains them. A consumer must understand the Cashu profile.

## Opt in and retry

The adapter is off by default. After canonical publication the caller may
pass the signed head, its order signer, an approved relay port and a live
DiscoveryScope to publishDiscovery. The scope must return the current verified
head ID for that exact address and the approved testnet mint. Return undefined
on lost consent, unknown state, unavailable policy or a failed network check.
Never derive network approval from an order or untrusted relay tags.
Supply Unix seconds from the active clock. Recheck on every dispatch via
the relay port's beforeSend hook. Do not put mirrors in the settlement outbox.

Replace at the same kind, author and d. On failure leave the canonical
operation untouched. Retry only from the latest verified projection with
fresh consent. Equal timestamps may leave a stale relay winner. Do not bump
the timestamp or advertise a second identity to resolve that race. Skip the
stale result, even if this costs discovery until the next replacement.

Resolve source with the existing order reader and select the newest valid
head using ADR 0001. Pass that head and the mirror to resolveDiscovery.
The second signature, exact tag set, source ID and local scope must all
agree. A missing, conflicting or superseded source blocks discovery.
Continue only with an eligible open canonical order through the existing
Granola Take flow. Private coordination and recovery are unchanged.

## Reproduce

Use a fresh, empty local relay and no real mint. Start
`nak serve --hostname 127.0.0.1 --port 48971` in one terminal and run
`node --import tsx scripts/check-nip69.ts` in another. A standard Nostr
subscription filtered by kind, currency, status and document type should
see one of two synthetic orders. The second requires fractional cents.
The script reports the relay, acknowledged IDs and count. Shut down that
disposable relay after the check. This tests wire discovery only.
