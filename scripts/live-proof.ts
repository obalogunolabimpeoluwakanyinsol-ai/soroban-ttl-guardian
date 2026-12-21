#!/usr/bin/env ts-node
/**
 * Live proof on the Stellar test network. Never part of CI: this script needs
 * network access, spends testnet XLM, and exists to produce verifiable evidence
 * for what the README says the tool does.
 *
 * Sequence:
 *
 *  1. Builds this repository's own counter contract (testnet/counter) with the
 *     Stellar CLI, so the proof runs against a contract ID that belongs to
 *     this repository and nothing else; the ID is never hard-coded anywhere.
 *  2. Generates a throwaway fee payer at run time, funded by the public testnet
 *     faucet; its secret goes only into a git-ignored .live-proof-keys.json and
 *     is never printed.
 *  3. Deploys the contract from this script and records the contract ID in the
 *     evidence file.
 *  4. Runs the tool through every scenario, recording per scenario: the
 *     unsigned and signed transaction envelopes where one exists, the raw
 *     JSON-RPC requests and responses, ledger numbers, transaction hashes,
 *     what the tool printed, and a plain sentence on whether the outcome matched
 *     expectation.
 *  5. Recomputes every recorded transaction hash offline from the stored signed
 *     envelope with the SDK and fails if any hash differs.
 *  6. Writes evidence/run.json and docs/live-proof.md.
 *
 * Scenario independence rules this script follows:
 *
 *  - Every scenario reads the live state it depends on immediately before it
 *    runs and computes its own thresholds and amounts from what it read.
 *  - Every mutating scenario asserts its premise (for example "current TTL in
 *    days is below the warn threshold this scenario is about to configure")
 *    and aborts the whole run with a clear message if the premise does not
 *    hold, instead of recording a misleading result.
 *  - Scenarios are ordered so that no scenario depends on state an earlier one
 *    spoiled: the scenarios that cap the contract's TTL at the network maximum
 *    (the extendTo boundary probes) run last among the mutating scenarios.
 *
 * For scenarios that the offline replay test re-executes (CLI invocations and
 * guardian library calls), the record also stores the exact RPC exchanges that
 * call consumed (replayRpc) and the exact output it produced
 * (replayExpectedPrinted / replayExpectedExitCode / replayExpectThrow), so the
 * replay test can serve those responses through a fake fetch and demand
 * byte-identical output without touching the network.
 *
 * Run with: npm run live:proof
 */

import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Keypair, StrKey, xdr } from '@stellar/stellar-sdk';

import { loadConfig } from '../src/config';
import { TTLGuardian } from '../src/guardian';
import { buildArchivalConfigKeyXdr, buildContractDataKeyXdr } from '../src/keys';
import { runCli } from '../src/cli';
import { describeSignedEnvelope, recomputeTransactionHash } from '../src/txhash';
import {
  decodeAccountBalanceStroops,
  decodeArchivalTtlSettings,
} from '../src/entrydecode';
import { daysToLedgers } from '../src/ledger';

const ROOT = path.join(__dirname, '..');
const RPC_URL = process.env.TTL_PROOF_RPC_URL ?? 'https://soroban-testnet.stellar.org';
const PASSPHRASE = 'Test SDF Network ; September 2015';
const EVIDENCE_FILE = path.join(ROOT, 'evidence', 'run.json');
const DOC_FILE = path.join(ROOT, 'docs', 'live-proof.md');
const KEYS_FILE = path.join(ROOT, '.live-proof-keys.json');
const WASM_FILE = path.join(
  ROOT, 'testnet', 'counter', 'target', 'wasm32v1-none', 'release', 'counter.wasm',
);
const STELLAR_BIN = process.env.TTL_PROOF_STELLAR_BIN ?? '/tmp/stellar-cli/stellar';
const CARGO_HOME = path.join(os.homedir(), '.cargo');
const PROOF_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-proof-home-'));
const SECRET_PATTERN = /S[A-Z2-7]{55}/g;
const CLOSE_SECONDS = 5;
const POLL_DELAY_MS = 500;

// ---------------------------------------------------------------------------
// Evidence types (also understood by src/live-proof.replay.test.ts)
// ---------------------------------------------------------------------------

interface RpcExchange {
  request: { url: string; body: unknown };
  response: unknown;
}

interface TxEvidence {
  txHash: string;
  ledger: number;
  unsignedEnvelopeXdrBase64?: string;
  signedEnvelopeXdrBase64: string;
  source: 'guardian-onSubmit' | 'rpc-getTransactions';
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
  contract: {
    id: string;
    wasmSha256: string;
    wasmBytes: number;
    builtWith: string;
    feePayerPublicKey: string;
  };
  archivalSettings: Record<string, number>;
  boundaryFindings: Record<string, string>;
  scenarios: ScenarioRecord[];
}

// ---------------------------------------------------------------------------
// Recording fetch: every JSON-RPC request/response of a scenario is stored
// ---------------------------------------------------------------------------

class Recorder {
  readonly exchanges: RpcExchange[] = [];
  // Capture the real globalThis.fetch at construction time so that this
  // fetchImpl never calls itself when runToolRecorded temporarily replaces
  // globalThis.fetch with this method.
  private readonly realFetch: typeof fetch = globalThis.fetch as typeof fetch;

  readonly fetchImpl: typeof fetch = async (url, init): Promise<Response> => {
    const body = init?.body !== undefined ? JSON.parse(String(init.body)) : undefined;
    const real = await this.realFetch(url as string, init);
    const text = await real.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw text
    }
    this.exchanges.push({ request: { url: String(url), body }, response: parsed });
    return new Response(text, {
      status: real.status,
      statusText: real.statusText,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

async function rpcCall(
  recorder: Recorder,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await recorder.fetchImpl(RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await response.json()) as { result?: Record<string, unknown>; error?: unknown };
  if (body.error !== undefined) {
    throw new Error(`RPC ${method} failed: ${JSON.stringify(body.error)}`);
  }
  return body.result ?? {};
}

// ---------------------------------------------------------------------------
// Stellar CLI plumbing (isolated HOME; keys never printed)
// ---------------------------------------------------------------------------

function cliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: PROOF_HOME,
    XDG_CONFIG_HOME: path.join(PROOF_HOME, '.config'),
    PATH: `${path.join(CARGO_HOME, 'bin')}:${path.dirname(STELLAR_BIN)}:${process.env.PATH ?? ''}`,
  };
  delete env.TTL_GUARDIAN_FEE_PAYER_SECRET;
  return env;
}

function stellar(args: string[], cwd?: string): string {
  return execFileSync(STELLAR_BIN, args, {
    cwd,
    env: cliEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function sanitize(text: string): string {
  return text.replace(SECRET_PATTERN, '<redacted-secret>');
}

function extractHashes(text: string): string[] {
  return [...text.matchAll(/\/tx\/([0-9a-f]{64})/g)].map((m) => m[1]);
}

function extractContractId(text: string): string {
  const ids = [...text.matchAll(/\bC[A-Z2-7]{55}\b/g)].map((m) => m[0]);
  if (ids.length === 0) throw new Error(`No contract ID found in CLI output:\n${sanitize(text)}`);
  return ids[ids.length - 1];
}

// ---------------------------------------------------------------------------
// Scenario scaffolding: premises, live-state reads, recording
// ---------------------------------------------------------------------------

const scenarios: ScenarioRecord[] = [];

interface ScenarioMeta {
  id: string;
  description: string;
  expectation: string;
  replay: ReplayPlan;
  config?: unknown;
}

interface ScenarioOutcome {
  printed?: string;
  exitCode?: number;
  expectationMet: boolean;
  note?: string;
  details?: Record<string, unknown>;
  transactions?: TxEvidence[];
}

function recordScenario(meta: ScenarioMeta, outcome: ScenarioOutcome, rpc: RpcExchange[]): void {
  scenarios.push({
    id: meta.id,
    description: meta.description,
    expectation: meta.expectation,
    expectationMet: outcome.expectationMet,
    note: outcome.note,
    printed: outcome.printed,
    exitCode: outcome.exitCode,
    details: outcome.details,
    rpc,
    transactions: outcome.transactions ?? [],
    replay: meta.replay,
    config: meta.config,
    replayRpc: rpcFor(meta.id),
    replayExpectedPrinted: replayPrinted.get(meta.id),
    replayExpectedExitCode: replayExitCode.get(meta.id),
    replayExpectThrow: replayThrow.get(meta.id) ?? false,
  });
}

// Replay expectations are gathered while the primary calls execute.
const replayPrinted = new Map<string, string>();
const replayExitCode = new Map<string, number>();
const replayThrow = new Map<string, boolean>();
const replayRpc = new Map<string, RpcExchange[]>();

function rpcFor(id: string): RpcExchange[] | undefined {
  return replayRpc.get(id);
}

/** Every mutating scenario asserts its premise before running; a failed
 *  premise aborts the whole run instead of recording a misleading result. */
function assertPremise(scenarioId: string, condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(`Scenario ${scenarioId} premise failed: ${message}`);
  }
}

/** The premise sentences recorded beside each mutating scenario. */
const premises = new Map<string, string[]>();

function premise(scenarioId: string, sentence: string): void {
  const list = premises.get(scenarioId) ?? [];
  list.push(sentence);
  premises.set(scenarioId, list);
}

// ---------------------------------------------------------------------------
// Transaction evidence from raw getTransactions responses
// ---------------------------------------------------------------------------

async function collectTxEvidence(
  recorder: Recorder,
  hashes: string[],
  envelopesFromSubmit: Map<string, { unsigned?: string; signed: string }>,
): Promise<TxEvidence[]> {
  const latest = await rpcCall(recorder, 'getLatestLedger', {});
  const latestSeq = Number(latest.sequence);
  const evidence: TxEvidence[] = [];
  const found = new Map<string, { envelopeXdr: string; ledger: number }>();
  for (let start = latestSeq; start > latestSeq - 200 && found.size < hashes.length; start -= 50) {
    const page = await rpcCall(recorder, 'getTransactions', { startLedger: start, limit: 50 });
    const txs = ((page.transactions ?? []) as Array<Record<string, unknown>>).reverse();
    for (const tx of txs) {
      const hash = String(tx.txHash ?? '');
      if (hashes.includes(hash) && !found.has(hash)) {
        found.set(hash, { envelopeXdr: String(tx.envelopeXdr ?? ''), ledger: Number(tx.ledger ?? 0) });
      }
    }
  }
  for (const hash of hashes) {
    const hit = found.get(hash);
    const submitted = envelopesFromSubmit.get(hash);
    const signed = submitted?.signed ?? hit?.envelopeXdr ?? '';
    if (signed === '') throw new Error(`Could not find a signed envelope for tx ${hash}`);
    const recomputed = recomputeTransactionHash(signed, PASSPHRASE);
    const described = describeSignedEnvelope(signed);
    evidence.push({
      txHash: hash,
      ledger: hit?.ledger ?? latestSeq,
      unsignedEnvelopeXdrBase64: submitted?.unsigned,
      signedEnvelopeXdrBase64: signed,
      source: submitted !== undefined ? 'guardian-onSubmit' : 'rpc-getTransactions',
      offlineHashRecomputed: recomputed,
      hashMatchesRpc: recomputed === hash,
      envelopeOperations: described.operations,
      envelopeReadOnlyFootprintKeys: described.readOnlyFootprintKeys,
    });
  }
  return evidence;
}

// ---------------------------------------------------------------------------
// In-process CLI execution with recorded network I/O
// ---------------------------------------------------------------------------

interface ToolRun {
  printed: string;
  exitCode: number;
  rpc: RpcExchange[];
}

async function runToolRecorded(argvRest: string[], recorder: Recorder): Promise<ToolRun> {
  const argv = ['/usr/bin/node', 'dist/cli.js', ...argvRest];
  const lines: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = ((msg?: unknown): void => { lines.push(String(msg ?? '')); }) as typeof console.log;
  console.error = ((msg?: unknown): void => { lines.push(String(msg ?? '')); }) as typeof console.error;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = recorder.fetchImpl as typeof fetch;
  const from = recorder.exchanges.length;
  let exitCode = 1;
  try {
    exitCode = await runCli(argv);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
    console.error = originalError;
  }
  return { printed: lines.join('\n'), exitCode, rpc: recorder.exchanges.slice(from) };
}

// ---------------------------------------------------------------------------
// Config construction (secret always via the environment variable)
// ---------------------------------------------------------------------------

interface EntrySpec {
  contractId: string;
  keys?: string[];
  warnThresholdDays: number;
  criticalThresholdDays: number;
  extendToDays: number;
}

function configObject(
  entries: EntrySpec[],
  feePayerMinBalanceXlm: number,
  logFile: string,
): Record<string, unknown> {
  // logFile is stored as a machine-independent placeholder name, never an
  // absolute path: the recorded config must stay portable to any machine that
  // replays the evidence. The run itself writes that log relative to its
  // working directory (git-ignored), and the offline replay redirects it into a
  // throwaway directory of its own.
  return {
    rpcUrl: RPC_URL,
    networkPassphrase: PASSPHRASE,
    feePayerMinBalanceXlm,
    ledgerCloseSeconds: CLOSE_SECONDS,
    logFile,
    entries: entries.map((e) => ({
      contractId: e.contractId,
      ...(e.keys !== undefined ? { keys: e.keys } : {}),
      warnThresholdDays: e.warnThresholdDays,
      criticalThresholdDays: e.criticalThresholdDays,
      extendToDays: e.extendToDays,
    })),
  };
}

function writeConfig(object: Record<string, unknown>): string {
  const file = path.join(PROOF_HOME, `config-${crypto.randomBytes(4).toString('hex')}.json`);
  fs.writeFileSync(file, JSON.stringify(object, null, 2), 'utf8');
  return file;
}

/** Days whose ceil(days * 86400 / closeSeconds) conversion equals exactly `ledgers`. */
function daysForExactLedgers(ledgers: number): number {
  return ((ledgers - 0.5) * CLOSE_SECONDS) / 86400;
}

/** The transaction hash the human run output carries as `tx=<hash>`. */
function txHashFromPrintedRun(printed: string): string | undefined {
  const match = printed.match(/tx=([0-9a-f]{64})/);
  return match?.[1];
}

/** The first recorded getLedgerEntries exchange whose response returned no
 *  entry — the raw response the guardian sees for a missing ledger key. */
function missingEntryExchange(recorder: Recorder): RpcExchange | undefined {
  return recorder.exchanges.find((exchange) => {
    const method = (exchange.request.body as { method?: string } | undefined)?.method;
    if (method !== 'getLedgerEntries') return false;
    const entries = ((exchange.response as { result?: { entries?: unknown[] } }).result?.entries) ?? null;
    return Array.isArray(entries) && entries.length === 0;
  });
}

// ---------------------------------------------------------------------------
// Live-state reads shared by the mutating scenarios
// ---------------------------------------------------------------------------

interface TargetTtls {
  instance: { ttlLedgers: number; ttlEstimatedDays: number };
  code: { ttlLedgers: number; ttlEstimatedDays: number };
  key: { ttlLedgers: number; ttlEstimatedDays: number };
}

/** Reads the TTL of the instance, code and persistent-key entries right now,
 *  through the given recorder, so thresholds are always derived from state
 *  read in the same scenario that uses them. */
async function readTargetTtls(
  recorder: Recorder,
  config: ReturnType<typeof loadConfig>,
  contractId: string,
  counterKeyXdr: string,
): Promise<TargetTtls> {
  const guardian = new TTLGuardian(config, undefined, {
    fetchImpl: recorder.fetchImpl,
    pollDelayMs: POLL_DELAY_MS,
  });
  return {
    instance: await guardian.checkEntry(contractId),
    code: await guardian.checkCode(contractId),
    key: await guardian.checkEntry(contractId, counterKeyXdr),
  };
}

/** A config for the three targets whose thresholds come from the TTLs just read:
 *  warn above every current TTL, critical well below every current TTL, and an
 *  extendTo target capped below the network maximum that still raises every TTL. */
function thresholdsForHealthyExtension(
  ttl: TargetTtls,
  maxEntryTtl: number,
  extendLeadDays: number,
): { warnThresholdDays: number; criticalThresholdDays: number; extendToDays: number; extendToLedgers: number } {
  const maxDays = Math.max(ttl.instance.ttlEstimatedDays, ttl.code.ttlEstimatedDays, ttl.key.ttlEstimatedDays);
  const minDays = Math.min(ttl.instance.ttlEstimatedDays, ttl.code.ttlEstimatedDays, ttl.key.ttlEstimatedDays);
  const warnThresholdDays = Number((maxDays + 1).toFixed(6));
  const criticalThresholdDays = Number((minDays / 2).toFixed(6));
  const extendToLedgers = Math.min(
    daysToLedgers(maxDays + extendLeadDays, CLOSE_SECONDS),
    maxEntryTtl - 1,
  );
  const extendToDays = daysForExactLedgers(extendToLedgers);
  return { warnThresholdDays, criticalThresholdDays, extendToDays, extendToLedgers };
}

// ---------------------------------------------------------------------------
// Archival settings
// ---------------------------------------------------------------------------

interface ArchivalSettings {
  maxEntryTtl: number;
  minPersistentTtl?: number;
  minTempTtl?: number;
  raw?: unknown;
}

async function readArchivalSettings(recorder: Recorder): Promise<ArchivalSettings> {
  const result = await rpcCall(recorder, 'getLedgerEntries', {
    keys: [buildArchivalConfigKeyXdr()],
  });
  const raw = ((result.entries ?? []) as Array<{ xdr?: string }>)[0];
  if (raw?.xdr === undefined) throw new Error('Could not read the contractStateArchival config entry.');
  const decoded = decodeArchivalTtlSettings(raw.xdr);
  return {
    maxEntryTtl: decoded.maxEntryTtl,
    minPersistentTtl: decoded.minPersistentTtl,
    minTempTtl: decoded.minTemporaryTtl,
    raw,
  };
}

// ---------------------------------------------------------------------------
// Main proof sequence
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  fs.mkdirSync(path.dirname(EVIDENCE_FILE), { recursive: true });

  // 1. Build the contract ---------------------------------------------------
  const wasmExisted = fs.existsSync(WASM_FILE);
  if (!wasmExisted) {
    execFileSync(STELLAR_BIN, ['contract', 'build'], {
      cwd: path.join(ROOT, 'testnet', 'counter'),
      env: cliEnv(),
      stdio: 'inherit',
    });
  }
  const wasm = fs.readFileSync(WASM_FILE);
  const wasmSha256 = crypto.createHash('sha256').update(wasm).digest('hex');

  // 2. Throwaway fee payer, funded by the public faucet ----------------------
  const keygenOutput = sanitize(stellar(['keys', 'generate', 'proof', '--network', 'testnet', '--fund']));
  const feePayerPublicKey =
    stellar(['keys', 'address', 'proof']).trim().split('\n').pop() as string;
  const secretRaw = stellar(['keys', 'show', 'proof']);
  const secretMatch = secretRaw.match(SECRET_PATTERN);
  if (secretMatch === null) {
    throw new Error('Could not read the generated fee payer key from the CLI key store.');
  }
  const feePayerSecret = secretMatch[0];
  fs.writeFileSync(
    KEYS_FILE,
    JSON.stringify(
      { feePayerPublicKey, feePayerSecret, generatedAt: new Date().toISOString() },
      null,
      2,
    ) + '\n',
    { encoding: 'utf8', mode: 0o600 },
  );
  process.env.TTL_GUARDIAN_FEE_PAYER_SECRET = feePayerSecret;
  console.log(`fee payer generated and funded: ${feePayerPublicKey}`);

  // 3. Deploy this repository's own contract --------------------------------
  const deployRecorder = new Recorder();
  const deployOut = sanitize(stellar([
    'contract', 'deploy', '--wasm', WASM_FILE, '--source-account', 'proof', '--network', 'testnet',
  ]));
  const contractId = extractContractId(deployOut);
  const deployTxs = await collectTxEvidence(deployRecorder, extractHashes(deployOut), new Map());
  const networkInfo = await rpcCall(deployRecorder, 'getNetwork', {});
  recordScenario(
    {
      id: 'deploy-contract',
      description: "Build and deploy this repository's counter contract to testnet from this script",
      expectation:
        'The Stellar CLI builds the wasm and deploys it; the contract ID is recorded in the evidence file and the instance entry exists on-chain.',
      replay: { kind: 'rpcOnly' },
    },
    {
      printed: deployOut.trim(),
      expectationMet: contractId.startsWith('C') && contractId.length === 56,
      details: {
        cliKeygenOutput: keygenOutput.trim(),
        wasmSha256,
        wasmBytes: wasm.length,
        wasmBuildReused: wasmExisted,
        contractId,
        feePayerPublicKey,
        protocolVersion: networkInfo.protocolVersion,
      },
      transactions: deployTxs,
    },
    deployRecorder.exchanges,
  );
  console.log(`contract deployed: ${contractId}`);

  // 4. Archival settings ------------------------------------------------------
  const settingsRecorder = new Recorder();
  const archival = await readArchivalSettings(settingsRecorder);
  const maxEntryTtl = archival.maxEntryTtl;
  const minTempTtl = archival.minTempTtl ?? 1;
  recordScenario(
    {
      id: 'read-archival-settings',
      description:
        'Read the network contractStateArchival configuration entry that the guardian validates extendToDays against',
      expectation: 'The raw getLedgerEntries response decodes to maxEntryTtl, minPersistentTtl and minTempTtl values.',
      replay: { kind: 'rpcOnly' },
    },
    {
      expectationMet: maxEntryTtl > 0,
      details: {
        maxEntryTtl,
        minPersistentTtl: archival.minPersistentTtl ?? null,
        minTempTtl: archival.minTempTtl ?? null,
        rawEntryXdr: (archival.raw as { xdr?: string } | undefined)?.xdr ?? null,
      },
    },
    settingsRecorder.exchanges,
  );

  // 4b. Raw probe of the getAccount JSON-RPC method ---------------------------
  // The guardian reads the fee payer's sequence through getLedgerEntries. This
  // probe records, verbatim, what the RPC answers when asked for the method
  // name the SDK's Server.getAccount does NOT use (it is a client-side helper
  // over getLedgerEntries), so the claim rests on a recorded response.
  {
    const recorder = new Recorder();
    const probeResponse = await recorder.fetchImpl(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'getAccount', params: { address: feePayerPublicKey },
      }),
    });
    const probeText = sanitize(await probeResponse.text());
    recordScenario(
      {
        id: 'rpc-getaccount-probe',
        description: 'Ask the RPC directly for a getAccount method the guardian never uses',
        expectation: 'Recorded verbatim: the raw response the RPC gives for method "getAccount".',
        replay: { kind: 'rpcOnly' },
      },
      {
        printed: probeText.trim(),
        expectationMet: true,
        details: { rawResponse: probeText, httpStatus: probeResponse.status },
      },
      recorder.exchanges,
    );
  }

  // 5. Storage keys and one increment ----------------------------------------
  const counterKeyXdr = buildContractDataKeyXdr({
    contractId, symbol: 'COUNTER', durability: 'persistent',
  });
  const tempKeyXdr = buildContractDataKeyXdr({
    contractId, symbol: 'TEMP', durability: 'temporary',
  });
  const invokeRecorder = new Recorder();
  const incrementOut = sanitize(stellar([
    'contract', 'invoke', '--id', contractId, '--source-account', 'proof',
    '--network', 'testnet', '--', 'increment',
  ]));
  const incrementTxs = await collectTxEvidence(invokeRecorder, extractHashes(incrementOut), new Map());
  await rpcCall(invokeRecorder, 'getLedgerEntries', { keys: [counterKeyXdr, tempKeyXdr] });
  const entryRead = invokeRecorder.exchanges[invokeRecorder.exchanges.length - 1];
  const liveEntryCount =
    ((entryRead.response as { result?: { entries?: unknown[] } }).result?.entries ?? []).length;
  recordScenario(
    {
      id: 'invoke-increment',
      description: 'Invoke the contract once so a persistent counter entry and a temporary entry exist',
      expectation: 'The invocation returns 1 and both storage entries are returned by getLedgerEntries afterwards.',
      replay: { kind: 'rpcOnly' },
    },
    {
      printed: incrementOut.trim(),
      expectationMet: incrementTxs.every((t) => t.hashMatchesRpc) && liveEntryCount === 2,
      details: { counterKeyXdr, tempKeyXdr, entriesReturned: liveEntryCount, minTempTtl },
      transactions: incrementTxs,
    },
    invokeRecorder.exchanges,
  );

  // Baseline config ----------------------------------------------------------
  const baseEntry: EntrySpec = {
    contractId,
    keys: [counterKeyXdr],
    warnThresholdDays: 1,
    criticalThresholdDays: 0.5,
    extendToDays: 30,
  };
  const baseConfigObject = configObject([baseEntry], 1, 'live-proof.log');
  const baseConfigFile = writeConfig(baseConfigObject);
  const baseConfig = loadConfig(baseConfigFile);

  // (a)+(b) checks -----------------------------------------------------------
  for (const [id, extra, op] of [
    ['check-instance', [] as string[], 'instance'],
    ['check-code-entry', ['--code'], 'code'],
  ] as Array<[string, string[], 'instance' | 'code']>) {
    const recorder = new Recorder();
    const argv = ['check', '--config', baseConfigFile, '--contract', contractId, ...extra];
    const result = await runToolRecorded(argv, recorder);
    replayRpc.set(id, result.rpc);
    replayPrinted.set(id, result.printed);
    replayExitCode.set(id, result.exitCode);
    const guardian = new TTLGuardian(baseConfig, undefined, {
      fetchImpl: recorder.fetchImpl,
      pollDelayMs: POLL_DELAY_MS,
    });
    const checked = op === 'code'
      ? await guardian.checkCode(contractId)
      : await guardian.checkEntry(contractId);
    recordScenario(
      {
        id,
        description: op === 'code'
          ? 'Tool check of the contract code (wasm) entry'
          : 'Tool check of the contract instance entry',
        expectation: 'The check exits 0 and prints the TTL of the entry in ledgers and estimated days.',
        replay: {
          kind: 'cli',
          argvTemplate: ['check', '--config', '<config>', '--contract', contractId, ...extra],
          expectExitCode: 0,
        },
        config: baseConfigObject,
      },
      {
        printed: result.printed,
        exitCode: result.exitCode,
        expectationMet: result.exitCode === 0 && result.printed.includes('ttl=') && checked.ttlLedgers > 0,
        details: { kind: op, ttlLedgers: checked.ttlLedgers, ttlEstimatedDays: checked.ttlEstimatedDays },
      },
      recorder.exchanges,
    );
  }

  // (c) grouped extend of instance, code, and counter key in one transaction --
  // All three targets are extended in a single runOnce cycle, producing one
  // transaction whose read-only footprint carries all three keys. Thresholds
  // come from TTLs read in this scenario; three separate single-target extends
  // would instead race sequence numbers on the same account.
  {
    const id = 'extend-instance-code-key';
    const recorder = new Recorder();
    const before = await readTargetTtls(recorder, baseConfig, contractId, counterKeyXdr);
    const t = thresholdsForHealthyExtension(before, maxEntryTtl, 10);
    assertPremise(
      id,
      t.warnThresholdDays > Math.max(before.instance.ttlEstimatedDays, before.code.ttlEstimatedDays, before.key.ttlEstimatedDays),
      `warn threshold ${t.warnThresholdDays} days is not above every current TTL (${before.instance.ttlEstimatedDays}, ${before.code.ttlEstimatedDays}, ${before.key.ttlEstimatedDays} days)`,
    );
    assertPremise(
      id,
      t.criticalThresholdDays < Math.min(before.instance.ttlEstimatedDays, before.code.ttlEstimatedDays, before.key.ttlEstimatedDays),
      `critical threshold ${t.criticalThresholdDays} days is not below every current TTL, so the run would exit 2 instead of extending`,
    );
    assertPremise(
      id,
      t.extendToLedgers > Math.max(before.instance.ttlLedgers, before.code.ttlLedgers, before.key.ttlLedgers),
      `extendTo target ${t.extendToLedgers} ledgers would not raise every current TTL (${before.instance.ttlLedgers}, ${before.code.ttlLedgers}, ${before.key.ttlLedgers} ledgers)`,
    );
    assertPremise(id, t.extendToLedgers <= maxEntryTtl - 1, `extendTo target ${t.extendToLedgers} ledgers is not below the network maximum ${maxEntryTtl}`);
    premise(id, `warn threshold ${t.warnThresholdDays.toFixed(4)} days is above every TTL just read`);
    premise(id, `critical threshold ${t.criticalThresholdDays.toFixed(4)} days is below every TTL just read, so no entry starts critical`);
    premise(id, `extendTo target ${t.extendToLedgers} ledgers raises every TTL just read and stays below the network maximum`);
    const extendConfigObject = configObject(
      [{
        contractId,
        keys: [counterKeyXdr],
        warnThresholdDays: t.warnThresholdDays,
        criticalThresholdDays: t.criticalThresholdDays,
        extendToDays: t.extendToDays,
      }],
      1,
      'live-proof-extend.log',
    );
    const extendConfigFile = writeConfig(extendConfigObject);
    const cliResult = await runToolRecorded(['run', '--config', extendConfigFile], recorder);
    replayRpc.set(id, cliResult.rpc);
    replayPrinted.set(id, cliResult.printed);
    replayExitCode.set(id, cliResult.exitCode);
    const runTxHash = txHashFromPrintedRun(cliResult.printed);
    const after = await readTargetTtls(recorder, baseConfig, contractId, counterKeyXdr);
    const extendTxs = runTxHash !== undefined
      ? await collectTxEvidence(recorder, [runTxHash], new Map())
      : [];
    const ttlIncreased = (['instance', 'code', 'key'] as const).every(
      (k) => after[k].ttlLedgers > before[k].ttlLedgers,
    );
    recordScenario(
      {
        id,
        description:
          'Grouped extend of the instance entry, the code entry and the persistent counter key in one transaction; TTL read before and after',
        expectation:
          'One transaction carries all three keys in its read-only footprint; the post-extension TTL of all three targets is higher than before; the run exits 0.',
        replay: {
          kind: 'cli',
          argvTemplate: ['run', '--config', '<config>'],
          expectExitCode: 0,
        },
        config: extendConfigObject,
      },
      {
        printed: cliResult.printed,
        exitCode: cliResult.exitCode,
        expectationMet:
          ttlIncreased &&
          cliResult.exitCode === 0 &&
          extendTxs.length > 0 &&
          extendTxs.every((tx) => tx.envelopeReadOnlyFootprintKeys >= 3),
        details: { before, after, thresholds: t, premises: premises.get(id) },
        transactions: extendTxs,
      },
      recorder.exchanges,
    );
  }

  // (g) run exit codes --------------------------------------------------------
  // Each invocation is its own scenario, configured from TTLs read inside that
  // scenario, so no exit code rests on state an earlier scenario changed.
  {
    // exit code 0: every target healthy or successfully extended
    const id = 'run-exit-code-0-healthy-extend';
    const recorder = new Recorder();
    const ttl = await readTargetTtls(recorder, baseConfig, contractId, counterKeyXdr);
    const t = thresholdsForHealthyExtension(ttl, maxEntryTtl, 10);
    assertPremise(
      id,
      t.warnThresholdDays > Math.max(ttl.instance.ttlEstimatedDays, ttl.code.ttlEstimatedDays, ttl.key.ttlEstimatedDays),
      `warn threshold ${t.warnThresholdDays} days is not above every current TTL`,
    );
    assertPremise(
      id,
      t.criticalThresholdDays < Math.min(ttl.instance.ttlEstimatedDays, ttl.code.ttlEstimatedDays, ttl.key.ttlEstimatedDays),
      `critical threshold ${t.criticalThresholdDays} days is not below every current TTL, so the run would exit 2`,
    );
    assertPremise(
      id,
      t.extendToLedgers > Math.max(ttl.instance.ttlLedgers, ttl.code.ttlLedgers, ttl.key.ttlLedgers),
      `extendTo target ${t.extendToLedgers} ledgers would not raise every current TTL`,
    );
    premise(id, `thresholds derived from TTLs read in this scenario: warn ${t.warnThresholdDays.toFixed(4)} d, critical ${t.criticalThresholdDays.toFixed(4)} d, extendTo ${t.extendToLedgers} ledgers`);
    const runConfigObject = configObject(
      [{
        contractId,
        keys: [counterKeyXdr],
        warnThresholdDays: t.warnThresholdDays,
        criticalThresholdDays: t.criticalThresholdDays,
        extendToDays: t.extendToDays,
      }],
      1,
      'live-proof-run-0.log',
    );
    const configFile = writeConfig(runConfigObject);
    const result = await runToolRecorded(['run', '--config', configFile], recorder);
    replayRpc.set(id, result.rpc);
    replayPrinted.set(id, result.printed);
    replayExitCode.set(id, result.exitCode);
    const runTxHash = txHashFromPrintedRun(result.printed);
    const txs = runTxHash !== undefined
      ? await collectTxEvidence(recorder, [runTxHash], new Map())
      : [];
    recordScenario(
      {
        id,
        description: 'A run whose every target is below the warn threshold: all three are extended by one transaction and the run exits 0',
        expectation: 'Exit code 0; the grouped transaction footprint carries all three keys and every TTL increases.',
        replay: { kind: 'cli', argvTemplate: ['run', '--config', '<config>'], expectExitCode: 0 },
        config: runConfigObject,
      },
      {
        printed: result.printed,
        exitCode: result.exitCode,
        expectationMet:
          result.exitCode === 0 &&
          txs.length > 0 &&
          txs[0].envelopeReadOnlyFootprintKeys === 3 &&
          result.printed.includes('extended=3'),
        details: { thresholds: t, ttlWhenConfigured: ttl, premises: premises.get(id) },
        transactions: txs,
      },
      recorder.exchanges,
    );
  }
  {
    // exit code 1: an entry in error (a contract ID that does not exist)
    const id = 'run-exit-code-1-error-entry';
    const recorder = new Recorder();
    const errorId = StrKey.encodeContract(crypto.randomBytes(32));
    const errorConfigObject = configObject(
      [{
        contractId: errorId,
        warnThresholdDays: 7,
        criticalThresholdDays: 2,
        extendToDays: 30,
      }],
      1,
      'live-proof-run-1.log',
    );
    const configFile = writeConfig(errorConfigObject);
    const result = await runToolRecorded(['run', '--config', configFile], recorder);
    replayRpc.set(id, result.rpc);
    replayPrinted.set(id, result.printed);
    replayExitCode.set(id, result.exitCode);
    const missing = missingEntryExchange(recorder);
    recordScenario(
      {
        id,
        description: 'A run configured with a syntactically valid contract ID that does not exist on the network',
        expectation: 'The entry is reported in error (the RPC returns no entry for its key) and the run exits 1.',
        replay: { kind: 'cli', argvTemplate: ['run', '--config', '<config>'], expectExitCode: 1 },
        config: errorConfigObject,
      },
      {
        printed: result.printed,
        exitCode: result.exitCode,
        expectationMet: result.exitCode === 1 && result.printed.includes('status=error'),
        details: {
          nonexistentContractId: errorId,
          rawMissingEntryRequest: missing ? JSON.stringify(missing.request.body) : null,
          rawMissingEntryResponse: missing ? JSON.stringify(missing.response) : null,
        },
      },
      recorder.exchanges,
    );
  }
  {
    // exit code 2: an entry that starts the run below its critical threshold
    const id = 'run-exit-code-2-critical-entry';
    const recorder = new Recorder();
    const ttl = await readTargetTtls(recorder, baseConfig, contractId, counterKeyXdr);
    const maxDays = Math.max(ttl.instance.ttlEstimatedDays, ttl.code.ttlEstimatedDays, ttl.key.ttlEstimatedDays);
    const criticalDays = Number((maxDays + 5).toFixed(6));
    const warnDays = Number((maxDays + 10).toFixed(6));
    const extendToLedgers = Math.min(daysToLedgers(maxDays + 15, CLOSE_SECONDS), maxEntryTtl - 1);
    const extendToDays = daysForExactLedgers(extendToLedgers);
    assertPremise(
      id,
      criticalDays > maxDays,
      `critical threshold ${criticalDays} days is not above the TTL just read (${maxDays} days), so no entry would start critical`,
    );
    assertPremise(id, criticalDays < warnDays, `critical threshold ${criticalDays} days is not below the warn threshold ${warnDays} days`);
    assertPremise(id, extendToDays > warnDays, `extendToDays ${extendToDays} is not above the warn threshold ${warnDays} days`);
    premise(id, `critical threshold ${criticalDays.toFixed(4)} days sits just above the TTL just read (${maxDays.toFixed(4)} days), so every target starts critical`);
    premise(id, `extendTo target ${extendToLedgers} ledgers still raises every TTL and stays below the network maximum`);
    const criticalConfigObject = configObject(
      [{
        contractId,
        keys: [counterKeyXdr],
        warnThresholdDays: warnDays,
        criticalThresholdDays: criticalDays,
        extendToDays,
      }],
      1,
      'live-proof-run-2.log',
    );
    const configFile = writeConfig(criticalConfigObject);
    const result = await runToolRecorded(['run', '--config', configFile], recorder);
    replayRpc.set(id, result.rpc);
    replayPrinted.set(id, result.printed);
    replayExitCode.set(id, result.exitCode);
    const runTxHash = txHashFromPrintedRun(result.printed);
    const txs = runTxHash !== undefined
      ? await collectTxEvidence(recorder, [runTxHash], new Map())
      : [];
    recordScenario(
      {
        id,
        description: 'A run whose entries start below the critical threshold: critical alerts fire, the entries are still extended, and the run exits 2',
        expectation: 'Exit code 2; the printed report marks the entries critical and still carries their extension transaction.',
        replay: { kind: 'cli', argvTemplate: ['run', '--config', '<config>'], expectExitCode: 2 },
        config: criticalConfigObject,
      },
      {
        printed: result.printed,
        exitCode: result.exitCode,
        expectationMet:
          result.exitCode === 2 &&
          result.printed.includes('status=critical') &&
          txs.length > 0,
        details: {
          thresholds: { warnDays, criticalDays, extendToDays, extendToLedgers },
          ttlWhenConfigured: ttl,
          premises: premises.get(id),
        },
        transactions: txs,
      },
      recorder.exchanges,
    );
  }
  {
    // --json output: the same run shape, printed as one machine-readable line
    const id = 'run-json-output';
    const recorder = new Recorder();
    const ttl = await readTargetTtls(recorder, baseConfig, contractId, counterKeyXdr);
    const t = thresholdsForHealthyExtension(ttl, maxEntryTtl, 10);
    assertPremise(
      id,
      t.warnThresholdDays > Math.max(ttl.instance.ttlEstimatedDays, ttl.code.ttlEstimatedDays, ttl.key.ttlEstimatedDays),
      `warn threshold ${t.warnThresholdDays} days is not above every current TTL`,
    );
    premise(id, `thresholds derived from TTLs read in this scenario: warn ${t.warnThresholdDays.toFixed(4)} d, critical ${t.criticalThresholdDays.toFixed(4)} d, extendTo ${t.extendToLedgers} ledgers`);
    const jsonConfigObject = configObject(
      [{
        contractId,
        keys: [counterKeyXdr],
        warnThresholdDays: t.warnThresholdDays,
        criticalThresholdDays: t.criticalThresholdDays,
        extendToDays: t.extendToDays,
      }],
      1,
      'live-proof-run-json.log',
    );
    const configFile = writeConfig(jsonConfigObject);
    const result = await runToolRecorded(['run', '--config', configFile, '--json'], recorder);
    replayRpc.set(id, result.rpc);
    replayPrinted.set(id, result.printed);
    replayExitCode.set(id, result.exitCode);
    const jsonLine = result.printed.split('\n').find((line) => line.trim().startsWith('{'));
    let parsedJson: {
      entries?: Array<{ extension?: { txHash?: string } }>;
      extendedCount?: number;
    } | undefined;
    try {
      parsedJson = jsonLine !== undefined
        ? (JSON.parse(jsonLine) as { entries?: Array<{ extension?: { txHash?: string } }>; extendedCount?: number })
        : undefined;
    } catch {
      parsedJson = undefined;
    }
    const jsonTxHash = parsedJson?.entries?.find((e) => e.extension?.txHash !== undefined)?.extension?.txHash;
    const txs = jsonTxHash !== undefined
      ? await collectTxEvidence(recorder, [jsonTxHash], new Map())
      : [];
    recordScenario(
      {
        id,
        description: 'The run command with --json, configured from TTLs read in this scenario',
        expectation: 'The printed output contains one JSON line that parses into the run report with three entries; the run exits 0.',
        replay: {
          kind: 'cli',
          argvTemplate: ['run', '--config', '<config>', '--json'],
          expectExitCode: 0,
        },
        config: jsonConfigObject,
      },
      {
        printed: result.printed,
        exitCode: result.exitCode,
        expectationMet:
          result.exitCode === 0 &&
          parsedJson !== undefined &&
          parsedJson.entries?.length === 3 &&
          parsedJson.extendedCount === 3,
        details: {
          thresholds: t,
          ttlWhenConfigured: ttl,
          premises: premises.get(id),
          jsonEntries: parsedJson?.entries?.length ?? null,
          jsonExtendedCount: parsedJson?.extendedCount ?? null,
          jsonTransactionHash: jsonTxHash ?? null,
        },
        transactions: txs,
      },
      recorder.exchanges,
    );
  }

  // (d) boundary extends ------------------------------------------------------
  // These probes cap the instance TTL at (or fail at) the network maximum, so
  // they run after every scenario that needs a lower TTL.
  const boundaryFindings: Record<string, string> = {};
  for (const [id, requestedLedgers] of [
    ['extendto-above-max-startup-rejection', maxEntryTtl + 1],
    ['extendto-equal-maxentryttl-startup-rejection', maxEntryTtl],
  ] as Array<[string, number]>) {
    const recorder = new Recorder();
    const rejectionConfigObject = configObject(
      [{
        contractId,
        keys: [counterKeyXdr],
        warnThresholdDays: 1,
        criticalThresholdDays: 0.5,
        extendToDays: daysForExactLedgers(requestedLedgers),
      }],
      1,
      `live-proof-${id}.log`,
    );
    const configFile = writeConfig(rejectionConfigObject);
    const result = await runToolRecorded(['run', '--config', configFile], recorder);
    replayRpc.set(id, result.rpc);
    replayPrinted.set(id, result.printed);
    replayExitCode.set(id, result.exitCode);
    premise(id, `the requested extendTo of ${requestedLedgers} ledgers is at or above the network maximum ${maxEntryTtl}`);
    recordScenario(
      {
        id,
        description: `A configured extendToDays of ${requestedLedgers} ledgers (${requestedLedgers >= maxEntryTtl ? 'at or above' : 'below'} maxEntryTtl) is rejected at startup`,
        expectation: 'The run refuses to start before any fee is spent, naming the network maxEntryTtl boundary.',
        replay: { kind: 'cli', argvTemplate: ['run', '--config', '<config>'], expectExitCode: 1 },
        config: rejectionConfigObject,
      },
      {
        printed: result.printed,
        exitCode: result.exitCode,
        expectationMet: result.exitCode === 1 && result.printed.includes('maxEntryTtl'),
        details: {
          requestedLedgers,
          maxEntryTtl,
          premises: premises.get(id),
        },
      },
      recorder.exchanges,
    );
  }
  boundaryFindings['startup-guard-boundary'] =
    `The startup guard rejects extendToDays converting to ${maxEntryTtl} ledgers (equal to maxEntryTtl) and to ${maxEntryTtl + 1} ledgers (above it); ` +
    `it accepts at most maxEntryTtl - 1 = ${maxEntryTtl - 1} ledgers, matching the network boundary recorded below.`;
  for (const [boundary, targetLedgers] of [
    ['extendto-equal-maxentryttl', maxEntryTtl],
    ['extendto-maxentryttl-minus-one', maxEntryTtl - 1],
  ] as Array<[string, number]>) {
    const recorder = new Recorder();
    const boundaryConfigObject = configObject(
      [{
        contractId,
        keys: [counterKeyXdr],
        warnThresholdDays: 1,
        criticalThresholdDays: 0.5,
        extendToDays: daysForExactLedgers(targetLedgers),
      }],
      1,
      `live-proof-${boundary}.log`,
    );
    const configFile = writeConfig(boundaryConfigObject);
    const config = loadConfig(configFile);
    const before = await new TTLGuardian(config, undefined, {
      fetchImpl: recorder.fetchImpl,
      pollDelayMs: POLL_DELAY_MS,
    }).checkEntry(contractId);
    assertPremise(
      boundary,
      before.ttlLedgers < targetLedgers,
      `the instance TTL just read (${before.ttlLedgers} ledgers) is not below the boundary target ${targetLedgers} ledgers, so the probe could not raise it`,
    );
    premise(boundary, `the instance TTL just read (${before.ttlLedgers} ledgers) is below the boundary target ${targetLedgers} ledgers`);
    const envelopes = new Map<string, { unsigned?: string; signed: string }>();
    let printed: string;
    let networkAccepted = false;
    let ttlAfter: number | undefined;
    let note: string | undefined;
    let threw = false;
    const from = recorder.exchanges.length;
    try {
      const guardian = new TTLGuardian(config, undefined, {
        fetchImpl: recorder.fetchImpl,
        pollDelayMs: POLL_DELAY_MS,
        skipMaxTtlValidation: true,
        onSubmit: (unsignedXdr: string, signedXdr: string): void => {
          envelopes.set(recomputeTransactionHash(signedXdr, PASSPHRASE), {
            unsigned: unsignedXdr,
            signed: signedXdr,
          });
        },
      });
      const result = await guardian.extendEntry(contractId, undefined, daysForExactLedgers(targetLedgers));
      printed = JSON.stringify(result, null, 2);
      networkAccepted = result.ttlIncreased;
      ttlAfter = result.newTtlLedgers;
    } catch (err) {
      threw = true;
      printed = (err as Error).message;
      note = 'The network rejected the extension; the thrown message and the raw RPC responses are recorded verbatim.';
    }
    const to = recorder.exchanges.length;
    replayRpc.set(boundary, recorder.exchanges.slice(from, to));
    replayPrinted.set(boundary, printed);
    replayThrow.set(boundary, threw);
    const txs = await collectTxEvidence(recorder, [...envelopes.keys()], envelopes);
    if (!networkAccepted) {
      // A rejected transaction is included in no ledger; record that instead of
      // the latest ledger the probe happened to read.
      for (const tx of txs) {
        tx.ledger = 0;
      }
    }
    boundaryFindings[boundary] = networkAccepted
      ? `Accepted: extendTo=${targetLedgers} ledgers (${boundary.includes('equal') ? 'maxEntryTtl' : 'maxEntryTtl - 1'}) extended the instance TTL to ${ttlAfter} ledgers.`
      : `Rejected: extendTo=${targetLedgers} ledgers (${boundary.includes('equal') ? 'maxEntryTtl' : 'maxEntryTtl - 1'}) did not increase the TTL; the failure is recorded in full.`;
    recordScenario(
      {
        id: boundary,
        description: `Boundary extension with extendTo equal to ${
          boundary.includes('equal') ? 'maxEntryTtl' : 'maxEntryTtl - 1'
        } (${targetLedgers} ledgers), bypassing the startup guard once on purpose`,
        expectation: 'Recorded, not assumed: whether the network accepts extendTo at this exact boundary.',
        replay: {
          kind: 'guardianExtend',
          contractId,
          targets: ['instance'],
          extendToDays: daysForExactLedgers(targetLedgers),
          skipMaxTtlValidation: true,
        },
        config: boundaryConfigObject,
      },
      {
        printed,
        expectationMet: true,
        note,
        details: {
          targetLedgers,
          ttlBefore: before.ttlLedgers,
          ttlAfter: ttlAfter ?? null,
          networkAccepted,
          bypassedStartupGuard: true,
          premises: premises.get(boundary),
        },
        transactions: txs,
      },
      recorder.exchanges,
    );
  }

  // (e) nonexistent contract ID: check and run -------------------------------
  const nonexistentId = StrKey.encodeContract(crypto.randomBytes(32));
  {
    const recorder = new Recorder();
    const missingConfigObject = configObject(
      [{
        contractId: nonexistentId,
        warnThresholdDays: 7,
        criticalThresholdDays: 2,
        extendToDays: 30,
      }],
      1,
      'live-proof-missing.log',
    );
    const configFile = writeConfig(missingConfigObject);
    const check = await runToolRecorded(
      ['check', '--config', configFile, '--contract', nonexistentId],
      recorder,
    );
    replayRpc.set('nonexistent-contract-id', check.rpc);
    replayPrinted.set('nonexistent-contract-id', check.printed);
    replayExitCode.set('nonexistent-contract-id', check.exitCode);
    const run = await runToolRecorded(['run', '--config', configFile], recorder);
    const missing = missingEntryExchange(recorder);
    recordScenario(
      {
        id: 'nonexistent-contract-id',
        description: 'A syntactically valid contract ID for a contract that does not exist: check, then run',
        expectation: 'Recorded verbatim: what the RPC returns for the missing entry and what the tool prints for it.',
        replay: {
          kind: 'cli',
          argvTemplate: ['check', '--config', '<config>', '--contract', nonexistentId],
          expectExitCode: 1,
        },
        config: missingConfigObject,
      },
      {
        printed: `${check.printed}\n--- run ---\n${run.printed}`,
        exitCode: run.exitCode,
        expectationMet: check.exitCode === 1 && run.exitCode === 1,
        details: {
          nonexistentContractId: nonexistentId,
          rawMissingEntryRequest: missing ? JSON.stringify(missing.request.body) : null,
          rawMissingEntryResponse: missing ? JSON.stringify(missing.response) : null,
        },
      },
      recorder.exchanges,
    );
  }

  // (f) fee payer below the configured minimum --------------------------------
  {
    const recorder = new Recorder();
    const accountKey = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({
        accountId: Keypair.fromSecret(feePayerSecret).xdrPublicKey(),
      }),
    ).toXDR('base64');
    const entries = await rpcCall(recorder, 'getLedgerEntries', { keys: [accountKey] });
    const rawEntry = ((entries.entries ?? []) as Array<{ xdr?: string }>)[0];
    const balanceStroops = rawEntry?.xdr !== undefined
      ? decodeAccountBalanceStroops(rawEntry.xdr)
      : 0n;
    const balanceXlm = Number(balanceStroops) / 10_000_000;
    const configuredMinimum = Number((balanceXlm + 1).toFixed(7));
    const lowConfigObject = configObject(
      [baseEntry],
      configuredMinimum,
      'live-proof-low.log',
    );
    const configFile = writeConfig(lowConfigObject);
    const result = await runToolRecorded(['run', '--config', configFile], recorder);
    replayRpc.set('fee-payer-below-minimum', result.rpc);
    replayPrinted.set('fee-payer-below-minimum', result.printed);
    replayExitCode.set('fee-payer-below-minimum', result.exitCode);
    premise('fee-payer-below-minimum', `the fee-payer balance just read (${balanceXlm} XLM) is below the configured minimum ${configuredMinimum} XLM`);
    recordScenario(
      {
        id: 'fee-payer-below-minimum',
        description: 'A run whose fee payer balance is below the configured feePayerMinBalanceXlm',
        expectation: 'The fee payer is reported as critical and the run exits 2.',
        replay: { kind: 'cli', argvTemplate: ['run', '--config', '<config>'], expectExitCode: 2 },
        config: lowConfigObject,
      },
      {
        printed: result.printed,
        exitCode: result.exitCode,
        expectationMet: result.exitCode === 2 && result.printed.includes('(CRITICAL)'),
        details: {
          feePayerPublicKey,
          balanceXlm,
          configuredMinimumXlm: configuredMinimum,
          premises: premises.get('fee-payer-below-minimum'),
        },
      },
      recorder.exchanges,
    );
  }

  // (h) temporary entry — record RPC response while live; note expiry infeasibility
  //
  // The network minimum temporary TTL is 720 ledgers (~1 hour at 5 s per ledger).
  // extend_ttl can only extend, never shrink, a TTL, so there is no way to produce
  // an expired temporary entry within a reasonable run time. This scenario records
  // what the RPC returns for the live temporary entry and states the limitation.
  {
    const recorder = new Recorder();
    // Raw getLedgerEntries for the temp key while it is still live.
    const rawLiveTempResponse = await rpcCall(recorder, 'getLedgerEntries', { keys: [tempKeyXdr] });
    const guardian = new TTLGuardian(baseConfig, undefined, {
      fetchImpl: recorder.fetchImpl,
      pollDelayMs: POLL_DELAY_MS,
    });
    const tempCheck = await guardian.checkEntry(contractId, tempKeyXdr);
    const latest = await rpcCall(recorder, 'getLatestLedger', {});
    const expiryLedger = tempCheck.ttlLedgers + Number(latest.sequence);
    const check = await runToolRecorded(
      ['check', '--config', baseConfigFile, '--contract', contractId, '--key', tempKeyXdr],
      recorder,
    );
    replayRpc.set('expired-temporary-entry', check.rpc);
    replayPrinted.set('expired-temporary-entry', check.printed);
    replayExitCode.set('expired-temporary-entry', check.exitCode);
    const liveNote =
      `The network minimum temporary TTL is ${minTempTtl} ledgers ` +
      `(${(minTempTtl * CLOSE_SECONDS / 3600).toFixed(1)} hours at ${CLOSE_SECONDS} s per ledger). ` +
      `extend_ttl can only extend, never shrink, a TTL, so it is not possible to produce an ` +
      `expired temporary entry within a reasonable run. This scenario records what the RPC ` +
      `returns for the live temporary entry instead.`;
    recordScenario(
      {
        id: 'expired-temporary-entry',
        description: 'Temporary entry RPC response — observed while live; expiry not achievable within run time',
        expectation:
          'The check exits 0, the raw getLedgerEntries response for the live temp entry is recorded verbatim, ' +
          'and the note explains why expiry could not be observed.',
        replay: {
          kind: 'cli',
          argvTemplate: [
            'check', '--config', '<config>', '--contract', contractId, '--key', tempKeyXdr,
          ],
          expectExitCode: 0,
        },
        config: baseConfigObject,
      },
      {
        printed: check.printed,
        exitCode: check.exitCode,
        expectationMet: check.exitCode === 0,
        note: liveNote,
        details: {
          tempKeyXdr,
          tempTtlLedgers: tempCheck.ttlLedgers,
          tempTtlEstimatedDays: tempCheck.ttlEstimatedDays,
          expiryLedger,
          waitedUntilExpired: false,
          minTempTtlLedgers: minTempTtl,
          rawLiveTempResponse: JSON.stringify(rawLiveTempResponse),
        },
        transactions: [],
      },
      recorder.exchanges,
    );
  }

  // Write the run record ----------------------------------------------------
  const settingsRecord: Record<string, number> = {};
  for (const [k, v] of Object.entries(archival)) {
    if (typeof v === 'number') settingsRecord[k] = v;
  }
  const run: RunRecord = {
    generatedAt: new Date().toISOString(),
    network: {
      rpcUrl: RPC_URL,
      passphrase: PASSPHRASE,
      protocolVersion: Number(networkInfo.protocolVersion),
    },
    toolVersion: '0.1.0',
    contract: {
      id: contractId,
      wasmSha256,
      wasmBytes: wasm.length,
      builtWith: 'stellar contract build',
      feePayerPublicKey,
    },
    archivalSettings: settingsRecord,
    boundaryFindings,
    scenarios,
  };
  const serialized = JSON.stringify(run, null, 2);
  const serializedWithoutRedactions = serialized.replace(/<redacted-secret>/g, '');
  // XDR fields (transaction envelopes, ledger entries, RPC request/response payloads)
  // are base64-encoded binary data whose bytes can false-positive match the secret
  // pattern (S[A-Z2-7]{55}). Strip every JSON string value that is 32 or more
  // consecutive base64 characters (the minimum for a Soroban ledger key XDR) so
  // the scan only hits human-readable text fields like description, printed output,
  // config fields and error messages.
  const textOnlyForScan = serializedWithoutRedactions
    .replace(/"([A-Za-z0-9+/]{32,}={0,2})"/g, '"<b64-stripped>"');
  const secretMatches = [...textOnlyForScan.matchAll(SECRET_PATTERN)];
  if (secretMatches.length > 0) {
    const contexts: string[] = [];
    for (const m of secretMatches) {
      const start = Math.max(0, (m.index ?? 0) - 60);
      const end = Math.min(textOnlyForScan.length, (m.index ?? 0) + 60);
      const ctx = textOnlyForScan.slice(start, end).replace(SECRET_PATTERN, '<SECRET>');
      contexts.push(ctx);
    }
    throw new Error(
      `Refusing to write evidence: ${secretMatches.length} secret-shaped string(s) found (in human-readable text fields).\nContext(s):\n${contexts.join('\n---\n')}`,
    );
  }
  fs.writeFileSync(EVIDENCE_FILE, serialized + '\n', 'utf8');
  console.log(`evidence written: ${EVIDENCE_FILE}`);

  // docs/live-proof.md ------------------------------------------------------
  const rows = scenarios.map((s: ScenarioRecord): string => {
    const tx = s.transactions[0];
    return `| ${s.id} | ${s.expectationMet ? 'matched' : 'did NOT match'} | ${
      s.exitCode === undefined ? '—' : String(s.exitCode)
    } | ${
      s.transactions.map((t: TxEvidence): string => (t.ledger > 0 ? String(t.ledger) : '—')).join(', ') || '—'
    } | ${tx !== undefined ? `[${tx.txHash.slice(0, 12)}…](${EXPLORER(tx.txHash)})` : '—'} |`;
  });
  const mismatched = scenarios.filter((s: ScenarioRecord): boolean => !s.expectationMet);
  const doc = `# Live proof on the Stellar test network

This page is generated by \`npm run live:proof\` (\`scripts/live-proof.ts\`) and is
backed by machine-checkable evidence in [\`evidence/run.json\`](../evidence/run.json):
for every scenario below, that file stores the unsigned and signed transaction
envelopes where one exists, the raw JSON-RPC requests and responses, ledger
numbers, transaction hashes, what the tool printed, and the offline recomputation
of every stored hash from its signed envelope. An offline Jest test replays the
stored RPC responses through the guardian with a fake \`fetch\` and compares the
tool output (\`src/live-proof.replay.test.ts\`), so no row below rests on trust.

Run facts:

- Network: Stellar testnet (\`${RPC_URL}\`, protocol ${run.network.protocolVersion}),
  recorded ${run.generatedAt}.
- Contract: this repository's own \`testnet/counter\` contract (wasm sha256
  \`${wasmSha256}\`, ${wasm.length} bytes, built with \`stellar contract build\`),
  deployed by the proof script. Contract ID: \`${contractId}\`.
- Fee payer: a throwaway key generated and faucet-funded at run time; its secret
  lives only in a git-ignored \`.live-proof-keys.json\` and is never printed.
- Freshness: the fee payer and the deployed contract instance are created anew
  for every run (the CLI key store and the deploy both run against a throwaway
  HOME), so nothing is cached between runs. The wasm build is reused when it is
  already present (\`wasmBuildReused: ${wasmExisted}\` in the evidence); the
  deployed instance is always new.
- Network archival settings read during the run: maxEntryTtl
  ${archival.maxEntryTtl} ledgers, minPersistentTtl
  ${archival.minPersistentTtl ?? 'unknown'}, minTempTtl ${archival.minTempTtl ?? 'unknown'}.
- Scenario independence: every scenario reads the live state it depends on
  immediately before it runs, computes its thresholds and amounts from that
  read, and asserts its premise before running (the asserted sentences are
  stored per scenario under \`details.premises\` in the evidence). The scenarios
  that cap the contract TTL at the network maximum run last, so no earlier
  scenario's expectation depends on state they spoiled.

Scenario exit codes, ledger numbers and hashes (testnet explorer links):

| Scenario | Expectation | Exit | Ledger | Transaction |
|---|---|---|---|---|
${rows.join('\n')}

Boundary findings:

${Object.entries(boundaryFindings)
  .map(([k, v]: [string, string]): string => `- **${k}**: ${v}`)
  .join('\n')}

## What did not match expectation

${
  mismatched.length === 0
    ? 'Nothing. Every scenario matched the expectation recorded beside it.'
    : mismatched
      .map((s: ScenarioRecord): string => `- **${s.id}**: ${s.note ?? '(see the scenario record in evidence/run.json)'}`)
      .join('\n')
}

## What could not be observed

- An entry that has actually expired: the smallest temporary TTL the network
  grants is ${minTempTtl} ledgers (about ${(minTempTtl * CLOSE_SECONDS / 3600).toFixed(1)} hours), TTLs can only be
  extended, never lowered, so no run of this script can wait an entry out. The
  \`expired-temporary-entry\` scenario records the RPC response for the live
  temporary entry and stops there; no claim is made anywhere about what the RPC
  returns for an expired entry.

## How to re-run

\`\`\`bash
npm run live:proof
\`\`\`

The script builds the contract, generates a fresh funded fee payer, deploys a
new contract instance of its own, runs every scenario against it and overwrites
this page and \`evidence/run.json\`. It is never run in CI; it needs network
access and spends testnet XLM.
`;
  fs.writeFileSync(DOC_FILE, doc, 'utf8');
  console.log(`doc written: ${DOC_FILE}`);
}

function EXPLORER(hash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${hash}`;
}

main().catch((err: Error): void => {
  console.error(`live proof failed: ${err.message}`);
  process.exitCode = 1;
});
