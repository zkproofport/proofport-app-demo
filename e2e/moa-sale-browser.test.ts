/**
 * The Moa tab in a real (headless) browser: the built page, BSC testnet's own
 * contracts on a local fork, and the real encryption service. A throwaway
 * wallet is injected and signs in this process. Two things are stand-ins: the
 * relay (this test answers as an Android phone would) and the Android proof
 * verifier's yes on the fork, because an accepted proof needs a phone.
 *
 * A purchase made on the fork does not exist on BSC testnet, so its amount
 * cannot be decrypted here; e2e/moa-sale.test.ts covers decryption. This checks
 * that the page then says the purchase is confirmed and offers to read it later.
 *
 * Run it with scripts/moa-local-e2e.sh browser. Screenshots go to a fresh
 * temporary directory, or to DEMO_E2E_SCREENSHOT_DIR.
 */
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, devices, webkit, type Browser, type BrowserContext, type Page, type Route } from 'playwright-core';
import { Contract, ContractFactory, Interface, JsonRpcProvider, Wallet, id, toBeHex } from 'ethers';
import { BSC_TESTNET_RPCS, MOA_SALE_ABI, buildMoaBuyAction, expectedMoaScope } from '../lib/moa-sale';
import { variantVerifierAddress } from '../lib/verifier-deployments';
import { moaResult } from '../__tests__/fixtures/moa';
import { injectWallet } from './injected-wallet';

const need = (name: string) => { const value = process.env[name]; if (!value) throw new Error(`${name} is required. Run scripts/moa-local-e2e.sh browser.`); return value; };
const url = need('MOA_E2E_URL'), rpcUrl = need('MOA_E2E_FORK_RPC'), sale = need('MOA_E2E_SALE');
const shots = process.env.DEMO_E2E_SCREENSHOT_DIR || mkdtempSync(path.join(tmpdir(), 'moa-sale-'));
mkdirSync(shots, { recursive: true });
const provider = new JsonRpcProvider(rpcUrl, 97, { staticNetwork: true, cacheTimeout: -1 });
const buyer = Wallet.createRandom().connect(provider);
const constant = (name: string) => {
  const match = readFileSync('contracts/script/DeployMoaSale.s.sol', 'utf8').match(new RegExp(`constant ${name} = (0x[0-9a-fA-F]+);`));
  if (!match) throw new Error(`No ${name} in DeployMoaSale.s.sol.`);
  return match[1];
};

const VERIFY_BUYER = new Interface(MOA_SALE_ABI).getFunction('verifyBuyer')!.selector.slice(2);
const LOST_POLLS = Number(process.env.MOA_E2E_LOST_POLLS ?? 1);

let browser: Browser;
beforeAll(async () => {
  const deployer = new Wallet(id('moa local e2e deployer'), provider);
  for (const { address } of [deployer, buyer]) await provider.send('anvil_setBalance', [address, toBeHex(BigInt(10) ** BigInt(18))]);
  const json = JSON.parse(readFileSync('contracts/out/MoaSale.sol/MoaSale.json', 'utf8'));
  const args = [constant('CONFIDENTIAL_USD'), constant('VERIFIER_STANDARD'), constant('VERIFIER_ANDROID'), constant('VERIFIER_ANDROID_FACTORY'), deployer.address, constant('SIGNER_ROOT'), constant('OPRF_KEY_HASH')];
  const deployed = await new ContractFactory(json.abi, json.bytecode.object, deployer).deploy(...args);
  await deployed.waitForDeployment();
  expect(await deployed.getAddress()).toBe(sale);
  // PUSH1 1, PUSH0, MSTORE, PUSH1 32, PUSH0, RETURN: every Android proof verifies on this fork, and nothing else does.
  await provider.send('anvil_setCode', [variantVerifierAddress('binance_attestation', 97, 'android'), '0x60015f5260205ff3']);
  browser = await chromium.launch({ headless: true });
}, 180_000);
afterAll(async () => { await browser?.close(); console.log(`[moa-sale-browser] screenshots: ${shots}`); });

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
const json = (route: Route, body: unknown) => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(body) });

/** The relay as the page sees it: one request, answered as the phone would answer it. */
async function answerAsThePhone(page: Page, asked: { inputs: any }[], lostPolls = 0) {
  await page.route('http://localhost:4001/**', async route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const { pathname } = new URL(request.url());
    if (pathname === '/api/v1/challenge') return json(route, { challenge: '0x' + '11'.repeat(32), expiresAt: Date.now() + 60_000 });
    if (pathname === '/api/v1/proof/request') {
      asked.push(request.postDataJSON());
      return json(route, { requestId: 'moa-e2e', status: 'pending', deepLink: 'zkproofport://proof-request?data=e2e', pollUrl: '/api/v1/proof/moa-e2e' });
    }
    if (pathname === '/api/v1/proof/moa-e2e' && lostPolls-- > 0) return route.abort('connectionreset');
    if (pathname === '/api/v1/proof/moa-e2e') return json(route, moaResult(asked[0].inputs.scope, asked[0].inputs.action, 'moa-e2e', 'android'));
    return route.abort();
  });
}

/** `lose` names requests that get no answer at all, as when a phone froze the page or changed networks. */
async function useTheFork(context: BrowserContext, lose: (body: string) => boolean = () => false) {
  await context.route(url => BSC_TESTNET_RPCS.some(rpc => url.href.startsWith(rpc)), async route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    if (lose(route.request().postData() ?? '')) return;
    const answer = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: route.request().postData() });
    return route.fulfill({ status: answer.status, headers: cors, contentType: 'application/json', body: await answer.text() });
  });
}

/** Safari on a phone has no wallet: the page's own test wallet proves, tops up and buys. */
it.each(['iPhone 15', 'Pixel 7'])('on %s, with no wallet: proves, is told it is short, tops up and buys', async device => {
  // Every iPhone browser is WebKit, and the encryption module has to run in it.
  const phone = devices[device].defaultBrowserType === 'webkit' ? await webkit.launch({ headless: true }) : browser;
  const context = await phone.newContext({ ...devices[device] });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    const asked: { inputs: any }[] = [];
    // Coming back from the app, the first answers are lost: one from the relay, one that checks the proof.
    await answerAsThePhone(page, asked, LOST_POLLS);
    let lost = 0;
    await useTheFork(context, body => body.includes(VERIFY_BUYER) && lost++ === 0);
    const funded: string[] = [];
    await page.route('**/api/test-fee', async route => {
      const { chainId, address } = route.request().postDataJSON();
      expect(chainId).toBe(97);
      funded.push(address);
      // More than the real grant: a fork's gas price climbs with every transaction, the testnet's does not.
      await provider.send('anvil_setBalance', [address, toBeHex(BigInt(10) ** BigInt(18))]);
      return json(route, { funded: true });
    });
    const shot = (name: string) => page.screenshot({ path: path.join(shots, `${device.replace(/ /g, '-')}-${name}.png`), fullPage: true });
    const button = (name: string) => page.locator('.moa-layout').getByRole('button', { name, exact: true });
    const alertText = () => page.locator('.moa-error').textContent({ timeout: 100 }).catch(() => null);
    const orAlert = async (cause: unknown): Promise<never> => { await shot('failed'); throw new Error(`${await alertText()} — ${cause}`); };

    await page.goto(`${url}/?tab=binance`);
    await button('Prove with ZKProofport').click();
    await page.getByText('Proof accepted.').waitFor({ timeout: 60_000 }).catch(orAlert);
    await shot('1-proved');
    await button('Buy MOA').click();
    await expect.poll(alertText).toMatch(/Get test USD first/);
    await button('Get 1,000 test USD').click();
    await page.getByText('1,000 test USD added.').waitFor({ timeout: 120_000 }).catch(orAlert);
    await button('Buy MOA').click();
    const bought = page.getByRole('heading', { name: 'Purchase confirmed' });
    await expect.poll(async () => await bought.count() > 0 || await alertText() !== null, { timeout: 120_000 }).toBe(true).catch(orAlert);
    if (!await bought.count()) await orAlert('no purchase');
    await shot('2-bought');
    expect(new Set(funded)).toEqual(new Set([asked[0].inputs.action.message.buyer]));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  } finally { await context.close(); if (phone !== browser) await phone.close(); }
}, 480_000);

it('connects, gets test USD, proves, encrypts and buys', async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  const asked: { inputs: any }[] = [];
  await answerAsThePhone(page, asked);
  await useTheFork(context);
  await injectWallet(page, buyer, provider);
  const shot = (name: string) => page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true });
  const button = (name: string) => page.locator('.moa-layout').getByRole('button', { name, exact: true });
  const alertText = () => page.locator('.moa-error').textContent({ timeout: 100 }).catch(() => null);

  await page.goto(`${url}/?tab=binance&sale=1`);
  await page.locator('.moa-sale dd').nth(2).filter({ hasNotText: '—' }).waitFor({ timeout: 60_000 });
  await shot('1-open');
  await button('Connect wallet').click();
  await button('Get 1,000 test USD').click();
  await page.getByText('1,000 test USD added.').waitFor({ timeout: 120_000 }).catch(async cause => { throw new Error(`${await alertText()} — ${cause}`); });
  await button('Prove with ZKProofport').click();
  await page.getByText('Proof accepted.').waitFor({ timeout: 60_000 }).catch(async cause => { throw new Error(`${await alertText()} — ${cause}`); });
  expect(asked).toHaveLength(1);
  expect(asked[0].inputs.scope).toBe(expectedMoaScope(sale, BigInt(0)));
  expect(asked[0].inputs.action).toEqual(buildMoaBuyAction(buyer.address, sale));
  await shot('2-proved');

  await page.locator('#moa-amount').fill('1000.5');
  await button('Buy MOA').click();
  await expect.poll(alertText).toMatch(/up to 1,000 MOA/);
  await page.locator('#moa-amount').fill('250');
  await button('Buy MOA').click();
  await page.getByRole('heading', { name: 'Purchase confirmed' }).waitFor({ timeout: 240_000 }).catch(async cause => { await shot('failed'); throw new Error(`${await alertText()} — ${cause}`); });
  await shot('3-confirmed');

  const purchases = await new Contract(sale, MOA_SALE_ABI, provider).queryFilter('Purchased', (await provider.getBlockNumber()) - 20);
  expect(purchases.filter(log => 'args' in log && log.args.buyer === buyer.address)).toHaveLength(1);
  // Reading cannot succeed on a fork; it must end in words, with the purchase still shown as confirmed.
  await expect.poll(alertText, { timeout: 180_000, interval: 2000 }).toMatch(/could not be decrypted|did not answer|try again|still processing/i);
  expect(await page.getByText('Press Show my amounts').count()).toBe(1);
  expect(await button('Show my amounts').isEnabled()).toBe(true);
  await shot('4-unread');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('5-phone');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
  await context.close();
}, 720_000);
