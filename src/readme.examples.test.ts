/**
 * README example tests (project hygiene group).
 *
 * The README ships two examples users are expected to copy verbatim:
 *
 *   - the JSON config example, which must pass config validation once a
 *     fee-payer secret is supplied (the README tells users to put their own
 *     key there);
 *   - the TypeScript notifier example, whose imports must stay inside the
 *     package's public API surface.
 *
 * Both are checked here from the real README.md content, offline. The same
 * checks also run outside Jest as `npm run check:readme-examples` (which
 * additionally compiles the notifier example with tsc).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Keypair } from '@stellar/stellar-sdk';

import { loadConfig } from './config';
import { GuardianConfigSchema } from './types';

const README = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf-8');

function firstJsonBlockContaining(marker: string): string {
  const blocks = [...README.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
  const block = blocks.find((b) => b.includes(marker));
  if (block === undefined) {
    throw new Error(`README.md has no json code block containing ${marker}`);
  }
  return block;
}

function notifierExampleSource(): string {
  const blocks = [...README.matchAll(/```typescript\n([\s\S]*?)```/g)].map((m) => m[1]);
  const block = blocks.find((b) => b.includes("from 'soroban-ttl-guardian'"));
  if (block === undefined) {
    throw new Error("README.md has no typescript block importing 'soroban-ttl-guardian'");
  }
  return block;
}

/**
 * Names the package's entry point declares as exported — value exports and
 * `export type` re-exports alike, since type exports are erased at runtime and
 * cannot be enumerated by requiring the module.
 */
function declaredExportNames(): Set<string> {
  const source = fs.readFileSync(path.join(__dirname, 'index.ts'), 'utf-8');
  const names = new Set<string>();
  for (const m of source.matchAll(/export\s+(?:type\s+)?(?:const|function|class)\s+(\w+)/g)) {
    names.add(m[1]);
  }
  for (const m of source.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const cleaned = part.replace(/^\s*type\s+/, '').replace(/:.*/, '').trim();
      if (/^\w+$/.test(cleaned)) names.add(cleaned);
    }
  }
  return names;
}

describe('README examples', () => {
  test('the README config example passes schema validation with a secret substituted', () => {
    const raw = JSON.parse(firstJsonBlockContaining('"rpcUrl"'));
    const parsed = GuardianConfigSchema.safeParse({
      ...raw,
      // The README example carries an "S..." placeholder; validation needs a
      // syntactically valid secret, generated fresh here and never committed.
      feePayerSecret: Keypair.random().secret(),
    });
    expect(parsed.success).toBe(true);
  });

  test('the README config example passes loadConfig validation when written to a file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttl-readme-config-'));
    try {
      const file = path.join(dir, 'config.json');
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...JSON.parse(firstJsonBlockContaining('"rpcUrl"')),
          feePayerSecret: Keypair.random().secret(),
        }),
        'utf-8',
      );
      const previous = process.env.TTL_GUARDIAN_FEE_PAYER_SECRET;
      delete process.env.TTL_GUARDIAN_FEE_PAYER_SECRET;
      try {
        const config = loadConfig(file);
        expect(typeof config.feePayerSecret).toBe('string');
        expect(config.entries.length).toBeGreaterThan(0);
      } finally {
        if (previous !== undefined) process.env.TTL_GUARDIAN_FEE_PAYER_SECRET = previous;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('every name the README notifier example imports is exported by the package', () => {
    const source = notifierExampleSource();
    const importNames = new Set<string>();
    for (const m of source.matchAll(/import\s*{([^}]*)}\s*from\s*'soroban-ttl-guardian'/g)) {
      for (const part of m[1].split(',')) {
        const cleaned = part.replace(/^type\s+/, '').trim();
        if (cleaned.length > 0) importNames.add(cleaned);
      }
    }
    expect(importNames.size).toBeGreaterThan(0);
    const exports = declaredExportNames();
    const missing = [...importNames].filter((name) => !exports.has(name));
    expect(missing).toEqual([]);
  });

  test('no secret-shaped string is committed anywhere under src or scripts', () => {
    const pattern = /S[A-Z2-7]{55}/;
    const roots = [path.join(__dirname), path.join(__dirname, '..', 'scripts')];
    for (const root of roots) {
      for (const file of fs.readdirSync(root)) {
        if (!file.endsWith('.ts')) continue;
        const content = fs.readFileSync(path.join(root, file), 'utf-8');
        expect({ file, matches: pattern.test(content) }).toEqual({ file, matches: false });
      }
    }
  });
});
