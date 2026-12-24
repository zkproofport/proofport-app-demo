import type { RelayProofResult, SignerVariant, TypedAction } from '@zkproofport-app/sdk';
import { BINANCE_ATTESTATION_PUBLIC_INPUT_LAYOUT as BINANCE } from '@zkproofport-app/core';
import { getBytes, TypedDataEncoder } from 'ethers';
import { CARD_NULLIFIER, cardResult, field } from './card-proofs';

export const MOA_TEST_SALE = '0x1111111111111111111111111111111111111111';
export const MOA_TEST_BUYER = '0x00000000000000000000000000000000000A11CE';
export const MOA_TEST_NULLIFIER = CARD_NULLIFIER;
/** core's BINANCE_SIGNER_SET.root, written out. */
export const MOA_SIGNER_ROOT = '0xb946b9871beba76f671c96ac51af6b36a884695bb4a4d43b4951601ce773d9ba';

/** Written out by hand, never derived from the builder under test. */
export function buyAction(buyer = MOA_TEST_BUYER, sale = MOA_TEST_SALE, chainId = 97): TypedAction {
  return {
    domain: { name: 'Moa', version: '1', chainId, verifyingContract: sale },
    primaryType: 'Buy',
    types: { Buy: [{ name: 'buyer', type: 'address' }] },
    message: { buyer },
  };
}

/** A completed relay result that signs `action`. The proof bytes are not a cryptographic proof. */
export function moaResult(scope: string, action: TypedAction = buyAction(), requestId = 'current-request', variant: SignerVariant = 'standard'): RelayProofResult {
  const result = cardResult('binance', requestId, scope, undefined, variant);
  const put = (start: number, hash: string) => getBytes(hash).forEach((value, index) => { result.publicInputs![start + index] = field(value); });
  put(BINANCE.SIGNAL_HASH_START, '0x' + '00'.repeat(32));
  put(BINANCE.DOMAIN_SEPARATOR_START, TypedDataEncoder.hashDomain(action.domain));
  put(BINANCE.ACTION_HASH_START, TypedDataEncoder.hashStruct(action.primaryType, action.types, action.message));
  return result;
}
