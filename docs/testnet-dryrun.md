# Testnet dry-run (historical note)

This page used to carry a hand-copied transcript of a manual TTL check and
extend cycle performed on 2026-10-06 against Stellar testnet. The transcript's
contract ID, transaction hash, ledger numbers and log lines could not be
re-derived or replayed from anything stored in this repository, so it has been
removed rather than kept as unverifiable claims.

The reproducible replacement is [`docs/live-proof.md`](live-proof.md), generated
by `npm run live:proof`:

- it builds and deploys this repository's own contract (`testnet/counter`),
  so every recorded value belongs to a contract this repository controls;
- it records machine-checkable evidence under `evidence/run.json` (raw JSON-RPC
  requests and responses, unsigned and signed transaction envelopes, ledger
  numbers, transaction hashes, tool output);
- its hashes are recomputed offline from the stored envelopes by the Jest suite
  in `src/live-proof.replay.test.ts`, which also replays the recorded RPC
  responses through the tool with a fake `fetch`.

The earlier manual transcript's procedure (fund a fee payer, deploy a contract,
check, extend, re-check) is fully covered — and made verifiable — by that
script.
