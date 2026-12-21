import { StrKey, xdr } from '@stellar/stellar-sdk';

/**
 * Builds the base64 LedgerKey XDR for a contract-data storage entry whose key
 * is a symbol (the common `#[contracttype]`-mapped storage layout), for the
 * `ttl-guardian key` helper command.
 */
export function buildContractDataKeyXdr(input: {
  contractId: string;
  symbol: string;
  durability: 'persistent' | 'temporary';
}): string {
  if (input.durability !== 'persistent' && input.durability !== 'temporary') {
    throw new Error(
      `Invalid durability '${String(input.durability)}': expected 'persistent' or 'temporary'.`,
    );
  }
  if (input.symbol.length === 0) {
    throw new Error('Invalid symbol: must be a non-empty string.');
  }

  const contractIdBytes = StrKey.decodeContract(input.contractId);
  const scAddress = xdr.ScAddress.scAddressTypeContract(
    xdr.Hash.fromXDR(Buffer.from(contractIdBytes)),
  );
  const durability =
    input.durability === 'persistent'
      ? xdr.ContractDataDurability.persistent()
      : xdr.ContractDataDurability.temporary();

  const key = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: scAddress,
      key: xdr.ScVal.scvSymbol(input.symbol),
      durability,
    }),
  );
  return key.toXDR('base64');
}
