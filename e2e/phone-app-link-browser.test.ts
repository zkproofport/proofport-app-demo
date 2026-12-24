/**
 * Every demo, in a phone browser that carries no
 * wallet, on the running demo (DEMO_URL): one button and the page hands over a
 * link that opens the ZKProofport app. Nothing may stand before that button;
 * a wallet step once did in Moa, and no phone could get past it.
 *
 * Makes one real relay request per demo. Needs
 * `npx playwright-core install chromium-headless-shell`.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { chromium, devices, type Browser } from 'playwright-core';

const target = process.env.DEMO_URL;
if (!target) throw new Error('DEMO_URL is required, such as http://localhost:3300.');
const shots = process.env.DEMO_E2E_SCREENSHOT_DIR || mkdtempSync(path.join(tmpdir(), 'phone-app-link-'));
mkdirSync(shots, { recursive: true });
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); console.log(`[phone-app-link] screenshots: ${shots}`); });

/** The relay takes 10 proof requests a minute from one address (proofport-relay/src/app.ts); stay below it. */
const started: number[] = [];
beforeEach(async () => {
  const oldest = started.at(-9);
  if (oldest !== undefined) await new Promise(resolve => setTimeout(resolve, Math.max(0, oldest + 61_000 - Date.now())));
  started.push(Date.now());
}, 70_000);

it.each([
  ['giwa', 'iPhone 15', 'giwa_attestation', 'Generate eligibility proof', 'Open ZKProofport'],
  ['giwa', 'Pixel 7', 'giwa_attestation', 'Generate eligibility proof', 'Open ZKProofport'],
  ['ssiat', 'iPhone 15', 'dojang_playground', 'Prove faucet participation', 'Open ZKProofport'],
  ['ssiat', 'Pixel 7', 'dojang_playground', 'Prove faucet participation', 'Open ZKProofport'],
  ['binance', 'iPhone 15', 'binance_attestation', 'Prove with ZKProofport', 'Open ZKProofport'],
  ['binance', 'Pixel 7', 'binance_attestation', 'Prove with ZKProofport', 'Open ZKProofport'],
  ['binance&proof=1', 'iPhone 15', 'binance_attestation', 'Get verified', 'Open app'],
  ['passport', 'iPhone 15', 'human_passport_score', 'Get verified', 'Open app'],
  ['kyc', 'iPhone 15', 'coinbase_attestation', 'Get verified', 'Open app'],
  ['country', 'iPhone 15', 'coinbase_country_attestation', 'Get verified', 'Open app'],
  ['email', 'iPhone 15', 'oidc_domain_attestation', 'Get verified', 'Open app'],
])('%s on %s: one button, then the app', async (query, device, circuit, start, link) => {
  const context = await browser.newContext({ ...devices[device] });
  try {
    const page = await context.newPage();
    const asked: string[] = [];
    page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/api/v1/proof/request')) asked.push(request.postDataJSON().circuitId); });
    await page.goto(`${new URL(target).origin}/?tab=${query}`);
    const tab = query.split('&')[0];
    const screen = page.locator(`#content-${tab}`);
    await screen.getByRole('button', { name: start, exact: true }).click();
    const open = screen.getByRole('link', { name: link, exact: true });
    await open.waitFor({ timeout: 40_000 });
    await open.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, `${query.replace(/\W+/g, '-')}-${device.replace(/ /g, '-')}.png`) });
    expect(await open.getAttribute('href')).toMatch(/^zkproofport:\/\/proof-request\?/);
    expect(asked).toEqual([circuit]);
    expect(await screen.locator('[role=alert]').count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally { await context.close(); }
}, 90_000);
