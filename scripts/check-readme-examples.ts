#!/usr/bin/env ts-node
/**
 * Extracts and validates the examples embedded in README.md:
 *
 *  1. The TypeScript notifier example (the ```typescript block that imports
 *     from 'soroban-ttl-guardian') is written to a temp file and compiled with
 *     the repository's own TypeScript compiler (--noEmit). The package import
 *     is rewritten to the local src/index module so the check runs offline,
 *     against the source tree, without the package being published or linked.
 *
 *  2. The JSON config example (the first ```json block containing "rpcUrl") is
 *     parsed with GuardianConfigSchema so schema drift is caught immediately.
 *     The feePayerSecret placeholder is substituted with a valid throwaway key
 *     generated at run time; no secret-shaped string is committed here.
 *
 * Run with:  npm run check:readme-examples
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Keypair } from '@stellar/stellar-sdk';

import { GuardianConfigSchema } from '../src/types';

const ROOT = path.join(__dirname, '..');
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf-8');

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 1. TypeScript notifier example
// ---------------------------------------------------------------------------

const tsBlocks = [...README.matchAll(/```typescript\n([\s\S]*?)```/g)];
const notifierBlock = tsBlocks.find((m) => m[1].includes("from 'soroban-ttl-guardian'"));
if (!notifierBlock) {
  fail('ERROR: Could not find the TypeScript notifier example in README.md');
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-readme-'));
try {
  // The relative import path must be computed from the directory the example
  // file actually lives in (tmpDir, which is one level below os.tmpdir()).
  const relativeImport = path.relative(tmpDir, path.join(ROOT, 'src', 'index'));

  const exampleSrc = notifierBlock![1].replace(
    /from 'soroban-ttl-guardian'/g,
    `from '${relativeImport}'`,
  );
  const exampleFile = path.join(tmpDir, 'notifier-example.ts');
  fs.writeFileSync(exampleFile, exampleSrc, 'utf-8');

  const tsconfig = {
    compilerOptions: {
      target: 'ES2020',
      module: 'commonjs',
      moduleResolution: 'node',
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      noEmit: true,
    },
    include: [exampleFile],
  };
  const tsconfigFile = path.join(tmpDir, 'tsconfig.json');
  fs.writeFileSync(tsconfigFile, JSON.stringify(tsconfig), 'utf-8');

  // The repository's own compiler, invoked offline: no npx (which may reach the
  // network) and no global tsc.
  const tscBin = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  try {
    execFileSync(process.execPath, [tscBin, '--project', tsconfigFile], {
      stdio: 'pipe',
      cwd: ROOT,
    });
    console.log('OK  TypeScript notifier example compiles cleanly');
  } catch (err) {
    const e = err as { stdout?: Buffer; stderr?: Buffer; message?: string };
    console.error('FAIL  TypeScript notifier example failed to compile:');
    console.error((e.stdout ?? '').toString());
    console.error((e.stderr ?? '').toString());
    console.error(e.message ?? '');
    process.exit(1);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 2. JSON config example
// ---------------------------------------------------------------------------

const jsonBlocks = [...README.matchAll(/```json\n([\s\S]*?)```/g)];
const configBlock = jsonBlocks.find((m) => m[1].includes('"rpcUrl"'));
if (!configBlock) {
  fail('ERROR: Could not find the JSON config example in README.md');
}

let configJson: unknown;
try {
  configJson = JSON.parse(configBlock![1]);
} catch (parseErr) {
  fail(`ERROR: JSON config example in README.md is not valid JSON: ${String(parseErr)}`);
}

// Substitute the placeholder secret with a freshly generated throwaway key.
const fakeSecret = Keypair.random().secret();
const configWithSecret = { ...(configJson as Record<string, unknown>), feePayerSecret: fakeSecret };

const result = GuardianConfigSchema.safeParse(configWithSecret);
if (!result.success) {
  console.error('FAIL  JSON config example in README.md fails schema validation:');
  for (const issue of result.error.issues) {
    console.error(`   ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}
console.log('OK  JSON config example passes GuardianConfigSchema validation');
