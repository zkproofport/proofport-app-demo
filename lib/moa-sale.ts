import {
  BINANCE_ATTESTATION_PUBLIC_INPUT_COUNT, BINANCE_ATTESTATION_PUBLIC_INPUT_LAYOUT as BINANCE, BINANCE_SIGNER_SET, reduceOprfName,
} from '@zkproofport-app/core';
import { CIRCUIT_IDS, validateTypedAction, type RelayProofResult, type SignerVariant, type TypedAction } from '@zkproofport-app/sdk';
import { AbiCoder, Interface, formatUnits, isAddress, keccak256, parseUnits, toBeHex, TypedDataEncoder, ZeroAddress, ZeroHash } from 'ethers';
import { checkDemoOprfProof } from './oprf';
import { proofSignerVariant, signerVariantArgument, variantVerifierAddress } from './verifier-deployments';

/**
 * Moa: a fictional confidential token sale on BSC testnet for people who hold a
 * Binance Account Bound Token. Contract source: contracts/src/MoaSale.sol.
 */

export const BSC_TESTNET_CHAIN_ID = 97;
export const BSC_TESTNET_RPC = 'https://bsc-testnet-rpc.publicnode.com';
/** Asked in turn when one does not answer (lib/patience.ts). */
export const BSC_TESTNET_RPCS = [BSC_TESTNET_RPC, 'https://bsc-testnet.bnbchain.org'];
export const BSC_TESTNET_EXPLORER = 'https://testnet.bscscan.com';
/** Where a wallet gets tBNB for network fees. */
export const BSC_TESTNET_FAUCET = 'https://www.bnbchain.org/en/testnet-faucet';
/** What a wallet needs to add the network. */
export const BSC_TESTNET_WALLET_PARAMS = Object.freeze({
  chainId: '0x61', chainName: 'BNB Smart Chain Testnet', nativeCurrency: { name: 'BNB', symbol: 'tBNB', decimals: 18 },
  rpcUrls: BSC_TESTNET_RPCS, blockExplorerUrls: [BSC_TESTNET_EXPLORER],
});

/**
 * The deployed MoaSale on BSC testnet; contracts/README.md records each deployment.
 * `moaSaleAddress()` refuses an empty or malformed value, so the tab can never
 * read from or send to a placeholder.
 */
export const MOA_SALE_ADDRESS: string = '0x191194e58d4fC92a02E703329d755EC4cc029113';
/**
 * A sale on a local fork of BSC testnet, for e2e/moa-sale-browser.test.ts
 * (scripts/moa-local-e2e.sh sets it). Unset in every deployment.
 */
const FORK_SALE_ADDRESS = process.env.NEXT_PUBLIC_MOA_FORK_SALE_ADDRESS;

export const MOA_CIRCUIT = CIRCUIT_IDS.BINANCE_ATTESTATION;
/** The signer packages the sale takes, in the order of their contract argument. */
export const MOA_SIGNER_VARIANTS = ['standard', 'android', 'android_factory'] as const satisfies readonly SignerVariant[];
/** The verifier of each, as `MoaSale.verifierFor` must answer. */
export const MOA_VERIFIERS: readonly string[] = MOA_SIGNER_VARIANTS.map(variant => variantVerifierAddress(MOA_CIRCUIT, BSC_TESTNET_CHAIN_ID, variant));
/** MOA and the confidential test USD both have 6 decimals; one buys one. */
export const MOA_DECIMALS = 6;
/** MoaSale.LIMIT_PER_ROUND, in base units. The page checks the contract says the same. */
export const MOA_LIMIT = BigInt(1_000_000_000);
/** How much test USD one press of the button adds. */
export const TEST_USD_AMOUNT = BigInt(1_000_000_000);
/** How long the sale may move the buyer's test USD: long enough for one purchase. */
export const PAYMENT_APPROVAL_SECONDS = 3600;
/** MoaSale.ATTESTED_AT_MAX_AGE. */
export const MOA_PROOF_LIFETIME_SECONDS = 900;
export const MOA_SCOPE_PATTERN = /^moa-sale:v1:[0-9a-f]{64}$/;

export const MOA_SALE_ABI = [
  'function token() view returns (address)',
  'function usd() view returns (address)',
  'function verifierFor(uint8) view returns (address)',
  'function signerRoot() view returns (bytes32)',
  'function oprfKeyHash() view returns (bytes32)',
  'function OPRF_DOMAIN() view returns (string)',
  'function LIMIT_PER_ROUND() view returns (uint64)',
  'function currentRound() view returns (uint256)',
  'function roundEndsAt(uint256) view returns (uint256)',
  'function roundScope(uint256) view returns (string)',
  'function domainSeparator() view returns (bytes32)',
  'function buyActionHash(address) view returns (bytes32)',
  'function purchasedBy(bytes32) view returns (bytes32)',
  'function canReadPurchased(bytes32,address) view returns (bool)',
  'function verifyBuyer(address,uint8,bytes,bytes32[]) view returns (bytes32)',
  'function buy(bytes32,bytes,uint8,bytes,bytes32[])',
  'event Purchased(uint256 indexed round, bytes32 indexed nullifier, address indexed buyer, bytes32 amount)',
  'error UnknownSignerVariant(uint8)', 'error ProofRequired()', 'error ZeroAddress()', 'error InvalidPublicInputCount(uint256)', 'error InvalidPublicInputByte(uint256)',
  'error InvalidPublicInputField(uint256)', 'error IdentityProofNotAllowed()', 'error WrongBuyDomain()', 'error WrongBuyAction()',
  'error UntrustedIssuer()', 'error WrongOprfKey()', 'error WrongOprfDomain()', 'error WrongRoundScope(uint256)',
  'error AttestedAtNotUint64(uint256)', 'error AttestedAtTooOld(uint256,uint256)', 'error AttestedAtInFuture(uint256,uint256)',
  'error InvalidProof()', 'error PaymentNotAuthorized()', 'error ReentrancyGuardReentrantCall()',
];
export const CONFIDENTIAL_TOKEN_ABI = [
  'function confidentialBalanceOf(address) view returns (bytes32)',
  'function isOperator(address,address) view returns (bool)',
  'function setOperator(address,uint48)',
  'function underlying() view returns (address)',
  'function wrap(address,uint256)',
];
export const TEST_CASH_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function mint(address,uint256)',
  'function approve(address,uint256) returns (bool)',
];
const saleInterface = new Interface(MOA_SALE_ABI);

/** The configured sale, or an error saying there is none. Never a stand-in address. */
export function moaSaleAddress(configured: string = FORK_SALE_ADDRESS || MOA_SALE_ADDRESS): string {
  if (!configured) {
    throw new Error('No Moa sale address is set. Set MOA_SALE_ADDRESS in lib/moa-sale.ts after running scripts/deploy-demo-contract.sh moa-sale --broadcast.');
  }
  if (!isAddress(configured) || configured.toLowerCase() === ZeroAddress) {
    throw new Error(`MOA_SALE_ADDRESS '${configured}' is not a usable contract address.`);
  }
  return configured;
}

function requireAddress(value: string, what: string) {
  if (typeof value !== 'string' || !isAddress(value) || value.toLowerCase() === ZeroAddress) throw new Error(`Invalid ${what} address.`);
}

/** Exactly the action MoaSale.buyActionHash checks: Buy(buyer) under the Moa v1 domain. */
export function buildMoaBuyAction(buyer: string, saleAddress: string, chainId: number = BSC_TESTNET_CHAIN_ID): TypedAction {
  requireAddress(buyer, 'buyer');
  requireAddress(saleAddress, 'sale contract');
  return {
    domain: { name: 'Moa', version: '1', chainId, verifyingContract: saleAddress },
    primaryType: 'Buy',
    types: { Buy: [{ name: 'buyer', type: 'address' }] },
    message: { buyer },
  };
}

/** MoaSale.roundScope() computed off-chain, to check the contract the page talks to is the one it expects. */
export function expectedMoaScope(saleAddress: string, round: bigint, chainId: number = BSC_TESTNET_CHAIN_ID): string {
  requireAddress(saleAddress, 'sale contract');
  if (round < BigInt(0)) throw new Error('A round is never negative.');
  const seed = keccak256(AbiCoder.defaultAbiCoder().encode(['uint256', 'address', 'uint256'], [chainId, saleAddress, round]));
  return `moa-sale:v1:${seed.slice(2)}`;
}

/** The scope as the proof publishes it. */
export const moaScopeHash = (scope: string) => reduceOprfName(scope);

export type SalePins = {
  scope: unknown; domainHash: unknown; actionHash: unknown; oprfDomain: unknown; oprfKeyHash: unknown;
  verifiers: readonly unknown[]; signerRoot: unknown; limit: unknown;
};

/**
 * Check what the sale contract says against what this page would build itself,
 * before asking anyone for a proof. A sale that differs would refuse the proof,
 * or count it against something else.
 */
export function assertExpectedSale(
  pins: SalePins, expected: { scope: string; action: TypedAction; oprfDomain: string; oprfKeyHash: string; verifiers: readonly string[] },
): void {
  const { action } = expected;
  const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
  const wrong = [
    ['scope', typeof pins.scope === 'string' && MOA_SCOPE_PATTERN.test(pins.scope) && pins.scope === expected.scope],
    ['domain', same(pins.domainHash, TypedDataEncoder.hashDomain(action.domain))],
    ['action', same(pins.actionHash, TypedDataEncoder.hashStruct(action.primaryType, action.types, action.message))],
    ['OPRF domain', pins.oprfDomain === expected.oprfDomain],
    ['OPRF key', same(pins.oprfKeyHash, expected.oprfKeyHash)],
    ['verifiers', pins.verifiers.length === expected.verifiers.length && expected.verifiers.every((address, index) => same(pins.verifiers[index], address))],
    ['issuer list', same(pins.signerRoot, BINANCE_SIGNER_SET.root)],
    ['limit', pins.limit === MOA_LIMIT],
  ].filter(([, ok]) => !ok).map(([name]) => name);
  if (wrong.length) throw new Error(`The configured contract is not the Moa sale this page expects (${wrong.join(', ')}). Please reload the demo.`);
}

function bytes32At(inputs: string[], start: number): string {
  return '0x' + Array.from({ length: 32 }, (_, index) => BigInt(inputs[start + index]).toString(16).padStart(2, '0')).join('');
}

export type MoaBuyerProof = {
  /** Which verifier checks this proof: the sale's `signerVariant` argument. */
  signerVariant: number;
  requestId: string; proof: string; publicInputs: string[]; nullifier: string; scope: string; buyer: string;
  /** When the token was read, in unix seconds; the sale takes the proof for 15 minutes from here. */
  attestedAt: number;
};

/**
 * Check a returned proof against the purchase this page asked for, before any
 * contract call, so a mismatch is reported in words instead of as a revert.
 */
export function prepareMoaBuyerProof(
  result: RelayProofResult, requestId: string, scope: string, oprfDomain: string, action: TypedAction,
): MoaBuyerProof {
  if (result.requestId !== requestId) throw new Error('This proof belongs to a different request. Please try again.');
  if (result.status !== 'completed' || typeof result.proof !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(result.proof)) {
    throw new Error('No completed proof was received. Please try again.');
  }
  if (result.circuit !== MOA_CIRCUIT) throw new Error(`A ${MOA_CIRCUIT} proof is required; this one is '${String(result.circuit)}'.`);
  const variant = proofSignerVariant(MOA_CIRCUIT, result.signerVariant, result.proof);
  const verifier = variantVerifierAddress(MOA_CIRCUIT, BSC_TESTNET_CHAIN_ID, variant);
  if (result.chainId !== BSC_TESTNET_CHAIN_ID || result.verifierAddress?.toLowerCase() !== verifier.toLowerCase()) {
    throw new Error('This proof does not use the sale\'s verifier on BSC testnet.');
  }
  const inputs = result.publicInputs;
  if (!Array.isArray(inputs) || inputs.length !== BINANCE_ATTESTATION_PUBLIC_INPUT_COUNT) throw new Error('The proof has an unexpected public-input format.');
  inputs.forEach((value, index) => {
    if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value)) throw new Error('Malformed public input. Please create a new proof.');
    // The hashes before the OPRF fields are laid out one byte per input; a wider value is no proof.
    if (index < BINANCE.OPRF_KEY_HASH && BigInt(value) > BigInt(255)) throw new Error(`Public input ${index} is not a byte. Please create a new proof.`);
  });
  const problem = validateTypedAction(action);
  if (problem) throw new Error(`Invalid purchase action: ${problem}`);
  if (bytes32At(inputs, BINANCE.SIGNAL_HASH_START) !== ZeroHash) throw new Error('A purchase proof must sign the purchase, not a plain signal.');
  if (bytes32At(inputs, BINANCE.DOMAIN_SEPARATOR_START) !== TypedDataEncoder.hashDomain(action.domain)) throw new Error('This proof was made for a different app or contract.');
  if (bytes32At(inputs, BINANCE.ACTION_HASH_START) !== TypedDataEncoder.hashStruct(action.primaryType, action.types, action.message)) {
    throw new Error('This proof was made for a different buying wallet.');
  }
  if (bytes32At(inputs, BINANCE.MERKLE_ROOT_START) !== BINANCE_SIGNER_SET.root.toLowerCase()) throw new Error('This proof does not come from the expected issuer list.');
  let nullifier: string;
  try {
    nullifier = checkDemoOprfProof(MOA_CIRCUIT, BSC_TESTNET_CHAIN_ID, inputs, { scope, oprfDomain });
  } catch (cause) {
    throw new Error(`This proof was made for a different sale round: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  const attestedAt = BigInt(inputs[BINANCE.ATTESTED_AT]);
  if (attestedAt > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('The proof has a malformed check time. Please create a new proof.');
  return {
    signerVariant: signerVariantArgument(variant), requestId, proof: result.proof, publicInputs: inputs.map(value => toBeHex(BigInt(value), 32)), nullifier, scope,
    buyer: String(action.message.buyer), attestedAt: Number(attestedAt),
  };
}

/** A typed amount as MOA base units. `remaining` is null while the buyer has not revealed it. */
export function parseMoaAmount(value: string, remaining: bigint | null = null): bigint {
  const typed = value.trim();
  if (!typed) throw new Error('Enter how much MOA to buy.');
  if (!/^\d{1,4}(?:\.\d{1,6})?$/.test(typed)) throw new Error('Enter a number from 0.000001 to 1,000, with up to 6 decimal places.');
  const amount = parseUnits(typed, MOA_DECIMALS);
  if (amount <= BigInt(0)) throw new Error('Enter an amount greater than zero.');
  if (amount > MOA_LIMIT) throw new Error('One buyer can buy up to 1,000 MOA in a round.');
  if (remaining !== null && amount > remaining) {
    throw new Error(remaining === BigInt(0)
      ? 'You have bought your full 1,000 MOA for this round.'
      : `You can buy ${displayAmount(remaining)} more MOA in this round.`);
  }
  return amount;
}

export function displayAmount(value: bigint | null): string {
  if (value === null) return '—';
  const [whole, fraction] = formatUnits(value, MOA_DECIMALS).split('.');
  return BigInt(whole).toLocaleString('en-US') + (fraction && fraction !== '0' ? `.${fraction}` : '');
}

/** The encrypted amount this buyer's purchase moved, from the purchase's own receipt. */
export function purchasedAmountHandle(
  receipt: { logs: readonly { address: string; topics: readonly string[]; data: string }[] }, saleAddress: string, buyer: string,
): string {
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== saleAddress.toLowerCase()) continue;
    const parsed = saleInterface.parseLog({ topics: [...log.topics], data: log.data });
    if (parsed?.name === 'Purchased' && String(parsed.args.buyer).toLowerCase() === buyer.toLowerCase()) return parsed.args.amount as string;
  }
  throw new Error('The transaction carries no purchase from this wallet. Check it in the explorer.');
}

/** Sale errors that mean the proof itself must be replaced. */
export const MOA_PROOF_ERRORS: readonly string[] = [
  'UnknownSignerVariant', 'ProofRequired', 'InvalidPublicInputCount', 'InvalidPublicInputByte', 'InvalidPublicInputField', 'IdentityProofNotAllowed',
  'WrongBuyDomain', 'WrongBuyAction', 'UntrustedIssuer', 'WrongOprfKey', 'WrongOprfDomain', 'WrongRoundScope',
  'AttestedAtNotUint64', 'AttestedAtTooOld', 'AttestedAtInFuture', 'InvalidProof',
];

export function moaErrorName(cause: unknown): string | undefined {
  const error = cause as { data?: string; info?: { error?: { data?: string | { data?: string } } } };
  const nested = error?.info?.error?.data;
  const data = error?.data || (typeof nested === 'string' ? nested : nested?.data);
  try { return typeof data === 'string' ? saleInterface.parseError(data)?.name : undefined; } catch { return undefined; }
}

const CONTRACT_MESSAGES: Record<string, string> = {
  UnknownSignerVariant: 'The sale does not know the app that made this proof. Update ZKProofport, then create a new proof.',
  WrongRoundScope: 'A new sale round has started since this proof was made. Create a new proof.',
  AttestedAtTooOld: 'This proof has expired: it can be used for 15 minutes. Create a new proof.',
  AttestedAtInFuture: 'This proof carries a time ahead of the network clock. Check the phone\'s date and time, then create a new proof.',
  AttestedAtNotUint64: 'The proof has a malformed check time. Create a new proof.',
  WrongBuyAction: 'This proof names a different buying wallet. Create a new proof for the connected wallet.',
  WrongBuyDomain: 'This proof was made for a different sale contract. Create a new proof.',
  UntrustedIssuer: 'This proof does not come from the expected issuer list. Create a new proof.',
  WrongOprfKey: 'This proof was not made with the expected key. Create a new proof.',
  WrongOprfDomain: 'This proof was made for a different site. Create a new proof.',
  IdentityProofNotAllowed: 'A purchase needs a proof that signs the purchase. Create a new proof.',
  InvalidProof: 'The proof did not pass the check on BSC testnet. Create a new proof.',
  InvalidPublicInputCount: 'The proof has the wrong number of public inputs. Create a new proof.',
  InvalidPublicInputByte: 'The proof has a malformed public input. Create a new proof.',
  InvalidPublicInputField: 'The proof has a malformed public input. Create a new proof.',
  ProofRequired: 'A proof is required to buy.',
  ZeroAddress: 'A buying wallet is required.',
  PaymentNotAuthorized: 'The sale may not use your test USD yet. Press Buy again and confirm the approval in your wallet.',
  ReentrancyGuardReentrantCall: 'The purchase was refused. Try again.',
};

/** Failures of the encryption service and of the wallet, by the code each one carries. */
const CODE_MESSAGES: Record<string, string> = {
  ACTION_REJECTED: 'The wallet request was declined. You can try again.',
  SIGNING_REJECTED: 'The signature was declined, so your amounts stay hidden. You can try again.',
  SIGNING_FAILED: 'The wallet could not sign. Unlock it and try again.',
  INSUFFICIENT_FUNDS: 'This wallet has no tBNB for the network fee. Get some from the testnet faucet and try again.',
  NETWORK_ERROR: 'BSC testnet did not answer. Check your connection and try again.',
  TIMEOUT: 'BSC testnet did not answer in time. Please try again.',
  ENCRYPTION_FAILED: 'Your amount could not be encrypted. Nothing was sent. Please try again.',
  ENCRYPT_OFFLOAD_UNAVAILABLE: 'This browser could not start encryption. Reload the page or try another browser.',
  DECRYPTION_FAILED: 'Your amounts could not be decrypted right now. Please try again in a moment.',
  AMOUNTS_PROCESSING: 'BSC testnet is still processing your amounts, which can take hours when it is busy. Your tokens are safe. Press Show my amounts again later.',
  RELAYER_REQUEST_FAILED: 'The encryption service did not answer. Please try again in a moment.',
  RPC_RATE_LIMITED: 'BSC testnet is busy. Please try again in a moment.',
  NOT_ENTITLED: 'This wallet may not read that amount. Connect the wallet that made the purchase.',
  WALLET_ACCOUNT_CHANGED: 'The wallet changed. Reconnect the buying wallet.',
  WALLET_NOT_CONNECTED: 'Connect the buying wallet first.',
  WALLET_ACCOUNT_NOT_READY: 'The wallet is still connecting. Please try again.',
  CHAIN_MISMATCH: 'Switch the wallet to BSC testnet and try again.',
  ACL_PAUSED: 'Encrypted amounts are paused on BSC testnet. Please try again later.',
};

/** What went wrong, in words. An error with no known code keeps its own message. */
export function moaErrorMessage(cause: unknown): string {
  const error = cause as { code?: string | number; shortMessage?: string; message?: string };
  if (error?.code === 4001) return CODE_MESSAGES.ACTION_REJECTED;
  const name = moaErrorName(cause);
  if (name) {
    const message = CONTRACT_MESSAGES[name];
    if (!message) throw new Error(`No message for MoaSale error '${name}'. Known: ${Object.keys(CONTRACT_MESSAGES).join(', ')}.`);
    return message;
  }
  if (typeof error?.code === 'string' && Object.hasOwn(CODE_MESSAGES, error.code)) return CODE_MESSAGES[error.code];
  return error?.shortMessage || error?.message || 'The request could not finish. Please try again.';
}
