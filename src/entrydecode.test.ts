/**
 * Tests for the protocol-aware raw ledger-entry decoder. Fixtures are built
 * offline with the SDK's struct encoders and wrapped in the wire layout the
 * RPC returns (arm discriminator + payload + extension point); a captured
 * network entry shape is asserted structurally, not by literal bytes, so the
 * test stays meaningful when unrelated settings change.
 *
 * SDK v12 declares Int64 / SequenceNumber fields as opaque class types in
 * TypeScript but requires bigint at runtime. All bigint literals are cast
 * via `as unknown as T` to satisfy the TypeScript type checker.
 */

import { xdr } from '@stellar/stellar-sdk';

import {
  decodeAccountBalanceStroops,
  decodeAccountSequence,
  decodeArchivalTtlSettings,
  decodeContractDataPayload,
  encodeRawLedgerEntry,
  splitLedgerEntry,
} from './entrydecode';

// SDK v12 TypeScript types declare Int64/SequenceNumber/Uint32 as class types;
// at runtime they accept bigint / number. This helper avoids per-call casts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function asXdrInt<T>(n: bigint | number): T { return n as unknown as T; }

/** ExtensionPoint and AccountEntryExt are typed as zero-arg constructors but
 *  require 0 at runtime in SDK v12. */
function voidExt<T>(Ctor: unknown): T {
  return new (Ctor as new (arm: number) => T)(0);
}

const CONTRACT_ID_BYTES = Buffer.alloc(32, 7);

function contractAddress(): xdr.ScAddress {
  return xdr.ScAddress.scAddressTypeContract(xdr.Hash.fromXDR(CONTRACT_ID_BYTES));
}

function instanceVal(wasmHash: Buffer): xdr.ScVal {
  return xdr.ScVal.scvContractInstance(
    new xdr.ScContractInstance({
      executable: xdr.ContractExecutable.contractExecutableWasm(xdr.Hash.fromXDR(wasmHash)),
      storage: null,
    }),
  );
}

describe('splitLedgerEntry', () => {
  test('splits a raw entry into arm discriminator and payload', () => {
    const payload = new xdr.AccountEntry({
      accountId: xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 3)),
      balance: asXdrInt(12345n),
      seqNum: asXdrInt(1n),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: '',
      thresholds: Buffer.alloc(4),
      signers: [],
      ext: voidExt<xdr.AccountEntryExt>(xdr.AccountEntryExt),
    });
    const raw = encodeRawLedgerEntry('account', payload);
    const split = splitLedgerEntry(raw);
    expect(split.armName).toBe('account');
    expect(split.armValue).toBe(0);
    // 4-byte arm discriminator + struct bytes (no trailing extension)
    expect(split.payload.length).toBe(Buffer.from(raw, 'base64').length - 4);
  });

  test('an unknown arm discriminator is reported rather than guessed', () => {
    const buf = Buffer.alloc(16);
    buf.writeUInt32BE(9999, 0);
    const split = splitLedgerEntry(buf.toString('base64'));
    expect(split.armName).toBeNull();
  });
});

describe('decodeContractDataPayload', () => {
  test('extracts the wasm hash of a wasm-backed instance entry', () => {
    const wasmHash = Buffer.alloc(32, 9);
    const payload = new xdr.ContractDataEntry({
      ext: voidExt<xdr.ExtensionPoint>(xdr.ExtensionPoint),
      contract: contractAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: instanceVal(wasmHash),
    });
    const decoded = decodeContractDataPayload(encodeRawLedgerEntry('contractData', payload));
    expect(decoded.isContractInstance).toBe(true);
    expect(Buffer.from(decoded.wasmHash ?? Buffer.alloc(0)).equals(wasmHash)).toBe(true);
    expect(decoded.durability).toBe('persistent');
  });

  test('a contract-data entry that is not an instance reports no wasm hash', () => {
    const payload = new xdr.ContractDataEntry({
      ext: voidExt<xdr.ExtensionPoint>(xdr.ExtensionPoint),
      contract: contractAddress(),
      key: xdr.ScVal.scvSymbol('COUNTER'),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvSymbol('x'),
    });
    const decoded = decodeContractDataPayload(encodeRawLedgerEntry('contractData', payload));
    expect(decoded.isContractInstance).toBe(false);
    expect(decoded.wasmHash).toBeNull();
  });
});

describe('decodeAccountBalanceStroops', () => {
  test('returns the account balance as a bigint', () => {
    const payload = new xdr.AccountEntry({
      accountId: xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 3)),
      balance: asXdrInt(10_500_000_000n),
      seqNum: asXdrInt(1n),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: '',
      thresholds: Buffer.alloc(4),
      signers: [],
      ext: voidExt<xdr.AccountEntryExt>(xdr.AccountEntryExt),
    });
    expect(decodeAccountBalanceStroops(encodeRawLedgerEntry('account', payload))).toBe(10_500_000_000n);
  });
});

describe('decodeAccountSequence', () => {
  test('returns the account sequence number as a decimal string', () => {
    const payload = new xdr.AccountEntry({
      accountId: xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 3)),
      balance: asXdrInt(100n),
      seqNum: asXdrInt(27338776804065282n),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: '',
      thresholds: Buffer.alloc(4),
      signers: [],
      ext: voidExt<xdr.AccountEntryExt>(xdr.AccountEntryExt),
    });
    const result = decodeAccountSequence(encodeRawLedgerEntry('account', payload));
    expect(result).toBe('27338776804065282');
  });

  test('throws when the entry is not an account entry', () => {
    const payload = new xdr.ContractDataEntry({
      ext: voidExt<xdr.ExtensionPoint>(xdr.ExtensionPoint),
      contract: contractAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvSymbol('x'),
    });
    expect(() => decodeAccountSequence(encodeRawLedgerEntry('contractData', payload))).toThrow(
      "Expected an account ledger entry, got arm 'contractData'",
    );
  });
});

describe('decodeArchivalTtlSettings', () => {
  test('extracts the three TTL limits from a state-archival config entry', () => {
    // StateArchivalSettings Int64 fields require bigint at runtime in SDK v12.
    const settings = new xdr.StateArchivalSettings({
      maxEntryTtl: 3_113_984,
      minTemporaryTtl: 720,
      minPersistentTtl: 1_932_800,
      persistentRentRateDenominator: asXdrInt(1215n),
      tempRentRateDenominator: asXdrInt(2430n),
      maxEntriesToArchive: 1000,
      bucketListSizeWindowSampleSize: 30,
      bucketListWindowSamplePeriod: 64,
      evictionScanSize: 500000,
      startingEvictionScanLevel: 7,
    });
    const rawUnionDisc = Buffer.alloc(4);
    rawUnionDisc.writeUInt32BE(
      (xdr.ConfigSettingId.configSettingStateArchival() as unknown as { value: number }).value,
      0,
    );
    // toXDR() without args returns a Buffer in SDK v12.
    const settingsBytes = settings.toXDR() as unknown as Buffer;
    const entryBuf = Buffer.concat([
      Buffer.from(encodeRawLedgerEntry('configSetting', {
        toXDR: (): string => {
          // The config-setting arm payload is itself a union: discriminator + struct.
          return Buffer.concat([rawUnionDisc, settingsBytes]).toString('base64');
        },
      }), 'base64'),
    ]);
    const decoded = decodeArchivalTtlSettings(entryBuf.toString('base64'));
    expect(decoded).toEqual({ maxEntryTtl: 3_113_984, minTemporaryTtl: 720, minPersistentTtl: 1_932_800 });
  });
});
