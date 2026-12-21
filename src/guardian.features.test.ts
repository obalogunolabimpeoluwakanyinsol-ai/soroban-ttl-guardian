/**
 * Tests for behaviours added in the correctness group:
 *
 *  B3 — the contract code (wasm) entry is watched alongside the instance entry
 *       and both are extended in one transaction when both need it
 *  B4 — extendToDays above the network's maxEntryTtl is rejected at startup
 *  B8 — deterministic exit codes for `run` and --json output
 *  B9 — the `key` helper produces a contract-data ledger key XDR for a symbol
 *
 * These tests talk to a fake JSON-RPC endpoint injected into the guardian; no
 * network is ever contacted. (The raw getTransaction confirmation matrix lives
 * in guardian.bugs.test.ts.)
 */

import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Keypair, SorobanDataBuilder, StrKey, xdr } from '@stellar/stellar-sdk';

import { TTLGuardian } from './guardian';
import { loadConfig } from './config';
import { buildContractDataKeyXdr } from './keys';
import { exitCodeForReport, renderRunOutput } from './output';
import { runCli } from './cli';
import { EntryReport, FeePayerStatus, GuardianConfig, GuardianReport } from './types';
import { Notifier } from './notifier';
import { encodeRawLedgerEntry } from './entrydecode';

const CONTRACT_ID = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4';
const FEE_SECRET = Keypair.random().secret(); // throwaway fixture key, generated at run time
const WASM_HASH_BYTES = Buffer.alloc(32, 7);
const LATEST_LEDGER = 1_000_000;

class QuietNotifier implements Notifier {
  async onCritical(): Promise<void> {}
  async onFeePayerCritical(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// XDR fixtures
// ---------------------------------------------------------------------------

function ledgerEntryExt<T>(): T {
  const Ctor = xdr.LedgerEntryExt as unknown as new (arm: number) => T;
  return new Ctor(0);
}

function contractDataEntryExt<T>(): T {
  const Ctor = xdr.ExtensionPoint as unknown as new (arm: number) => T;
  return new Ctor(0);
}

function contractCodeEntryExt<T>(): T {
  const Ctor = xdr.ContractCodeEntryExt as unknown as new (arm: number) => T;
  return new Ctor(0);
}

function scAddressFor(contractId: string): xdr.ScAddress {
  return xdr.ScAddress.scAddressTypeContract(
    xdr.Hash.fromXDR(Buffer.from(StrKey.decodeContract(contractId))),
  );
}

function instanceLedgerKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: scAddressFor(contractId),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
    }),
  );
}

function codeLedgerKey(hash: Buffer): xdr.LedgerKey {
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: xdr.Hash.fromXDR(hash) }));
}

function configArchivalKey(): xdr.LedgerKey {
  return xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({
      configSettingId: xdr.ConfigSettingId.configSettingStateArchival(),
    }),
  );
}

function accountLedgerKey(publicKey: string): xdr.LedgerKey {
  return xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(publicKey).xdrPublicKey() }),
  );
}

function ledgerEntryB64(data: xdr.LedgerEntryData): string {
  const entry = new xdr.LedgerEntry({
    lastModifiedLedgerSeq: 1,
    data,
    ext: ledgerEntryExt(),
  });
  return entry.toXDR('base64');
}

function instanceEntryB64(contractId: string): string {
  const instance = new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(WASM_HASH_BYTES)),
    storage: null,
  });
  const payload = new xdr.ContractDataEntry({
    contract: scAddressFor(contractId),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent(),
    val: xdr.ScVal.scvContractInstance(instance),
    ext: contractDataEntryExt(),
  });
  return encodeRawLedgerEntry('contractData', payload);
}

function codeEntryB64(hash: Buffer): string {
  const data = xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({ hash: xdr.Hash.fromXDR(hash), code: Buffer.alloc(0), ext: contractCodeEntryExt() } as unknown as never),
  );
  return ledgerEntryB64(data);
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

function accountEntryB64(publicKey: string, balanceStroops: number): string {
  const AccountEntryExtCtor = xdr.AccountEntryExt as unknown as new (arm: number) => never;
  const payload = new xdr.AccountEntry(({
    accountId: Keypair.fromPublicKey(publicKey).xdrPublicKey(),
    balance: BigInt(balanceStroops),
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

/** Reads the name of a durability enum value. */
function durabilityName(durability: unknown): string {
  return (durability as { name: string }).name;
}

/** Extracts the footprint of a base64 transaction envelope. */
function footprintOf(envelopeB64: string): xdr.LedgerFootprint {
  const envelope = xdr.TransactionEnvelope.fromXDR(envelopeB64, 'base64');
  const tx = envelope.v1().tx() as unknown as {
    ext: () => { sorobanData?: () => { resources?: () => { footprint?: () => xdr.LedgerFootprint } } };
  };
  const footprint = tx.ext().sorobanData?.()?.resources?.()?.footprint?.();
  if (!footprint) throw new Error('test envelope carries no soroban data');
  return footprint;
}

// ---------------------------------------------------------------------------
// Fake JSON-RPC endpoint
// ---------------------------------------------------------------------------

interface RawLedgerEntryPayload {
  key: string;
  liveUntilLedgerSeq?: number;
  xdr?: string;
}

interface RpcScenario {
  ttlsByKey?: Record<string, number[]>;
  entryByKey?: Record<string, RawLedgerEntryPayload>;
  maxEntryTtl?: number;
}

class FakeRpc {
  public requests: { method: string; params: Record<string, unknown> }[] = [];
  public submittedTransactions: string[] = [];

  constructor(private scenario: RpcScenario) {}

  fetchImpl: typeof fetch = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> };
    this.requests.push({ method: body.method, params: body.params });
    const result = this.respond(body.method, body.params);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
  };

  private respond(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case 'getLedgerEntries': {
        const keys = (params.keys ?? []) as string[];
        const entries = keys.map<RawLedgerEntryPayload>((keyB64) => {
          const explicit = this.scenario.entryByKey?.[keyB64];
          if (explicit) {
            // pop successive TTLs when a queue is configured for this key
            const queue = this.scenario.ttlsByKey?.[keyB64];
            if (queue && queue.length > 1) {
              return { ...explicit, liveUntilLedgerSeq: LATEST_LEDGER + (queue.shift() as number) };
            }
            if (queue) {
              return { ...explicit, liveUntilLedgerSeq: LATEST_LEDGER + queue[0] };
            }
            return explicit;
          }
          if (keyB64 === configArchivalKey().toXDR('base64')) {
            return {
              key: keyB64,
              liveUntilLedgerSeq: 0,
              xdr: archivalEntryB64(this.scenario.maxEntryTtl ?? 1_000_000),
            };
          }
          // Account entries need XDR for sequence number decoding. The guardian
          // now reads the account via getLedgerEntries instead of the removed
          // getAccount RPC method. Detect account keys by their ledger key arm
          // and return an account entry with sequence 0.
          try {
            const ledgerKey = xdr.LedgerKey.fromXDR(keyB64, 'base64');
            if (ledgerKey.switch().name === 'account') {
              const pubKeyBytes = Buffer.from(ledgerKey.account().accountId().ed25519() as unknown as Buffer);
              const publicKey = StrKey.encodeEd25519PublicKey(pubKeyBytes);
              const queue = this.scenario.ttlsByKey?.[keyB64];
              const ttl = queue ? (queue.length > 1 ? queue.shift() as number : queue[0]) : 0;
              return {
                key: keyB64,
                liveUntilLedgerSeq: ttl === 0 ? 0 : LATEST_LEDGER + ttl,
                xdr: accountEntryB64(publicKey, 10_000_000_000),
              };
            }
          } catch {
            // not an account key; fall through to default
          }
          const queue = this.scenario.ttlsByKey?.[keyB64] ?? [500000];
          const ttl = queue.length > 1 ? queue.shift() as number : queue[0];
          return { key: keyB64, liveUntilLedgerSeq: LATEST_LEDGER + ttl };
        });
        return { entries, latestLedger: LATEST_LEDGER };
      }
      case 'simulateTransaction': {
        const readOnly = footprintOf(String(params.transaction)).readOnly();
        const data = new SorobanDataBuilder().setReadOnly(readOnly).build();
        return { sorobanData: data.toXDR('base64'), minResourceFee: '100' };
      }
      case 'sendTransaction': {
        this.submittedTransactions.push(String(params.transaction));
        return { status: 'PENDING', hash: 'fake-tx-hash' };
      }
      case 'getTransaction':
        return { status: 'SUCCESS' };
      default:
        throw new Error(`unexpected RPC method ${method}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Shared guardian construction
// ---------------------------------------------------------------------------

function configFor(overrides: Partial<GuardianConfig> = {}): GuardianConfig {
  return {
    rpcUrl: 'https://rpc.invalid',
    networkPassphrase: 'Test SDF Network ; September 2015',
    feePayerSecret: FEE_SECRET,
    feePayerMinBalanceXlm: 10,
    ledgerCloseSeconds: 5,
    logFile: path.join(os.tmpdir(), `ttl-features-${Date.now()}-${Math.random()}.log`),
    watchCode: true,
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
  scenario: RpcScenario,
  configOverrides: Partial<GuardianConfig> = {},
): { guardian: TTLGuardian; rpc: FakeRpc } {
  const rpc = new FakeRpc(scenario);
  const guardian = new TTLGuardian(configFor(configOverrides), new QuietNotifier(), {
    fetchImpl: rpc.fetchImpl as unknown as typeof fetch,
    pollAttempts: 3,
    pollDelayMs: 0,
  });
  return { guardian, rpc };
}

// ---------------------------------------------------------------------------
// B3 — contract code entry watching
// ---------------------------------------------------------------------------

describe('B3: watchCode — instance and code entries', () => {
  const instanceKey = instanceLedgerKey(CONTRACT_ID).toXDR('base64');
  const codeKey = codeLedgerKey(WASM_HASH_BYTES).toXDR('base64');
  const accountKey = accountLedgerKey(Keypair.fromSecret(FEE_SECRET).publicKey()).toXDR('base64');

  function scenario(instanceTtl: number[], codeTtl: number[]): RpcScenario {
    return {
      ttlsByKey: {
        [instanceKey]: instanceTtl,
        [codeKey]: codeTtl,
        [accountKey]: [500000],
      },
      entryByKey: {
        [instanceKey]: { key: instanceKey, xdr: instanceEntryB64(CONTRACT_ID) },
        [codeKey]: { key: codeKey, xdr: codeEntryB64(WASM_HASH_BYTES) },
      },
    };
  }

  test('report contains one entry per kind: instance and code', async () => {
    const { guardian } = guardianWith(scenario([500000], [500000]));
    const report = await guardian.runOnce();
    const kinds = report.entries.map((e) => e.kind);
    expect(kinds).toContain('instance');
    expect(kinds).toContain('code');
    expect(report.entries.every((e) => e.status === 'ok')).toBe(true);
  });

  test('both kinds are extended in a single transaction carrying both footprint keys', async () => {
    // instance queue: 3 reads before extend (processEntry check, resolveCodeKey for code,
    // extendTargets before) + 1 read after = [5000, 5000, 5000, 900000]
    // code queue: 2 reads before extend (processEntry check, extendTargets before) + 1 after
    const { guardian, rpc } = guardianWith(scenario([5000, 5000, 5000, 900000], [5000, 5000, 900000]));
    const report = await guardian.runOnce();

    const instanceReport = report.entries.find((e) => e.kind === 'instance');
    const codeReport = report.entries.find((e) => e.kind === 'code');
    // After a successful extension, entries that were critical stay 'critical',
    // entries that were only at warn level become 'extended'. Either way the
    // extension field is set and exactly one transaction was submitted.
    expect(instanceReport?.status).toMatch(/^(extended|critical)$/);
    expect(codeReport?.status).toMatch(/^(extended|critical)$/);

    // exactly one transaction was submitted for both entries
    expect(rpc.submittedTransactions.length).toBe(1);

    const footprint = footprintOf(rpc.submittedTransactions[0]);
    const switches = footprint.readOnly().map((k) => k.switch().name).sort();
    expect(switches).toEqual(['contractCode', 'contractData']);
    expect(footprint.readWrite().length).toBe(0);
  });

  test('when only the instance needs extension, the code entry is left alone', async () => {
    // instance: 3 pre-extend reads (processEntry check, resolveCodeKey in checkTarget(code),
    // extendTargets before) + 1 post-extend read = [5000, 5000, 5000, 900000]
    const { guardian, rpc } = guardianWith(scenario([5000, 5000, 5000, 900000], [500000]));
    const report = await guardian.runOnce();
    const kinds = report.entries.map((e) => `${e.kind}:${e.status}`);
    // instance was at TTL 5000 (below critical threshold) so after extension it
    // stays 'critical'; if it were only below warn it would be 'extended'.
    expect(kinds.some((k) => k === 'instance:extended' || k === 'instance:critical')).toBe(true);
    expect(kinds).toContain('code:ok');

    const footprint = footprintOf(rpc.submittedTransactions[0]);
    expect(footprint.readOnly().length).toBe(1);
    expect(footprint.readOnly()[0].switch().name).toBe('contractData');
  });

  test('watchCode=false watches only the instance entry', async () => {
    const { guardian } = guardianWith(scenario([500000], [500000]), { watchCode: false });
    const report = await guardian.runOnce();
    expect(report.entries.map((e) => e.kind)).toEqual(['instance']);
  });

  test('checkCode resolves the code key from the instance entry wasm hash', async () => {
    const { guardian } = guardianWith(scenario([500000], [500000]));
    const result = await guardian.checkCode(CONTRACT_ID);
    expect(result.kind).toBe('code');
    expect(result.ttlLedgers).toBe(500000);
  });
});

// ---------------------------------------------------------------------------
// B4 — network maximum TTL validation
// ---------------------------------------------------------------------------

describe('B4: extendToDays above the network maxEntryTtl is rejected', () => {
  const instanceKey = instanceLedgerKey(CONTRACT_ID).toXDR('base64');
  const accountKey = accountLedgerKey(Keypair.fromSecret(FEE_SECRET).publicKey()).toXDR('base64');
  const MAX_TTL = 100000;

  function scenario(): RpcScenario {
    return {
      maxEntryTtl: MAX_TTL,
      ttlsByKey: {
        [instanceKey]: [500000],
        [accountKey]: [500000],
      },
      entryByKey: {
        [instanceKey]: { key: instanceKey, xdr: instanceEntryB64(CONTRACT_ID) },
      },
    };
  }

  test('runOnce rejects with a clear message naming both numbers', async () => {
    const { guardian } = guardianWith(scenario());
    // 30 days at 5 s = 518400 ledgers > maxEntryTtl of 100000
    await expect(guardian.runOnce()).rejects.toThrow(/maxEntryTtl/i);
    await expect(guardian.runOnce()).rejects.toThrow(/518400/);
    await expect(guardian.runOnce()).rejects.toThrow(/100000/);
  });

  // Boundary, observed live on testnet (docs/live-proof.md): the network
  // rejects extendFootprintTtl with extendTo == maxEntryTtl and accepts
  // extendTo == maxEntryTtl - 1. The startup guard must match that boundary.
  function daysForExactLedgers(ledgers: number): number {
    return ((ledgers - 0.5) * 5) / 86400;
  }

  function configWithExtendToDays(extendToDays: number): Partial<GuardianConfig> {
    return {
      entries: [
        {
          contractId: CONTRACT_ID,
          warnThresholdDays: 1,
          criticalThresholdDays: 0.5,
          extendToDays,
        },
      ],
    };
  }

  test('extendToDays converting to exactly maxEntryTtl ledgers is rejected at startup', async () => {
    const { guardian } = guardianWith(
      scenario(),
      configWithExtendToDays(daysForExactLedgers(MAX_TTL)),
    );
    await expect(guardian.runOnce()).rejects.toThrow(/maxEntryTtl/i);
  });

  test('extendToDays converting to exactly maxEntryTtl - 1 ledgers is accepted', async () => {
    const { guardian } = guardianWith(
      scenario(),
      configWithExtendToDays(daysForExactLedgers(MAX_TTL - 1)),
    );
    const report = await guardian.runOnce();
    expect(report.networkMaxEntryTtlLedgers).toBe(MAX_TTL);
    expect(report.entries.every((e) => e.status === 'ok')).toBe(true);
  });

  test('the check can be bypassed explicitly (live-proof script only)', async () => {
    const rpc = new FakeRpc(scenario());
    const guardian = new TTLGuardian(configFor(), new QuietNotifier(), {
      fetchImpl: rpc.fetchImpl as unknown as typeof fetch,
      pollAttempts: 3,
      pollDelayMs: 0,
      skipMaxTtlValidation: true,
    });
    const report = await guardian.runOnce();
    expect(report.entries[0].status).toBe('ok');
    expect(report.networkMaxEntryTtlLedgers).toBe(MAX_TTL);
  });
});

// ---------------------------------------------------------------------------
// B8 — exit codes and --json output
// ---------------------------------------------------------------------------

describe('B8: exit codes for `run`', () => {
  function report(entries: Partial<EntryReport>[], feePayer?: Partial<FeePayerStatus>): GuardianReport {
    const full = entries.map((e) => ({
      contractId: CONTRACT_ID,
      kind: e.kind ?? 'instance',
      key: undefined,
      status: e.status ?? 'ok',
      ttlLedgers: 1,
      ttlEstimatedDays: 1,
      ...e,
    })) as EntryReport[];
    return {
      timestamp: 'now',
      entries: full,
      feePayer: { balanceXlm: 100, isCritical: false, ...feePayer },
      checkedCount: full.length,
      extendedCount: full.filter((e) => e.status === 'extended').length,
      criticalCount: full.filter((e) => e.status === 'critical').length,
      errorCount: full.filter((e) => e.status === 'error').length,
    };
  }

  test('all ok or extended exits 0', () => {
    expect(exitCodeForReport(report([{ status: 'ok' }]))).toBe(0);
    expect(exitCodeForReport(report([{ status: 'extended' }]))).toBe(0);
  });

  test('an entry error exits 1', () => {
    expect(exitCodeForReport(report([{ status: 'ok' }, { status: 'error' }]))).toBe(1);
  });

  test('an entry critical outranks an error: exit 2', () => {
    expect(exitCodeForReport(report([{ status: 'critical' }, { status: 'error' }]))).toBe(2);
  });

  test('a fee-payer critical exits 2 even with all entries fine', () => {
    expect(exitCodeForReport(report([{ status: 'ok' }], { isCritical: true }))).toBe(2);
  });

  test('renderRunOutput --json is parseable and carries the report', () => {
    const r = report([{ status: 'extended' }]);
    const parsed = JSON.parse(renderRunOutput(r, { json: true })) as GuardianReport;
    expect(parsed.checkedCount).toBe(1);
    expect(parsed.entries[0].status).toBe('extended');
  });

  test('renderRunOutput without --json is human-readable', () => {
    const r = report([{ status: 'extended', contractId: CONTRACT_ID }]);
    const text = renderRunOutput(r, { json: false });
    expect(() => JSON.parse(text)).toThrow();
    expect(text).toContain(CONTRACT_ID);
    expect(text).toContain('extended');
  });
});

describe('B8: CLI run command exit codes', () => {
  const ENV_VAR = 'TTL_GUARDIAN_FEE_PAYER_SECRET';
  let httpServer: http.Server;
  let port = 0;
  const instanceKey = instanceLedgerKey(CONTRACT_ID).toXDR('base64');
  const configKey = configArchivalKey().toXDR('base64');
  const feePublic = Keypair.fromSecret(FEE_SECRET).publicKey();
  const accountKey = accountLedgerKey(feePublic).toXDR('base64');

  beforeAll((done) => {
    httpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { method: string; params?: { keys?: string[] } };
        let result: unknown;
        if (parsed.method === 'getLedgerEntries') {
          const entries = (parsed.params?.keys ?? []).map((keyB64) => {
            if (keyB64 === instanceKey) {
              return { key: keyB64, liveUntilLedgerSeq: LATEST_LEDGER + 500000, xdr: instanceEntryB64(CONTRACT_ID) };
            }
            if (keyB64 === accountKey) {
              return { key: keyB64, liveUntilLedgerSeq: 0, xdr: accountEntryB64(feePublic, 100_000_000) };
            }
            if (keyB64 === configKey) {
              return { key: keyB64, liveUntilLedgerSeq: 0, xdr: archivalEntryB64(1_000_000) };
            }
            return { key: keyB64, liveUntilLedgerSeq: LATEST_LEDGER + 500000 };
          });
          result = { entries, latestLedger: LATEST_LEDGER };
        } else {
          result = {};
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
      });
    });
    httpServer.listen(0, '127.0.0.1', () => {
      port = (httpServer.address() as { port: number }).port;
      done();
    });
  });

  afterAll((done) => {
    // Force-close any kept-alive connections before shutdown
    httpServer.closeAllConnections?.();
    httpServer.close(done);
  }, 10000);

  function writeConfig(rpcUrl: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-cli-'));
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        rpcUrl,
        networkPassphrase: 'Test SDF Network ; September 2015',
        ledgerCloseSeconds: 5,
        entries: [
          { contractId: CONTRACT_ID, warnThresholdDays: 7, criticalThresholdDays: 2, extendToDays: 30 },
        ],
      }),
      'utf-8',
    );
    return file;
  }

  afterEach(() => {
    delete process.env[ENV_VAR];
  });

  test('healthy run exits 0 and prints JSON with --json', async () => {
    process.env[ENV_VAR] = FEE_SECRET;
    const file = writeConfig(`http://127.0.0.1:${port}`);
    const printed: string[] = [];
    const spy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });
    const code = await runCli(['node', 'ttl-guardian', 'run', '--config', file, '--json']);
    spy.mockRestore();
    expect(code).toBe(0);
    // With --json, the CLI prints one JSON object; the ConsoleNotifier may also
    // log a [RUN COMPLETE] text line. Find the JSON line.
    const jsonLine = printed.find((l) => l.trimStart().startsWith('{'));
    expect(jsonLine).toBeDefined();
    const parsed = JSON.parse(jsonLine!) as GuardianReport;
    expect(parsed.entries.length).toBeGreaterThanOrEqual(1);
    expect(parsed.entries.every((e) => e.status === 'ok' || e.status === 'extended')).toBe(true);
  });

  test('unreachable RPC exits 1 with a JSON error object under --json', async () => {
    process.env[ENV_VAR] = FEE_SECRET;
    const file = writeConfig('https://127.0.0.1');
    const printed: string[] = [];
    const spy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const code = await runCli(['node', 'ttl-guardian', 'run', '--config', file, '--json']);
    spy.mockRestore();
    errSpy.mockRestore();
    expect(code).toBe(1);
    const parsed = JSON.parse(printed.join('\n')) as { error: string };
    expect(typeof parsed.error).toBe('string');
  });

  test('config with neither file secret nor env secret fails to load (exit 1)', async () => {
    delete process.env[ENV_VAR];
    const file = writeConfig(`http://127.0.0.1:${port}`);
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const code = await runCli(['node', 'ttl-guardian', 'run', '--config', file]);
    errSpy.mockRestore();
    expect(code).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// B9 — ledger key helper
// ---------------------------------------------------------------------------

describe('B9: buildContractDataKeyXdr', () => {
  test('matches a key built directly with the SDK for a symbol key', () => {
    const produced = buildContractDataKeyXdr({
      contractId: CONTRACT_ID,
      symbol: 'counter',
      durability: 'persistent',
    });

    const expectedKey = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: scAddressFor(CONTRACT_ID),
        key: xdr.ScVal.scvSymbol('counter'),
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
    expect(produced).toBe(expectedKey.toXDR('base64'));

    // and it round-trips through the SDK decoder
    const decoded = xdr.LedgerKey.fromXDR(produced, 'base64');
    expect(decoded.switch().name).toBe('contractData');
    expect(decoded.contractData().key().sym().toString()).toBe('counter');
    expect(durabilityName(decoded.contractData().durability())).toBe('persistent');
  });

  test('temporary durability produces a different, valid key', () => {
    const persistent = buildContractDataKeyXdr({
      contractId: CONTRACT_ID,
      symbol: 'counter',
      durability: 'persistent',
    });
    const temporary = buildContractDataKeyXdr({
      contractId: CONTRACT_ID,
      symbol: 'counter',
      durability: 'temporary',
    });
    expect(temporary).not.toBe(persistent);
    const decoded = xdr.LedgerKey.fromXDR(temporary, 'base64');
    expect(durabilityName(decoded.contractData().durability())).toBe('temporary');
  });

  test('an invalid durability is rejected', () => {
    expect(() =>
      buildContractDataKeyXdr({ contractId: CONTRACT_ID, symbol: 'counter', durability: 'ephemeral' as 'persistent' }),
    ).toThrow(/durability/i);
  });
});

describe('B9: `ttl-guardian key` CLI command', () => {
  test('prints the base64 ledger key XDR for a symbol', async () => {
    const printed: string[] = [];
    const spy = jest.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });
    const code = await runCli([
      'node',
      'ttl-guardian',
      'key',
      '--contract',
      CONTRACT_ID,
      '--symbol',
      'counter',
      '--durability',
      'persistent',
    ]);
    spy.mockRestore();
    expect(code).toBe(0);
    expect(printed.join('\n').trim()).toBe(
      buildContractDataKeyXdr({ contractId: CONTRACT_ID, symbol: 'counter', durability: 'persistent' }),
    );
  });
});

// ---------------------------------------------------------------------------
// config loading with watchCode
// ---------------------------------------------------------------------------

describe('config loading with watchCode and optional secret', () => {
  test('watchCode defaults to true', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-cfg-'));
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        rpcUrl: 'https://rpc.invalid',
        networkPassphrase: 'Test SDF Network ; September 2015',
        feePayerSecret: FEE_SECRET,
        entries: [{ contractId: CONTRACT_ID, warnThresholdDays: 7, criticalThresholdDays: 2, extendToDays: 30 }],
      }),
      'utf-8',
    );
    const loaded = loadConfig(file);
    expect(loaded.watchCode).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
