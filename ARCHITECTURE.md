# Architecture

## Why TTL exists on Soroban

Stellar's ledger is a global state machine. Without limits, contract storage would grow unbounded and full nodes would become impractical to run. Soroban addresses this with **state archival**: every persistent storage entry (including contract instances) has a TTL measured in ledgers. When the TTL expires, the entry transitions from "live" to "archived" — it still exists in archive nodes but is inaccessible on-chain until explicitly restored.

This means:

- A contract with an expired instance TTL cannot be invoked
- A contract with an expired storage key TTL cannot read that key
- Instance and storage key TTLs are tracked **independently** — one can expire while the other remains live

The guardian exists to prevent these expirations from happening silently in production.

## Check → warn → extend → critical-alert flow

```
┌──────────────────────────────────────────────────────────────────────┐
│  runOnce()                                                           │
│                                                                      │
│  For each configured entry (contractId + optional keys):             │
│                                                                      │
│  ┌──────────────────────────────────────────────────────────────┐   │
│  │  checkEntry(contractId, key?)                                 │   │
│  │    getLedgerEntries(ledgerKey) -> liveUntilLedgerSeq          │   │
│  │    ttlLedgers = liveUntilLedgerSeq - latestLedger             │   │
│  │    ttlDays = ttlLedgers * ledgerCloseSeconds / 86400    │   │
│  └───────────────────────┬──────────────────────────────────────┘   │
│                           │                                          │
│                    ┌──────▼──────┐                                   │
│                    │ ttlDays >   │                                   │
│                    │ warnDays?   │                                   │
│                    └──────┬──────┘                                   │
│              YES          │         NO                               │
│         ┌─────────────────┤                                          │
│         │                 │                                          │
│    status=ok         ┌────▼──────────┐                              │
│    (skip, no fee)    │ ttlDays <=    │                              │
│                      │ criticalDays? │                              │
│                      └────┬──────────┘                              │
│                YES        │       NO                                 │
│          ┌────────────────┤                                          │
│          │                │                                          │
│   onCritical()       extendEntry()                                  │
│   (notifier)         status=extended                                │
│   + extendEntry()                                                   │
│   status=critical                                                   │
│                                                                      │
│  After all entries:                                                  │
│  checkFeePayerStatus()                                               │
│    if balance < feePayerMinBalanceXlm:                               │
│      onFeePayerCritical()  <- distinct alert from TTL-critical       │
│                                                                      │
│  return GuardianReport { entries, feePayer, counts, timestamp }      │
└──────────────────────────────────────────────────────────────────────┘
```

## TTL to days conversion

TTL is always stored and computed in **ledgers**. Human-configured thresholds (`warnThresholdDays`, `criticalThresholdDays`, `extendToDays`) are converted to ledgers using the configured `ledgerCloseSeconds` value (default 5 s, the Stellar mainnet target).

The close time is **never measured from the network**. The guardian reads exactly one number, `config.ledgerCloseSeconds`, and uses it for every conversion in both directions (ledgers → days for reporting, days → ledgers for thresholds and extension targets). If a network's close time changes, update the config value; no runtime recalibration exists.

## Skip-if-above-threshold

If an entry's current TTL is already above the warn threshold, `processEntry` returns `status=ok` and calls no extension. This prevents:

- Wasted fee spend on redundant extensions immediately after a successful extension
- Churning the fee-payer account unnecessarily on short polling intervals

The guard is purely ledger-count based — there is no separate time-based minimum re-extension interval.

## Error isolation

`processEntry` never throws. All errors from `checkEntry` or `extendEntry` are caught and returned as `status=error` with the error message. This means one failing entry never halts the run loop for other entries.

## Fee-payer critical alert

Low fee-payer balance is treated as its own distinct `fee_payer_critical` event, separate from TTL `critical_alert` events. This separation is intentional:

- A TTL critical means the contract itself is in danger
- A fee-payer critical means the *guardian mechanism itself* is impaired

Operators may need to respond differently to each.

## Append-only log

Every `check`, `extend_attempt`, `extend_success`, `extend_failure`, `critical_alert`, `fee_payer_critical`, and `run_complete` event is written to an NDJSON log file via `fs.appendFileSync`. The log is never truncated or overwritten. This is the audit trail for what was extended and when.

## Network maximum TTL

Before any run spends a fee, `validateMaxTtl` reads the network's
`contractStateArchival` config entry through raw `getLedgerEntries` and rejects
any configured `extendToDays` that converts to `maxEntryTtl` ledgers or more.
The boundary is `maxEntryTtl − 1`: the network itself rejects an
`extendFootprintTtl` with `extendTo == maxEntryTtl` and accepts
`extendTo == maxEntryTtl − 1` (both observed live on testnet and recorded in
`docs/live-proof.md`). The live-proof script may bypass the startup check
explicitly (`skipMaxTtlValidation`) precisely to record what the network does at
that boundary.

## RPC transport

Every read and every confirmation goes through raw JSON-RPC `fetch` calls
(`getLedgerEntries`, `simulateTransaction`, `sendTransaction`, `getTransaction`,
`getLatestLedger`, `getTransactions`). There is no `getAccount` JSON-RPC method;
the fee payer's sequence number is read from its account ledger entry via
`getLedgerEntries` — the same construction the SDK's own `Server.getAccount`
helper uses — and decoded by `src/entrydecode.ts`. Raw entry XDR is decoded by
`src/entrydecode.ts` against the layout the RPC actually returns.

## Exit codes

`src/output.ts` maps a run report to a process exit code: 0 when every entry is
ok or extended, 1 when any entry errored, 2 when any entry or the fee payer is
critical (critical outranks error).

## Module structure

```
src/
├── types.ts            Config schema (zod), runtime types, log entry types
├── config.ts           Config file loader and validator
├── guardian.ts         TTLGuardian class (checkEntry, checkCode, extendEntry, runOnce, start, stop)
├── ledger.ts           Day↔ledger conversion helpers (configured close time)
├── entrydecode.ts      Decoders for the raw ledger-entry XDR the RPC returns
├── keys.ts             LedgerKey XDR builders for storage and config entries
├── txhash.ts           Offline transaction-hash recomputation from envelopes
├── logger.ts           Append-only NDJSON logger
├── notifier.ts         Notifier interface + ConsoleNotifier implementation
├── output.ts           Run-report rendering (--json) and exit-code mapping
├── cli.ts              Commander CLI (check, extend, run, key commands)
├── index.ts            Public API exports
└── *.test.ts           Unit tests (mocked RPC) plus the offline evidence replay suite
```
