import {
  Account,
  Keypair,
  Transaction,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

import {
  EntryKind,
  EntryReport,
  FEE_PAYER_SECRET_ENV_VAR,
  FeePayerStatus,
  GuardianConfig,
  GuardianOptions,
  GuardianReport,
  LedgerKeyXdr,
  TtlCheckResult,
  TtlExtendResult,
  WatchEntry,
  WatchTarget,
} from './types';
import { Notifier, ConsoleNotifier } from './notifier';
import { Logger } from './logger';
import { daysToLedgers, ledgersToDays } from './ledger';
import { buildArchivalConfigKeyXdr } from './keys';
import {
  decodeAccountBalanceStroops,
  decodeArchivalTtlSettings,
  decodeContractDataPayload,
  decodeAccountSequence,
} from './entrydecode';

/** One entry as returned by the raw getLedgerEntries JSON-RPC method. */
interface RawLedgerEntry {
  /** base64 LedgerKey XDR */
  key: string;
  liveUntilLedgerSeq?: number;
  /** base64 LedgerEntry XDR */
  xdr?: string;
}

interface RawLedgerEntriesResult {
  entries: RawLedgerEntry[];
  latestLedger: number;
}

interface RawSendTransactionResult {
  status: string;
  hash?: string;
  errorResultXdr?: string;
}

interface RawGetTransactionResult {
  status: string;
  resultXdr?: string;
}

interface RawSimulateResult {
  /** Protocol 20–21: sorobanData (older field name). */
  sorobanData?: string;
  /** Protocol 22+: transactionData (renamed from sorobanData). */
  transactionData?: string;
  minResourceFee?: string;
}

/**
 * TTLGuardian watches Soroban ledger entries (contract instances, contract code
 * entries, and configured storage keys) and extends their TTL with
 * extendFootprintTtl transactions before they expire.
 *
 * All RPC reads and confirmation go through raw JSON-RPC requests issued with
 * fetch; the SDK is used only to build, sign and encode transactions. The
 * SDK's getTransaction parser is deliberately not used: it cannot decode the
 * result XDR of extendFootprintTtl transactions, which previously led to
 * error-message matching that could mask real failures.
 */
export class TTLGuardian {
  protected readonly config: GuardianConfig;
  protected readonly notifier: Notifier;
  public readonly logger: Logger;
  protected readonly ledgerCloseSeconds: number;
  protected readonly fetchImpl: typeof fetch;
  protected readonly pollAttempts: number;
  protected readonly pollDelayMs: number;
  protected readonly skipMaxTtlValidation: boolean;
  protected readonly onSubmit?: (unsignedXdr: string, signedXdr: string) => void;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private runInProgress = false;
  private maxEntryTtlLedgers: number | null = null;
  private readonly codeKeyCache = new Map<string, xdr.LedgerKey>();

  constructor(
    config: GuardianConfig,
    notifier: Notifier = new ConsoleNotifier(),
    options: GuardianOptions = {},
  ) {
    this.config = config;
    this.notifier = notifier;
    this.logger = new Logger(config.logFile);
    this.ledgerCloseSeconds = config.ledgerCloseSeconds;
    this.fetchImpl = options.fetchImpl ?? (globalThis.fetch as typeof fetch);
    this.pollAttempts = options.pollAttempts ?? 20;
    this.pollDelayMs = options.pollDelayMs ?? 1500;
    this.skipMaxTtlValidation = options.skipMaxTtlValidation ?? false;
    this.onSubmit = options.onSubmit;
  }

  // -------------------------------------------------------------------------
  // RPC plumbing (raw JSON-RPC over fetch)
  // -------------------------------------------------------------------------

  protected async rpc<T>(method: string, params: Record<string, unknown>): Promise<T> {
    const response = await this.fetchImpl(this.config.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    if (!response.ok) {
      throw new Error(`RPC ${method} failed: HTTP ${response.status}`);
    }
    const body = (await response.json()) as {
      result?: unknown;
      error?: { code: number; message: string };
    };
    if (body.error) {
      throw new Error(
        `RPC ${method} failed: ${body.error.code} ${body.error.message}`,
      );
    }
    return body.result as T;
  }

  protected async readLedgerEntries(
    keys: xdr.LedgerKey[],
  ): Promise<{ latestLedger: number; byKey: Map<string, RawLedgerEntry> }> {
    const result = await this.rpc<RawLedgerEntriesResult>('getLedgerEntries', {
      keys: keys.map((k) => k.toXDR('base64')),
    });
    const byKey = new Map<string, RawLedgerEntry>();
    for (const entry of result.entries ?? []) {
      if (entry && typeof entry.key === 'string') {
        byKey.set(entry.key, entry);
      }
    }
    return { latestLedger: result.latestLedger, byKey };
  }

  private decodeLedgerEntry(entryB64: string): never {
    throw new Error(
      `Whole-ledger-entry decoding is not used: the RPC returns entries in the network's raw arm layout, decoded by src/entrydecode.ts (received ${entryB64.slice(0, 12)}…).`,
    );
  }

  // -------------------------------------------------------------------------
  // Ledger key construction
  // -------------------------------------------------------------------------

  protected buildInstanceKey(contractId: string): xdr.LedgerKey {
    const contractIdBytes = StrKey.decodeContract(contractId);
    const scAddress = xdr.ScAddress.scAddressTypeContract(
      xdr.Hash.fromXDR(Buffer.from(contractIdBytes)),
    );
    return xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: scAddress,
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
  }

  protected buildKeyFromXdr(key: LedgerKeyXdr): xdr.LedgerKey {
    return xdr.LedgerKey.fromXDR(key, 'base64');
  }

  protected buildCodeKey(wasmHash: Buffer): xdr.LedgerKey {
    return xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: xdr.Hash.fromXDR(wasmHash) }),
    );
  }

  protected buildAccountKey(publicKey: string): xdr.LedgerKey {
    return xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(publicKey).xdrPublicKey() }),
    );
  }

  protected buildArchivalConfigKey(): xdr.LedgerKey {
    return xdr.LedgerKey.fromXDR(buildArchivalConfigKeyXdr(), 'base64');
  }

  /**
   * Resolves the contract-code (wasm) ledger key for a contract by reading its
   * instance entry and taking the wasm hash from the executable. The result is
   * cached per contract.
   */
  protected async resolveCodeKey(contractId: string): Promise<xdr.LedgerKey> {
    const cached = this.codeKeyCache.get(contractId);
    if (cached) return cached;

    const instanceKey = this.buildInstanceKey(contractId);
    const { byKey } = await this.readLedgerEntries([instanceKey]);
    const raw = byKey.get(instanceKey.toXDR('base64'));
    if (!raw || raw.xdr === undefined) {
      throw new Error(archivalErrorMessage(contractId, 'instance'));
    }
    const decoded = decodeContractDataPayload(raw.xdr);
    if (!decoded.isContractInstance) {
      throw new Error(
        `Contract instance entry for ${contractId} has no contract instance value; decoded arm payload: ${JSON.stringify(decoded)}`,
      );
    }
    if (decoded.wasmHash === null) {
      throw new Error(
        `Contract ${contractId} is not wasm-backed (no wasm hash in its instance entry); no code entry to watch.`,
      );
    }
    const key = this.buildCodeKey(decoded.wasmHash);
    this.codeKeyCache.set(contractId, key);
    return key;
  }

  protected async targetKey(target: WatchTarget): Promise<xdr.LedgerKey> {
    if (target.kind === 'key' && target.key !== undefined) {
      return this.buildKeyFromXdr(target.key);
    }
    if (target.kind === 'code') {
      return this.resolveCodeKey(target.contractId);
    }
    return this.buildInstanceKey(target.contractId);
  }

  // -------------------------------------------------------------------------
  // Checks
  // -------------------------------------------------------------------------

  async checkTarget(target: WatchTarget): Promise<TtlCheckResult> {
    const key = await this.targetKey(target);
    const { latestLedger, byKey } = await this.readLedgerEntries([key]);
    const raw = byKey.get(key.toXDR('base64'));
    if (!raw) {
      throw new Error(archivalErrorMessage(target.contractId, target.kind));
    }
    const expirationLedger = raw.liveUntilLedgerSeq ?? 0;
    const ttlLedgers = Math.max(0, expirationLedger - latestLedger);
    const ttlEstimatedDays = ledgersToDays(ttlLedgers, this.ledgerCloseSeconds);
    this.logger.log(
      'check',
      { kind: target.kind, ttlLedgers, ttlEstimatedDays, expirationLedger, latestLedger },
      target.contractId,
      target.key,
    );
    return { contractId: target.contractId, kind: target.kind, key: target.key, ttlLedgers, ttlEstimatedDays };
  }

  async checkEntry(contractId: string, key?: LedgerKeyXdr): Promise<TtlCheckResult> {
    const target: WatchTarget = key === undefined
      ? { contractId, kind: 'instance' }
      : { contractId, kind: 'key', key };
    return this.checkTarget(target);
  }

  /** Checks the contract code (wasm) entry TTL for a contract. */
  async checkCode(contractId: string): Promise<TtlCheckResult> {
    return this.checkTarget({ contractId, kind: 'code' });
  }

  // -------------------------------------------------------------------------
  // Network maximum TTL
  // -------------------------------------------------------------------------

  /**
   * Reads the network's state-archival configuration (the
   * contractStateArchival config setting) and returns its maxEntryTtl in
   * ledgers. Cached after the first read.
   */
  protected async readMaxEntryTtl(): Promise<number> {
    if (this.maxEntryTtlLedgers !== null) return this.maxEntryTtlLedgers;
    const key = this.buildArchivalConfigKey();
    const { byKey } = await this.readLedgerEntries([key]);
    const raw = byKey.get(key.toXDR('base64'));
    if (!raw || raw.xdr === undefined) {
      throw new Error('Could not read the network contractStateArchival configuration setting.');
    }
    const { maxEntryTtl } = decodeArchivalTtlSettings(raw.xdr);
    const maxTtl = maxEntryTtl;
    this.maxEntryTtlLedgers = maxTtl;
    return maxTtl;
  }

  /**
   * Rejects configurations whose extendToDays converts to ledgers at or above
   * the network's maxEntryTtl, before any fee is spent. The network itself
   * rejects extendFootprintTtl with extendTo == maxEntryTtl and accepts
   * maxEntryTtl - 1 (observed live on testnet; see docs/live-proof.md), so the
   * guard uses the same boundary. The error names the contract, the requested
   * ledger count and the network maximum.
   */
  protected async validateMaxTtl(): Promise<number> {
    if (this.skipMaxTtlValidation) {
      try {
        return await this.readMaxEntryTtl();
      } catch {
        return 0; // bypass mode: report 0 = unknown rather than failing the run
      }
    }
    const maxTtl = await this.readMaxEntryTtl();
    const problems: string[] = [];
    for (const entry of this.config.entries) {
      const ledgers = daysToLedgers(entry.extendToDays, this.ledgerCloseSeconds);
      if (ledgers >= maxTtl) {
        problems.push(
          `${entry.contractId}: extendToDays=${entry.extendToDays} converts to ${ledgers} ledgers, at or above the network maxEntryTtl of ${maxTtl} ledgers (the network accepts at most maxEntryTtl - 1 = ${maxTtl - 1} ledgers)`,
        );
      }
    }
    if (problems.length > 0) {
      throw new Error(
        `extendToDays reaches the network maximum entry TTL (maxEntryTtl=${maxTtl} ledgers; the network accepts at most maxEntryTtl - 1):\n  - ${problems.join('\n  - ')}`,
      );
    }
    return maxTtl;
  }

  // -------------------------------------------------------------------------
  // Fee payer
  // -------------------------------------------------------------------------

  private getFeePayerSecret(): string {
    const envSecret = process.env[FEE_PAYER_SECRET_ENV_VAR];
    if (envSecret !== undefined && envSecret.length > 0) return envSecret;
    const fileSecret = this.config.feePayerSecret;
    if (fileSecret !== undefined) return fileSecret;
    throw new Error(
      `No fee-payer secret available: set feePayerSecret in the config file or the ${FEE_PAYER_SECRET_ENV_VAR} environment variable.`,
    );
  }

  /**
   * Reads the fee-payer's native balance from its account ledger entry.
   * A balance below feePayerMinBalanceXlm is its own critical alert.
   */
  private async checkFeePayerStatus(): Promise<FeePayerStatus> {
    try {
      const keypair = Keypair.fromSecret(this.getFeePayerSecret());
      const accountKey = this.buildAccountKey(keypair.publicKey());
      const { byKey } = await this.readLedgerEntries([accountKey]);
      const raw = byKey.get(accountKey.toXDR('base64'));
      if (!raw || raw.xdr === undefined) {
        return { balanceXlm: 0, isCritical: true };
      }
      const balanceStroops = decodeAccountBalanceStroops(raw.xdr);
      const balanceXlm = Number(balanceStroops) / 10_000_000;
      return { balanceXlm, isCritical: balanceXlm < this.config.feePayerMinBalanceXlm };
    } catch {
      // If the balance cannot be read (unfunded account, RPC failure), treat as critical.
      return { balanceXlm: 0, isCritical: true };
    }
  }

  // -------------------------------------------------------------------------
  // Extensions
  // -------------------------------------------------------------------------

  /**
   * Extends several targets of one contract with a single extendFootprintTtl
   * transaction whose read-only footprint carries every target's ledger key.
   * Per-target results report whether that target's TTL actually increased;
   * transport or on-chain failures throw.
   */
  async extendTargets(
    contractId: string,
    targets: WatchTarget[],
    extendToDays: number,
  ): Promise<TtlExtendResult[]> {
    const extendToLedgers = daysToLedgers(extendToDays, this.ledgerCloseSeconds);
    const keys = await Promise.all(targets.map((t) => this.targetKey(t)));

    for (let i = 0; i < targets.length; i++) {
      this.logger.log(
        'extend_attempt',
        { kind: targets[i].kind, extendToDays, extendToLedgers },
        contractId,
        targets[i].key,
      );
    }

    try {
      const keypair = Keypair.fromSecret(this.getFeePayerSecret());
      // There is no getAccount JSON-RPC method. The SDK's Server.getAccount is
      // a client-side helper that builds the account LedgerKey and reads the
      // account ledger entry through getLedgerEntries (see the SDK's
      // rpc/server.js); this guardian does the same through its raw RPC layer,
      // decoding the sequence number from the returned entry.
      const accountKey = this.buildAccountKey(keypair.publicKey());
      const { byKey: accountByKey } = await this.readLedgerEntries([accountKey]);
      const rawAccountEntry = accountByKey.get(accountKey.toXDR('base64'));
      if (!rawAccountEntry || rawAccountEntry.xdr === undefined) {
        throw new Error(`Fee-payer account ${keypair.publicKey()} not found on this network.`);
      }
      const sequence = decodeAccountSequence(rawAccountEntry.xdr);
      const account = new Account(keypair.publicKey(), sequence);

      const sorobanData = new SorobanDataBuilder().setReadOnly(keys).build();

      const buildTx = (fee: string, data: xdr.SorobanTransactionData): Transaction =>
        new TransactionBuilder(account, {
          fee,
          networkPassphrase: this.config.networkPassphrase,
        })
          .addOperation(Operation.extendFootprintTtl({ extendTo: extendToLedgers }))
          .setSorobanData(data)
          .setNetworkPassphrase(this.config.networkPassphrase)
          .setTimeout(30)
          .build();

      // extendTo is a relative ledger count; footprint keys are read-only.
      // Build the unsigned tx for simulation and for the onSubmit callback.
      // Note: each TransactionBuilder.build() call mutates `account` by
      // incrementing its sequence number, so the unsigned and signed builds
      // each need a fresh Account object derived from the same base sequence.
      const unsignedTx = buildTx('100', sorobanData);
      const unsignedXdr = unsignedTx.toXDR();

      const simulated = await this.rpc<RawSimulateResult>('simulateTransaction', {
        transaction: unsignedXdr,
      });
      let finalData = sorobanData;
      let fee = '100';
      if (simulated.transactionData !== undefined || simulated.sorobanData !== undefined) {
        const dataB64 = simulated.transactionData ?? simulated.sorobanData;
        const merged = new SorobanDataBuilder(dataB64);
        const footprint = merged.build().resources().footprint();
        const unionKeys = [...footprint.readOnly(), ...keys];
        const seen = new Set<string>();
        const deduped = unionKeys.filter((k) => {
          const b64 = k.toXDR('base64');
          if (seen.has(b64)) return false;
          seen.add(b64);
          return true;
        });
        merged.setReadOnly(deduped);
        finalData = merged.build();
      }
      if (simulated.minResourceFee !== undefined) {
        fee = String(Math.max(100, Number(simulated.minResourceFee) + 100));
      }

      // The first buildTx call incremented account's internal sequence number.
      // Reset it to the base sequence so finalTx uses the correct N+1 (not N+2).
      const finalAccount = new Account(keypair.publicKey(), sequence);
      const finalTx = new TransactionBuilder(finalAccount, {
        fee,
        networkPassphrase: this.config.networkPassphrase,
      })
        .addOperation(Operation.extendFootprintTtl({ extendTo: extendToLedgers }))
        .setSorobanData(finalData)
        .setNetworkPassphrase(this.config.networkPassphrase)
        .setTimeout(30)
        .build();
      finalTx.sign(keypair);
      const signedXdr = finalTx.toXDR();
      this.onSubmit?.(unsignedXdr, signedXdr);

      // Pre-transaction TTL per target (the guard the report is judged by).
      const before = await Promise.all(
        targets.map((t) => this.checkTarget(t).then((r) => r.ttlLedgers)),
      );

      const txHash = await this.submit(signedXdr);
      await this.confirm(txHash);

      const results: TtlExtendResult[] = [];
      for (let i = 0; i < targets.length; i++) {
        const after = await this.checkTarget(targets[i]);
        const ttlIncreased = after.ttlLedgers > before[i];
        this.logger.log(
          ttlIncreased ? 'extend_success' : 'extend_failure',
          ttlIncreased
            ? { kind: targets[i].kind, txHash, newTtlLedgers: after.ttlLedgers }
            : {
                kind: targets[i].kind,
                txHash,
                reason: 'TTL did not increase',
                ttlBefore: before[i],
                newTtlLedgers: after.ttlLedgers,
              },
          contractId,
          targets[i].key,
        );
        results.push({
          contractId,
          kind: targets[i].kind,
          key: targets[i].key,
          txHash,
          newTtlLedgers: after.ttlLedgers,
          ttlIncreased,
        });
      }
      return results;
    } catch (err) {
      const message = (err as Error).message ?? String(err);
      for (const target of targets) {
        this.logger.log(
          'extend_failure',
          { kind: target.kind, error: message },
          contractId,
          target.key,
        );
      }
      throw err;
    }
  }

  /** Sends a transaction, retrying transient TRY_AGAIN_LATER responses. */
  private async submit(signedXdr: string): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await this.rpc<RawSendTransactionResult>('sendTransaction', {
        transaction: signedXdr,
      });
      if (response.status === 'ERROR') {
        const detail = response.errorResultXdr
          ? decodeResultCodes(response.errorResultXdr)
          : 'no error result returned';
        throw new Error(`Transaction submission error: ${detail}`);
      }
      if (response.status === 'PENDING' || response.status === 'DUPLICATE') {
        if (response.hash) return response.hash;
        throw new Error('RPC accepted the transaction but returned no hash.');
      }
      if (response.status === 'TRY_AGAIN_LATER') {
        await delay(this.pollDelayMs);
        continue;
      }
      throw new Error(`Unknown sendTransaction status: ${response.status}`);
    }
    throw new Error('Transaction submission kept being deferred (TRY_AGAIN_LATER).');
  }

  /**
   * Confirms a transaction with raw getTransaction requests: SUCCESS is
   * confirmation, FAILED is a failure whose decoded result code lands in the
   * thrown error, NOT_FOUND means still pending until the attempt budget runs
   * out. There is no SDK transaction parsing and no error-message matching.
   */
  private async confirm(txHash: string): Promise<void> {
    for (let attempt = 0; attempt < this.pollAttempts; attempt++) {
      const response = await this.rpc<RawGetTransactionResult>('getTransaction', { hash: txHash });
      if (response.status === 'SUCCESS') return;
      if (response.status === 'FAILED') {
        const detail = response.resultXdr
          ? decodeResultCodes(response.resultXdr)
          : 'no result XDR returned';
        throw new Error(`Transaction failed on-chain (${txHash}): ${detail}`);
      }
      if (response.status !== 'NOT_FOUND') {
        throw new Error(`Unknown getTransaction status '${response.status}' for ${txHash}.`);
      }
      await delay(this.pollDelayMs);
    }
    throw new Error(`Transaction did not confirm within timeout (${txHash}).`);
  }

  /** Extends a single entry (instance or explicit storage key). Throws when the
   *  transaction fails or the TTL did not actually increase. */
  async extendEntry(
    contractId: string,
    key: LedgerKeyXdr | undefined,
    extendToDays: number,
  ): Promise<TtlExtendResult> {
    const target: WatchTarget = key === undefined
      ? { contractId, kind: 'instance' }
      : { contractId, kind: 'key', key };
    const [result] = await this.extendTargets(contractId, [target], extendToDays);
    if (!result.ttlIncreased) {
      throw new Error(
        `Extension did not increase TTL for ${contractId} (${target.kind}): before-extension TTL stayed at ${result.newTtlLedgers} ledgers (tx ${result.txHash}).`,
      );
    }
    return result;
  }

  /** Extends the contract code (wasm) entry alone. */
  async extendCode(contractId: string, extendToDays: number): Promise<TtlExtendResult> {
    const [result] = await this.extendTargets(
      contractId,
      [{ contractId, kind: 'code' }],
      extendToDays,
    );
    if (!result.ttlIncreased) {
      throw new Error(
        `Extension did not increase TTL for the code entry of ${contractId}: TTL stayed at ${result.newTtlLedgers} ledgers (tx ${result.txHash}).`,
      );
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------

  /**
   * Runs one full cycle: validate the configured extendToDays against the
   * network maxEntryTtl, check every target of every entry, extend everything
   * that needs it (grouped per contract into single transactions), fire
   * critical alerts, check the fee-payer balance, and return the report.
   */
  async runOnce(): Promise<GuardianReport> {
    const timestamp = new Date().toISOString();
    const networkMaxEntryTtlLedgers = await this.validateMaxTtl();
    const entryReports: EntryReport[] = [];

    for (const watchEntry of this.config.entries) {
      const targets: WatchTarget[] = [{ contractId: watchEntry.contractId, kind: 'instance' }];
      if (this.config.watchCode) {
        targets.push({ contractId: watchEntry.contractId, kind: 'code' });
      }
      for (const key of watchEntry.keys ?? []) {
        targets.push({ contractId: watchEntry.contractId, kind: 'key', key });
      }
      entryReports.push(...(await this.processEntry(watchEntry, targets)));
    }

    const feePayer = await this.checkFeePayerStatus();
    if (feePayer.isCritical) {
      this.logger.log('fee_payer_critical', { balanceXlm: feePayer.balanceXlm });
      try {
        await this.notifier.onFeePayerCritical(feePayer);
      } catch (notifierErr) {
        this.logger.log('run_complete', {
          notifierError: (notifierErr as Error).message ?? String(notifierErr),
          hook: 'onFeePayerCritical',
        });
      }
    }

    const report: GuardianReport = {
      timestamp,
      entries: entryReports,
      feePayer,
      ...(networkMaxEntryTtlLedgers > 0 ? { networkMaxEntryTtlLedgers } : {}),
      checkedCount: entryReports.length,
      extendedCount: entryReports.filter((r) => r.status === 'extended').length,
      criticalCount: entryReports.filter((r) => r.status === 'critical').length,
      errorCount: entryReports.filter((r) => r.status === 'error').length,
    };

    this.logger.log('run_complete', {
      checkedCount: report.checkedCount,
      extendedCount: report.extendedCount,
      criticalCount: report.criticalCount,
      errorCount: report.errorCount,
    });

    if (this.notifier.onRunComplete) {
      try {
        await this.notifier.onRunComplete(report);
      } catch (notifierErr) {
        this.logger.log('run_complete', {
          notifierError: (notifierErr as Error).message ?? String(notifierErr),
          hook: 'onRunComplete',
        });
      }
    }

    return report;
  }

  /**
   * Checks every target of one configured entry and extends the ones that need
   * it, grouping all of that contract's pending targets into a single
   * transaction. Never throws; failures become status='error' reports.
   */
  private async processEntry(
    watchEntry: WatchEntry,
    targets: WatchTarget[],
  ): Promise<EntryReport[]> {
    const { contractId, warnThresholdDays, criticalThresholdDays, extendToDays } = watchEntry;
    const warnLedgers = daysToLedgers(warnThresholdDays, this.ledgerCloseSeconds);
    const criticalLedgers = daysToLedgers(criticalThresholdDays, this.ledgerCloseSeconds);

    const checks = new Map<WatchTarget, TtlCheckResult>();
    const failures: { target: WatchTarget; message: string }[] = [];

    for (const target of targets) {
      try {
        checks.set(target, await this.checkTarget(target));
      } catch (err) {
        failures.push({ target, message: (err as Error).message ?? String(err) });
      }
    }

    const needExtension: WatchTarget[] = [];
    const reports: EntryReport[] = [];
    const drafts: { target: WatchTarget; status: 'ok' | 'critical' | 'pending-extension'; base: Omit<EntryReport, 'status'> }[] = [];

    for (const target of targets) {
      const check = checks.get(target);
      if (!check) {
        const failure = failures.find((f) => f.target === target);
        reports.push(errorReport(target, failure ? failure.message : 'check failed'));
        continue;
      }
      const base = {
        contractId,
        kind: target.kind,
        key: target.key,
        ttlLedgers: check.ttlLedgers,
        ttlEstimatedDays: check.ttlEstimatedDays,
      };
      if (check.ttlLedgers <= criticalLedgers) {
        this.logger.log(
          'critical_alert',
          { kind: target.kind, ttlLedgers: check.ttlLedgers, ttlEstimatedDays: check.ttlEstimatedDays, criticalThresholdDays },
          contractId,
          target.key,
        );
        try {
          await this.notifier.onCritical({ ...base, status: 'critical' });
        } catch (notifierErr) {
          this.logger.log('critical_alert', {
            notifierError: (notifierErr as Error).message ?? String(notifierErr),
            hook: 'onCritical',
          }, contractId, target.key);
        }
        drafts.push({ target, status: 'critical', base });
        needExtension.push(target);
      } else if (check.ttlLedgers <= warnLedgers) {
        drafts.push({ target, status: 'pending-extension', base });
        needExtension.push(target);
      } else {
        drafts.push({ target, status: 'ok', base });
      }
    }

    const resultsByTarget = new Map<string, TtlExtendResult>();
    let extensionError: string | null = null;
    if (needExtension.length > 0) {
      try {
        for (const result of await this.extendTargets(contractId, needExtension, extendToDays)) {
          resultsByTarget.set(targetKeyOf(result), result);
        }
      } catch (err) {
        extensionError = (err as Error).message ?? String(err);
      }
    }

    for (const draft of drafts) {
      const result = resultsByTarget.get(targetKeyOf(draft.target));
      if (draft.status !== 'pending-extension' && draft.status !== 'critical') {
        reports.push({ ...draft.base, status: 'ok' });
        continue;
      }
      if (extensionError !== null) {
        reports.push({ ...draft.base, status: 'error', error: extensionError });
        continue;
      }
      if (result === undefined) {
        reports.push({ ...draft.base, status: draft.status === 'critical' ? 'critical' : 'extended' });
        continue;
      }
      if (result.ttlIncreased) {
        reports.push({
          ...draft.base,
          status: draft.status === 'critical' ? 'critical' : 'extended',
          extension: result,
        });
      } else {
        reports.push({
          ...draft.base,
          status: 'error',
          error: `extension did not increase TTL (${result.kind}: TTL stayed at ${result.newTtlLedgers} ledgers, tx ${result.txHash})`,
        });
      }
    }

    return reports;
  }

  // -------------------------------------------------------------------------
  // Long-running mode
  // -------------------------------------------------------------------------

  /**
   * Starts continuous monitoring: one run immediately, then one every
   * intervalMinutes. A tick that lands while a run is still in progress is
   * skipped and logged (`run_skipped`), never overlapped.
   */
  start(intervalMinutes: number): void {
    if (this.intervalHandle !== null) {
      throw new Error('Guardian is already running. Call stop() first.');
    }
    this.launchRun();
    this.intervalHandle = setInterval(() => {
      if (this.runInProgress) {
        this.logger.log('run_skipped', { reason: 'previous run still in progress' });
        return;
      }
      this.launchRun();
    }, intervalMinutes * 60 * 1000);
  }

  private launchRun(): void {
    this.runInProgress = true;
    void this.runOnce()
      .catch((err: Error) => {
        console.error('[TTLGuardian] runOnce error:', err.message);
      })
      .finally(() => {
        this.runInProgress = false;
      });
  }

  /** Stops the continuous monitoring interval. */
  stop(): void {
    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function targetKeyOf(target: { kind: EntryKind; key?: LedgerKeyXdr; contractId: string }): string {
  return `${target.contractId}|${target.kind}|${target.key ?? ''}`;
}

function errorReport(target: WatchTarget, message: string): EntryReport {
  return {
    contractId: target.contractId,
    kind: target.kind,
    key: target.key,
    status: 'error',
    ttlLedgers: 0,
    ttlEstimatedDays: 0,
    error: message,
  };
}

function archivalErrorMessage(contractId: string, kind: EntryKind): string {
  const target = kind === 'key' ? 'a configured storage key' : `the contract ${kind} entry`;
  return (
    `No live ledger entry was returned for ${target} of ${contractId}: ` +
    'the getLedgerEntries response contained no entry for its key. That is what the network ' +
    'returned live for a contract ID that does not exist (an empty entries array; recorded in ' +
    'docs/live-proof.md). An entry whose TTL expired and was archived would also have no live ' +
    'entry, but this repository has not observed the RPC response for an entry that expired ' +
    'during its runs, so no claim is made about that case. If the entry expired, restoring it ' +
    'is a manual, on-chain recovery path (a restoreFootprint transaction, e.g. via the Stellar ' +
    'CLI) that this tool does not perform.'
  );
}

/** Decodes a base64 TransactionResult XDR into the result codes it carries. */
function decodeResultCodes(resultXdr: string): string {
  try {
    const result = xdr.TransactionResult.fromXDR(resultXdr, 'base64');
    const switchName = result.result().switch().name;
    const inner = result.result();
    const codes: string[] = [];
    try {
      const ops = (inner as unknown as { results?: () => unknown[] }).results?.() ?? [];
      for (const op of ops) {
        codes.push(String((op as { switch?: () => { name: string } }).switch?.()?.name ?? ''));
      }
    } catch {
      // inner results unavailable for this result arm
    }
    const fee = String(result.feeCharged());
    return `result=${switchName}${codes.length > 0 ? ` ops=[${codes.join(', ')}]` : ''} feeCharged=${fee}`;
  } catch {
    return `undecodable result XDR (${String(resultXdr).slice(0, 32)}…)`;
  }
}
