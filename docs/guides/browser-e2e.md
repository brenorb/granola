# Real-browser merge checks

Run these checks with installed Google Chrome and Playwright. Set
`PLAYWRIGHT_MODULE` to the absolute path of an existing Playwright entry module
when it is not installed in the current Node resolution path. The migration
runner uses esbuild from the pinned `tsx` dependency.

```sh
npm run test:e2e:migration
```

This launches headless Chrome with native IndexedDB and Web Locks, production
CSP, an isolated browser context, and all external requests blocked. It bundles
the immutable plaintext main client at
`efa0c86fc1a2a28532d80dd232f59eac4543e86d` alongside the current source. Eight
scenarios check upgrade, interrupted cleanup, cold reload, old-tab writes,
rollback refusal, preservation of divergent credits through backup/reset,
transactional cleanup and an uncooperative tab blocking upgrade. Fixtures are
synthetic and cannot be spent. The runner prints a JSON report path.

Set `GRANOLA_MIGRATION_OUTPUT` to retain that report at a chosen path. Set
`GRANOLA_MIGRATION_HEAD_REF=75db3fe2dadde2cbd61586c2ecb8b7c671e013d9` to verify
the regression fails against the unfixed client. Baseline Git objects must be
available locally; fetch sufficient history when running from a shallow clone.

Then validate actual cross-mint settlement in both order directions:

```sh
npm run build
npm exec vite preview -- --host 127.0.0.1 --port 5183 --strictPort
# In a second terminal, with the preview still running:
GRANOLA_PROFILE_RUNS=2 GRANOLA_PROFILE_REQUIRE_WEBSOCKETS=1 npm run benchmark:live
```

The live runner funds isolated test wallets, verifies published test signatures
and relay acknowledgements, accepts only the matching order's trade confirmation,
checks three protocol messages, spent proofs, balances and reload persistence.
It requires successful mint subscription notifications under production CSP;
HTTP fallback alone does not pass. Capability failures retain sanitized HTTP
status or reachability evidence. No screenshots, HAR, raw frames, bearer proofs,
private keys or preimages are retained. Live service failures leave this merge
gate incomplete. `benchmark:e2e` runs in-process tests and is not browser evidence.
