/**
 * Tests for the offline transaction-hash recomputation and envelope inspection
 * used by the live-proof evidence replay, plus the archival config key helper.
 * All keys are generated at run time; nothing secret-shaped is committed.
 */

import {
  Account,
  Keypair,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';

import { buildArchivalConfigKeyXdr, buildContractDataKeyXdr } from './keys';
import { describeSignedEnvelope, recomputeTransactionHash } from './txhash';

const PASSPHRASE = 'Test SDF Network ; September 2015';

function signedEnvelopeXdr(): { envelope: string; expectedHash: string } {
  const keypair = Keypair.random();
  const account = new Account(keypair.publicKey(), '123456');
  const readOnlyKey = xdr.LedgerKey.fromXDR(
    buildContractDataKeyXdr({
      contractId: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4',
      symbol: 'COUNTER',
      durability: 'persistent',
    }),
    'base64',
  );
  const sorobanData = new SorobanDataBuilder().setReadOnly([readOnlyKey]).build();
  const tx = new TransactionBuilder(account, {
    fee: '100',
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(Operation.extendFootprintTtl({ extendTo: 518400 }))
    .setSorobanData(sorobanData)
    .setNetworkPassphrase(PASSPHRASE)
    .setTimeout(30)
    .build();
  tx.sign(keypair);
  return { envelope: tx.toXDR(), expectedHash: tx.hash().toString('hex') };
}

describe('offline transaction hash recomputation', () => {
  test('the hash recomputed from the signed envelope equals the SDK-reported hash', () => {
    const { envelope, expectedHash } = signedEnvelopeXdr();
    expect(recomputeTransactionHash(envelope, PASSPHRASE)).toBe(expectedHash);
  });

  test('the recomputed hash changes when the passphrase changes', () => {
    const { envelope } = signedEnvelopeXdr();
    expect(
      recomputeTransactionHash(envelope, 'Public Global Stellar Network ; September 2015'),
    ).not.toBe(recomputeTransactionHash(envelope, PASSPHRASE));
  });

  test('describeSignedEnvelope reports the operation and the read-only footprint size', () => {
    const { envelope } = signedEnvelopeXdr();
    expect(describeSignedEnvelope(envelope)).toEqual({
      operations: ['extendFootprintTtl'],
      readOnlyFootprintKeys: 1,
    });
  });
});

describe('archival config key helper', () => {
  test('buildArchivalConfigKeyXdr decodes back to the state-archival config setting', () => {
    const key = xdr.LedgerKey.fromXDR(buildArchivalConfigKeyXdr(), 'base64');
    expect(key.switch().name).toBe('configSetting');
    expect(key.configSetting().configSettingId().name).toBe('configSettingStateArchival');
  });

  test('the archival config key XDR matches a freshly built config-setting key', () => {
    expect(buildArchivalConfigKeyXdr()).toBe(
      xdr.LedgerKey.configSetting(
        new xdr.LedgerKeyConfigSetting({
          configSettingId: xdr.ConfigSettingId.configSettingStateArchival(),
        }),
      ).toXDR('base64'),
    );
  });
});
