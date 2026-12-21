# Claims audit

Every factual statement the top-level docs make about what this tool does, checked
against the code. Rows cite the file and symbol that proves them. Rows marked
**intended behaviour** describe policy or design intent that cannot be proven from
code (roadmap scope, response-time promises, network semantics); everything else was
re-verified against the source at the commit this document ships in.

Re-verify this table whenever docs or behaviour change.

Key for evidence files:

- `types.ts` — config schema and runtime types
- `guardian.ts` — `TTLGuardian`
- `cli.ts` — Commander commands
- `logger.ts` — NDJSON logger
- `notifier.ts` — notifier interface and console implementation

## README.md

| # | Claim | Status | Evidence |
|---|---|---|---|
| 1 | Watches Soroban contract instances and persistent storage entries and extends their TTL before archival | Verified | `guardian.ts` — `runOnce()` iterates `config.entries`, `processEntry()` checks each instance/key, `extendEntry()` submits `extendFootprintTtl` |
| 2 | On TTL expiry the entry is archived, not deleted; restoration needs an on-chain transaction | Background fact about the Soroban network, not about this code | Describes Stellar semantics; the guardian itself never restores archived entries (`README.md` "Out of scope" row 20) |
| 3 | Package is not published to npm; build from source with `npm ci` + `npm run build`; CLI is `dist/cli.js` | Verified | `package.json` — `scripts.build` runs `tsc`, `bin["ttl-guardian"]` points at `dist/cli.js`; registry returns 404 (checked when this row was written) |
| 4 | `npm link` exposes the bare `ttl-guardian` command | Verified | `package.json` — `bin` field maps `ttl-guardian` to `dist/cli.js` |
| 5 | The README config example passes config validation | Verified | `src/readme.examples.test.ts` parses the README's json block, substitutes a run-time-generated secret and asserts `GuardianConfigSchema` accepts it and `loadConfig` loads it; `npm run check:readme-examples` runs the same schema check outside Jest |
| 6 | CLI commands `check`, `extend`, `run` with the flags shown | Verified | `cli.ts` — the three `program.command(...)` definitions and their options |
| 7 | Config reference table: every field, default and requirement listed matches the schema | Verified | `types.ts` — `GuardianConfigSchema` fields, `.default(10)`, `.default(5)`, `.default('ttl-guardian.log')`; `entries` min(1) |
| 8 | `keys` omitted → only the contract instance TTL is watched; provided → instance plus each key | Verified | `guardian.ts` — `runOnce()` always processes the instance, then loops `watchEntry.keys` |
| 9 | Days ↔ ledgers conversion uses the configured `ledgerCloseSeconds` (default 5 s) and never wall-clock drift | Verified | `types.ts` — `ledgerCloseSeconds` `.default(5)`; `ledger.ts` — `ledgersToDays` / `daysToLedgers`; `guardian.ts` reads only `config.ledgerCloseSeconds` |
| 10 | Skip-if-above-threshold: TTL above warn threshold means no extension and no fee | Verified | `guardian.ts` — `processEntry()` `else` branch returns `status: 'ok'` without calling `extendEntry` |
| 11 | Fee-payer low balance is its own distinct critical alert | Verified | `guardian.ts` — `checkFeePayerStatus()` and the `fee_payer_critical` log event, separate from entry `critical_alert` |
| 12 | Every check and every extension attempt is written to an append-only NDJSON log | Verified | `logger.ts` — `fs.appendFileSync`; `guardian.ts` logs `check`, `extend_attempt`, `extend_success`, `extend_failure`, `critical_alert`, `fee_payer_critical`, `run_complete` |
| 13 | One entry failing never halts the others | Verified | `guardian.ts` — `processEntry()` catches and returns `status: 'error'`; the `runOnce()` loop continues |
| 14 | The `Notifier` interface example compiles against the package API | Verified | `scripts/check-readme-examples.ts` extracts the README's typescript block, rewrites the package import to `src/index` and compiles it with the repository's own `tsc --noEmit`; `src/readme.examples.test.ts` additionally asserts every imported name is exported by `src/index.ts` |
| 15 | Default notifier is `ConsoleNotifier` logging critical alerts to stderr | Verified | `notifier.ts` — `ConsoleNotifier` uses `console.error` for critical alerts; `guardian.ts` constructor defaults to it |
| 16 | "Out of scope for v1" list (multi-network, dashboard, auto top-up, restore-from-archive) | Intended behaviour | Scope statement; restore-from-archive is also absent from the code (no restore path exists in `guardian.ts`) |
| 17 | Pointer to the testnet end-to-end guide at `docs/testnet-dryrun.md` | Verified | The file exists; its recorded values come from a 2026-10-06 manual run and cannot be replayed |

## ARCHITECTURE.md

| # | Claim | Status | Evidence |
|---|---|---|---|
| 18 | Check flow: read entry → TTL = liveUntil − latest → compare thresholds → extend or alert critical | Verified | `guardian.ts` — `checkEntry()` computes `expirationLedger − latestLedger`; `processEntry()` compares against `criticalLedgers` then `warnLedgers` |
| 19 | Critical entries fire `onCritical` and are still extended | Verified | `guardian.ts` — `processEntry()` critical branch calls the notifier then `extendEntry` |
| 20 | Fee-payer status is checked after all entries, with a distinct alert | Verified | `guardian.ts` — `runOnce()` calls `checkFeePayerStatus()` after the entry loop |
| 21 | `runOnce()` returns a structured report with entries, fee payer and counts | Verified | `types.ts` — `GuardianReport`; `guardian.ts` — `runOnce()` builds and returns it |
| 22 | Days ↔ ledgers conversion uses the configured `ledgerCloseSeconds`, never a measured average | Verified | Same as row 9 |
| 23 | Skip-if-above-threshold exists and is purely ledger-count based; there is no time-based re-extension interval | Verified | `guardian.ts` — `processEntry()`; no time-based gating exists anywhere in the class |
| 24 | `processEntry` never throws; errors become `status: 'error'` | Verified | `guardian.ts` — try/catch around the whole body |
| 25 | The log records exactly `check`, `extend_attempt`, `extend_success`, `extend_failure`, `critical_alert`, `fee_payer_critical`, `run_complete` | Verified | `types.ts` — `LogEventType` union; every member is emitted in `guardian.ts` |
| 26 | Module structure listing matches the files in `src/` | Verified | Directory contents of `src/` |

## SECURITY.md

| # | Claim | Status | Evidence |
|---|---|---|---|
| 27 | Supported version line for 0.x | Intended behaviour | Maintenance policy |
| 28 | Vulnerability reports go through the GitHub private security advisory form | Intended behaviour | Reporting policy; the link targets this repository's advisory form |
| 29 | Acknowledgement within 48 hours, fix and disclosure within 90 days | Intended behaviour | Response-time commitment |
| 30 | The config file contains a Stellar secret key and must be kept out of version control; `config.json` is git-ignored | Verified | `types.ts` — `feePayerSecret` in the schema; `.gitignore` lists `config.json` |
| 31 | The fee-payer account should hold only enough XLM for extension fees | Advisory guidance | Operational advice |
| 32 | In-scope/out-of-scope security lists | Intended behaviour | Policy statement; the in-scope items (log leakage, skipped extensions, wrong extensions) each have code behind them in `guardian.ts` / `logger.ts` |
