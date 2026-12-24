/**
 * Connect wallet in a phone browser that carries no wallet, on the running
 * demo (DEMO_URL): the button lists wallet apps, MetaMask's row opens the
 * MetaMask app with a pairing link, and once the app approves the page shows
 * the account on the demo's network. The pairing goes through the real
 * WalletConnect relay; the wallet app is played by e2e/phone-wallet.ts.
 *
 * Needs `npx playwright-core install chromium-headless-shell`. DEMO_E2E_ORIGIN
 * serves DEMO_URL under another origin, to check what WalletConnect allows it.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, devices, type Browser } from 'playwright-core';
import { Wallet } from 'ethers';
import { WALLETCONNECT_PROJECT_ID } from '../lib/wallet-connection';
import { phoneWallet } from './phone-wallet';

const target = process.env.DEMO_URL;
if (!target) throw new Error('DEMO_URL is required, such as http://localhost:3300.');
const origin = process.env.DEMO_E2E_ORIGIN || new URL(target).origin;
const shots = process.env.DEMO_E2E_SCREENSHOT_DIR || mkdtempSync(path.join(tmpdir(), 'phone-wallet-'));
mkdirSync(shots, { recursive: true });
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); console.log(`[phone-wallet] screenshots: ${shots}`); });

const DEMOS = [
  { tab: 'binance', query: '&sale=1', button: 'Connect wallet', chain: 97 },
  { tab: 'giwa', query: '', button: 'Connect operational wallet', chain: 91342 },
  { tab: 'ssiat', query: '', button: 'Connect recipient wallet', chain: 91342 },
];
describe.each(DEMOS)('$tab on an iPhone browser', ({ tab, query, button, chain }) => {
  it.each([['already has the network', true], ['has to add the network', false]])('connects a wallet app that %s', async (_name, has) => {
    const wallet = Wallet.createRandom();
    const phone = await phoneWallet(WALLETCONNECT_PROJECT_ID, wallet, has ? [1, chain] : [1]);
    const context = await browser.newContext({ ...devices['iPhone 15'] });
    try {
      if (origin !== new URL(target).origin) await context.route(`${origin}/**`, async route => {
        const url = new URL(route.request().url());
        await route.fulfill({ response: await route.fetch({ url: target.replace(/\/$/, '') + url.pathname + url.search }) });
      });
      const page = await context.newPage();
      const notes: string[] = [];
      page.on('console', message => { if (['error', 'warning'].includes(message.type())) notes.push(message.text()); });
      await page.addInitScript(() => {
        (window as any).opened = [];
        window.open = ((url: string) => { (window as any).opened.push(String(url)); return null; }) as typeof window.open;
      });
      await page.goto(`${origin}/?tab=${tab}${query}&wallet=app`);
      expect(await page.evaluate(() => 'ethereum' in window)).toBe(false);
      const shot = (name: string) => page.screenshot({ path: path.join(shots, `${tab}-${has ? 'has' : 'adds'}-${name}.png`) });
      await page.locator(`#content-${tab}`).getByRole('button', { name: button, exact: true }).last().click();
      try {
        await page.getByText('MetaMask', { exact: true }).first().click({ timeout: 30_000 });
        await expect.poll(() => page.evaluate(() => (window as any).opened.find((url: string) => url.includes('uri=wc'))), { timeout: 30_000 }).toBeTruthy();
      } finally { await shot('wallets'); if (notes.length) console.log(`[${tab}]`, [...new Set(notes)].join('\n').slice(0, 1500)); }
      const link = await page.evaluate(() => (window as any).opened.find((url: string) => url.includes('uri=wc'))) as string;
      expect(link).toMatch(/metamask/);
      await phone.pair(decodeURIComponent(link.match(/uri=([^&]+)/)![1]));
      const short = `${wallet.address.slice(0, 6)}…${wallet.address.slice(-4)}`;
      try { await expect.poll(() => page.locator(`#content-${tab}`).innerText(), { timeout: 45_000 }).toContain(short); }
      finally { await page.locator(`#content-${tab}`).getByRole('button', { name: button, exact: true }).last().scrollIntoViewIfNeeded({ timeout: 500 }).catch(() => {}); await shot('connected'); console.log(`[${tab}] wallet was asked: ${phone.asked.join(', ')}`); }
      expect(phone.asked.includes('wallet_addEthereumChain')).toBe(!has);
      expect(await page.locator(`#content-${tab} [role=alert]`).count()).toBe(0);
      // Leaving in the wallet app is noticed by the page.
      await phone.leave();
      await expect.poll(() => page.locator(`#content-${tab} [role=alert]`).innerText(), { timeout: 20_000 }).toMatch(/Wallet or network changed/);
    } finally { await context.close(); await phone.close(); }
  }, 150_000);
});
