/**
 * Ledger-time conversion helpers.
 *
 * The guardian never measures ledger close times from the network. Days-to-ledgers
 * conversion uses the configured `ledgerCloseSeconds` value (default 5 s, the
 * Stellar mainnet target). Override it in config for networks that close faster
 * or slower; nothing here is inferred at runtime.
 */

/**
 * Default ledger close time used when `ledgerCloseSeconds` is not configured.
 * Stellar mainnet targets ~5 s per ledger.
 */
export const FALLBACK_CLOSE_SECONDS = 5;

/**
 * Converts a ledger count to estimated days using the given close time.
 */
export function ledgersToDays(ledgers: number, closeSeconds: number): number {
  return (ledgers * closeSeconds) / 86400;
}

/**
 * Converts days to ledger count using the given close time.
 */
export function daysToLedgers(days: number, closeSeconds: number): number {
  return Math.ceil((days * 86400) / closeSeconds);
}
