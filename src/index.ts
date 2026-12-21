// Public API surface for soroban-ttl-guardian
export { TTLGuardian } from './guardian';
export { loadConfig } from './config';
export { Logger } from './logger';
export { buildContractDataKeyXdr } from './keys';
export { exitCodeForReport, renderRunOutput, renderCheckOutput } from './output';
export { runCli } from './cli';
export {
  FEE_PAYER_SECRET_ENV_VAR,
  type GuardianConfig,
  type WatchEntry,
  type LedgerKeyXdr,
  type EntryKind,
  type WatchTarget,
  type TtlCheckResult,
  type TtlExtendResult,
  type EntryReport,
  type GuardianReport,
  type GuardianOptions,
  type FeePayerStatus,
  type EntryStatus,
  type LogEntry,
  type LogEventType,
} from './types';
export type { Notifier } from './notifier';
