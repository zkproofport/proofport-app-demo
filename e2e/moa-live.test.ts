/**
 * The deployed Moa tab against BSC testnet and its real encryption service,
 * with a throwaway wallet: free test USD, an encrypted payment, a real relay
 * request, a purchase with a made-up proof, which the deployed verifier must
 * refuse, and decryption of the wallet's own balance. Only a proof from an
 * phone can complete the purchase itself.
 *
 * Run it with scripts/moa-live-e2e.sh <demo url>, which supplies the funding key.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser, type Route } from 'playwright-core';
import { Contract, JsonRpcProvider, Wallet, parseEther } from 'ethers';
import { ZamaSDK } from '@zama-fhe/sdk';
import { createConfig } from '@zama-fhe/sdk/ethers';
import { bscTestnet } from '@zama-fhe/sdk/chains';
import { node } from '@zama-fhe/sdk/node';
import { BSC_TESTNET_CHAIN_ID, BSC_TESTNET_RPC, MOA_SALE_ABI, MOA_SIGNER_VARIANTS, buildMoaBuyAction, expectedMoaScope, moaErrorName, moaSaleAddress } from '../lib/moa-sale';
import { moaEncryptionFrom } from '../lib/moa-encryption';
import { signerVariantArgument } from '../lib/verifier-deployments';
import { moaResult } from '../__tests__/fixtures/moa';
import { injectWallet } from './injected-wallet';

const need = (name: string) => { const value = process.env[name]; if (!value) throw new Error(`${name} is required. Run scripts/moa-live-e2e.sh <demo url>.`); return value; };
const url = need('MOA_LIVE_URL');
const shots = process.env.DEMO_E2E_SCREENSHOT_DIR || mkdtempSync(path.join(tmpdir(), 'moa-live-'));
mkdirSync(shots, { recursive: true });
const provider = new JsonRpcProvider(BSC_TESTNET_RPC, BSC_TESTNET_CHAIN_ID, { staticNetwork: true, cacheTimeout: -1 });
const funder = new Wallet(need('MOA_LIVE_FUNDER_KEY'), provider);
const buyer = new Wallet(Wallet.createRandom().privateKey, provider);
const sale = moaSaleAddress();
const units = (amount: number) => BigInt(amount) * BigInt(1_000_000);

let browser: Browser;
beforeAll(async () => {
  const [latest, pending] = await Promise.all([provider.getTransactionCount(funder.address, 'latest'), provider.getTransactionCount(funder.address, 'pending')]);
  if (latest !== pending) throw new Error(`The funding wallet has a transaction in flight (nonce ${latest}, pending ${pending}).`);
  await (await funder.sendTransaction({ to: buyer.address, value: parseEther('0.002') })).wait();
  browser = await chromium.launch({ headless: true });
}, 120_000);
afterAll(async () => {
  await browser?.close();
  const [balance, { gasPrice }] = await Promise.all([provider.getBalance(buyer.address), provider.getFeeData()]);
  const fee = gasPrice! * BigInt(21000);
  if (balance > fee) await (await buyer.sendTransaction({ to: funder.address, value: balance - fee, gasPrice, gasLimit: 21000 })).wait();
  console.log(`[moa-live] buyer ${buyer.address}, screenshots: ${shots}`);
}, 120_000);

let readBalance: (() => Promise<void>) | undefined;

it('shields test USD, pays with an encrypted amount, and refuses a made-up proof', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  // What the page asked the encryption service, printed when something fails: a wait alone does not say where it stopped.
  const calls: string[] = [];
  const started = Date.now();
  const note = (text: string) => calls.push(`${((Date.now() - started) / 1000).toFixed(1)}s ${text}`);
  const external = (address: string) => /zama\.org/.test(new URL(address).hostname);
  page.on('request', request => { if (external(request.url())) note(`-> ${request.method()} ${request.url()}`); });
  page.on('response', response => { if (external(response.url())) note(`<- ${response.status()} ${response.url()}`); });
  page.on('requestfailed', request => { if (external(request.url())) note(`xx ${request.url()} ${request.failure()?.errorText}`); });
  page.on('console', message => { if (message.type() === 'error' || message.type() === 'warning') note(`console ${message.text().slice(0, 300)}`); });
  await injectWallet(page, buyer, provider, note);
  const shot = (name: string) => page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true });
  const button = (name: string) => page.locator('.moa-layout').getByRole('button', { name, exact: true });
  const alertText = () => page.locator('.moa-error').textContent({ timeout: 100 }).catch(() => null);
  const orAlert = async (cause: unknown): Promise<never> => { await shot('failed'); throw new Error(`${await alertText()} — ${cause}\n${calls.join('\n')}`); };
  const myUsd = page.locator('[aria-label="Your amounts"] dd').nth(1);

  await page.goto(`${url}/?tab=binance&sale=1`);
  await page.locator('.moa-sale dd').nth(2).filter({ hasNotText: '—' }).waitFor({ timeout: 60_000 });
  await button('Connect wallet').click();
  await button('Get 1,000 test USD').click();
  await page.getByText('1,000 test USD added.').waitFor({ timeout: 180_000 }).catch(orAlert);
  await shot('1-shielded');

  // The same encryption the page uses, from this process: an input the sale and the test USD accept as this wallet's.
  const usdAddress: string = await new Contract(sale, MOA_SALE_ABI, provider).usd();
  const service = moaEncryptionFrom(new ZamaSDK(createConfig({
    chains: [{ ...bscTestnet, network: BSC_TESTNET_RPC }], relayers: { [bscTestnet.id]: node() }, signer: buyer, telemetry: 'off',
  } as Parameters<typeof createConfig>[0])));
  const payment = await service.encrypt(units(250), usdAddress, buyer.address);
  const usd = new Contract(usdAddress, ['function confidentialTransfer(address,bytes32,bytes) returns (bytes32)'], buyer);
  expect((await (await usd.confidentialTransfer(funder.address, payment.handle, payment.inputProof)).wait()).status).toBe(1);

  // A real request on the real relay; the answer is made up, as no phone is here.
  const asked: { inputs: any }[] = [];
  let requestId = '';
  await page.routeWebSocket(/\/socket\.io\//, socket => socket.close());
  await page.route('**/socket.io/**', route => route.abort());
  await page.route('**/api/v1/proof/request', async (route: Route) => {
    const answer = await route.fetch();
    if (route.request().method() === 'POST') { asked.push(route.request().postDataJSON()); requestId = (await answer.json()).requestId; }
    return route.fulfill({ response: answer });
  });
  let answered = false;
  await page.route(/\/api\/v1\/proof\/(?!request$)[^/]+$/, async (route: Route) => {
    const answer = await route.fetch();
    if (route.request().method() !== 'GET' || !answered) return route.fulfill({ response: answer });
    return route.fulfill({ response: answer, json: moaResult(asked[0].inputs.scope, asked[0].inputs.action, requestId) });
  });
  await button('Prove with ZKProofport').click();
  const link = page.getByRole('link', { name: 'Open ZKProofport' });
  await link.waitFor({ timeout: 60_000 }).catch(orAlert);
  expect(await link.getAttribute('href')).toMatch(/^zkproofport:\/\/proof-request\?/);
  expect(asked).toHaveLength(1);
  const round: bigint = await new Contract(sale, MOA_SALE_ABI, provider).currentRound();
  expect(asked[0].inputs.scope).toBe(expectedMoaScope(sale, round));
  expect(asked[0].inputs.action).toEqual(buildMoaBuyAction(buyer.address, sale));
  await shot('2-request');
  answered = true;
  await expect.poll(alertText, { timeout: 90_000, interval: 1000 }).toMatch(/did not pass the check on BSC testnet/);
  await shot('3-refused');

  // The same refusal when the purchase goes straight to the contract with a valid encrypted amount.
  const amount = await service.encrypt(units(100), sale, buyer.address);
  const made = moaResult(asked[0].inputs.scope, asked[0].inputs.action, requestId);
  for (const variant of MOA_SIGNER_VARIANTS) {
    const refusal = await new Contract(sale, MOA_SALE_ABI, buyer).buy.staticCall(amount.handle, amount.inputProof, signerVariantArgument(variant), made.proof, made.publicInputs).then(() => null, cause => cause);
    expect(moaErrorName(refusal), variant).toBe('InvalidProof');
  }
  service.close();

  readBalance = async () => {
    await button('Show my amounts').click();
    await myUsd.filter({ hasText: /^750$/ }).waitFor({ timeout: 240_000 }).catch(orAlert);
    await shot('5-decrypted');
    await context.close();
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('4-phone');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
}, 600_000);

// Its own test: BSC testnet can publish encrypted values hours late, and then only this fails.
it('decrypts what is left after the payment: 750 test USD', async () => {
  if (!readBalance) throw new Error('The purchase steps did not finish, so there is no balance to read.');
  await readBalance();
}, 300_000);
