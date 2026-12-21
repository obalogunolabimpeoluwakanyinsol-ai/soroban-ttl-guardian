# Claims audit

Every factual statement the top-level docs make about what this tool does, checked
against the code. Rows cite the file and symbol that prove them. Rows marked
**intended behaviour** describe policy or design intent that cannot be proven from
code (roadmap scope, response-time promises, network semantics); everything else was
re-verified against the source at the commit this document ships in. Rows that rest
on live network behaviour cite the recorded evidence in `evidence/run.json` and the
offline replay suite that re-checks it.

Re-verify this table whenever docs or behaviour change.

Key for evidence files:

- `types.ts` — config schema and runtime types
- `guardian.ts` — `TTLGuardian`
- `cli.ts` — Commander commands
- `output.ts` — run rendering and exit-code mapping
- `entrydecode.ts` / `keys.ts` / `txhash.ts` — raw entry decoding, key building, offline hash recomputation
- `logger.ts` — NDJSON logger
- `notifier.ts` — notifier interface and console implementation
- `evidence/run.json` + `src/live-proof.replay.test.ts` — recorded live proof and its offline replay

## README.md

| # | Claim | Status | Evidence |
|---|---|---|---|
| 1 | Watches Soroban contract instances and persistent storage entries and extends their TTL before archival | Verified | `guardian.ts` — `runOnce()` iterates `config.entries`, `processEntry()` checks each target and groups that contract's pending targets into one `extendTargets()` transaction; live run `extend-instance-code-key` in `evidence/run.json` records one transaction whose footprint carried all three keys |
| 2 | On TTL expiry the entry is archived, not deleted; restoration needs an on-chain transaction | Background fact about the Soroban network, not about this code | Describes Stellar semantics; the guardian itself never restores archived entries (`README.md` "Out of scope" row 16) |
| 3 | Package is not published to npm; build from source with `npm ci` + `npm run build`; CLI is `dist/cli.js` | Verified | `package.json` — `scripts.build` runs `tsc`, `bin["ttl-guardian"]` points at `dist/cli.js`; registry returns 404 (checked when this row was written) |
| 4 | `npm link` exposes the bare `ttl-guardian` command | Verified | `package.json` — `bin` field maps `ttl-guardian` to `dist/cli.js` |
| 5 | The README config example passes config validation | Verified | `src/readme.examples.test.ts` parses the README's json block, substitutes a run-time-generated secret and asserts `GuardianConfigSchema` accepts it and `loadConfig` loads it; `npm run check:readme-examples` runs the same schema check outside Jest |
| 6 | CLI commands `check`, `extend`, `run`, `key` with the flags shown (including `--code`, `--key`, `--json`, `--interval`) | Verified | `cli.ts` — the four `program.command(...)` definitions and their options; live scenarios `check-instance`, `check-code-entry`, `run-exit-code-*-…`, `run-json-output` and the `key` command exercised by the proof script's storage-key construction |
| 7 | Config reference table: every field, default and requirement listed matches the schema | Verified | `types.ts` — `GuardianConfigSchema` fields: `feePayerMinBalanceXlm` `.default(10)`, `ledgerCloseSeconds` `.default(FALLBACK_CLOSE_SECONDS)` (the constant is 5), `watchCode` `.default(true)`, `logFile` `.default('ttl-guardian.log')`; `entries` min(1) |
| 8 | `keys` omitted → only the contract instance (and code, when `watchCode`) TTL is watched; provided → instance plus each key | Verified | `guardian.ts` — `runOnce()` always processes the instance, adds the code target when `config.watchCode`, then loops `watchEntry.keys`; asserted by `src/guardian.features.test.ts` (`watchCode=false` and per-kind report tests) |
| 9 | Days ↔ ledgers conversion uses the configured `ledgerCloseSeconds` (default 5 s) and never wall-clock drift | Verified | `types.ts` — `ledgerCloseSeconds` `.default(5)`; `ledger.ts` — `ledgersToDays` / `daysToLedgers`; `guardian.ts` reads only `config.ledgerCloseSeconds` |
| 10 | Skip-if-above-threshold: TTL above warn threshold means no extension and no fee | Verified | `guardian.ts` — `processEntry()` `else` branch returns `status: 'ok'` without calling `extendTargets` |
| 11 | Fee-payer low balance is its own distinct critical alert | Verified | `guardian.ts` — `checkFeePayerStatus()` and the `fee_payer_critical` log event, separate from entry `critical_alert`; live scenario `fee-payer-below-minimum` recorded exit 2 with the fee-payer critical line |
| 12 | Every check and every extension attempt is written to an append-only NDJSON log | Verified | `logger.ts` — `fs.appendFileSync`; `guardian.ts` logs `check`, `extend_attempt`, `extend_success`, `extend_failure`, `critical_alert`, `fee_payer_critical`, `run_complete` |
| 13 | One entry failing never halts the others | Verified | `guardian.ts` — `processEntry()` catches and returns `status: 'error'`; the `runOnce()` loop continues; live scenario `run-exit-code-1-error-entry` recorded an error entry and exit 1 |
| 14 | The `Notifier` interface example compiles against the package API | Verified | `scripts/check-readme-examples.ts` extracts the README's typescript block, rewrites the package import to `src/index` and compiles it with the repository's own `tsc --noEmit`; `src/readme.examples.test.ts` additionally asserts every imported name is exported by `src/index.ts` |
| 15 | Default notifier is `ConsoleNotifier` logging critical alerts to stderr | Verified | `notifier.ts` — `ConsoleNotifier` uses `console.error` for critical alerts; `guardian.ts` constructor defaults to it |
| 16 | "Out of scope for v1" list (multi-network, dashboard, auto top-up, restore-from-archive) | Intended behaviour | Scope statement; restore-from-archive is also absent from the code (no restore path exists in `guardian.ts`) |
| 17 | Pointer to the testnet end-to-end proof at `docs/live-proof.md`, generated by `npm run live:proof` and backed by `evidence/run.json` | Verified | The file and its generator exist (`scripts/live-proof.ts`, `npm run live:proof`); `docs/testnet-dryrun.md` now only points there, and the offline replay suite `src/live-proof.replay.test.ts` re-verifies the recorded hashes and tool output |
| 33 | The fee-payer secret may come from `TTL_GUARDIAN_FEE_PAYER_SECRET` and the environment value wins over the config file | Verified | `types.ts` — `FEE_PAYER_SECRET_ENV_VAR`; `config.ts` — environment override; asserted by `src/guardian.bugs.test.ts` (B6) |
| 34 | Exit codes for `run`: 0 all ok/extended, 1 any entry in error, 2 any entry or the fee payer critical, critical outranking error | Verified | `output.ts` — `exitCodeForReport()`; `cli.ts` `run` action returns it; live scenarios `run-exit-code-0-healthy-extend`, `run-exit-code-1-error-entry`, `run-exit-code-2-critical-entry` recorded exits 0, 1 and 2 |
| 35 | `run --json` prints the run report as one machine-readable JSON line | Verified | `output.ts` — `renderRunOutput(report, opts)` returns `JSON.stringify(report)` when `opts.json` is set; `cli.ts` passes `--json` through to it; live scenario `run-json-output` recorded a parsed three-entry report with `extendedCount` 3 |
| 36 | `extendToDays` reaching the network `maxEntryTtl` is rejected at startup; the network accepts at most `maxEntryTtl − 1` ledgers | Verified | `guardian.ts` — `validateMaxTtl()` rejects `ledgers >= maxEntryTtl`; `src/guardian.features.test.ts` boundary tests; live boundary scenarios recorded the network rejecting `extendTo == maxEntryTtl` and accepting `maxEntryTtl − 1` |
| 37 | A check for a contract ID that does not exist fails with a message explaining the empty RPC response, archival and manual restore; no claim is made about expired entries | Verified | `guardian.ts` — `archivalErrorMessage()` says the response contained no entry, cites the empty-entries observation for a nonexistent ID, and states the expired-entry response was not observed; live scenarios `nonexistent-contract-id` and `expired-temporary-entry` record the raw responses |
| 38 | `check --code` / `extend --code` target the contract code (wasm) entry; the `key` command prints a base64 LedgerKey XDR for a symbol storage entry | Verified | `cli.ts` commands; `keys.ts` — `buildContractDataKeyXdr()`; live scenarios `check-code-entry` and the proof script's counter/temp key construction |

## ARCHITECTURE.md

| # | Claim | Status | Evidence |
|---|---|---|---|
| 18 | Check flow: read entry → TTL = liveUntil − latest → compare thresholds → extend or alert critical | Verified | `guardian.ts` — `checkTarget()` reads the entry's `liveUntilLedgerSeq` and computes the remaining TTL as that ledger minus `latestLedger`, clamped at zero; `processEntry()` compares against `criticalLedgers` then `warnLedgers` |
| 19 | Critical entries fire `onCritical` and are still extended | Verified | `guardian.ts` — `processEntry()` critical branch calls the notifier then queues the target for `extendTargets`; live scenario `run-exit-code-2-critical-entry` recorded critical statuses plus the extension transaction |
| 20 | Fee-payer status is checked after all entries, with a distinct alert | Verified | `guardian.ts` — `runOnce()` calls `checkFeePayerStatus()` after the entry loop |
| 21 | `runOnce()` returns a structured report with entries, fee payer and counts | Verified | `types.ts` — `GuardianReport`; `guardian.ts` — `runOnce()` builds and returns it |
| 22 | Days ↔ ledgers conversion uses the configured `ledgerCloseSeconds`, never a measured average | Verified | Same as row 9 |
| 23 | Skip-if-above-threshold exists and is purely ledger-count based; there is no time-based re-extension interval | Verified | `guardian.ts` — `processEntry()`; no time-based gating exists anywhere in the class |
| 24 | `processEntry` never throws; errors become `status: 'error'` | Verified | `guardian.ts` — try/catch around check and extension, error reports returned |
| 25 | The log records exactly `check`, `extend_attempt`, `extend_success`, `extend_failure`, `critical_alert`, `fee_payer_critical`, `run_complete` | Verified | `types.ts` — `LogEventType` union; every member is emitted in `guardian.ts` |
| 26 | Module structure listing matches the files in `src/` | Verified | Directory contents of `src/` against the listing in `ARCHITECTURE.md` (including `entrydecode.ts`, `keys.ts`, `txhash.ts`, `output.ts`) |
| 39 | The startup maximum-TTL guard uses the boundary `maxEntryTtl − 1`, matching the observed network boundary | Verified | `guardian.ts` — `validateMaxTtl()`; live boundary scenarios in `evidence/run.json` (`boundaryFindings`) |
| 40 | All RPC reads and confirmations are raw JSON-RPC fetch calls; the fee payer's sequence comes from its account ledger entry, not a `getAccount` method | Verified | `guardian.ts` — `rpc()`/`readLedgerEntries()`/`extendTargets()`; `entrydecode.ts` — `decodeAccountSequence()`; the SDK's `Server.getAccount` is a client-side helper over `getLedgerEntries` (see `node_modules/@stellar/stellar-sdk/lib/rpc/server.js`); live scenario `rpc-getaccount-probe` recorded what the RPC answered for a direct `getAccount` request |
| 41 | Raw ledger-entry XDR is decoded by dedicated decoders, not a whole-entry SDK parse | Verified | `entrydecode.ts`; `src/entrydecode.test.ts` |
| 42 | Exit codes are mapped from the run report as documented | Verified | `output.ts` — `exitCodeForReport()`; same evidence as row 34 |

## SECURITY.md

| # | Claim | Status | Evidence |
|---|---|---|---|
| 27 | Supported version line for 0.x | Intended behaviour | Maintenance policy |
| 28 | Vulnerability reports go through the GitHub private security advisory form | Intended behaviour | Reporting policy; `SECURITY.md` links the repository's GitHub Security Advisories form as the private channel |
| 29 | Acknowledgement within 48 hours, fix and disclosure within 90 days | Intended behaviour | Response-time commitment |
| 30 | The config file contains a Stellar secret key and must be kept out of version control; `config.json` is git-ignored | Verified | `types.ts` — `feePayerSecret` in the schema; `.gitignore` lists `config.json` |
| 31 | The fee-payer account should hold only enough XLM for extension fees | Advisory guidance | Operational advice |
| 32 | In-scope/out-of-scope security lists | Intended behaviour | Policy statement; the in-scope items (log leakage, skipped extensions, wrong extensions) each have code behind them in `guardian.ts` / `logger.ts` |

## docs/live-proof.md

| # | Claim | Status | Evidence |
|---|---|---|---|
| 43 | Every scenario row is generated from a recorded run of `npm run live:proof` whose hashes recompute offline and whose tool output replays offline | Verified | `src/live-proof.replay.test.ts` recomputes every stored hash from the signed envelope and replays the recorded RPC responses through the real CLI; `scripts/live-proof.ts` writes the page |
| 44 | Boundary findings stated there come from live network probes, not assumptions | Verified | `evidence/run.json` `boundaryFindings` and the `extendto-*` scenarios storing the raw RPC responses for each boundary value |
| 45 | Expired-entry behaviour is stated as not observable within a run, not as an observed RPC response | Verified | `scripts/live-proof.ts` expiry note; `docs/live-proof.md` "What could not be observed" section |
