/**
 * soroban-ttl-guardian — Core types
 *
 * TTL is always denominated in ledgers on Stellar. The service converts human-configured
 * "days" thresholds to ledger counts using the configured `ledgerCloseSeconds` value
 * (default 5 s). Close time is never measured at runtime.
 */

import { z } from 'zod';

import { FALLBACK_CLOSE_SECONDS } from './ledger';

/** Environment variable that overrides the config-file fee-payer secret. */
export const FEE_PAYER_SECRET_ENV_VAR = 'TTL_GUARDIAN_FEE_PAYER_SECRET';

// ---------------------------------------------------------------------------
// Config schema (validated with zod at startup)
// ---------------------------------------------------------------------------

/**
 * A ledger key in base64 XDR identifying a specific storage entry to watch.
 */
export type LedgerKeyXdr = string;

/**
 * Which kind of ledger entry a check or extension targets.
 *
 * - instance: the contract instance entry (ContractDataEntry with the
 *   scvLedgerKeyContractInstance key)
 * - code: the contract code (wasm) entry — a contract needs both its instance
 *   entry and its code entry to be live
 * - key: an explicitly configured storage entry key
 */
export type EntryKind = 'instance' | 'code' | 'key';

/** One watchable target resolved to a single ledger entry. */
export interface WatchTarget {
  contractId: string;
  kind: EntryKind;
  /** Base64 LedgerKey XDR; only set for kind === 'key'. */
  key?: LedgerKeyXdr;
}

/**
 * Configuration for a single watched contract or storage entry.
 */
export const WatchEntrySchema = z.object({
  contractId: z.string().min(1),
  keys: z.array(z.string()).optional(),
  warnThresholdDays: z.number().positive(),
  criticalThresholdDays: z.number().positive(),
  extendToDays: z.number().positive(),
}).refine(
  (e) => e.criticalThresholdDays < e.warnThresholdDays,
  { message: 'criticalThresholdDays must be less than warnThresholdDays' },
).refine(
  (e) => e.extendToDays > e.warnThresholdDays,
  { message: 'extendToDays must be greater than warnThresholdDays' },
);

export type WatchEntry = z.infer<typeof WatchEntrySchema>;

/**
 * Top-level guardian configuration.
 *
 * The fee-payer secret may come from the config file or from the
 * TTL_GUARDIAN_FEE_PAYER_SECRET environment variable; the environment value
 * always wins over the file. `feePayerSecret` is therefore optional in the
 * file, but loading fails when neither source provides it.
 */
export const GuardianConfigSchema = z.object({
  /** Stellar RPC endpoint URL */
  rpcUrl: z.string().url(),
  /** Stellar network passphrase */
  networkPassphrase: z.string().min(1),
  /** Stellar secret key for the fee-payer account. Optional when the
   *  TTL_GUARDIAN_FEE_PAYER_SECRET environment variable is set. */
  feePayerSecret: z.string().min(1).optional(),
  /** Minimum fee-payer XLM balance before a low-balance critical alert fires */
  feePayerMinBalanceXlm: z.number().positive().default(10),
  /** Ledger close time in seconds used to convert days ↔ ledgers.
   *  Defaults to 5 s (Stellar mainnet target). Override for testnet or custom networks.
   *  The value is never measured from the network. */
  ledgerCloseSeconds: z.number().positive().default(FALLBACK_CLOSE_SECONDS),
  /** Also watch and extend the contract code (wasm) entry of each configured
   *  contract, in addition to its instance entry. Defaults to true. */
  watchCode: z.boolean().default(true),
  /** Entries to watch */
  entries: z.array(WatchEntrySchema).min(1),
  /** Path to the append-only log file */
  logFile: z.string().min(1).default('ttl-guardian.log'),
});

export type GuardianConfig = z.infer<typeof GuardianConfigSchema>;

// ---------------------------------------------------------------------------
// Runtime types produced by TTLGuardian methods
// ---------------------------------------------------------------------------

/** Result of checking the current TTL for one entry. */
export interface TtlCheckResult {
  contractId: string;
  /** Which ledger entry this result describes. */
  kind: EntryKind;
  /** The ledger key XDR if this is a storage-key check; undefined otherwise. */
  key: LedgerKeyXdr | undefined;
  /** Current TTL in ledgers remaining. */
  ttlLedgers: number;
  /** Estimated TTL in days, computed from the configured ledger close time. */
  ttlEstimatedDays: number;
}

/** Result of extending TTL for one entry. */
export interface TtlExtendResult {
  contractId: string;
  kind: EntryKind;
  key: LedgerKeyXdr | undefined;
  /** Transaction hash of the extension transaction (shared when several
   *  entries were extended by a single transaction). */
  txHash: string;
  /** New TTL in ledgers after extension. */
  newTtlLedgers: number;
  /** Whether the post-transaction TTL is strictly greater than the pre-transaction TTL. */
  ttlIncreased: boolean;
}

/** Status of one entry after a runOnce cycle. */
export type EntryStatus = 'ok' | 'extended' | 'critical' | 'error';

export interface EntryReport {
  contractId: string;
  kind: EntryKind;
  key: LedgerKeyXdr | undefined;
  status: EntryStatus;
  ttlLedgers: number;
  ttlEstimatedDays: number;
  /** Set if status === 'extended' */
  extension?: TtlExtendResult;
  /** Set if status === 'error' */
  error?: string;
}

/** Fee-payer account status included in each GuardianReport. */
export interface FeePayerStatus {
  /** XLM balance of the fee-payer account. */
  balanceXlm: number;
  /** True if balance is below feePayerMinBalanceXlm — fires a critical alert. */
  isCritical: boolean;
}

/** Structured report returned by runOnce(). */
export interface GuardianReport {
  /** ISO-8601 timestamp of when this run started. */
  timestamp: string;
  entries: EntryReport[];
  feePayer: FeePayerStatus;
  /** The network's maximum entry TTL in ledgers, when it could be read. */
  networkMaxEntryTtlLedgers?: number;
  /** Total count of entries checked. */
  checkedCount: number;
  /** Count of entries that were extended. */
  extendedCount: number;
  /** Count of entries in critical state. */
  criticalCount: number;
  /** Count of entries that errored. */
  errorCount: number;
}

// ---------------------------------------------------------------------------
// Log entry types (append-only log)
// ---------------------------------------------------------------------------

export type LogEventType =
  | 'check'
  | 'extend_attempt'
  | 'extend_success'
  | 'extend_failure'
  | 'critical_alert'
  | 'fee_payer_critical'
  | 'run_skipped'
  | 'run_complete';

export interface LogEntry {
  timestamp: string;
  event: LogEventType;
  contractId?: string;
  key?: string;
  detail: Record<string, unknown>;
}

/** Optional constructor knobs: RPC transport injection, confirmation tuning,
 *  instrumentation hooks for the live-proof script, and an explicit bypass of
 *  the network maximum-TTL check (live proof only). */
export interface GuardianOptions {
  fetchImpl?: typeof fetch;
  pollAttempts?: number;
  pollDelayMs?: number;
  skipMaxTtlValidation?: boolean;
  /** Called with the unsigned and the signed base64 transaction envelope XDR
   *  right before submission. Never receives the secret key. */
  onSubmit?: (unsignedXdr: string, signedXdr: string) => void;
}
