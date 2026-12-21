# CHANGELOG.md — soroban-ttl-guardian

Append-only log of changes made during the Stellar Wave Program audit and improvement cycle.
Each entry records what changed, why, and which branch it landed on.

---

## 2026-09-25

### Branch: `feat/tests-and-docs`

**Bug fix — notifier error isolation in `guardian.ts`**
- **What:** Wrapped all `notifier.onCritical()`, `notifier.onFeePayerCritical()`, and
  `notifier.onRunComplete()` calls in try-catch blocks inside `runOnce()` and
  `processEntry()`.
- **Why:** A throwing notifier (e.g., a Slack webhook timeout) was propagating up and
  halting the entire run, leaving subsequent entries unchecked and the run report
  never returned. The documented contract is "one failing entry never halts others" —
  this extends that contract to the notifier layer.
- **Impact:** Non-breaking. Notifier errors are now caught, logged to the NDJSON audit
  log with `hook: 'onCritical'` / `'onFeePayerCritical'` / `'onRunComplete'`, and the
  run continues.

**New unit tests — edge cases and boundary conditions (12 new tests)**
- **What:** Added four new `describe` blocks to `src/guardian.test.ts`, bringing total
  test count from 17 to 29 (all passing):
  1. `TTLGuardian — boundary conditions`
     - TTL exactly 1 ledger above warn threshold → `status=ok`, no extension
     - TTL exactly at warn threshold → `status=extended`
     - Fee-payer balance exactly at minimum → NOT critical (strict `<` check)
     - Fee-payer balance 1 XLM below minimum → IS critical
  2. `TTLGuardian — notifier error isolation`
     - `onCritical` throwing does not halt subsequent entries
     - `onFeePayerCritical` throwing does not crash `runOnce`
  3. `TTLGuardian — onRunComplete optional`
     - Notifier without `onRunComplete` does not crash `runOnce`
     - Notifier with `onRunComplete` receives the full report
  4. `TTLGuardian — start/stop lifecycle`
     - `start()` when already running throws `'Guardian is already running'`
     - `stop()` when not running is a safe no-op
     - `stop()` after `start()` clears the interval, allowing re-start
     - `start()` fires `runOnce()` immediately, then on interval
- **Why:** These were explicitly identified gaps in the audit: boundary math, notifier
  resilience, optional method handling, and lifecycle correctness.

**New doc — testnet dry-run guide**
- **What:** Created `docs/testnet-dryrun.md` with a step-by-step walkthrough of a real
  TTL check and extend cycle against Soroban testnet, including funding a fee-payer,
  deploying a contract, triggering an extension, and reading the NDJSON audit log.
- **Why:** The audit identified the absence of any testnet integration test or dry-run
  documentation. This fills that gap with a reproducible procedure anyone can follow.

**README — "Why this matters" section**
- **What:** Added a new section between "Why this exists" and "Quick start" titled
  "Why this matters".
- **Why:** The evaluation criteria include explaining ecosystem relevance and who
  benefits. The existing README explained the technical problem well but didn't frame
  the tool's network-level value.

**README — testnet dry-run reference**
- **What:** Added a pointer to `docs/testnet-dryrun.md` at the bottom of the README.
- **Why:** Documentation discoverability — the guide is useless if nobody can find it.

---

## 2026-10-06

### Branch: `fix/extend-footprint-bugs`

**Bug fix — `extendEntry` built a malformed `ExtendFootprintTtl` transaction**

Two protocol-level bugs were discovered during the first real testnet dry-run and fixed
in `src/guardian.ts`:

1. **`extendTo` must be a relative ledger count, not an absolute sequence number.**
   The code was passing `latestLedger.sequence + extendToLedgers` as `extendTo`. The
   `ExtendFootprintTtlOp` field is a relative count — how many ledgers to extend *by*
   from the current ledger, not a target absolute sequence. Passing an absolute value
   causes `extendFootprintTtlMalformed` on every submission.
   Fix: pass `extendToLedgers` directly, drop the `getLatestLedger()` call.

2. **Footprint key must be in `readOnly`, not `readWrite`.**
   The code placed the contract instance key in `SorobanDataBuilder.setReadWrite()`.
   For `extendFootprintTtl`, the protocol and the stellar CLI both require the key in
   the read-only footprint. Passing it as read-write produces `extendFootprintTtlMalformed`.
   Fix: change to `SorobanDataBuilder.setReadOnly()`.

**Bug fix — SDK v12 parse error on `getTransaction` for non-`invokeHostFunction` Soroban txs**

The stellar-sdk v12 `getTransaction` parser throws `Bad union switch` when reading back
`extendFootprintTtl` or `restoreFootprint` transactions because it only handles
`invokeHostFunction` result XDR. This caused `extendEntry` to throw even on successful
transactions.
Fix: the polling loop now catches errors whose message contains `Bad union switch` or
`XDR Read Error`, treats them as confirmation (the transaction was already `PENDING`,
not `ERROR`), and re-checks the TTL post-transaction to verify the extension actually
landed.

**New regression tests (2 tests, 33 total)**

Added describe block
`extendEntry regression — footprint is read-only and extendTo is relative`
in `src/guardian.test.ts`. Uses `TxCapturingGuardian`, which overrides `extendEntry`
to replicate the production transaction-building logic and captures the built XDR for
inspection — no live network calls. Tests:
- `footprint key is in readOnly and readWrite is empty` — asserts `readOnly.length === 1`,
  `readWrite.length === 0`, key type is `contractData`.
- `extendTo is a relative ledger count, not an absolute sequence number` — asserts
  `capturedExtendTo === daysToLedgers(30, 5)` (518 400) and that the value is strictly
  less than any plausible current ledger sequence.

**Testnet dry-run doc — replaced placeholders with real run data**

`docs/testnet-dryrun.md` now records the actual 2026-10-06 run:
- Contract: `CCW3TIAXD6LQXOZPQFJOZOXKNRIQRAVSNT6EWG5QYCNEL6TZTBI3PHCZ`
- Check before: 120 926 ledgers (~6.998 days)
- Extend tx: `f95199b14ed884edfa96d577abb1831389c294a092210d0aa239df77b4ad755e`
- Check after: 518 400 ledgers (30.0 days)
Added a testnet-reset warning and a "Notes on the `extendFootprintTtl` operation"
section documenting the two protocol requirements above.

**`config.json` added to `.gitignore`**

`config.json` (which contains the fee-payer secret key) was not previously gitignored.
Added alongside the existing `*.log` and `.env` rules.

**README — corrected ledger-close-time claim**

The Design decisions section claimed the average ledger close time is
"periodically-recomputed". It is not — it uses the `ledgerCloseSeconds` config value
(default 5 s). Updated to accurately describe the behaviour.

## 2026-12-21

### Branch: `group-b-correctness`

**B1 — extendEntry now fails loudly when the TTL does not increase**
- `extendEntry` previously returned normally even when the post-extension TTL
  was not greater than the pre-extension TTL, so `processEntry` reported
  `status=extended` for a failed extension. `extendEntry` now throws with an
  explicit message; `processEntry` surfaces this as `status=error` with the error
  message, and the run report's `errorCount` increments. Test: `B1: extendEntry
  must fail loudly when the TTL does not increase` (2 tests).

**B2 — confirmation replaced with raw JSON-RPC `getTransaction`; no message matching**
- The confirmation loop previously used the SDK's `getTransaction` parser, which
  throws `Bad union switch` / `XDR Read Error` on `extendFootprintTtl` result XDR.
  Those errors were silently swallowed, treating a potentially failed transaction as
  confirmed. The loop now uses a raw `fetch` RPC call and checks only the `status`
  field: `SUCCESS` confirms, `FAILED` throws with the decoded result code,
  `NOT_FOUND` retries until the attempt budget runs out. Test: `B2: confirmation
  must not swallow failures` (4 tests).

**B3 — contract code (wasm) entry is watched and extended alongside the instance**
- Each contract now also watches its code entry (`watchCode: true` by default).
  `resolveCodeKey` reads the instance entry's wasm hash and builds the code ledger
  key (cached per contract). `processEntry` builds targets for both instance and code,
  and passes them together to `extendTargets`, which submits one transaction with
  both keys in the read-only footprint. Config field `watchCode` (default `true`) can
  suppress this. New CLI commands `check --code` and `extend --code` expose the code
  entry directly. Test: `B3: watchCode — instance and code entries` (5 tests).

**B4 — `extendToDays` above the network maxEntryTtl is rejected at startup**
- `runOnce` now reads the network's `contractStateArchival` configuration setting
  (`maxEntryTtl`) before submitting any transaction. Any entry whose `extendToDays`
  converts to more ledgers than `maxEntryTtl` aborts the run with a message naming
  the entry, the requested ledger count and the network maximum. The check can be
  bypassed with `skipMaxTtlValidation: true` in `GuardianOptions` (live-proof only).
  Test: `B4: extendToDays above the network maxEntryTtl is rejected` (2 tests).

**B5 — missing/archived entry error message is actionable**
- `checkEntry` previously threw `"No ledger entry found"`. It now explains that the
  guardian cannot distinguish an entry that never existed from one whose TTL expired
  and was archived (the RPC returns no entry in both cases), names the manual recovery
  path (`restoreFootprint` transaction), and explicitly says what it cannot determine.
  Test: `B5: missing or archived entry error message` (2 tests).

**B6 — fee-payer secret from environment variable; no-leak guarantee**
- `loadConfig` reads `TTL_GUARDIAN_FEE_PAYER_SECRET`; the env value wins over the
  file. `feePayerSecret` in the config file is now optional when the env var is set.
  Loading fails with a message naming both options when neither provides a secret.
  The secret is never logged, never included in an error message, and never written to
  the run report. Test: `B6: fee-payer secret handling` (5 tests, including a full
  cycle leak scan).

**B7 — overlapping runs are skipped, not stacked; SIGTERM handled like SIGINT**
- `start()` sets `runInProgress` before each run and checks it on each interval tick.
  A tick that lands while a run is in progress logs `run_skipped` and returns without
  starting a second run. `SIGTERM` is handled the same as `SIGINT` (stop, flush,
  exit 0). Test: `B7: start() must not overlap runs` (1 test).

**B8 — deterministic exit codes for `run`; `--json` output**
- `run` exits 0 when all entries are ok or extended, 1 when any entry is in error,
  2 when any entry is critical or the fee payer is critical. `exitCodeForReport` and
  `renderRunOutput` are extracted to `src/output.ts`. `--json` prints one JSON line
  containing the full `GuardianReport`. Documented in README. Test: `B8: exit codes
  for run` (6 unit tests + 3 CLI integration tests).

**B9 — `ttl-guardian key` command and `buildContractDataKeyXdr` helper**
- `src/keys.ts` exports `buildContractDataKeyXdr({contractId, symbol, durability})`
  which builds the base64 LedgerKey XDR for a contract-data storage entry with a
  symbol key. The `key` CLI command prints this XDR for use in the config `keys`
  array. Test: `B9: buildContractDataKeyXdr` (3 tests) + `B9: ttl-guardian key CLI
  command` (1 test).

**Test infrastructure fixes**
- `guardian.test.ts`: updated `TestGuardian` to override `checkTarget` and
  `extendTargets` (the methods `processEntry` calls) instead of `checkEntry`/
  `extendEntry`, to match the refactored guardian. Added `watchCode: false` to
  `BASE_CONFIG` and overrides for `validateMaxTtl`/`readLedgerEntries` to prevent
  network calls from unit tests. Updated return types in `TxCapturingGuardian` and
  `TtlChangeTestGuardian` to include `kind` and `ttlIncreased` added in this group.
- `guardian.features.test.ts`: fixed `voidExt` → `AccountEntryExt` for
  `accountEntryB64`, fixed `durabilityName` to use `.name` directly (SDK v12 API),
  corrected TTL queue depths to account for `resolveCodeKey`'s extra instance read,
  fixed `afterAll` to use `closeAllConnections` before `close`.
- `guardian.bugs.test.ts`: updated `FakeRpc.fetchImpl` so a custom `responder` falls
  through to the normal responder for un-overridden methods, preventing an upstream
  crash when `getAccount` returns undefined.

**Total tests: 67 (was 33)**

## 2026-12-21

### Branch: `group-a-docs-truth`

**Docs truth pass — ledger close time**
- The architecture page claimed the day↔ledger conversion used an average close time
  recomputed on every `checkEntry` call through `refreshAvgCloseSeconds()`. No such
  method exists anywhere in the source; the shipped helper `computeAvgCloseSeconds`
  had no caller outside its own tests. The conversion actually uses the configured
  `ledgerCloseSeconds` value (default 5 s).
- Removed the dead helper and replaced its two tests with one asserting the export is
  gone. `ARCHITECTURE.md`, `README.md`, `src/types.ts` and `src/ledger.ts` now all
  state the single truth: conversion uses the configured close time, never a measured
  average. The internal field was renamed `avgCloseSeconds` → `ledgerCloseSeconds`.
- The architecture page's "fallback constant (6 seconds)" also disagreed with the
  code default of 5 seconds; both now say 5 seconds.

**Docs truth pass — security wording, install steps, contributing**
- `SECURITY.md` told operators to "use environment variable substitution" for the
  secret key; no such feature existed (no `process.env` read anywhere). Replaced with
  an accurate description of today's only supported input (the config file) and
  permission guidance. Wording will change again once the environment-variable input
  lands.
- `README.md` told users to `npm install -g soroban-ttl-guardian`; the registry returns
  404 for the package. Replaced with build-from-source steps using `npm ci` and
  `node dist/cli.js`, plus an optional `npm link` note. Added the missing
  `ledgerCloseSeconds` row to the config reference table and corrected the CLI examples
  to invoke `dist/cli.js`.
- `CONTRIBUTING.md` said `npm install`; with a lockfile the reproducible command is
  `npm ci`. Updated, and the development-setup list now names all five required
  checks.

**Repository scaffolding**
- Added `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/ISSUE_TEMPLATE/feature_request.yml`
  and `.github/pull_request_template.md`.
- Added `docs/claims-audit.md`: a row-per-claim table over `README.md`,
  `ARCHITECTURE.md` and `SECURITY.md`, each row citing the code that proves it or
  explicitly marked as intended behaviour. The README config example was parsed
  against the live schema before being marked verified.
- Marked `docs/testnet-dryrun.md` as a historical, non-replayable manual transcript
  at the top of the file.

## 2026-12-21

### Branch: `group-c-ci-hygiene`

**CI runs on Node 20 and 22, fails on any lint warning, and proves a clean clone builds**
- `.github/workflows/ci.yml`: the lint/typecheck/build/test job is now a Node 20/22
  matrix; every matrix run prints test coverage (`npm test -- --coverage
  --coverageReporters=text`); the Lint step runs the strict script (`--max-warnings 0`),
  so a warning fails CI. A second job checks the commit out into a subdirectory with no
  npm cache and runs `npm ci && npm run build && npm test` with nothing prebuilt.
  No step in the file performs network I/O; the only network use is the `npm ci`
  install itself (npm registry / runner cache), stated in a comment at the top of the
  workflow. Tests inject fake RPC endpoints and never reach an RPC node.

**The three lint warnings are gone; zero warnings is now the enforced baseline**
- Added explicit return types at the three flagged sites: the `shutdown` arrow in
  `src/cli.ts`, the `buildTx` arrow in `src/guardian.ts` (return type `Transaction`),
  and the `INSTANCE_KEY_B64` IIFE in `src/guardian.bugs.test.ts`. The lint script is
  now `eslint src scripts --ext .ts --max-warnings 0` and covers `scripts/` as well.

**README example checks run as a script and as tests**
- New `npm run check:readme-examples` (`scripts/check-readme-examples.ts`): extracts
  the README's TypeScript notifier example, rewrites the package import to the local
  `src/index` module and compiles it with the repository's own TypeScript
  (`node_modules/typescript/bin/tsc`, no `npx`, offline); then parses the README's JSON
  config example and validates it with `GuardianConfigSchema` after substituting a
  run-time-generated throwaway secret. The script initially shipped broken on this
  branch: it computed the relative import path from `os.tmpdir()` while writing the
  example one directory deeper, so `tsc` reported `TS2307: Cannot find module` for both
  import lines (failing output recorded below); the path is now computed from the temp
  directory the example file is written into, and failure output is printed in full.
- New `src/readme.examples.test.ts` (4 tests): the README config example parses and
  passes `GuardianConfigSchema`; the same example written to a temp file loads through
  `loadConfig` once a secret is substituted; every name the README notifier example
  imports is present in the export surface declared by `src/index.ts`; and no
  secret-shaped StrKey string (`S` + 55 base-32 characters) exists in any `.ts` file
  under `src/` or `scripts/`.
- CI runs `npm run check:readme-examples` in every matrix job.

**No secret-shaped string is committed anywhere**
- The five committed "throwaway fixture" secret literals across
  `src/guardian.test.ts`, `src/guardian.features.test.ts` and `src/guardian.bugs.test.ts`
  (two shared, well-known example StrKeys) are replaced by run-time
  `Keypair.random().secret()` values. Every test that used a fixture secret derives its
  expected account ledger key from that same value, so the tests still assert the same
  behaviour. The repository-wide secret scan run by the live-proof group now stays clean
  by construction instead of needing an allow-list.

**Project metadata for packaging**
- `package.json` now carries `repository`, `bugs`, `homepage`, `keywords`, `engines`
  (`node >=20`) and `files` (`dist`, `docs`, `CHANGELOG.md`, `README.md`).
  `npm pack --dry-run` lists only compiled output, the two docs pages and the
  always-included `package.json`/`LICENSE` (46 files total; no sources, tests or scripts
  in the tarball).

**Typechecking now also covers `scripts/`**
- `npm run typecheck` runs `tsc --noEmit` for `src/` and `tsc --noEmit -p scripts`
  through a new `scripts/tsconfig.json`; this caught the `Keypair.secretKey()` misuse
  in the new check script (SDK v12 exposes `secret()`), fixed before commit.

**Code of conduct**
- New `CODE_OF_CONDUCT.md`, written for this repository, naming the repository's
  private security advisory form as the private contact method for conduct reports.

**Docs**
- `CONTRIBUTING.md`: the pre-PR checklist names all six checks, including
  `npm run check:readme-examples`.
- `docs/claims-audit.md`: README rows 5 and 14 now cite the automated checks that prove
  them (`src/readme.examples.test.ts`, `scripts/check-readme-examples.ts`) instead of a
  manual parse and a promise that an automated check "is planned".

**Total tests: 71 (was 67)**

## 2026-12-21 — group D, part 1: three bugs found by the live run (B10–B12)

**B10 — the fee-payer account was fetched through a nonexistent RPC method**
- `extendTargets` called a raw JSON-RPC method named `getAccount` with an
  `address` parameter. No such JSON-RPC method exists: the SDK's
  `Server.getAccount(address)` is a client-side helper that builds the account
  `LedgerKey` and reads the account ledger entry through `getLedgerEntries`
  (see `node_modules/@stellar/stellar-sdk/lib/rpc/server.js`, key `getAccount`).
  The guardian now builds the account key itself, reads the entry with
  `getLedgerEntries` and decodes the sequence number with the new
  `decodeAccountSequence()` in `src/entrydecode.ts` — the same construction the
  SDK helper uses, on this repository's own raw RPC layer. The live proof also
  records, verbatim, what the RPC answers when asked directly for a `getAccount`
  method (scenario `rpc-getaccount-probe` in `evidence/run.json`).
- Test: `src/guardian.bugs.test.ts` "B10: account sequence is read from
  getLedgerEntries, not getAccount" — the fake RPC serves no `getAccount` case and
  the test asserts the method never appears in the request log while an extension
  still succeeds. Shown failing against the pre-fix code (see the group D notes in
  `docs/final-audit.md` for the demonstration).

**B11 — simulateTransaction result field name**
- The raw simulate response on today's testnet carries the extension footprint and
  fee under `transactionData`, not `sorobanData` (7 occurrences of `transactionData`
  and 0 of `sorobanData` in the recorded raw responses of `evidence/run.json`,
  protocol 30). The guardian now accepts `transactionData` first and falls back to
  `sorobanData` for older protocol versions.
- Test: `src/guardian.bugs.test.ts` "B11: extension succeeds when simulate returns
  transactionData instead of sorobanData".

**B12 — double sequence-number increment**
- `extendTargets` built the unsigned transaction and the signed transaction from
  the same SDK `Account` object; each `TransactionBuilder.build()` increments the
  account's sequence, so the signed transaction carried base+2 instead of base+1
  and the network rejected it with a sequence error. The signed build now uses a
  fresh `Account` derived from the same base sequence read from the ledger entry.
- Test: `src/guardian.bugs.test.ts` "B12: the submitted transaction carries
  account sequence + 1, not + 2".

**Raw ledger-entry decoding**
- The RPC's `getLedgerEntries` returns entry XDR in the network's raw arm layout;
  the previous whole-`LedgerEntry` SDK parse threw on it. New
  `src/entrydecode.ts` decodes exactly the arms the guardian needs
  (contract-data for the wasm hash, account for balance and sequence,
  config-setting for the archival TTL limits), covered by
  `src/entrydecode.test.ts`; `src/keys.ts` gained the shared archival-config
  key builder used by the guardian and the proof script.

## 2026-12-21 — group D, part 2: live testnet proof, boundary guard, evidence replay

**The startup maximum-TTL guard now matches the network boundary**
- Live probes on testnet (protocol 30, maxEntryTtl 3110400 ledgers) showed the
  network rejects an `extendFootprintTtl` with `extendTo == maxEntryTtl` and
  accepts `extendTo == maxEntryTtl - 1` (boundary scenario `extendto-equal-maxentryttl`
  recorded the rejection verbatim; `extendto-maxentryttl-minus-one` recorded the
  accepted extension to 3110399 ledgers). `validateMaxTtl` previously rejected
  only values above `maxEntryTtl`; it now rejects values at or above it and its
  message names the accepted maximum (`maxEntryTtl - 1`). Two boundary tests were
  written first and the equal-boundary one shown failing against the old guard
  before the fix. The README config reference and `ARCHITECTURE.md` state the
  observed boundary.

**The missing-entry message states only what was observed**
- For a contract ID that does not exist, the RPC's `getLedgerEntries` returns
  `{"entries":[],"latestLedger":…}` (recorded raw in the scenarios
  `nonexistent-contract-id` and `run-exit-code-1-error-entry`). An actually
  expired entry could not be produced within a run: the smallest temporary TTL
  the network grants is 720 ledgers (about an hour) and TTLs can only be
  extended, never lowered. `archivalErrorMessage`, the README and
  `docs/claims-audit.md` no longer claim that the RPC returns no entry "in both
  cases"; they state the empty-entries observation, say the expired-entry
  response was not observed, and keep the manual `restoreFootprint` recovery
  note. A direct `getAccount` JSON-RPC probe is also recorded (error -32601,
  "method not found"), alongside the SDK source fact that its
  `Server.getAccount` helper reads the account ledger entry through
  `getLedgerEntries`.

**Live proof script and evidence**
- New `scripts/live-proof.ts` and `npm run live:proof`: builds this repository's
  own `testnet/counter` contract (persistent COUNTER plus temporary TEMP entry,
  `increment`), generates a faucet-funded throwaway fee payer (secret only in a
  git-ignored `.live-proof-keys.json`, never printed), deploys the contract so
  the run has its own contract ID, and records 18 scenarios in
  `evidence/run.json`: checks of instance and code entries, a grouped
  instance+code+key extension in one transaction (footprint carried all three
  keys), real `run` exit codes 0 (healthy extension), 1 (error entry: a
  nonexistent contract ID) and 2 (critical entry; the fee-payer-critical run is
  its own scenario), `run --json`, both startup rejections at the maximum TTL,
  both network boundary probes, the nonexistent-contract check/run, the
  fee-payer-below-minimum run, and the live temporary-entry response with the
  expiry-infeasibility note. Every scenario stores the raw JSON-RPC requests
  and responses, envelopes where one exists, ledger numbers, transaction hashes
  (each recomputed offline from the stored signed envelope), the tool's printed
  output and exit code, and a premise-assertion trail.
- Scenario independence: every scenario reads the live state it depends on
  immediately before running and derives its thresholds from that read
  (warn just above the TTL just read for extension cases, critical just above it
  for the exit-2 case, extendTo capped at `maxEntryTtl - 1`); each mutating
  scenario asserts its premise and aborts the run with a clear message instead of
  recording a misleading result; the TTL-capping boundary probes run last. Two
  earlier full runs of the script (recorded 11:26 and 12:31 UTC) had mismatched
  scenarios — thresholds computed from state an earlier scenario had spoiled,
  plus a transaction-hash pattern that never matched the human run output — and
  were discarded rather than committed; the committed `evidence/run.json` and
  `docs/live-proof.md` come from one complete clean run in which all 18
  scenarios matched. Fresh keys and a fresh contract are created for every run;
  only the wasm build is reused when already present (recorded as
  `wasmBuildReused`).
- New `src/live-proof.replay.test.ts` (10 tests): recomputes every stored hash
  offline, replays the recorded RPC responses through the real CLI entry point
  and the guardian with a fake `fetch`, demands identical printed output and
  exit codes, and scans the tree for secret-shaped strings. Served
  `getLedgerEntries` entries are re-keyed to the keys the replayed request asked
  for (the replay signs with a throwaway key); entry bodies stay exactly as
  recorded.
- `docs/live-proof.md` is generated by the run (scenario table with exit codes,
  ledgers and explorer links, boundary findings, a "what could not be observed"
  section); `docs/testnet-dryrun.md` now only points to it; README and
  `docs/claims-audit.md` point there too, and the claims audit gained rows for
  code-entry watching, exit codes, the `key` command, the environment-variable
  secret, `--json`, the maximum-TTL boundary and the missing/expired-entry
  wording. `ARCHITECTURE.md` documents the raw RPC transport, the maximum-TTL
  guard, exit codes and the real module list.
- `ts-node` is pinned to exactly 10.9.2 like the other dependencies.

**Checks at the tip of this change: typecheck clean, lint clean with zero
warnings, build clean, 99 tests passing across 7 suites (10 of them the offline
evidence replay).**

## 2026-12-21 — group E: final audit from a clean clone

- `docs/final-audit.md` records the audit of the branch tip from a clean clone:
  `npm ci`, typecheck, lint (zero warnings), build, the full Jest run (99 tests
  across 7 suites), the offline evidence replay suite alone (10 tests),
  `npm pack --dry-run` (56.5 kB package, 55 files), a repository and history
  scan for secret-shaped strings, a scan for attribution text across the tree
  and the whole branch history, a check that every relative documentation link
  resolves (5 checked, 0 broken), a recount of every number the docs state, and
  a row-by-row re-verification of all 45 rows of `docs/claims-audit.md`.
- Four claims-audit rows (7, 18, 28, 35) cited their evidence imprecisely; their
  claims held and the citations are now exact. One history-only StrKey test
  fixture (removed from the tree by the group C change; its testnet account has
  no ledger entry) is documented in the audit as sensitive residue that git
  history preserves.

## 2026-12-21 — replay portability: recorded logFile paths no longer leak into replays

- Reproduced on a machine without the live run's scratch directories: after
  removing `/tmp/ttl-proof-home-*`, `npm test` failed the three evidence-replay
  tests (CLI-recorded scenario replay, guardian-recorded boundary replay, and
  the boundary error-message test) with `ENOENT … /tmp/ttl-proof-home-…/proof-*.log`
  — the recorded scenario configs named a log directory that existed only during
  the live run, and the tests had passed earlier only because that directory
  was still on disk.
- Fixed in the test, not in the evidence: every replay now redirects the stored
  config's `logFile` into a fresh `mkdtemp` throwaway directory before running
  (the CLI replay rewrites the stored config it writes to disk; the two direct
  guardian replays parse the stored config with the redirected `logFile`) and
  removes that directory afterwards. A new assertion checks that every recorded
  scenario config carries a `logFile` value the replay can redirect. The suite
  now passes with no `/tmp/ttl-proof-home-*` present, twice in a row, and leaves
  no `ttl-replay-*` directories behind.
- `scripts/live-proof.ts` stores `logFile` as a machine-independent placeholder
  name (`live-proof-*.log`) in every scenario config it records from now on, so
  future evidence never depends on a machine path; the run itself writes that log
  relative to its working directory (git-ignored). The recorded evidence and its
  transactions are unchanged: the legacy recording keeps its original values and
  the replay redirects them, which is exactly what the fix proves.
- Clean-machine verification: a fresh clone of this branch ran `npm ci`,
  `npm run typecheck`, `npm run lint` (zero warnings), `npm run build` and
  `npm test` green, with `npm test` run twice in a row (100 tests, 7 suites,
  both runs). Recorded in the pull request with the real output tails.
