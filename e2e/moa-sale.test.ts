/**
 * Moa purchases on a local chain that can decrypt, through the page's own
 * library: the action and scope it builds, the check it makes of the contract,
 * and its encryption and decryption. The verifier is a stand-in that accepts
 * one fixed proof; every other contract is the real source.
 *
 * Run it with scripts/moa-local-e2e.sh contract, which starts the chain.
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { ContractFactory, Contract, HDNodeWallet, Interface, JsonRpcProvider, Wallet, ZeroHash, getBytes, toBeHex, TypedDataEncoder, type InterfaceAbi, type Signer } from 'ethers';
import { ZamaSDK, cleartext } from '@zama-fhe/sdk';
import { createConfig } from '@zama-fhe/sdk/ethers';
import { anvil } from '@zama-fhe/sdk/chains';
import { BINANCE_ATTESTATION_PUBLIC_INPUT_COUNT, BINANCE_ATTESTATION_PUBLIC_INPUT_LAYOUT as BINANCE, BINANCE_SIGNER_SET, getPinnedOprfKeyHash, reduceOprfName } from '@zkproofport-app/core';
import { DEMO_OPRF_DOMAIN } from '../lib/oprf';
import { moaEncryptionFrom, type MoaEncryption } from '../lib/moa-encryption';
import {
  CONFIDENTIAL_TOKEN_ABI, MOA_CIRCUIT, MOA_LIMIT, MOA_SALE_ABI, MOA_SIGNER_VARIANTS, TEST_CASH_ABI, assertExpectedSale, buildMoaBuyAction, expectedMoaScope,
  moaErrorName, parseMoaAmount, purchasedAmountHandle,
} from '../lib/moa-sale';
import type { SignerVariant } from '@zkproofport-app/sdk';
import { signerVariantArgument } from '../lib/verifier-deployments';

const rpcUrl = process.env.MOA_E2E_RPC;
if (!rpcUrl) throw new Error('MOA_E2E_RPC is required. Run scripts/moa-local-e2e.sh contract, which starts the chain.');
const CHAIN = 31337;
const PROOF = '0xcafe';
const KEY_HASH = getPinnedOprfKeyHash('staging', MOA_CIRCUIT);
const units = (moa: number) => BigInt(moa) * BigInt(1_000_000);
const provider = new JsonRpcProvider(rpcUrl, CHAIN, { staticNetwork: true, cacheTimeout: -1 });
const chain = { ...anvil, network: rpcUrl };

function artifact(file: string, name: string): { abi: InterfaceAbi; bytecode: string } {
  const json = JSON.parse(readFileSync(`contracts/out/${file}.sol/${name}.json`, 'utf8'));
  return { abi: json.abi, bytecode: json.bytecode.object };
}
async function deploy(signer: Signer, file: string, name: string, args: unknown[] = []): Promise<string> {
  const { abi, bytecode } = artifact(file, name);
  const contract = await new ContractFactory(abi, bytecode, signer).deploy(...args);
  await contract.waitForDeployment();
  return contract.getAddress();
}

type Buyer = { wallet: Wallet | HDNodeWallet; address: string; service: MoaEncryption };
let sale: string, token: string, usd: string, cash: string, deployer: Signer, treasury: Buyer;

async function person(): Promise<Buyer> {
  const wallet = Wallet.createRandom().connect(provider);
  await provider.send('anvil_setBalance', [wallet.address, toBeHex(BigInt(10) ** BigInt(18))]);
  const sdk = new ZamaSDK(createConfig({ chains: [chain], relayers: { [CHAIN]: cleartext() }, signer: wallet, telemetry: 'off' } as Parameters<typeof createConfig>[0]));
  return { wallet, address: wallet.address, service: moaEncryptionFrom(sdk, 200) };
}
const mined = async (request: Promise<{ wait(): Promise<any> }>) => (await request).wait();
async function fund(buyer: Buyer, amount: bigint) {
  const money = new Contract(cash, TEST_CASH_ABI, buyer.wallet);
  await mined(money.mint(buyer.address, amount));
  await mined(money.approve(usd, amount));
  await mined(new Contract(usd, CONFIDENTIAL_TOKEN_ABI, buyer.wallet).wrap(buyer.address, amount));
  const until = Math.floor(Date.now() / 1000) + 3600;
  await mined(new Contract(usd, CONFIDENTIAL_TOKEN_ABI, buyer.wallet).setOperator(sale, until));
}
/** The public inputs an honest prover publishes for this purchase. */
async function proofFor(buyer: string, nullifier: string): Promise<string[]> {
  const action = buildMoaBuyAction(buyer, sale, CHAIN);
  const inputs = Array.from({ length: BINANCE_ATTESTATION_PUBLIC_INPUT_COUNT }, () => ZeroHash);
  const put = (start: number, hash: string) => getBytes(hash).forEach((value, index) => { inputs[start + index] = toBeHex(value, 32); });
  put(BINANCE.DOMAIN_SEPARATOR_START, TypedDataEncoder.hashDomain(action.domain));
  put(BINANCE.ACTION_HASH_START, TypedDataEncoder.hashStruct(action.primaryType, action.types, action.message));
  put(BINANCE.MERKLE_ROOT_START, BINANCE_SIGNER_SET.root);
  inputs[BINANCE.OPRF_KEY_HASH] = KEY_HASH;
  inputs[BINANCE.OPRF_DOMAIN] = reduceOprfName(DEMO_OPRF_DOMAIN);
  inputs[BINANCE.SCOPE] = reduceOprfName(expectedMoaScope(sale, BigInt(0), CHAIN));
  inputs[BINANCE.NULLIFIER] = nullifier;
  inputs[BINANCE.ATTESTED_AT] = toBeHex((await provider.getBlock('latest'))!.timestamp, 32);
  return inputs;
}
/** Buys and returns what the receipt says was bought, decrypted by the buyer. */
async function buy(buyer: Buyer, typed: string, inputs: string[], variant: SignerVariant = 'standard'): Promise<bigint> {
  const { handle, inputProof } = await buyer.service.encrypt(parseMoaAmount(typed), sale, buyer.address);
  const receipt = await mined(new Contract(sale, MOA_SALE_ABI, buyer.wallet).buy(handle, inputProof, signerVariantArgument(variant), PROOF, inputs));
  const [amount] = await buyer.service.reveal([{ handle: purchasedAmountHandle(receipt, sale, buyer.address), contract: sale }], [token, usd, sale]);
  return amount;
}
async function figures(buyer: Buyer, nullifier: string) {
  const held = (contract: string) => new Contract(contract, CONFIDENTIAL_TOKEN_ABI, provider).confidentialBalanceOf(buyer.address) as Promise<string>;
  const [moa, money, total] = await Promise.all([held(token), held(usd), new Contract(sale, MOA_SALE_ABI, provider).purchasedBy(nullifier) as Promise<string>]);
  const [m, u, p] = await buyer.service.reveal([{ handle: moa, contract: token }, { handle: money, contract: usd }, { handle: total, contract: sale }], [token, usd, sale]);
  return { moa: m, usd: u, purchased: p };
}
const nullifier = (id: number) => toBeHex(id, 32);
const refusal = async (call: Promise<unknown>) => { try { await call; } catch (cause) { return moaErrorName(cause) ?? String(cause); } return 'accepted'; };

beforeAll(async () => {
  // The library that put the encryption stack on this node calls Foundry's test
  // address to pause gas counting. Outside a Foundry test nothing lives there and
  // Solidity refuses the call, so give it code that does nothing (STOP).
  await provider.send('anvil_setCode', ['0x7109709ECfa91a80626fF3989D68f67F5b1DD12D', '0x00']);
  deployer = await provider.getSigner(0);
  treasury = await person();
  cash = await deploy(deployer, 'MoaDoubles', 'LocalUsd');
  usd = await deploy(deployer, 'MoaDoubles', 'LocalConfidentialUsd', [cash]);
  const verifiers = [];
  for (let i = 0; i < MOA_SIGNER_VARIANTS.length; i++) verifiers.push(await deploy(deployer, 'MoaDoubles', 'BinanceVerifierDouble'));
  sale = await deploy(deployer, 'MoaSale', 'MoaSale', [usd, ...verifiers, treasury.address, BINANCE_SIGNER_SET.root, KEY_HASH]);
  const reader = new Contract(sale, MOA_SALE_ABI, provider);
  token = await reader.token();
  // The same check the page makes before it asks for a proof.
  const buyer = Wallet.createRandom().address;
  assertExpectedSale({
    scope: await reader.roundScope(0), domainHash: await reader.domainSeparator(), actionHash: await reader.buyActionHash(buyer), oprfDomain: await reader.OPRF_DOMAIN(),
    oprfKeyHash: await reader.oprfKeyHash(), verifiers: await Promise.all(MOA_SIGNER_VARIANTS.map(variant => reader.verifierFor(signerVariantArgument(variant)))), signerRoot: await reader.signerRoot(), limit: await reader.LIMIT_PER_ROUND(),
  }, { scope: expectedMoaScope(sale, BigInt(0), CHAIN), action: buildMoaBuyAction(buyer, sale, CHAIN), oprfDomain: DEMO_OPRF_DOMAIN, oprfKeyHash: KEY_HASH, verifiers });
}, 60_000);

describe('buying MOA', () => {
  it('up to the limit in several purchases, and nothing past it', async () => {
    const buyer = await person();
    await fund(buyer, units(2000));
    const inputs = await proofFor(buyer.address, nullifier(1));
    expect(await buy(buyer, '250.5', inputs)).toBe(BigInt(250_500_000));
    expect(await figures(buyer, nullifier(1))).toEqual({ moa: BigInt(250_500_000), usd: BigInt(1_749_500_000), purchased: BigInt(250_500_000) });
    expect(await buy(buyer, '749.500001', inputs)).toBe(BigInt(0));
    expect(await buy(buyer, '749.5', inputs)).toBe(BigInt(749_500_000));
    expect(await buy(buyer, '0.000001', inputs)).toBe(BigInt(0));
    expect(await figures(buyer, nullifier(1))).toEqual({ moa: MOA_LIMIT, usd: units(1000), purchased: MOA_LIMIT });
  }, 120_000);

  it('the limit follows the BABT, not the buying wallet', async () => {
    const [first, second] = [await person(), await person()];
    await fund(first, units(1000)); await fund(second, units(1000));
    expect(await buy(first, '900', await proofFor(first.address, nullifier(2)))).toBe(units(900));
    const inputs = await proofFor(second.address, nullifier(2));
    expect(await buy(second, '101', inputs)).toBe(BigInt(0));
    expect(await buy(second, '100', inputs)).toBe(units(100));
    expect(await figures(second, nullifier(2))).toEqual({ moa: units(100), usd: units(900), purchased: MOA_LIMIT });
    // The running total now belongs to the second wallet; the first may no longer read it.
    expect(await new Contract(sale, MOA_SALE_ABI, provider).canReadPurchased(nullifier(2), first.address)).toBe(false);
    await expect(figures(first, nullifier(2))).rejects.toThrow();
  }, 120_000);

  it('the limit follows the BABT, not the kind of phone', async () => {
    const buyer = await person();
    await fund(buyer, units(2000));
    const inputs = await proofFor(buyer.address, nullifier(7));
    expect(await buy(buyer, '600', inputs, 'standard')).toBe(units(600));
    expect(await buy(buyer, '401', inputs, 'android')).toBe(BigInt(0));
    expect(await buy(buyer, '300', inputs, 'android')).toBe(units(300));
    expect(await buy(buyer, '101', inputs, 'android_factory')).toBe(BigInt(0));
    expect(await buy(buyer, '100', inputs, 'android_factory')).toBe(units(100));
    expect(await figures(buyer, nullifier(7))).toEqual({ moa: MOA_LIMIT, usd: units(1000), purchased: MOA_LIMIT });
    const reader = new Contract(sale, MOA_SALE_ABI, provider);
    expect(await refusal(reader.verifyBuyer(buyer.address, 3, PROOF, inputs))).toBe('UnknownSignerVariant');
  }, 120_000);

  it('a short balance pays nothing, is credited nothing, and leaves the limit whole', async () => {
    const buyer = await person();
    await fund(buyer, units(10));
    const inputs = await proofFor(buyer.address, nullifier(3));
    expect(await buy(buyer, '11', inputs)).toBe(BigInt(0));
    expect(await figures(buyer, nullifier(3))).toEqual({ moa: BigInt(0), usd: units(10), purchased: BigInt(0) });
    expect(await buy(buyer, '10', inputs)).toBe(units(10));
  }, 120_000);

  it('a copied proof, a stale proof and a copied encrypted amount are refused', async () => {
    const [owner, thief] = [await person(), await person()];
    await fund(owner, units(100)); await fund(thief, units(100));
    const inputs = await proofFor(owner.address, nullifier(4));
    const reader = new Contract(sale, MOA_SALE_ABI, provider);
    expect(await refusal(reader.verifyBuyer(owner.address, 0, PROOF, inputs))).toBe('accepted');
    const mine = await thief.service.encrypt(units(1), sale, thief.address);
    const sender = new Contract(sale, MOA_SALE_ABI, thief.wallet);
    expect(await refusal(sender.buy.staticCall(mine.handle, mine.inputProof, 0, PROOF, inputs))).toBe('WrongBuyAction');
    const stale = [...inputs]; stale[BINANCE.ATTESTED_AT] = toBeHex(BigInt(inputs[BINANCE.ATTESTED_AT]) - BigInt(3600), 32);
    expect(await refusal(reader.verifyBuyer(owner.address, 0, PROOF, stale))).toBe('AttestedAtTooOld');
    const theirs = await owner.service.encrypt(units(1), sale, owner.address);
    expect(await refusal(sender.buy.staticCall(theirs.handle, theirs.inputProof, 0, PROOF, await proofFor(thief.address, nullifier(5))))).not.toBe('accepted');
  }, 120_000);

  it('no amount appears in the transaction or its events', async () => {
    const buyer = await person();
    await fund(buyer, units(1000));
    const { handle, inputProof } = await buyer.service.encrypt(units(321), sale, buyer.address);
    const receipt = await mined(new Contract(sale, MOA_SALE_ABI, buyer.wallet).buy(handle, inputProof, 0, PROOF, await proofFor(buyer.address, nullifier(6))));
    const events = receipt.logs.filter((log: { address: string }) => [sale, token, usd].includes(log.address));
    const plain = units(321).toString(16).padStart(64, '0');
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(plain);
    expect(new Interface(MOA_SALE_ABI).parseLog(events.at(-1))?.name).toBe('Purchased');
  }, 120_000);
});
