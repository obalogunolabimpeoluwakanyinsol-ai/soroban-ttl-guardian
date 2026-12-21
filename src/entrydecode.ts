import { xdr } from '@stellar/stellar-sdk';

/**
 * Protocol-aware decoding of raw ledger entries.
 *
 * The RPC's getLedgerEntries returns each entry as base64 XDR whose wire
 * layout changed on today's networks: the bytes begin with the LedgerEntryData
 * union discriminator followed by that arm's payload struct, and end with the
 * LedgerEntry extension point. The SDK's whole-LedgerEntry decoder assumes an
 * older layout and throws on these bytes, so this module decodes exactly the
 * arm payloads the guardian needs — the contract-data arm (for the wasm hash of
 * a contract instance), the account arm (for the fee payer's balance) and the
 * config-setting arm (for the network's state-archival TTL limits) — straight
 * from the raw bytes with the SDK's own struct decoders.
 */

// In SDK v12, LedgerEntryType members are factory functions that return
// objects with a numeric .value property and a string .name property.
const LEDGER_ENTRY_TYPE_BY_VALUE = new Map<number, string>(
  (Object.entries(xdr.LedgerEntryType) as Array<[string, unknown]>)
    .filter(([k, v]) => typeof v === 'function' && !k.startsWith('_') && k !== 'enumName')
    .map(([, v]) => {
      const result = (v as () => { value: number; name: string })();
      return [result.value, result.name] as [number, string];
    }),
);

export interface SplitLedgerEntry {
  armName: string | null;
  armValue: number;
  payload: Buffer;
}

/** Splits a raw ledger entry into its data-arm discriminator and payload bytes. */
export function splitLedgerEntry(entryB64: string): SplitLedgerEntry {
  const buf = Buffer.from(entryB64, 'base64');
  if (buf.length < 5) {
    throw new Error(`Raw ledger entry is too short to contain an arm and payload (${buf.length} bytes).`);
  }
  const armValue = buf.readUInt32BE(0);
  // The RPC returns LedgerEntryData XDR: 4-byte arm discriminator followed
  // directly by the arm's struct bytes. There is no trailing extension point.
  const payload = buf.subarray(4);
  return {
    armName: LEDGER_ENTRY_TYPE_BY_VALUE.get(armValue) ?? null,
    armValue,
    payload,
  };
}

/** Re-encodes an arm payload into the raw ledger-entry wire form (tests and
 *  fixtures use this to build entries the network's layout can carry).
 *  The format is 4-byte arm discriminator + struct bytes (matching the
 *  LedgerEntryData XDR format the RPC returns). */
export function encodeRawLedgerEntry(armName: string, payloadInstance: { toXDR(format?: string): string }): string {
  // In v12, enum factory functions return objects with .value and .name.
  const entry = (Object.entries(xdr.LedgerEntryType) as Array<[string, unknown]>)
    .filter(([k, v]) => typeof v === 'function' && !k.startsWith('_') && k !== 'enumName')
    .map(([, v]) => (v as () => { value: number; name: string })())
    .find((r) => r.name === armName);
  if (entry === undefined) {
    throw new Error(`Unknown ledger entry arm '${armName}'.`);
  }
  const head = Buffer.alloc(4);
  head.writeUInt32BE(entry.value, 0);
  const payload = Buffer.from(payloadInstance.toXDR(), 'base64');
  return Buffer.concat([head, payload]).toString('base64');
}

/** Decoded contract-data payload: the wasm hash of a contract instance, when
 *  the entry is a wasm-backed instance entry. */
export function decodeContractDataPayload(
  entryB64: string,
): { wasmHash: Buffer | null; durability: string | null; isContractInstance: boolean } {
  const { armName, payload } = splitLedgerEntry(entryB64);
  if (armName !== 'contractData') {
    throw new Error(`Expected a contractData ledger entry, got arm '${String(armName)}'.`);
  }
  // In SDK v12, XDR struct fields are accessed via getter functions.
  const entry = xdr.ContractDataEntry.fromXDR(payload);
  const val = entry.val();
  const valSwitchName = val.switch().name;

  if (valSwitchName !== 'scvContractInstance') {
    return {
      wasmHash: null,
      durability: entry.durability().name,
      isContractInstance: false,
    };
  }

  const instance = val.instance();
  const executable = instance.executable();
  const execSwitchName = executable.switch().name;
  if (execSwitchName !== 'contractExecutableWasm') {
    return {
      wasmHash: null,
      durability: entry.durability().name,
      isContractInstance: true,
    };
  }
  const wasmHashBytes = Buffer.from(executable.wasmHash() as unknown as Uint8Array);
  return {
    wasmHash: wasmHashBytes,
    durability: entry.durability().name,
    isContractInstance: true,
  };
}

/** Decodes the fee payer's native balance (stroops) from an account arm entry. */
export function decodeAccountBalanceStroops(entryB64: string): bigint {
  const { armName, payload } = splitLedgerEntry(entryB64);
  if (armName !== 'account') {
    throw new Error(`Expected an account ledger entry, got arm '${String(armName)}'.`);
  }
  // In SDK v12, AccountEntry.balance() returns a Hyper object; BigInt() converts it.
  const entry = xdr.AccountEntry.fromXDR(payload);
  return BigInt(entry.balance() as unknown as bigint | string);
}

/** Decodes the fee payer's account sequence number from an account arm entry.
 *  Used to build a TransactionBuilder when the getAccount RPC method is not
 *  available (removed in Soroban RPC protocol 20+). */
export function decodeAccountSequence(entryB64: string): string {
  const { armName, payload } = splitLedgerEntry(entryB64);
  if (armName !== 'account') {
    throw new Error(`Expected an account ledger entry, got arm '${String(armName)}'.`);
  }
  const entry = xdr.AccountEntry.fromXDR(payload);
  // seqNum() returns a Hyper object whose String() gives the decimal value.
  return String(entry.seqNum() as unknown as bigint | string | number);
}

/** Decodes the network's state-archival TTL limits from a config-setting arm entry. */
export function decodeArchivalTtlSettings(entryB64: string): {
  maxEntryTtl: number;
  minTemporaryTtl: number;
  minPersistentTtl: number;
} {
  const { armName, payload } = splitLedgerEntry(entryB64);
  if (armName !== 'configSetting') {
    throw new Error(`Expected a configSetting ledger entry, got arm '${String(armName)}'.`);
  }
  // The config-setting payload is itself a union: discriminator, then the arm's
  // struct. Only the state-archival arm matters here.
  if (payload.length < 8) {
    throw new Error('The config-setting payload is too short to carry its discriminator and struct.');
  }
  const settingValue = payload.readUInt32BE(0);
  const stateArchivalValue = (xdr.ConfigSettingId.configSettingStateArchival() as unknown as { value: number }).value;
  if (settingValue !== stateArchivalValue) {
    throw new Error(
      `The config-setting entry is not the state-archival setting (discriminator ${settingValue}, expected ${stateArchivalValue}).`,
    );
  }
  const structBytes = payload.subarray(4);
  const settings = xdr.StateArchivalSettings.fromXDR(structBytes);
  // In SDK v12, StateArchivalSettings fields are getter functions.
  const toNumber = (v: unknown): number => Number(v);
  const maxEntryTtl = toNumber(settings.maxEntryTtl());
  const minTemporaryTtl = toNumber(settings.minTemporaryTtl());
  const minPersistentTtl = toNumber(settings.minPersistentTtl());
  if (!Number.isFinite(maxEntryTtl) || maxEntryTtl <= 0) {
    throw new Error(`The network reported an unusable maxEntryTtl: ${String(settings.maxEntryTtl())}`);
  }
  return { maxEntryTtl, minTemporaryTtl, minPersistentTtl };
}
