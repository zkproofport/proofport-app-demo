import {
  CIRCUIT_IDS, extractScopeFromPublicInputs, COINBASE_ATTESTATION_PUBLIC_INPUT_LAYOUT as KYC,
  COINBASE_COUNTRY_PUBLIC_INPUT_LAYOUT as COUNTRY, COINBASE_COUNTRY_PUBLIC_INPUT_COUNT,
  HUMAN_PASSPORT_ISSUER_ROOT, HUMAN_PASSPORT_SCORE_PUBLIC_INPUT_COUNT, HUMAN_PASSPORT_SCORE_PUBLIC_INPUT_LAYOUT as PASSPORT,
  humanPassportScoreUnits, OIDC_DOMAIN_ATTESTATION_PUBLIC_INPUT_LAYOUT as OIDC,
  type CircuitInputs, type ProofResponse, type RelayProofResult,
} from '@zkproofport-app/sdk';
import {
  BINANCE_ATTESTATION_PUBLIC_INPUT_COUNT, BINANCE_ATTESTATION_PUBLIC_INPUT_LAYOUT as BINANCE, BINANCE_SIGNER_SET,
  COINBASE_ATTESTATION_PUBLIC_INPUT_COUNT, COINBASE_SIGNER_SET, OIDC_PUBLIC_INPUT_COUNT, type CountryCondition,
} from '@zkproofport-app/core';
import { keccak256, toUtf8Bytes } from 'ethers';
import { type DemoCircuit, type DemoDefinition } from './demo-catalog';
import { GIWA_PUBLIC_INPUT_COUNT, prepareGiwaMembershipProof } from './giwa-membership';
import { DEMO_OPRF_DOMAIN, checkDemoOprfProof, hasOprfNullifier } from './oprf';
import { SSIAT_PUBLIC_INPUT_COUNT } from './ssiat-drop';
import { proofSignerVariant, variantVerifierAddress } from './verifier-deployments';

export type DemoOptions = {
  countries: string; inclusion: boolean; domain: string; provider: 'google' | 'microsoft';
  /** The Human Passport score threshold as typed, in points (20 = 20.0). */
  minScore: string;
};
export const DEFAULT_OPTIONS: DemoOptions = {
  countries: 'US, KR, JP', inclusion: true, domain: 'zkproofport.com', provider: 'google', minScore: '20',
};

/**
 * A typed threshold as a number of Passport points: digits with at most four
 * decimals, above zero, within what the circuit holds. The SDK's
 * humanPassportScoreUnits decides the range, so this does not keep a copy.
 */
export function parseMinScore(text: string): number {
  const trimmed = text.trim();
  if (!/^\d{1,6}(?:\.\d{1,4})?$/.test(trimmed)) throw new Error('Enter a score threshold such as 20 or 20.5, with at most four decimals.');
  const value = Number(trimmed);
  try { humanPassportScoreUnits(value); } catch { throw new Error('Enter a score threshold above 0 and no higher than 429496.7295.'); }
  return value;
}

/**
 * The Coinbase signer-list root a KYC or Country proof must carry. Taken from
 * core, which derives it from the provers' own signer lists and which the SDK's
 * verify functions also check; the demo used to rebuild the tree by hand here.
 */
export const COINBASE_SIGNER_ROOT = COINBASE_SIGNER_SET.root;

export function buildDemoInputs(demo: DemoDefinition, options: DemoOptions, scope: string): CircuitInputs {
  switch (demo.id) {
    case 'country': {
      const countryList = [...new Set(options.countries.split(',').map(code => code.trim().toUpperCase()))];
      if (!countryList.length || countryList.length > 10 || countryList.some(code => !/^[A-Z]{2}$/.test(code))) {
        throw new Error('Enter 1 to 10 two-letter country codes, separated by commas.');
      }
      return { scope, oprfDomain: DEMO_OPRF_DOMAIN, countryList, isIncluded: options.inclusion };
    }
    case 'email': {
      const domain = options.domain.trim().toLowerCase();
      if (domain.length > 64 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
        throw new Error('Enter a domain such as company.com, without an email address or https://.');
      }
      if (!['google', 'microsoft'].includes(options.provider)) throw new Error('Select a supported sign-in provider.');
      return { scope, domain, provider: options.provider };
    }
    case 'passport': return { scope, oprfDomain: DEMO_OPRF_DOMAIN, minScore: parseMinScore(options.minScore) };
    // These requests carry only the scope and the OPRF domain. The Gotgan
    // deposit flow builds its action-bound request in lib/useGiwaVault.ts, and
    // the Ssiat claim builds its Claim(recipient) request in lib/useSsiatDrop.ts,
    // not here.
    case 'kyc': case 'giwa': case 'ssiat': case 'binance': return { scope, oprfDomain: DEMO_OPRF_DOMAIN };
    default: {
      const unknown: never = demo.id;
      throw new Error(`No inputs are defined for demo '${unknown}'.`);
    }
  }
}

// Every count is the SDK's or core's: a Coinbase proof from before the OPRF
// nullifier (193 / 215, or v1's 128 / 150) or a v1 OIDC proof (148) is refused
// here before the SDK refuses it by name.
const PUBLIC_COUNTS: Record<DemoCircuit, number> = {
  [CIRCUIT_IDS.GIWA_ATTESTATION]: GIWA_PUBLIC_INPUT_COUNT, [CIRCUIT_IDS.DOJANG_PLAYGROUND]: SSIAT_PUBLIC_INPUT_COUNT,
  [CIRCUIT_IDS.COINBASE_ATTESTATION]: COINBASE_ATTESTATION_PUBLIC_INPUT_COUNT,
  [CIRCUIT_IDS.COINBASE_COUNTRY_ATTESTATION]: COINBASE_COUNTRY_PUBLIC_INPUT_COUNT, [CIRCUIT_IDS.OIDC_DOMAIN_ATTESTATION]: OIDC_PUBLIC_INPUT_COUNT,
  [CIRCUIT_IDS.HUMAN_PASSPORT_SCORE]: HUMAN_PASSPORT_SCORE_PUBLIC_INPUT_COUNT,
  [CIRCUIT_IDS.BINANCE_ATTESTATION]: BINANCE_ATTESTATION_PUBLIC_INPUT_COUNT,
};

/**
 * Where each circuit's issuer root sits and what it must be, for the demos
 * that check one here. The SDK checks it again during verification; this
 * refuses a substituted issuer before the person is offered a verify button.
 */
const ISSUER_ROOTS: Partial<Record<DemoCircuit, { start: number; root: string; name: string }>> = {
  [CIRCUIT_IDS.COINBASE_ATTESTATION]: { start: KYC.MERKLE_ROOT_START, root: COINBASE_SIGNER_SET.root, name: 'attester' },
  [CIRCUIT_IDS.COINBASE_COUNTRY_ATTESTATION]: { start: COUNTRY.MERKLE_ROOT_START, root: COINBASE_SIGNER_SET.root, name: 'attester' },
  [CIRCUIT_IDS.HUMAN_PASSPORT_SCORE]: { start: PASSPORT.MERKLE_ROOT_START, root: HUMAN_PASSPORT_ISSUER_ROOT, name: 'issuer' },
  [CIRCUIT_IDS.BINANCE_ATTESTATION]: { start: BINANCE.MERKLE_ROOT_START, root: BINANCE_SIGNER_SET.root, name: 'issuer' },
};

/**
 * What the SDK must be told about the request when it verifies a proof from a
 * fresh instance (the on-chain path never saw the request): the country list
 * and direction, or the score threshold. The proof carries these as public
 * inputs the prover chose, so the SDK refuses to verify without them.
 */
export type VerificationConditions = { countryCondition?: CountryCondition; minScore?: number };
export function verificationConditions(demo: DemoDefinition, options: DemoOptions, scope: string): VerificationConditions {
  const requested = buildDemoInputs(demo, options, scope);
  if ('countryList' in requested) return { countryCondition: { countryList: requested.countryList, isIncluded: requested.isIncluded } };
  if ('minScore' in requested) return { minScore: requested.minScore };
  return {};
}

function bytes(inputs: string[], start: number, length = 32): Uint8Array {
  return Uint8Array.from(inputs.slice(start, start + length).map(input => {
    const value = BigInt(input);
    if (value > BigInt(255)) throw new Error('The proof contains an invalid byte value.');
    return Number(value);
  }));
}

function equalHash(inputs: string[], start: number, expected: string, name: string) {
  const actual = '0x' + Array.from(bytes(inputs, start), byte => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== expected.toLowerCase()) throw new Error(`This proof does not match the requested ${name}.`);
}

export type DemoRequestContext = { demo: DemoDefinition; requestId: string; scope: string; options: DemoOptions };

/**
 * OIDC's scope is a 32-byte keccak256 laid out one byte per public input (it is
 * not a wallet credential and has no OPRF fields). Where it sits is the SDK's
 * answer for the circuit, never an offset guessed here.
 */
function checkHashedScope(inputs: string[], circuit: string, scope: string) {
  const provenScope = extractScopeFromPublicInputs(inputs, circuit);
  if (!provenScope) throw new Error('The proof carries no scope for this circuit.');
  if (provenScope.toLowerCase() !== keccak256(toUtf8Bytes(scope))) {
    // The scope is a hash decomposed into bytes, and the SDK quietly reads a
    // value above 255 as zero — so a malformed input reaches here looking like
    // an ordinary mismatch. Ask the SDK again with those values changed: if the
    // scope it returns moves, the bad value is inside the scope and this is not
    // a proof at all. Not every wide value is malformed — an email proof's
    // RSA modulus limbs and its timestamp are wider than a byte on purpose —
    // which is why the question is asked about the scope's own bytes and not
    // about the array.
    const repaired = inputs.map(value => (BigInt(value) > BigInt(255) ? '0x01' : value));
    if (extractScopeFromPublicInputs(repaired, circuit) !== provenScope) {
      throw new Error('The proof contains an invalid byte value.');
    }
    throw new Error('This proof does not match the requested session.');
  }
}

/** Check the request and public predicate, before cryptographic verification. */
export function prepareDemoProof(result: RelayProofResult, context: DemoRequestContext): ProofResponse {
  const { demo, requestId, scope, options } = context;
  if (demo.id === 'giwa') return prepareGiwaMembershipProof(result, requestId, scope, DEMO_OPRF_DOMAIN);
  // A claim proof is only meaningful with its Claim(recipient) action, which this
  // generic path does not know. prepareSsiatClaimProof in lib/ssiat-drop.ts checks it.
  if (demo.id === 'ssiat') throw new Error('Ssiat claim proofs are checked by prepareSsiatClaimProof, with the claim action.');
  if (result.requestId !== requestId || result.circuit !== demo.circuit) throw new Error('This proof belongs to a different demo request.');
  if (result.status !== 'completed' || !result.proof || !/^0x(?:[0-9a-f]{2})+$/i.test(result.proof)) throw new Error(result.error || 'A completed proof is required.');
  // Which package made the proof (an Android signer's has its own verifier)
  // is the SDK's call, from the result's claim and the proof's length.
  const variant = proofSignerVariant(demo.circuit, result.signerVariant, result.proof);
  if (result.chainId === undefined) throw new Error('The proof does not use a configured verifier for this circuit: it names no chain.');
  let verifier: string;
  try { verifier = variantVerifierAddress(demo.circuit, result.chainId, variant); } catch (cause) {
    throw new Error(`The proof does not use a configured verifier for this circuit: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (result.verifierAddress?.toLowerCase() !== verifier) throw new Error('The proof does not use a configured verifier for this circuit.');
  const inputs = result.publicInputs;
  if (!inputs || inputs.length !== PUBLIC_COUNTS[demo.circuit] || inputs.some(value => !/^0x[0-9a-f]{1,64}$/i.test(value))) {
    throw new Error('The proof has an unexpected public-input format.');
  }
  const requested = buildDemoInputs(demo, options, scope);
  // A wallet credential proof publishes its scope as a field element beside the
  // OPRF key hash, domain and nullifier. Core reads all four at the circuit's
  // own offsets and compares them with the key pinned for the proof's chain and
  // the scope and domain this request named.
  if (hasOprfNullifier(demo.circuit)) {
    try {
      checkDemoOprfProof(demo.circuit, result.chainId, inputs, { scope, oprfDomain: DEMO_OPRF_DOMAIN });
    } catch (cause) {
      throw new Error(`This proof does not match the requested session: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  } else {
    checkHashedScope(inputs, demo.circuit, scope);
  }
  const issuer = ISSUER_ROOTS[demo.circuit];
  if (issuer) equalHash(inputs, issuer.start, issuer.root, issuer.name);
  if (demo.id === 'passport' && 'minScore' in requested) {
    if (BigInt(inputs[PASSPORT.MIN_SCORE]) !== BigInt(humanPassportScoreUnits(requested.minScore))) throw new Error('The proof does not match the requested score threshold.');
  }
  if (demo.id === 'country' && 'countryList' in requested) {
    const length = Number(BigInt(inputs[COUNTRY.COUNTRY_LIST_LENGTH]));
    if (length !== requested.countryList.length || BigInt(inputs[COUNTRY.IS_INCLUDED]) !== BigInt(requested.isIncluded ? 1 : 0)) throw new Error('The proof does not match the selected country policy.');
    const countryBytes = bytes(inputs, COUNTRY.COUNTRY_LIST_START, 20);
    const expected = new Uint8Array(20);
    expected.set(toUtf8Bytes(requested.countryList.join('')));
    if (countryBytes.some((value, index) => value !== expected[index])) throw new Error('The proof uses a different country list.');
  }
  if (demo.id === 'email' && 'domain' in requested) {
    const length = Number(BigInt(inputs[OIDC.DOMAIN_LEN]));
    if (length < 1 || length > 64) throw new Error('The domain proof has an invalid length.');
    const domain = new TextDecoder().decode(bytes(inputs, OIDC.DOMAIN_STORAGE_START, length));
    if (domain !== requested.domain || BigInt(inputs[OIDC.PROVIDER]) !== BigInt(options.provider === 'microsoft' ? 1 : 0)) throw new Error('The proof does not match the selected email domain and provider.');
  }
  return {
    requestId, circuit: demo.circuit, status: 'completed', proof: result.proof, publicInputs: inputs, chainId: result.chainId, verifierAddress: verifier,
    ...(result.signerVariant !== undefined && { signerVariant: variant }),
  };
}

/**
 * The chains a demo proof can come back from: what to call each, and where to
 * look it up.
 *
 * Written as a table rather than a chain of `chainId === …`, because such a
 * chain has to end somewhere and whatever it ends on becomes the answer for
 * every chain nobody listed. Here that was Base: a proof from another chain
 * was labelled "Awaiting proof" and its verifier link pointed at BaseScan,
 * which is a link to a contract that does not exist on that chain.
 */
const CHAINS: Readonly<Record<number, { name: string; explorer: string }>> = Object.freeze({
  8453: { name: 'Base', explorer: 'https://basescan.org' },
  84532: { name: 'Base Sepolia', explorer: 'https://sepolia.basescan.org' },
  91342: { name: 'GIWA Sepolia', explorer: 'https://sepolia-explorer.giwa.io' },
  97: { name: 'BSC testnet', explorer: 'https://testnet.bscscan.com' },
});

/** The chain's name. No proof yet is its own answer; an unlisted chain is not. */
export function networkName(chainId?: number) {
  if (chainId === undefined) return 'Awaiting proof';
  const chain = CHAINS[chainId];
  if (!chain) throw new Error(`Chain ${chainId} is not one this demo knows. Known: ${Object.keys(CHAINS).join(', ')}.`);
  return chain.name;
}

export function verifierLink(proof: ProofResponse): string {
  if (proof.chainId === undefined) throw new Error('The proof names no chain, so its verifier cannot be looked up.');
  const chain = CHAINS[proof.chainId];
  if (!chain) throw new Error(`Chain ${proof.chainId} is not one this demo knows. Known: ${Object.keys(CHAINS).join(', ')}.`);
  return `${chain.explorer}/address/${proof.verifierAddress}`;
}
