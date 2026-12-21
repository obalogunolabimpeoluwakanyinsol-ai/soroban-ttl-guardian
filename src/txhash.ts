import { TransactionBuilder, xdr } from '@stellar/stellar-sdk';

/**
 * Recomputes a Stellar transaction hash offline, from nothing but the signed
 * envelope XDR and the network passphrase, with the SDK. This is the check the
 * live-proof evidence relies on: every hash the RPC reported for a stored
 * envelope must be reproducible away from the network.
 */
export function recomputeTransactionHash(
  signedEnvelopeXdrBase64: string,
  networkPassphrase: string,
): string {
  const tx = TransactionBuilder.fromXDR(signedEnvelopeXdrBase64, networkPassphrase);
  const digest = Buffer.from(tx.hash());
  return digest.toString('hex');
}

/**
 * Returns the operation names and the read-only footprint size of the
 * transaction inside a signed envelope, so stored evidence can be inspected
 * offline: which operations ran, and how many ledger keys the transaction
 * carried in its read-only footprint (the grouping property of
 * extendFootprintTtl transactions).
 *
 * Uses the SDK v12 getter-function accessor style throughout.
 */
export function describeSignedEnvelope(signedEnvelopeXdrBase64: string): {
  operations: string[];
  readOnlyFootprintKeys: number;
} {
  const envelope = xdr.TransactionEnvelope.fromXDR(signedEnvelopeXdrBase64, 'base64');
  // In SDK v12 switch() tells us the envelope type; v1() gives the payload.
  const inner = envelope.v1();
  const tx = inner.tx();
  const operations = tx.operations().map((op) => {
    const body = op.body();
    return body.switch().name.replace(/Op$/, '');
  });
  let readOnlyFootprintKeys = 0;
  try {
    const sorobanData = tx.ext().sorobanData();
    readOnlyFootprintKeys = sorobanData.resources().footprint().readOnly().length;
  } catch {
    readOnlyFootprintKeys = 0;
  }
  return { operations, readOnlyFootprintKeys };
}
