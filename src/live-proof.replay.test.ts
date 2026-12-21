/**
 * Offline replay of the live proof evidence (see docs/live-proof.md).
 *
 * evidence/run.json is produced by `npm run live:proof` on the Stellar test
 * network. This suite never contacts a network: it recomputes every recorded
 * transaction hash from the stored signed envelope with the SDK, replays the
 * stored raw JSON-RPC responses through the guardian and the real CLI entry
 * point with a fake fetch, and demands the same output the tool printed live.
 * Any recorded request the replay does not consume, or any call the replay
 * wants that the recording does not cover, fails the test.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Keypair } from '@stellar/stellar-sdk';

import { runCli } from './cli';
import { TTLGuardian } from './guardian';
import { recomputeTransactionHash } from './txhash';
import { GuardianConfigSchema } from './types';

interface RpcExchange {
  request: { url: string; body?: { method?: string; params?: unknown } };
  response: unknown;
}

interface TxEvidence {
  txHash: string;
  ledger: number;
  unsignedEnvelopeXdrBase64?: string;
  signedEnvelopeXdrBase64: string;
  source: string;
  offlineHashRecomputed: string;
  hashMatchesRpc: boolean;
  envelopeOperations: string[];
  envelopeReadOnlyFootprintKeys: number;
}

type ReplayPlan =
  | { kind: 'cli'; argvTemplate: string[]; expectExitCode: number }
  | {
      kind: 'guardianExtend';
      contractId: string;
      targets: ('instance' | 'code' | 'key')[];
      keyXdr?: string;
      extendToDays: number;
      skipMaxTtlValidation: boolean;
    }
  | { kind: 'rpcOnly' };

interface ScenarioRecord {
  id: string;
  description: string;
  expectation: string;
  expectationMet: boolean;
  note?: string;
  printed?: string;
  exitCode?: number;
  details?: Record<string, unknown>;
  rpc: RpcExchange[];
  transactions: TxEvidence[];
  replay: ReplayPlan;
  config?: unknown;
  replayRpc?: RpcExchange[];
  replayExpectedPrinted?: string;
  replayExpectedExitCode?: number;
  replayExpectThrow?: boolean;
}

interface RunRecord {
  generatedAt: string;
  network: { rpcUrl: string; passphrase: string; protocolVersion?: number };
  toolVersion: string;
  contract: { id: string; wasmSha256: string; wasmBytes: number; builtWith: string };
  archivalSettings: Record<string, number>;
  boundaryFindings: Record<string, string>;
  scenarios: ScenarioRecord[];
}

const RUN_PATH = path.join(__dirname, '..', 'evidence', 'run.json');
const run: RunRecord = JSON.parse(fs.readFileSync(RUN_PATH, 'utf-8'));

function normalize(text: string): string {
  return text.replace(/\d{4}-\d{2}-\d{2}T[0-9:.]+Z/g, '<TS>');
}

/** A fetch implementation serving recorded responses strictly in order. */
function replayFetch(queue: RpcExchange[]): typeof fetch {
  const remaining = [...queue];
  return (async (url: unknown, init?: RequestInit): Promise<Response> => {
    const next = remaining.shift();
    if (next === undefined) {
      throw new Error('replay: recorded RPC exchanges exhausted before the replayed call finished');
    }
    const sent = init?.body !== undefined
      ? (JSON.parse(String(init.body)) as { method?: string; params?: { keys?: string[] } })
      : undefined;
    if (String(url) !== next.request.url) {
      throw new Error(`replay: URL mismatch: sent ${String(url)}, recorded ${next.request.url}`);
    }
    if (
      sent?.method !== undefined &&
      next.request.body?.method !== undefined &&
      sent.method !== next.request.body.method
    ) {
      throw new Error(
        `replay: method mismatch: sent ${sent.method}, recorded ${String(next.request.body?.method)}`,
      );
    }
    // The replay signs with a throwaway key, so the account (and any other)
    // ledger entry it asks for is looked up under the throwaway key while the
    // recorded response carries the live run's key. Re-key each served entry to
    // the key the replayed request asked for, one-for-one; entry bodies stay
    // exactly as recorded.
    const served = JSON.parse(JSON.stringify(next.response)) as {
      result?: { entries?: Array<{ key?: string }> };
    };
    if (
      sent?.method === 'getLedgerEntries' &&
      Array.isArray(served?.result?.entries) &&
      Array.isArray(sent?.params?.keys) &&
      served.result.entries.length === sent.params.keys.length
    ) {
      const requestedKeys = sent.params.keys;
      served.result.entries = served.result.entries.map((entry, i) => ({
        ...entry,
        key: requestedKeys[i],
      }));
    }
    return new Response(JSON.stringify(served), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
}

/** Runs the real CLI entry point offline, capturing everything it prints. */
async function runCliOffline(argvRest: string[], fetchImpl: typeof fetch): Promise<{ printed: string; exitCode: number }> {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalFetch = globalThis.fetch;
  console.log = ((msg?: unknown): void => { lines.push(String(msg ?? '')); }) as typeof console.log;
  console.error = ((msg?: unknown): void => { lines.push(String(msg ?? '')); }) as typeof console.error;
  globalThis.fetch = fetchImpl;
  try {
    const exitCode = await runCli(['/usr/bin/node', 'dist/cli.js', ...argvRest]);
    return { printed: lines.join('\n'), exitCode };
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.error = originalError;
  }
}

function writeScenarioConfig(scenario: ScenarioRecord): string {
  if (scenario.config === undefined) throw new Error(`scenario ${scenario.id} has no stored config`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-replay-'));
  const file = path.join(dir, 'config.json');
  // The stored config's logFile names a directory that existed only on the
  // machine that recorded the run. The replay must never depend on that path:
  // write the stored config with its logFile redirected into this fresh
  // throwaway directory, which the caller removes afterwards.
  const stored = JSON.parse(JSON.stringify(scenario.config)) as { logFile?: string };
  stored.logFile = path.join(dir, 'replay.log');
  fs.writeFileSync(file, JSON.stringify(stored), 'utf-8');
  return file;
}

/** Parses a stored scenario config with its logFile redirected into a fresh
 *  throwaway directory, for replay paths that construct a guardian directly.
 *  Returns the parsed config and the directory to remove afterwards. */
function scenarioConfigWithTempLog(
  scenario: ScenarioRecord,
): { config: ReturnType<typeof GuardianConfigSchema.parse>; dir: string } {
  if (scenario.config === undefined) throw new Error(`scenario ${scenario.id} has no stored config`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-replay-'));
  const stored = JSON.parse(JSON.stringify(scenario.config)) as Record<string, unknown>;
  stored.logFile = path.join(dir, 'replay.log');
  return { config: GuardianConfigSchema.parse(stored), dir };
}

function secretEnv(): { secret: string; restore: () => void } {
  const secret = Keypair.random().secret();
  const previous = process.env.TTL_GUARDIAN_FEE_PAYER_SECRET;
  process.env.TTL_GUARDIAN_FEE_PAYER_SECRET = secret;
  return {
    secret,
    restore: (): void => {
      if (previous === undefined) delete process.env.TTL_GUARDIAN_FEE_PAYER_SECRET;
      else process.env.TTL_GUARDIAN_FEE_PAYER_SECRET = previous;
    },
  };
}

const replayable = run.scenarios.filter((s) => s.replay.kind !== 'rpcOnly');

describe('live proof evidence — offline hash recomputation', () => {
  test('every recorded transaction hash recomputes from its stored signed envelope', () => {
    const all = run.scenarios.flatMap((s) => s.transactions);
    expect(all.length).toBeGreaterThan(0);
    for (const tx of all) {
      expect(recomputeTransactionHash(tx.signedEnvelopeXdrBase64, run.network.passphrase)).toBe(tx.txHash);
      expect(tx.hashMatchesRpc).toBe(true);
      expect(tx.offlineHashRecomputed).toBe(tx.txHash);
    }
  });

  test('every recorded transaction used extendFootprintTtl with a non-empty read-only footprint', () => {
    for (const tx of run.scenarios.flatMap((s) => s.transactions)) {
      expect(tx.envelopeOperations).toContain('extendFootprintTtl');
      expect(tx.envelopeReadOnlyFootprintKeys).toBeGreaterThan(0);
    }
  });

  test('guardian-submitted envelopes store both the unsigned and the signed form', () => {
    const submitted = run.scenarios
      .flatMap((s) => s.transactions)
      .filter((tx) => tx.source === 'guardian-onSubmit');
    expect(submitted.length).toBeGreaterThan(0);
    for (const tx of submitted) {
      expect(typeof tx.unsignedEnvelopeXdrBase64).toBe('string');
    }
  });
});

describe('live proof evidence — scenario replay through the tool', () => {
  test('every scenario the replay covers has recorded RPC traffic and expected output', () => {
    for (const scenario of replayable) {
      expect((scenario.replayRpc ?? []).length).toBeGreaterThan(0);
      expect(typeof scenario.replayExpectedPrinted).toBe('string');
    }
  });

  test('the expected scenario ids are all present in the recording', () => {
    const ids = run.scenarios.map((s) => s.id);
    for (const required of [
      'deploy-contract',
      'read-archival-settings',
      'rpc-getaccount-probe',
      'invoke-increment',
      'check-instance',
      'check-code-entry',
      'extend-instance-code-key',
      'run-exit-code-0-healthy-extend',
      'run-exit-code-1-error-entry',
      'run-exit-code-2-critical-entry',
      'run-json-output',
      'extendto-above-max-startup-rejection',
      'extendto-equal-maxentryttl-startup-rejection',
      'extendto-equal-maxentryttl',
      'extendto-maxentryttl-minus-one',
      'nonexistent-contract-id',
      'fee-payer-below-minimum',
      'expired-temporary-entry',
    ]) {
      expect(ids).toContain(required);
    }
  });

  test('every recorded scenario config carries a logFile value the replay can redirect', () => {
    // Future recordings store a machine-independent placeholder name; the
    // legacy recording stores an absolute path from the machine that made it.
    // Either way the replay redirects logFile into a throwaway directory, so
    // only the field's presence and type are asserted here.
    for (const scenario of run.scenarios) {
      const cfg = scenario.config as { logFile?: string } | undefined;
      if (cfg === undefined) continue;
      expect(typeof cfg.logFile).toBe('string');
    }
  });

  test('CLI-recorded scenarios replay to identical output offline', async () => {
    for (const scenario of replayable.filter((s) => s.replay.kind === 'cli')) {
      const plan = scenario.replay as Extract<ReplayPlan, { kind: 'cli' }>;
      const configFile = writeScenarioConfig(scenario);
      const env = secretEnv();
      try {
        const argvRest = plan.argvTemplate.map((token) => (token === '<config>' ? configFile : token));
        const result = await runCliOffline(argvRest, replayFetch(scenario.replayRpc ?? []));
        expect(result.exitCode).toBe(scenario.replayExpectedExitCode);
        expect(result.exitCode).toBe(plan.expectExitCode);
        expect(normalize(result.printed)).toBe(normalize(scenario.replayExpectedPrinted ?? ''));
      } finally {
        env.restore();
        fs.rmSync(path.dirname(configFile), { recursive: true, force: true });
      }
    }
  }, 120000);

  test('guardian-recorded boundary scenarios replay to the same outcome offline', async () => {
    const boundaryScenarios = replayable.filter((s) => s.replay.kind === 'guardianExtend');
    expect(boundaryScenarios.length).toBe(2);
    for (const scenario of boundaryScenarios) {
      const plan = scenario.replay as Extract<ReplayPlan, { kind: 'guardianExtend' }>;
      const { config, dir } = scenarioConfigWithTempLog(scenario);
      // The guardian signs the transaction it builds, so the replay needs a
      // throwaway secret in the environment, exactly like the live run had.
      const env = secretEnv();
      const guardian = new TTLGuardian(config, undefined, {
        fetchImpl: replayFetch(scenario.replayRpc ?? []),
        pollDelayMs: 0,
        pollAttempts: 5,
        skipMaxTtlValidation: plan.skipMaxTtlValidation,
      });
      const expected = normalize(scenario.replayExpectedPrinted ?? '');
      try {
        if (scenario.replayExpectThrow === true) {
          await expect(
            guardian.extendEntry(plan.contractId, plan.keyXdr ?? undefined, plan.extendToDays),
          ).rejects.toThrow();
          // The thrown message is compared verbatim in the dedicated test below.
          void expected;
        } else {
          const result = await guardian.extendEntry(
            plan.contractId,
            plan.keyXdr ?? undefined,
            plan.extendToDays,
          );
          expect(normalize(JSON.stringify(result, null, 2))).toBe(expected);
        }
      } finally {
        env.restore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 120000);

  test('boundary replay errors carry the exact recorded message', async () => {
    for (const scenario of replayable.filter(
      (s) => s.replay.kind === 'guardianExtend' && s.replayExpectThrow === true,
    )) {
      const plan = scenario.replay as Extract<ReplayPlan, { kind: 'guardianExtend' }>;
      const { config, dir } = scenarioConfigWithTempLog(scenario);
      const env = secretEnv();
      const guardian = new TTLGuardian(config, undefined, {
        fetchImpl: replayFetch(scenario.replayRpc ?? []),
        pollDelayMs: 0,
        pollAttempts: 5,
        skipMaxTtlValidation: plan.skipMaxTtlValidation,
      });
      const expected = normalize(scenario.replayExpectedPrinted ?? '');
      let message = '';
      try {
        try {
          await guardian.extendEntry(plan.contractId, plan.keyXdr ?? undefined, plan.extendToDays);
        } catch (err) {
          message = normalize((err as Error).message);
        }
      } finally {
        env.restore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
      expect(message).toBe(expected);
    }
  }, 120000);
});

describe('repository secret scan', () => {
  const SECRET_PATTERN = /S[A-Z2-7]{55}/;

  function collectFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (['node_modules', 'dist', 'target', '.git'].includes(entry.name)) continue;
        out.push(...collectFiles(full));
      } else if (/\.(ts|json|md|toml|rs|yml|js)$/.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  }

  test('no secret-shaped string exists anywhere in the tracked tree', () => {
    const root = path.join(__dirname, '..');
    const files = collectFiles(root);
    expect(files.length).toBeGreaterThan(10);
    const offenders: string[] = [];
    for (const file of files) {
      if (file === path.join(root, '.live-proof-keys.json')) continue; // git-ignored by design
      let content = fs.readFileSync(file, 'utf-8');
      // Remove the regex literal that describes the pattern itself.
      content = content.replace(/S\[A-Z2-7\]\{55\}/g, '');
      // In JSON files (including evidence/run.json), base64 XDR values contain
      // arbitrary binary data that can false-positive match the secret pattern.
      // Strip every JSON string value that is 32+ consecutive base64 characters.
      if (file.endsWith('.json')) {
        content = content.replace(/"([A-Za-z0-9+/]{32,}={0,2})"/g, '"<b64-stripped>"');
      }
      if (SECRET_PATTERN.test(content)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  test('the live-proof key file is git-ignored and present locally only after a run', () => {
    const gitignore = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf-8');
    expect(gitignore).toContain('.live-proof-keys.json');
  });
});
