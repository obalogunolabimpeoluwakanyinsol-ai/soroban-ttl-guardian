/**
 * Regression tests for verified defects. Each test in this file was written
 * against the buggy behaviour it names and was shown failing before the fix
 * (see the branch's changelog entry for the pre-fix output).
 *
 *  B1 — extendEntry reported success when nothing was extended
 *  B2 — a broad error swallow treated unparseable getTransaction results as confirmation
 *  B5 — missing/archived entries produced an unhelpful bare error message
 *  B6 — the fee-payer secret could not come from the environment and leaks were unchecked
 *  B7 — a new run could start while the previous one was still running
 *
 * The guardian performs every RPC read and confirmation through raw JSON-RPC
 * fetch calls, so these tests inject a fake fetch. No network is contacted.
 */

import { Keypair, SorobanDataBuilder, StrKey, xdr } from '@stellar/stellar-sdk';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { TTLGuardian } from './guardian';
import { loadConfig } from './config';
import { GuardianConfig, GuardianReport, GuardianOptions } from './types';
import { Notifier } from './notifier';
import { encodeRawLedgerEntry } from './entrydecode';

// Throwaway fixture keys are generated at run time so that no secret-shaped
// string (an S-prefixed 56-character StrKey) is ever committed to the tree;
// a repository-wide scan for such strings stays clean by construction.
const SECRET_IN_FILE = Keypair.random().secret();
const SECRET_IN_ENV = Keypair.random().secret();
const CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const LATEST_LEDGER = 1_000_000;

class QuietNotifier implements Notifier {
  async onCritical(): Promise<void> {}
  async onFeePayerCritical(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// Fake raw JSON-RPC endpoint
// ---------------------------------------------------------------------------

const INSTANCE_KEY_B64 = ((): string => {
  const scAddress = xdr.ScAddress.scAddressTypeContract(
    xdr.Hash.fromXDR(Buffer.from(StrKey.decodeContract(CONTRACT_ID))),
  );
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: scAddress,
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  ).toXDR('base64');
})();

const ACCOUNT_KEY_B64 = accountKeyOf(SECRET_IN_FILE);
const ACCOUNT_KEY_ENV_B64 = accountKeyOf(SECRET_IN_ENV);

function accountKeyOf(secret: string): string {
  return xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({
      accountId: Keypair.fromSecret(secret).xdrPublicKey(),
    }),
  ).toXDR('base64');
}

function instanceEntryB64(contractId: string): string {
  const scAddress = xdr.ScAddress.scAddressTypeContract(
    xdr.Hash.fromXDR(Buffer.from(StrKey.decodeContract(contractId))),
  );
  const instance = new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(Buffer.alloc(32, 7))),
    storage: null,
  });
  const payload = new xdr.ContractDataEntry(({
    contract: scAddress,
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent(),
    val: xdr.ScVal.scvContractInstance(instance),
    ext: voidExt(),
  }) as unknown as never);
  return encodeRawLedgerEntry('contractData', payload);
}

function accountEntryB64(publicKey: string): string {
  const AccountEntryExtCtor = xdr.AccountEntryExt as unknown as new (arm: number) => never;
  const payload = new xdr.AccountEntry(({
    accountId: Keypair.fromPublicKey(publicKey).xdrPublicKey(),
    balance: 100_000_000n,
    seqNum: 0n,
    numSubEntries: 0,
    flags: 0,
    homeDomain: '',
    thresholds: Buffer.alloc(4),
    signers: [],
    ext: new AccountEntryExtCtor(0),
  }) as unknown as never);
  return encodeRawLedgerEntry('account', payload);
}

function archivalEntryB64(maxEntryTtl: number): string {
  const settings = new xdr.StateArchivalSettings(({
    maxEntryTtl: maxEntryTtl,
    minTemporaryTtl: 1,
    minPersistentTtl: 1,
    persistentRentRateDenominator: 1n,
    tempRentRateDenominator: 1n,
    maxEntriesToArchive: 1,
    bucketListSizeWindowSampleSize: 1,
    bucketListWindowSamplePeriod: 1,
    evictionScanSize: 1,
    startingEvictionScanLevel: 1,
  }) as unknown as never);
  // Encode in the raw RPC wire format: arm disc + config-setting union disc + struct + ext.
  const archivalIdValue = (xdr.ConfigSettingId.configSettingStateArchival() as unknown as { value: number }).value;
  const disc2 = Buffer.alloc(4);
  disc2.writeUInt32BE(archivalIdValue, 0);
  const settingsBytes = settings.toXDR() as unknown as Buffer;
  return encodeRawLedgerEntry('configSetting', {
    toXDR: (): string => Buffer.concat([disc2, settingsBytes]).toString('base64'),
  });
}

/** The generated void/0 ext classes need a 0 argument at runtime but are typed
 *  as zero-argument constructors; cast through a permissive constructor type. */
function voidExt(): never {
  const Ctor = xdr.ExtensionPoint as unknown as new (arm: number) => never;
  return new Ctor(0);
}

function failedResultXdr(): string {
  const extCtor = xdr.TransactionResultExt as unknown as new (arm: number) => never;
  const result = new xdr.TransactionResult(({
    feeCharged: 0n,
    result: xdr.TransactionResultResult.txFailed([]),
    ext: new extCtor(0),
  }) as unknown as never);
  return result.toXDR('base64');
}

interface FakeRpcScenario {
  /** successive TTLs reported for the instance entry, one per ledger read */
  instanceTtls?: number[];
  /** omit the instance entry entirely (missing/archived case) */
  instanceMissing?: boolean;
  /** omit the fee-payer account entry */
  accountMissing?: boolean;
  /** omit every ledger entry (raw empty response) */
  emptyLedgerResponse?: boolean;
  maxEntryTtl?: number;
  getTransaction?: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
  /** override the whole RPC responder (used for JSON-RPC error injection) */
  responder?: (method: string, params: Record<string, unknown>) => unknown;
}

class FakeRpc {
  public requests: { method: string; params: Record<string, unknown> }[] = [];
  public submittedTransactions: string[] = [];
  private instanceReads = 0;

  constructor(private scenario: FakeRpcScenario) {}

  fetchImpl: typeof fetch = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> };
    this.requests.push({ method: body.method, params: body.params });
    // If a custom responder is provided and it throws, let the error propagate
    // (the rpc() wrapper will surface it). If it returns a non-undefined value,
    // use that; otherwise fall through to the normal responder.
    if (this.scenario.responder !== undefined) {
      // Call responder — if it throws, the error propagates through fetch
      const override = this.scenario.responder(body.method, body.params);
      if (override !== undefined) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: override }), { status: 200 });
      }
      // Fall through to the normal responder for un-overridden methods
    }
    const result = this.respond(body.method, body.params);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
  };

  private respond(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case 'getLedgerEntries': {
        if (this.scenario.emptyLedgerResponse) return { entries: [], latestLedger: LATEST_LEDGER };
        const keys = (params.keys ?? []) as string[];
        const entries = keys.flatMap((keyB64): unknown[] => {
          if (keyB64 === INSTANCE_KEY_B64) {
            if (this.scenario.instanceMissing) return [];
            const queue = this.scenario.instanceTtls ?? [500000, 500000, 900000];
            const ttl = queue[Math.min(this.instanceReads, queue.length - 1)];
            this.instanceReads++;
            return [{ key: keyB64, liveUntilLedgerSeq: LATEST_LEDGER + ttl, xdr: instanceEntryB64(CONTRACT_ID) }];
          }
          if (keyB64 === ACCOUNT_KEY_B64 || keyB64 === ACCOUNT_KEY_ENV_B64) {
            if (this.scenario.accountMissing) return [];
            const publicKey = Keypair.fromSecret(
              keyB64 === ACCOUNT_KEY_B64 ? SECRET_IN_FILE : SECRET_IN_ENV,
            ).publicKey();
            return [{ key: keyB64, liveUntilLedgerSeq: 0, xdr: accountEntryB64(publicKey) }];
          }
          // Anything else queried here is the archival config setting.
          return [
            { key: keyB64, liveUntilLedgerSeq: 0, xdr: archivalEntryB64(this.scenario.maxEntryTtl ?? 10_000_000) },
          ];
        });
        return { entries, latestLedger: LATEST_LEDGER };
      }
      case 'simulateTransaction': {
        // Echo the read-only footprint of the transaction being simulated.
        const envelope = xdr.TransactionEnvelope.fromXDR(String(params.transaction), 'base64');
        const tx = envelope.v1().tx() as unknown as {
          ext: () => { sorobanData?: () => { resources?: () => { footprint?: () => xdr.LedgerFootprint } } };
        };
        const footprint = tx.ext().sorobanData?.()?.resources?.()?.footprint?.();
        const data = new SorobanDataBuilder().setReadOnly(footprint?.readOnly?.() ?? []).build();
        return { sorobanData: data.toXDR('base64'), minResourceFee: '100' };
      }
      case 'sendTransaction': {
        this.submittedTransactions.push(String(params.transaction));
        return { status: 'PENDING', hash: 'fake-tx-hash' };
      }
      case 'getTransaction': {
        const status = this.scenario.getTransaction ?? 'SUCCESS';
        return status === 'FAILED' ? { status, resultXdr: failedResultXdr() } : { status };
      }
      default:
        throw new Error(`unexpected RPC method ${method}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Shared construction
// ---------------------------------------------------------------------------

function baseConfig(overrides: Partial<GuardianConfig> = {}): GuardianConfig {
  return {
    rpcUrl: 'https://127.0.0.1',
    networkPassphrase: 'Test SDF Network ; September 2015',
    feePayerSecret: SECRET_IN_FILE,
    feePayerMinBalanceXlm: 10,
    ledgerCloseSeconds: 5,
    logFile: path.join(os.tmpdir(), `ttl-guardian-bugs-${Date.now()}-${Math.random()}.log`),
    watchCode: false,
    entries: [
      {
        contractId: CONTRACT_ID,
        warnThresholdDays: 7,
        criticalThresholdDays: 2,
        extendToDays: 30,
      },
    ],
    ...overrides,
  } as GuardianConfig;
}

function guardianWith(
  scenario: FakeRpcScenario,
  configOverrides: Partial<GuardianConfig> = {},
  extraOptions: Partial<GuardianOptions> = {},
): { guardian: TTLGuardian; rpc: FakeRpc } {
  const rpc = new FakeRpc(scenario);
  const guardian = new TTLGuardian(baseConfig(configOverrides), new QuietNotifier(), {
    fetchImpl: rpc.fetchImpl as unknown as typeof fetch,
    pollAttempts: 3,
    pollDelayMs: 0,
    ...extraOptions,
  });
  return { guardian, rpc };
}

// ---------------------------------------------------------------------------
// B1 — an extension that did not increase the TTL must surface as an error
// ---------------------------------------------------------------------------

describe('B1: extendEntry must fail loudly when the TTL does not increase', () => {
  test('runOnce reports status=error and counts it when extension changed nothing', async () => {
    // TTL sits between the critical (2 d) and warn (7 d) thresholds so the run
    // takes the plain warn→extend path. Every ledger read reports the same
    // 51840-leadger TTL, so the attempted extension changes nothing.
    const { guardian } = guardianWith({ instanceTtls: [51840, 51840, 51840] });

    const report = await guardian.runOnce();

    expect(report.entries[0].kind).toBe('instance');
    expect(report.entries[0].status).toBe('error');
    expect(report.errorCount).toBe(1);
    expect(report.entries[0].error ?? '').toMatch(/did not increase TTL/i);
  });

  test('extendEntry itself rejects when the post-extension TTL is unchanged', async () => {
    const { guardian } = guardianWith({ instanceTtls: [51840, 51840, 51840] });

    await expect(guardian.extendEntry(CONTRACT_ID, undefined, 30)).rejects.toThrow(/ttl/i);
  });
});

// ---------------------------------------------------------------------------
// B2 — confirmation goes through raw JSON-RPC getTransaction with terminal
//      statuses only; nothing is inferred from parse-error messages
// ---------------------------------------------------------------------------

describe('B2: confirmation must not swallow failures', () => {
  test('a FAILED transaction rejects with the decoded result code in the error', async () => {
    const { guardian } = guardianWith({
      instanceTtls: [5000, 900000],
      getTransaction: 'FAILED',
    });
    await expect(guardian.extendEntry(CONTRACT_ID, undefined, 30)).rejects.toThrow(/txFailed/i);
  });

  test('NOT_FOUND stays pending until the attempt budget is exhausted, then rejects', async () => {
    const { guardian, rpc } = guardianWith({
      instanceTtls: [5000, 900000],
      getTransaction: 'NOT_FOUND',
    });
    await expect(guardian.extendEntry(CONTRACT_ID, undefined, 30)).rejects.toThrow(/confirm|timeout/i);
    expect(rpc.requests.filter((r) => r.method === 'getTransaction').length).toBe(3);
  });

  test('SUCCESS confirms and returns the extension result', async () => {
    const { guardian, rpc } = guardianWith({ instanceTtls: [5000, 900000] });
    const result = await guardian.extendEntry(CONTRACT_ID, undefined, 30);
    expect(result.ttlIncreased).toBe(true);
    expect(result.newTtlLedgers).toBe(900000);
    const calls = rpc.requests.filter((r) => r.method === 'getTransaction');
    expect(calls.length).toBe(1);
    expect(calls[0].params.hash).toBe('fake-tx-hash');
  });

  test('a JSON-RPC level error is surfaced, never treated as confirmation', async () => {
    const { guardian } = guardianWith({
      instanceTtls: [5000, 900000],
      responder: (method) => {
        if (method === 'getTransaction') {
          throw new Error('RPC getTransaction failed: -32601 method not found');
        }
        return undefined;
      },
    });
    await expect(guardian.extendEntry(CONTRACT_ID, undefined, 30)).rejects.toThrow(
      /-32601|method not found/,
    );
  });
});

// ---------------------------------------------------------------------------
// B5 — missing / archived entries need an actionable message
// ---------------------------------------------------------------------------

describe('B5: missing or archived entry error message', () => {
  test('checkEntry explains expiry/archival and manual recovery when nothing is returned', async () => {
    const { guardian } = guardianWith({ instanceMissing: true });
    await expect(guardian.checkEntry(CONTRACT_ID)).rejects.toThrow(
      /archiv|expire|restore|never existed|not live/i,
    );
  });

  test('the message states exactly what was observed and what was not', async () => {
    const { guardian } = guardianWith({ emptyLedgerResponse: true });
    let message = '';
    try {
      await guardian.checkEntry(CONTRACT_ID);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('empty entries array');
    expect(message).toContain('has not observed');
    expect(message).toContain('restoreFootprint');
  });
});

// ---------------------------------------------------------------------------
// B6 — environment secret wins, and the secret never leaks
// ---------------------------------------------------------------------------

describe('B6: fee-payer secret handling', () => {
  const ENV_VAR = 'TTL_GUARDIAN_FEE_PAYER_SECRET';

  afterEach(() => {
    delete process.env[ENV_VAR];
  });

  test('the environment value wins over the config file value', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-cfg-'));
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        rpcUrl: 'https://127.0.0.1',
        networkPassphrase: 'Test SDF Network ; September 2015',
        feePayerSecret: SECRET_IN_FILE,
        entries: [
          { contractId: CONTRACT_ID, warnThresholdDays: 7, criticalThresholdDays: 2, extendToDays: 30 },
        ],
      }),
      'utf-8',
    );
    process.env[ENV_VAR] = SECRET_IN_ENV;

    const loaded = loadConfig(file);
    expect(loaded.feePayerSecret).toBe(SECRET_IN_ENV);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('config without feePayerSecret is valid when the environment variable is set', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-cfg-'));
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        rpcUrl: 'https://127.0.0.1',
        networkPassphrase: 'Test SDF Network ; September 2015',
        entries: [
          { contractId: CONTRACT_ID, warnThresholdDays: 7, criticalThresholdDays: 2, extendToDays: 30 },
        ],
      }),
      'utf-8',
    );
    process.env[ENV_VAR] = SECRET_IN_ENV;

    expect(() => loadConfig(file)).not.toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('without either secret source, loading fails with a message naming both options', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-cfg-'));
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        rpcUrl: 'https://127.0.0.1',
        networkPassphrase: 'Test SDF Network ; September 2015',
        entries: [
          { contractId: CONTRACT_ID, warnThresholdDays: 7, criticalThresholdDays: 2, extendToDays: 30 },
        ],
      }),
      'utf-8',
    );
    delete process.env[ENV_VAR];

    let message = '';
    try {
      loadConfig(file);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/feePayerSecret/);
    expect(message).toMatch(/TTL_GUARDIAN_FEE_PAYER_SECRET/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the guardian derives the fee-payer account from the environment secret', async () => {
    const config = baseConfig();
    delete (config as { feePayerSecret?: string }).feePayerSecret;
    process.env[ENV_VAR] = SECRET_IN_ENV;

    const rpc = new FakeRpc({ instanceTtls: [500000] });
    const guardian = new TTLGuardian(config, new QuietNotifier(), {
      fetchImpl: rpc.fetchImpl as unknown as typeof fetch,
      pollAttempts: 3,
      pollDelayMs: 0,
    });

    await guardian.runOnce();

    // The account entry was fetched for the public key derived from the ENV secret.
    const ledgerParams = rpc.requests
      .filter((r) => r.method === 'getLedgerEntries')
      .map((r) => (r.params.keys ?? []) as string[])
      .flat();
    expect(ledgerParams).toContain(ACCOUNT_KEY_ENV_B64);
    expect(ledgerParams).not.toContain(ACCOUNT_KEY_B64);
  });

  test('a full cycle never leaks the secret into the log, errors or printed output', async () => {
    // A recognisable, syntactically valid throwaway key, used only in this test.
    const secret = Keypair.random().secret();
    const logFile = path.join(os.tmpdir(), `ttl-leak-${Date.now()}.log`);
    const config = baseConfig({ logFile });
    delete (config as { feePayerSecret?: string }).feePayerSecret;
    process.env[ENV_VAR] = secret;

    const rpc = new FakeRpc({ instanceMissing: true, accountMissing: true });
    const guardian = new TTLGuardian(config, new QuietNotifier(), {
      fetchImpl: rpc.fetchImpl as unknown as typeof fetch,
      pollAttempts: 2,
      pollDelayMs: 0,
    });

    const stdout: string[] = [];
    const stderr: string[] = [];
    const logSpy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      stdout.push(args.map(String).join(' '));
    });
    const errSpy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      stderr.push(args.map(String).join(' '));
    });

    let thrown = '';
    let reportJson = '';
    try {
      const report = await guardian.runOnce();
      reportJson = JSON.stringify(report);
    } catch (err) {
      thrown = (err as Error).message;
    }

    logSpy.mockRestore();
    errSpy.mockRestore();

    const logContent = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf-8') : '';
    for (const surface of [logContent, thrown, reportJson, stdout.join('\n'), stderr.join('\n')]) {
      expect(surface.includes(secret)).toBe(false);
    }
    if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
  });
});

// ---------------------------------------------------------------------------
// B7 — long-running mode: overlapping runs must be skipped
// ---------------------------------------------------------------------------

describe('B7: start() must not overlap runs', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('a tick while a run is in progress is skipped and logged, not started', async () => {
    const logFile = path.join(os.tmpdir(), `ttl-overlap-${Date.now()}.log`);
    const config = baseConfig({ logFile });

    let started = 0;
    class SlowGuardian extends TTLGuardian {
      constructor() {
        super(config, new QuietNotifier());
      }
      override async runOnce(): Promise<GuardianReport> {
        started++;
        return new Promise(() => {
          // never resolves: the run stays "in progress"
        });
      }
    }

    const guardian = new SlowGuardian();
    guardian.start(1); // fires runOnce immediately (never resolves)

    expect(started).toBe(1);

    // The next interval tick lands while that run is still in progress.
    jest.advanceTimersByTime(60 * 1000);
    await Promise.resolve();
    await Promise.resolve();

    expect(started).toBe(1); // the tick must NOT have started a second run

    const logContent = fs.readFileSync(logFile, 'utf-8');
    expect(logContent).toMatch(/run_skipped|still in progress/i);

    guardian.stop();
    fs.unlinkSync(logFile);
  });
});

// ---------------------------------------------------------------------------
// B10 — getAccount RPC method removed: account sequence via getLedgerEntries
// ---------------------------------------------------------------------------

describe('B10: account sequence is read from getLedgerEntries, not getAccount', () => {
  test('extendEntry succeeds when no getAccount RPC method is served', async () => {
    // The guardian must NOT call getAccount. If it does, the FakeRpc would
    // throw 'unexpected RPC method getAccount' (the case was removed above).
    // instanceTtls: first read (pre-extend) = 100, second read (post-extend) = 500000.
    const { guardian, rpc } = guardianWith(
      { instanceTtls: [100, 500000] },
      { watchCode: false },
    );
    const result = await guardian.extendEntry(CONTRACT_ID, undefined, 30);
    expect(result.ttlIncreased).toBe(true);
    const methods = rpc.requests.map((r) => r.method);
    expect(methods).not.toContain('getAccount');
    expect(methods).toContain('getLedgerEntries');
  });
});

// ---------------------------------------------------------------------------
// B12 — double sequence increment: buildTx was called twice on the same
//        Account object, incrementing the sequence N → N+2 instead of N → N+1,
//        causing txBadSeq on the network.
// ---------------------------------------------------------------------------

describe('B12: transaction sequence is incremented exactly once per submission', () => {
  test('the submitted transaction carries account sequence + 1, not + 2', async () => {
    const submittedTxs: string[] = [];
    const { guardian } = guardianWith(
      { instanceTtls: [100, 500000] },
      { watchCode: false },
      {
        onSubmit: (_unsigned: string, signed: string): void => {
          submittedTxs.push(signed);
        },
      },
    );
    await guardian.extendEntry(CONTRACT_ID, undefined, 30);
    expect(submittedTxs.length).toBeGreaterThan(0);
    // The FakeRpc serves accountEntryB64 with seqNum: 0n.
    // new Account(pub, '0') → account with base sequence 0.
    // TransactionBuilder.build() increments once → sequence 1 in the tx.
    const env = xdr.TransactionEnvelope.fromXDR(submittedTxs[0], 'base64');
    const txSeq = String((env.v1().tx() as unknown as { seqNum: () => unknown }).seqNum());
    expect(txSeq).toBe('1'); // base 0 + 1 increment = 1, not 2
  });
});

// ---------------------------------------------------------------------------
// B11 — simulateTransaction returns transactionData (not sorobanData) in
//        Soroban RPC protocol 22+. The guardian must accept both field names.
// ---------------------------------------------------------------------------

describe('B11: simulateTransaction transactionData field accepted alongside sorobanData', () => {
  test('extension succeeds when simulate returns transactionData instead of sorobanData', async () => {
    // instanceTtls: first read (pre-extend) = 100, second read (post-extend) = 500000.
    const rpc = new FakeRpc({
      instanceTtls: [100, 500000],
      responder: (method: string, params: Record<string, unknown>): unknown => {
        if (method !== 'simulateTransaction') return undefined;
        const envelope = xdr.TransactionEnvelope.fromXDR(String(params.transaction), 'base64');
        const txExt = (envelope.v1().tx() as unknown as {
          ext: () => { sorobanData?: () => { resources?: () => { footprint?: () => xdr.LedgerFootprint } } };
        }).ext();
        const footprint = txExt.sorobanData?.()?.resources?.()?.footprint?.();
        const data = new SorobanDataBuilder().setReadOnly(footprint?.readOnly?.() ?? []).build();
        // Return transactionData (not sorobanData) to simulate protocol 22+ RPC.
        return { transactionData: data.toXDR('base64'), minResourceFee: '100' };
      },
    });
    const guardian = new TTLGuardian(baseConfig({ watchCode: false }), new QuietNotifier(), {
      fetchImpl: rpc.fetchImpl as unknown as typeof fetch,
      pollAttempts: 3,
      pollDelayMs: 0,
    });
    const result = await guardian.extendEntry(CONTRACT_ID, undefined, 30);
    expect(result.ttlIncreased).toBe(true);
    const methods = rpc.requests.map((r) => r.method);
    expect(methods).toContain('simulateTransaction');
  });
});
