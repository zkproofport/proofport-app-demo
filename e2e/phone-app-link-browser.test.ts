/**
 * The demos that only ask for a proof, in a phone browser that carries no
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
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, devices, type Browser } from 'playwright-core';

const target = process.env.DEMO_URL;
if (!target) throw new Error('DEMO_URL is required, such as http://localhost:3300.');
const shots = process.env.DEMO_E2E_SCREENSHOT_DIR || mkdtempSync(path.join(tmpdir(), 'phone-app-link-'));
mkdirSync(shots, { recursive: true });
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); console.log(`[phone-app-link] screenshots: ${shots}`); });

it.each([
  ['binance', 'iPhone 15', 'binance_attestation'],
  ['binance', 'Pixel 7', 'binance_attestation'],
  ['passport', 'iPhone 15', 'human_passport_score'],
  ['kyc', 'iPhone 15', 'coinbase_attestation'],
  ['country', 'iPhone 15', 'coinbase_country_attestation'],
  ['email', 'iPhone 15', 'oidc_domain_attestation'],
])('%s on %s: one button, then the app', async (tab, device, circuit) => {
  const context = await browser.newContext({ ...devices[device] });
  try {
    const page = await context.newPage();
    const asked: string[] = [];
    page.on('request', request => { if (request.method() === 'POST' && request.url().endsWith('/api/v1/proof/request')) asked.push(request.postDataJSON().circuitId); });
    await page.goto(`${new URL(target).origin}/?tab=${tab}`);
    const screen = page.locator(`#content-${tab}`);
    await screen.getByRole('button', { name: 'Get verified', exact: true }).click();
    const open = screen.getByRole('link', { name: 'Open app', exact: true });
    await open.waitFor({ timeout: 40_000 });
    await open.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(shots, `${tab}-${device.replace(/ /g, '-')}.png`) });
    expect(await open.getAttribute('href')).toMatch(/^zkproofport:\/\/proof-request\?/);
    expect(asked).toEqual([circuit]);
    expect(await screen.locator('[role=alert]').count()).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally { await context.close(); }
}, 90_000);
