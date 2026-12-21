import { EntryReport, FeePayerStatus, GuardianReport } from './types';

/**
 * Exit code rules for the `run` command (and any caller driving a full cycle):
 *
 *   0 — every entry is ok or extended, and the fee payer is not critical
 *   1 — at least one entry is in error
 *   2 — at least one entry is critical, or the fee payer is critical
 *
 * Precedence: critical beats error, so a run containing both an errored entry
 * and a critical entry exits 2 — the critical signal is the one an operator
 * must act on first.
 */
export function exitCodeForReport(report: GuardianReport): number {
  const anyCritical = report.feePayer.isCritical || report.entries.some((e) => e.status === 'critical');
  if (anyCritical) return 2;
  const anyError = report.entries.some((e) => e.status === 'error');
  if (anyError) return 1;
  return 0;
}

function describeEntry(entry: EntryReport): string {
  const target = entry.kind === 'key' && entry.key ? `key=${entry.key}` : entry.kind;
  const ttl = `${entry.ttlEstimatedDays.toFixed(2)}d (${entry.ttlLedgers} ledgers)`;
  const error = entry.error ? ` error=${entry.error}` : '';
  const tx = entry.extension ? ` tx=${entry.extension.txHash}` : '';
  return `  ${entry.contractId} [${target}] status=${entry.status} ttl=${ttl}${tx}${error}`;
}

/** Renders the run report either as one machine-readable JSON line (--json)
 *  or as human-readable text. */
export function renderRunOutput(report: GuardianReport, opts: { json: boolean }): string {
  if (opts.json) {
    return JSON.stringify(report);
  }
  const lines: string[] = [
    `ttl-guardian run ${report.timestamp}`,
    ...report.entries.map(describeEntry),
    `fee-payer: ${report.feePayer.balanceXlm.toFixed(2)} XLM${report.feePayer.isCritical ? ' (CRITICAL)' : ''}`,
    `checked=${report.checkedCount} extended=${report.extendedCount} critical=${report.criticalCount} errors=${report.errorCount}`,
  ];
  if (report.networkMaxEntryTtlLedgers !== undefined) {
    lines.push(`network maxEntryTtl=${report.networkMaxEntryTtlLedgers} ledgers`);
  }
  return lines.join('\n');
}

/** Human-readable one-liner for a single entry check. */
export function renderCheckOutput(entry: {
  contractId: string;
  kind: string;
  key?: string;
  ttlLedgers: number;
  ttlEstimatedDays: number;
}): string {
  const target = entry.kind === 'key' && entry.key ? `key=${entry.key}` : entry.kind;
  return `${entry.contractId} [${target}] ttl=${entry.ttlEstimatedDays.toFixed(2)}d (${entry.ttlLedgers} ledgers)`;
}

/** Type-only import guard so FeePayerStatus stays part of this module's contract. */
export type { FeePayerStatus };
