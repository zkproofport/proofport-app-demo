import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Interface, TypedDataEncoder } from 'ethers';
import { BINANCE_ATTESTATION_PUBLIC_INPUT_COUNT, BINANCE_ATTESTATION_PUBLIC_INPUT_LAYOUT as BINANCE, BINANCE_SIGNER_SET, getPinnedOprfKeyHash } from '@zkproofport-app/core';
import { getPinnedVariantVerifier, getPinnedVerifier, signerVariantsOf, type RelayProofResult } from '@zkproofport-app/sdk';
import {
  MOA_CIRCUIT, MOA_LIMIT, MOA_PROOF_ERRORS, MOA_PROOF_LIFETIME_SECONDS, MOA_SALE_ABI, MOA_SALE_ADDRESS, MOA_SIGNER_VARIANTS, MOA_VERIFIERS, TEST_USD_AMOUNT,
  assertExpectedSale, buildMoaBuyAction, displayAmount, expectedMoaScope, moaErrorMessage, moaSaleAddress, parseMoaAmount,
  prepareMoaBuyerProof, purchasedAmountHandle, type SalePins,
} from '../lib/moa-sale';
import { DEMO_OPRF_DOMAIN, oprfEnvironmentForChain } from '../lib/oprf';
import { signerVariantArgument } from '../lib/verifier-deployments';
import { field } from './fixtures/card-proofs';
import { buyAction, MOA_SIGNER_ROOT, MOA_TEST_BUYER, MOA_TEST_NULLIFIER, MOA_TEST_SALE, moaResult } from './fixtures/moa';

/**
 * The page's own checks around a Moa purchase. Edge-case matrix:
 *   boundary   amounts 0, 0.000001, 1,000, 1,000.000001, 2,000; remaining 0 and partial
 *   hostile    wildcards, SQL/HTML shapes, hex, exponents, signs, separators
 *   empty      '', whitespace; empty and malformed sale address
 *   UTF-8      Korean and full-width digits
 *   very large 400 digits
 *   authz      a proof for another buyer, contract, chain, round, issuer, key, app
 *   integrity  page constants equal the contract's source and core's pins
 * Races and the order of contract calls are in use-moa-sale.test.tsx.
 */
const B = (value: number) => BigInt(value);
const scope = expectedMoaScope(MOA_TEST_SALE, B(0));
const prepare = (result: RelayProofResult, over: { scope?: string; requestId?: string; action?: ReturnType<typeof buyAction> } = {}) =>
  prepareMoaBuyerProof(result, over.requestId ?? 'current-request', over.scope ?? scope, DEMO_OPRF_DOMAIN, over.action ?? buyAction());

describe('the page and the contract agree', () => {
  const sale = readFileSync('contracts/src/MoaSale.sol', 'utf8');
  const deploy = readFileSync('contracts/script/DeployMoaSale.s.sol', 'utf8');
  const constant = (source: string, name: string) => {
    const match = source.match(new RegExp(`constant ${name}\\s*=\\s*([^;]+);`));
    if (!match) throw new Error(`No constant ${name}.`);
    return match[1].replace(/^"|"$/g, '');
  };
  it('limit, proof lifetime and OPRF domain', () => {
    expect(constant(sale, 'LIMIT_PER_ROUND')).toBe('1_000e6');
    expect(MOA_LIMIT).toBe(B(1000) * B(10) ** B(6));
    expect(TEST_USD_AMOUNT).toBeLessThanOrEqual(MOA_LIMIT);
    expect(Number(constant(sale, 'ATTESTED_AT_MAX_AGE'))).toBe(MOA_PROOF_LIFETIME_SECONDS);
    expect(constant(sale, 'OPRF_DOMAIN')).toBe(DEMO_OPRF_DOMAIN);
    expect(Number(constant(sale, 'PUBLIC_INPUT_COUNT'))).toBe(BINANCE_ATTESTATION_PUBLIC_INPUT_COUNT);
    expect(Number(constant(sale, 'ATTESTED_AT_INDEX'))).toBe(BINANCE.ATTESTED_AT);
    expect(Number(constant(sale, 'OPRF_KEY_HASH_INDEX'))).toBe(BINANCE.OPRF_KEY_HASH);
  });
  it('the deploy script pins core\'s verifiers, issuer list and key', () => {
    // Every package core knows, each at the argument the page sends and the contract's own number for it.
    expect([...signerVariantsOf(MOA_CIRCUIT)].sort()).toEqual([...MOA_SIGNER_VARIANTS].sort());
    const names = { standard: 'STANDARD', android: 'ANDROID', android_factory: 'ANDROID_FACTORY' };
    MOA_SIGNER_VARIANTS.forEach((variant, index) => {
      const pinned = getPinnedVariantVerifier(MOA_CIRCUIT, variant, 97).address.toLowerCase();
      expect(constant(deploy, `VERIFIER_${names[variant]}`).toLowerCase(), variant).toBe(pinned);
      expect(MOA_VERIFIERS[index].toLowerCase(), variant).toBe(pinned);
      expect(Number(constant(sale, `SIGNER_${names[variant]}`)), variant).toBe(index);
      expect(signerVariantArgument(variant)).toBe(index);
    });
    expect(new Set(MOA_VERIFIERS).size).toBe(3);
    expect(MOA_VERIFIERS[0].toLowerCase()).toBe(getPinnedVerifier(MOA_CIRCUIT, 97).address.toLowerCase());
    expect(constant(deploy, 'SIGNER_ROOT')).toBe(BINANCE_SIGNER_SET.root);
    expect(BINANCE_SIGNER_SET.root).toBe(MOA_SIGNER_ROOT);
    expect(constant(deploy, 'OPRF_KEY_HASH')).toBe(getPinnedOprfKeyHash(oprfEnvironmentForChain(97), MOA_CIRCUIT));
  });
  it('every contract error the page can meet has words, and every error in the source is in the ABI', () => {
    const names = [...sale.matchAll(/^\s*error (\w+)\(/gm)].map(match => match[1]);
    const constructorOnly = ['WrongChain', 'ContractNotDeployed', 'InvalidPin'];
    const abi = new Interface(MOA_SALE_ABI);
    for (const name of names.filter(item => !constructorOnly.includes(item))) expect(abi.getError(name), name).not.toBeNull();
    abi.forEachError(error => {
      const data = abi.encodeErrorResult(error, error.inputs.map(() => 1));
      const words = moaErrorMessage({ data });
      expect(words, error.name).toMatch(/^[A-Z].*\.$/);
      expect(words).not.toContain(error.name);
      expect(moaErrorMessage({ info: { error: { data: { data } } } })).toBe(words);
    });
    for (const name of MOA_PROOF_ERRORS) expect(abi.getError(name), name).not.toBeNull();
  });
});

describe('the sale address', () => {
  it.each(['', '0x', '0x1234', '0x' + '00'.repeat(20), 'sale.eth', '한글'])('refuses %j', value => {
    expect(() => moaSaleAddress(value)).toThrow(/sale address|usable contract address/);
  });
  it('the committed value is the deployment contracts/README.md records', () => {
    expect(moaSaleAddress(MOA_SALE_ADDRESS)).toBe(MOA_SALE_ADDRESS);
    const record = readFileSync('contracts/README.md', 'utf8').match(/# Moa confidential token sale[\s\S]*?Current deployment, [^:]+: sale `(0x[0-9a-fA-F]{40})`/);
    expect(record?.[1]).toBe(MOA_SALE_ADDRESS);
  });
});

describe('scope and action', () => {
  it('match values computed outside this code', () => {
    // cast keccak $(cast abi-encode 'f(uint256,address,uint256)' 97 0x1111…1111 0)
    expect(scope).toBe('moa-sale:v1:c41c340e39073f4fe8a52f1d543cc31a724717b0506a453cbb733a859ccb5143');
    expect(new Set([scope, expectedMoaScope(MOA_TEST_SALE, B(1)), expectedMoaScope(MOA_TEST_BUYER, B(0)), expectedMoaScope(MOA_TEST_SALE, B(0), 31337)]).size).toBe(4);
    expect(() => expectedMoaScope(MOA_TEST_SALE, B(-1))).toThrow(/negative/);
    expect(buildMoaBuyAction(MOA_TEST_BUYER, MOA_TEST_SALE)).toEqual(buyAction());
  });
  it.each(['', '0x' + '00'.repeat(20), '0x12', '%'])('no action for buyer %j', buyer => {
    expect(() => buildMoaBuyAction(buyer, MOA_TEST_SALE)).toThrow(/buyer/);
  });
});

describe('the contract is the expected sale', () => {
  const action = buyAction();
  const expected = { scope, action, oprfDomain: DEMO_OPRF_DOMAIN, oprfKeyHash: '0x' + '20'.repeat(32), verifiers: MOA_VERIFIERS };
  const pins: SalePins = {
    scope, domainHash: TypedDataEncoder.hashDomain(action.domain), actionHash: TypedDataEncoder.hashStruct('Buy', action.types, action.message),
    oprfDomain: DEMO_OPRF_DOMAIN, oprfKeyHash: expected.oprfKeyHash, verifiers: MOA_VERIFIERS, signerRoot: MOA_SIGNER_ROOT, limit: MOA_LIMIT,
  };
  it('accepts it', () => expect(() => assertExpectedSale(pins, expected)).not.toThrow());
  it.each([
    ['scope', scope.slice(0, -1) + (scope.endsWith('0') ? '1' : '0')], ['domainHash', '0x' + '01'.repeat(32)], ['actionHash', undefined], ['oprfDomain', 'demo.zkproofport.app '],
    ['oprfKeyHash', '0x' + '21'.repeat(32)], ['verifiers', []], ['verifiers', MOA_VERIFIERS.slice(0, 2)], ['verifiers', [...MOA_VERIFIERS].reverse()],
    ['verifiers', [MOA_TEST_BUYER, ...MOA_VERIFIERS.slice(1)]], ['verifiers', [...MOA_VERIFIERS.slice(0, 2), MOA_VERIFIERS[1]]], ['signerRoot', '0x' + '00'.repeat(32)], ['limit', MOA_LIMIT + B(1)],
  ] as const)('refuses another %s', (key, value) => {
    expect(() => assertExpectedSale({ ...pins, [key]: value }, expected)).toThrow(/not the Moa sale/);
  });
});

describe('a returned proof', () => {
  it('for this purchase is taken, with canonical inputs', () => {
    const bound = prepare(moaResult(scope));
    expect(bound).toMatchObject({ buyer: MOA_TEST_BUYER, nullifier: MOA_TEST_NULLIFIER, scope });
    expect(bound.publicInputs).toHaveLength(133);
    expect(Math.abs(bound.attestedAt - Date.now() / 1000)).toBeLessThan(5);
  });
  const change = (edit: (result: RelayProofResult) => void) => { const result = moaResult(scope); edit(result); return result; };
  it.each([
    ['another request', change(r => { r.requestId = 'other'; }), /different request/],
    ['no proof', change(r => { r.proof = undefined; }), /No completed proof/],
    ['a proof that is not hex', change(r => { r.proof = '0xzz'; }), /No completed proof/],
    ['a failed status', change(r => { r.status = 'failed'; }), /No completed proof/],
    ['another circuit', change(r => { r.circuit = 'coinbase_attestation'; }), /binance_attestation proof is required/],
    ['the token chain', change(r => { r.chainId = 56; }), /verifier on BSC testnet/],
    ['another verifier', change(r => { r.verifierAddress = MOA_TEST_SALE; }), /verifier on BSC testnet/],
    ['a missing input', change(r => { r.publicInputs!.pop(); }), /public-input format/],
    ['a malformed input', change(r => { r.publicInputs![5] = '<b>'; }), /Malformed/],
    ['a wide byte input', change(r => { r.publicInputs![31] = field(256); }), /not a byte/],
    ['a plain signal', change(r => { r.publicInputs![BINANCE.SIGNAL_HASH_START] = field(1); }), /plain signal/],
    ['another issuer list', change(r => { r.publicInputs![BINANCE.MERKLE_ROOT_START] = field(0); }), /issuer list/],
    ['another key', change(r => { r.publicInputs![BINANCE.OPRF_KEY_HASH] = field(7); }), /round|key/],
    ['another scope field', change(r => { r.publicInputs![BINANCE.SCOPE] = field(7); }), /different sale round/],
    ['a check time beyond safe numbers', change(r => { r.publicInputs![BINANCE.ATTESTED_AT] = field(B(2) ** B(64)); }), /check time/],
    ['another buyer', moaResult(scope, buyAction(MOA_TEST_SALE)), /different buying wallet/],
    ['another sale contract', moaResult(scope, buyAction(MOA_TEST_BUYER, MOA_TEST_BUYER)), /different app or contract/],
    ['another chain in the action', moaResult(scope, buyAction(MOA_TEST_BUYER, MOA_TEST_SALE, 56)), /different app or contract/],
    ['the next round', moaResult(expectedMoaScope(MOA_TEST_SALE, B(1))), /different sale round/],
  ] as const)('with %s is refused', (_name, result, message) => { expect(() => prepare(result as RelayProofResult)).toThrow(message); });
  it.each([['standard', 0], ['android', 1], ['android_factory', 2]] as const)('made by the %s package goes to verifier %i, with the same nullifier', (variant, argument) => {
    const result = moaResult(scope, buyAction(), 'current-request', variant);
    expect(result.verifierAddress!.toLowerCase()).toBe(MOA_VERIFIERS[argument].toLowerCase());
    expect(prepare(result)).toMatchObject({ signerVariant: argument, nullifier: MOA_TEST_NULLIFIER });
  });
  it('checked by another package\'s verifier is refused', () => {
    for (const variant of MOA_SIGNER_VARIANTS) for (const other of MOA_VERIFIERS) {
      const result = moaResult(scope, buyAction(), 'current-request', variant);
      if (other === result.verifierAddress) continue;
      result.verifierAddress = other;
      expect(() => prepare(result)).toThrow(/verifier on BSC testnet/);
    }
  });
  it.each(['ios', 'Android', '', 'constructor', '안드로이드'])('naming the unknown package %j is refused', claimed => {
    expect(() => prepare(change(result => { result.signerVariant = claimed as never; }))).toThrow();
  });
});

describe('amounts', () => {
  it.each([['0.000001', 1], ['1', 1e6], [' 250.5 ', 250.5e6], ['1000', 1e9], ['1000.000000', 1e9]] as const)('%j is taken', (typed, base) => {
    expect(parseMoaAmount(typed)).toBe(B(base));
  });
  it.each(['', '   ', '0', '0.000000', '-1', '+1', '1e3', '1,000', '0x10', '1.0000001', '.5', '5.', '1000.000001', '2000', '９', '백', '%', '_', "1' OR 1=1", '<b>1</b>', '1\n2', '9'.repeat(400), 'NaN', 'Infinity'])('%j is refused in words', typed => {
    expect(() => parseMoaAmount(typed)).toThrow(/^(Enter|One buyer)/);
  });
  it('is held to what the buyer can still buy, once known', () => {
    expect(parseMoaAmount('400', B(400e6))).toBe(B(400e6));
    expect(() => parseMoaAmount('400.000001', B(400e6))).toThrow('You can buy 400 more MOA in this round.');
    expect(() => parseMoaAmount('1', B(0))).toThrow(/full 1,000 MOA/);
  });
  it('shows figures with separators', () => {
    expect([null, B(0), B(1), B(1e9), B(1234500000)].map(displayAmount)).toEqual(['—', '0', '0.000001', '1,000', '1,234.5']);
  });
});

describe('the purchased amount in a receipt', () => {
  const abi = new Interface(MOA_SALE_ABI);
  const handle = '0x' + 'ab'.repeat(32);
  const log = (address: string, buyer: string) => ({ address, ...abi.encodeEventLog('Purchased', [B(0), MOA_TEST_NULLIFIER, buyer, handle]) });
  it('is the one this wallet\'s purchase emitted from the sale', () => {
    const other = { address: MOA_TEST_BUYER, topics: ['0x' + '00'.repeat(32)], data: '0x' };
    expect(purchasedAmountHandle({ logs: [other, log(MOA_TEST_SALE, MOA_TEST_BUYER)] }, MOA_TEST_SALE, MOA_TEST_BUYER)).toBe(handle);
  });
  it.each([['another contract', [log(MOA_TEST_BUYER, MOA_TEST_BUYER)]], ['another buyer', [log(MOA_TEST_SALE, MOA_TEST_SALE)]], ['nothing', []]])('is not taken from %s', (_name, logs) => {
    expect(() => purchasedAmountHandle({ logs }, MOA_TEST_SALE, MOA_TEST_BUYER)).toThrow(/no purchase from this wallet/);
  });
});

describe('errors in words', () => {
  it.each([
    [{ code: 4001 }, /declined/], [{ code: 'ACTION_REJECTED' }, /declined/], [{ code: 'INSUFFICIENT_FUNDS' }, /tBNB/],
    [{ code: 'RELAYER_REQUEST_FAILED', message: 'HTTP 500' }, /encryption service/], [{ code: 'toString', message: 'Own words.' }, /Own words/],
    [new Error('Own words.'), /Own words/], [undefined, /could not finish/], [null, /could not finish/], [{ data: '0xdeadbeef', message: 'x' }, /x/],
  ])('%j', (cause, words) => { expect(moaErrorMessage(cause)).toMatch(words); });
});
