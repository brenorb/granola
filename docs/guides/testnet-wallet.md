# Testnet wallet notes

Granola’s browser wallet is a test harness, not a production wallet.

Wallet load/save and public balance views share semantic validation: pockets have
canonical mint/unit identities, proof fields are complete, and proof secrets are
globally unique. Repeated exact imports are idempotent; changed proof data or a
secret reused in another pocket is rejected. Invalid snapshots remain stored for
recovery instead of being silently normalized or counted toward the balance.

- `https://testnut.cashu.space` is the configured default fake mint. Granola
  checks supported issuance methods and units at runtime.
- `https://testnut.cashudevkit.org` is the configured USD test mint. Its current
  fees and capabilities are checked at runtime.
- The public build rejects every other mint before network access; this fixed
  allowlist matches its Content Security Policy.
- Tokens are unbacked and have no monetary value.
- `eur` balances can be displayed and imported when a token uses that unit,
  but EUR funding is not offered by the current UI; importing a unit does not
  establish that a configured mint currently supports issuing it.
- A mint’s active keysets do not prove that a unit is mintable. Granola reads
  the NUT-04 method/unit list and its minimum/maximum amounts.
- Browser data is local. Clearing site data destroys any proofs not copied into
  a bearer backup.
- Browser writes require Web Locks so every tab coordinates mutations of the
  same profile. When unavailable, writes fail before they begin. Use HTTPS and
  a browser that supports Web Locks.
- Wallet proofs, funding preparation, proof reservations, order signing keys
  and private trade/import journals use AES-GCM with non-extractable local
  profile keys. Legacy plaintext migrates under the store lock; Granola checks
  the durable encrypted copy before removing the old record and retries
  interrupted cleanup. This protects stored plaintext records; trusted-origin
  code can still access the profile, and deleting site data destroys its keys.
- Funding and token imports persist exact output preparation before spending or
  issuance. Imports commit wallet credit and completion receipts atomically,
  and reload attempts saved pending imports. Recovery requires intact profile
  data/keys and mint restore support; deleting the profile removes that ability.

Use `?wallet=maker` and `?wallet=taker` for two isolated actors.
