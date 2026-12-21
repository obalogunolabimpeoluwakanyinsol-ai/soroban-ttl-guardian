#!/usr/bin/env node
/**
 * soroban-ttl-guardian CLI
 *
 * Commands:
 *   check --config <file> --contract <id> [--key <xdr> | --code]
 *   extend --config <file> --contract <id> [--key <xdr> | --code] --days <n>
 *   run --config <file> [--interval <minutes>] [--json]
 *   key --contract <id> --symbol <name> --durability persistent|temporary
 */
import { Command } from 'commander';

import { loadConfig } from './config';
import { TTLGuardian } from './guardian';
import { buildContractDataKeyXdr } from './keys';
import { exitCodeForReport, renderCheckOutput, renderRunOutput } from './output';

/**
 * Runs the CLI against the given argv (including the node/script entries) and
 * returns the process exit code:
 *
 *   run:    0 when every entry is ok or extended, 1 when any entry is in
 *           error, 2 when any entry is critical or the fee payer is critical
 *           (critical wins over error)
 *   check / extend / key: 0 on success, 1 on failure
 */
export async function runCli(argv: string[]): Promise<number> {
  let exitCode = 0;
  let jsonOutput = false;

  const program = new Command();

  program
    .name('ttl-guardian')
    .description('Monitor and auto-extend TTL for Soroban contract instances and storage entries')
    .version('0.1.0')
    .exitOverride();

  program
    .command('check')
    .description('Check the current TTL for a contract instance, its code entry, or a storage key')
    .requiredOption('-c, --config <file>', 'Path to guardian config JSON file')
    .requiredOption('--contract <id>', 'Stellar contract ID')
    .option('--key <xdr>', 'Ledger key XDR (base64) for a specific storage entry')
    .option('--code', 'Check the contract code (wasm) entry instead of the instance entry')
    .action(async (opts: { config: string; contract: string; key?: string; code?: boolean }) => {
      const config = loadConfig(opts.config);
      const guardian = new TTLGuardian(config);
      const result = opts.code
        ? await guardian.checkCode(opts.contract)
        : await guardian.checkEntry(opts.contract, opts.key);
      console.log(JSON.stringify(result, null, 2));
      console.log(renderCheckOutput(result));
      exitCode = 0;
    });

  program
    .command('extend')
    .description('Extend TTL for a contract instance, its code entry, or a storage key')
    .requiredOption('-c, --config <file>', 'Path to guardian config JSON file')
    .requiredOption('--contract <id>', 'Stellar contract ID')
    .option('--key <xdr>', 'Ledger key XDR (base64) for a specific storage entry')
    .option('--code', 'Extend the contract code (wasm) entry instead of the instance entry')
    .requiredOption('--days <n>', 'Number of days to extend TTL to', parseFloat)
    .action(async (opts: { config: string; contract: string; key?: string; code?: boolean; days: number }) => {
      const config = loadConfig(opts.config);
      const guardian = new TTLGuardian(config);
      const result = opts.code
        ? await guardian.extendCode(opts.contract, opts.days)
        : await guardian.extendEntry(opts.contract, opts.key, opts.days);
      console.log(JSON.stringify(result, null, 2));
      exitCode = 0;
    });

  program
    .command('run')
    .description('Run the guardian (once, or continuously with --interval)')
    .requiredOption('-c, --config <file>', 'Path to guardian config JSON file')
    .option('--interval <minutes>', 'Run continuously every N minutes', parseFloat)
    .option('--json', 'Print the run report as one machine-readable JSON line')
    .action(async (opts: { config: string; interval?: number; json?: boolean }) => {
      jsonOutput = opts.json === true;
      const config = loadConfig(opts.config);
      const guardian = new TTLGuardian(config);
      if (opts.interval !== undefined) {
        console.log(`Starting guardian, interval=${opts.interval}m. Press Ctrl+C to stop.`);
        guardian.start(opts.interval);
        // SIGTERM and SIGINT are handled identically: stop, flush the log, exit 0.
        const shutdown = (): void => {
          guardian.stop();
          guardian.logger.flush();
          process.exit(0);
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
        // Keep the process alive until a signal arrives.
        await new Promise(() => undefined);
        exitCode = 0;
        return;
      }
      const report = await guardian.runOnce();
      console.log(renderRunOutput(report, { json: jsonOutput }));
      exitCode = exitCodeForReport(report);
    });

  program
    .command('key')
    .description('Print the base64 LedgerKey XDR for a contract-data storage entry with a symbol key')
    .requiredOption('--contract <id>', 'Stellar contract ID')
    .requiredOption('--symbol <name>', 'Storage key symbol name')
    .requiredOption('--durability <kind>', 'persistent or temporary')
    .action((opts: { contract: string; symbol: string; durability: string }) => {
      const durability = opts.durability.toLowerCase();
      if (durability !== 'persistent' && durability !== 'temporary') {
        throw new Error(
          `Invalid durability '${opts.durability}': expected 'persistent' or 'temporary'.`,
        );
      }
      console.log(
        buildContractDataKeyXdr({
          contractId: opts.contract,
          symbol: opts.symbol,
          durability,
        }),
      );
      exitCode = 0;
    });

  try {
    await program.parseAsync(argv);
  } catch (err) {
    const message = (err as { message?: string }).message ?? String(err);
    if (jsonOutput) {
      console.log(JSON.stringify({ error: message }));
    } else {
      console.error(message);
    }
    return 1;
  }
  return exitCode;
}

if (require.main === module) {
  runCli(process.argv)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: Error) => {
      console.error(err.message);
      process.exitCode = 1;
    });
}
