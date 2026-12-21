# soroban-ttl-guardian

A monitoring and automation service that watches Soroban contract instances and persistent storage entries, automatically extending their TTL (time-to-live) before they expire and get archived.

Built for teams running Soroban contracts in production who don't want a forgotten TTL to archive their contract data out from under them.

---

## Why this exists

Soroban's state-archival model means every contract instance and every persistent storage entry has a TTL measured in ledgers. When the TTL expires, the entry is archived — not deleted, but inaccessible until restored. Restoration requires an on-chain transaction and is not automatic.

If you deploy a Soroban contract and forget about TTL, your users will eventually hit a wall: transactions fail because the contract instance or its data has been archived. This guardian prevents that by watching your entries and extending their TTL before it becomes a problem.

---

## Why this matters

This is infrastructure for developers and teams running Soroban contracts in production — it doesn't surface to end users, but they feel its absence. State archival (TTL expiry) is a Stellar/Soroban-specific design choice that affects every project built on it; this solves a problem every serious Soroban team eventually hits. Without a guardian like this, a team's app can silently break for users when contract data expires unnoticed — transactions fail, data becomes inaccessible, and the incident is hard to diagnose because nothing explicitly "deletes" anything.

Think of it as ecosystem plumbing. Each team that deploys this is one fewer team filing a "my contract stopped working" post-mortem. At scale, that's a whole category of production incident eliminated across the Soroban ecosystem — a network-level benefit even though its direct users are developers, not end users.

---

## Quick start

### 1. Install

This package is not published to npm (`registry.npmjs.org/soroban-ttl-guardian`
returns 404). Build it from source:

```bash
git clone <your-fork-url> soroban-ttl-guardian
cd soroban-ttl-guardian
npm ci
npm run build
# CLI entry point is now dist/cli.js — run it with:
node dist/cli.js --help
```

Optionally link it locally so `ttl-guardian` resolves on your PATH:

```bash
npm link
```

### 2. Create a config file

```json
{
  "rpcUrl": "https://soroban-testnet.stellar.org",
  "networkPassphrase": "Test SDF Network ; September 2015",
  "feePayerSecret": "S...",
  "feePayerMinBalanceXlm": 10,
  "logFile": "ttl-guardian.log",
  "entries": [
    {
      "contractId": "C...",
      "warnThresholdDays": 7,
      "criticalThresholdDays": 2,
      "extendToDays": 30
    }
  ]
}
```

### 3. Run

Built from source as above, the CLI is `dist/cli.js`. If you ran `npm link`, the
bare `ttl-guardian` command also works.

```bash
# Check TTL for a contract instance
node dist/cli.js check --config config.json --contract C...

# Check TTL for the contract code (wasm) entry
node dist/cli.js check --config config.json --contract C... --code

# Print the base64 LedgerKey XDR for a contract storage entry (use in config `keys`)
node dist/cli.js key --contract C... --symbol counter --durability persistent

# Extend TTL manually
node dist/cli.js extend --config config.json --contract C... --days 30

# Run once (check all entries, extend any below warn threshold)
node dist/cli.js run --config config.json

# Run once and print machine-readable JSON (useful for cron/monitoring)
node dist/cli.js run --config config.json --json

# Run continuously every 60 minutes
node dist/cli.js run --config config.json --interval 60
```

### Exit codes for `run`

| Code | Meaning |
|---|---|
| `0` | Every entry is ok or was extended; fee payer is healthy |
| `1` | At least one entry is in error |
| `2` | At least one entry is critical, or the fee payer is critical |

Critical outranks error: a run containing both exits 2.

---

## Config reference

| Field | Type | Default | Description |
|---|---|---|---|
| `rpcUrl` | string | required | Soroban RPC endpoint |
| `networkPassphrase` | string | required | Stellar network passphrase |
| `feePayerSecret` | string | — | Secret key for the fee-payer account. Optional when `TTL_GUARDIAN_FEE_PAYER_SECRET` is set in the environment (the env value wins). |
| `feePayerMinBalanceXlm` | number | `10` | XLM balance below which a critical alert fires |
| `ledgerCloseSeconds` | number | `5` | Ledger close time in seconds used to convert days ↔ ledgers; never measured from the network |
| `watchCode` | boolean | `true` | Also watch and extend the contract code (wasm) entry alongside the instance entry |
| `logFile` | string | `ttl-guardian.log` | Path to the append-only NDJSON log |
| `entries` | array | required | List of entries to watch (see below) |

### Entry config

| Field | Type | Description |
|---|---|---|
| `contractId` | string | Stellar contract ID (C... address) |
| `keys` | string[] | Optional ledger key XDRs (base64) for specific storage entries |
| `warnThresholdDays` | number | Auto-extend when TTL drops to this many days |
| `criticalThresholdDays` | number | Fire critical alert when TTL drops to this many days (must be < warn) |
| `extendToDays` | number | Target TTL in days after extension (must be > warn). The run refuses to start if this converts to `maxEntryTtl` ledgers or more: the network accepts at most `maxEntryTtl − 1` ledgers (observed live on testnet; see `docs/live-proof.md`) |

If `keys` is omitted, only the contract instance (and code when `watchCode: true`) TTL is watched.

---

## Design decisions

**TTL is always computed in ledgers, never wall-clock time.** The guardian converts your human-configured day thresholds to ledger counts using the `ledgerCloseSeconds` value from config (default 5 s, matching Stellar mainnet). This prevents silent drift if Stellar's close time changes — update the config value to recalibrate.

**Skip-if-above-threshold.** If an entry's current TTL is already above the warn threshold, the guardian skips it and doesn't spend fees on a redundant extension. The ledger-count threshold check is the guard.

**Fee-payer low balance is its own critical alert.** If the fee-payer account balance drops below `feePayerMinBalanceXlm`, this fires as a distinct critical alert separate from TTL alerts — because a depleted fee-payer means the guardian itself can't function.

**Append-only log.** Every check and every extension attempt (success or failure) is written to an NDJSON log file. Nothing is lost. The log is the audit trail.

**One entry failing never halts others.** Errors are isolated per-entry.

---

## Pluggable notifier

The `Notifier` interface lets you route critical alerts to any channel. The example
below is compiled automatically by `npm run check:readme-examples`; install the
package from a local checkout (`npm install /path/to/soroban-ttl-guardian`) so the
import resolves.

```typescript
import { TTLGuardian, Notifier, EntryReport, FeePayerStatus } from 'soroban-ttl-guardian';
import { loadConfig } from 'soroban-ttl-guardian';

class MySlackNotifier implements Notifier {
  async onCritical(entry: EntryReport): Promise<void> {
    // post to Slack
  }
  async onFeePayerCritical(status: FeePayerStatus): Promise<void> {
    // post to Slack
  }
}

const config = loadConfig('./config.json');
const guardian = new TTLGuardian(config, new MySlackNotifier());
void guardian;
```

The default `ConsoleNotifier` logs to stderr.

---

## Out of scope for v1

- Multiple networks in a single instance — run one instance per network
- Web dashboard — use the structured log output
- Auto top-up of fee-payer balance — that's a critical alert, not a self-fix
- Restore-from-archive — if the guardian's alerts were ignored and something expired, that's a documented manual recovery path

See open issues for the v2 roadmap.

---

## Testnet end-to-end proof

For a reproducible, evidence-backed proof of every claim on this page — check and
extend of instance, code and storage-key entries, boundary behaviour at the
network's maximum entry TTL, the RPC response for a contract ID that does not
exist (the expired-entry case is recorded there as not observable within a
run), fee-payer alerts, exit codes 0/1/2 from real `run` invocations, `--json`
output, and one-transaction grouped extensions — see
[`docs/live-proof.md`](docs/live-proof.md). It is generated by
`npm run live:proof` and backed by `evidence/run.json`.

---

## License

MIT — see [LICENSE](LICENSE).
