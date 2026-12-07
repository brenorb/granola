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
- Browser data is local. Download a full recovery backup to preserve wallet
  funds, pending funding/imports and swap keys/journals. A wallet-token export
  alone cannot recover a pending swap. Anyone with a full archive controls its
  funds and identities; keep the file private.
- Browser writes require Web Locks so every tab coordinates mutations of the
  same profile. When unavailable, writes fail before they begin. Use HTTPS and
  a browser that supports Web Locks.
- Wallet proofs, funding preparation, proof reservations, order signing keys
  and private trade/import journals use AES-GCM with non-extractable local
  profile keys. Legacy plaintext migrates under the store lock; Granola checks
  the durable encrypted copy before removing the old record and retries
  interrupted cleanup. This protects stored plaintext records; trusted-origin
  code can still access the profile, and deleting site data destroys its keys.
- IndexedDB version 3 closes incompatible version 1/2 tabs before migration and
  refuses older clients reopening the same profile. Reload old tabs to upgrade;
  rolling back application code does not downgrade the wallet database. Cleanup
  compares and deletes plaintext in one transaction. If plaintext and ciphertext
  differ, operations, backups and erasure stop while both copies remain intact.
  The public API displays `Private storage migration conflict; preserve this profile`.
  Preserve that profile for recovery; automatically combining proofs can revive
  spent inputs.
- Funding and token imports persist exact output preparation before spending or
  issuance. Imports commit wallet credit and completion receipts atomically,
  and reload attempts saved pending imports. Recovery requires intact profile
  data/keys and mint restore support. Full recovery archives preserve that exact
  state, and can be restored atomically into an empty profile. Stop the original
  profile first; deadlines and mint availability still apply.
- Funding and imports have no lifetime operation-count limit. Completed funding
  records and import receipts remain available for idempotency without consuming
  the eight-pending-operation allowance or pending-work byte budget. New
  preparations still have payload limits, and pending operations still reserve
  recovery capacity. Actual browser storage capacity remains finite.
- Completed trades, idempotency bindings, committed order publications and
  order-authority keys have no lifetime count ceiling. Trade admission counts
  unresolved sessions and reserves their recovery capacity; publication
  admission counts uncommitted work. Completed material is preserved for
  retries/recovery, and keys are retired only through explicit existing actions.
- Wallet erasure blocks unresolved obligations. Full profile deletion shows
  obligation counts and requires typed confirmation. With unresolved state, it
  also requires a freshly downloaded matching recovery archive and a
  profile-specific confirmation. Changed state makes an older backup ineligible
  for the override. Clearing site data outside Granola bypasses these guards.

Use `?wallet=maker` and `?wallet=taker` for two isolated actors.
