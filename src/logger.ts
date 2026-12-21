import * as fs from 'fs';
import { LogEntry, LogEventType } from './types';

/**
 * Append-only logger that writes NDJSON (newline-delimited JSON) to a file.
 * Every check and extension attempt is recorded here — not just printed to stdout.
 * This is a monitoring tool; losing the history defeats its purpose.
 *
 * Writes are synchronous, so a crash between the write and process exit cannot
 * lose already-logged events. flush() exists so callers can state their intent
 * to have everything on disk before exiting.
 */
export class Logger {
  private readonly logFile: string;

  constructor(logFile: string) {
    this.logFile = logFile;
  }

  log(
    event: LogEventType,
    detail: Record<string, unknown>,
    contractId?: string,
    key?: string,
  ): void {
    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      event,
      ...(contractId !== undefined && { contractId }),
      ...(key !== undefined && { key }),
      detail,
    };
    const line = JSON.stringify(entry) + '\n';
    fs.appendFileSync(this.logFile, line, 'utf-8');
  }

  /** Writes are synchronous; this method documents the flush point for shutdown
   *  paths and is deliberately a no-op that exists for callers and future
   *  buffering implementations. */
  flush(): void {
    // Nothing to do: appendFileSync has already hit the filesystem.
  }
}
