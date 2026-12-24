/**
 * The page's own test wallet on the real testnets, in a phone browser that
 * carries no wallet: the running demo (DEMO_URL) covers its network fee, and
 * the top-ups of Gotgan and Moa are mined. The proof itself needs a phone.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, devices, type Browser } from 'playwright-core';

const target = process.env.DEMO_URL;
if (!target) throw new Error('DEMO_URL is required. Run scripts/test-wallet-live-e2e.sh <url>.');
const shots = process.env.DEMO_E2E_SCREENSHOT_DIR || mkdtempSync(path.join(tmpdir(), 'test-wallet-'));
mkdirSync(shots, { recursive: true });
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterAll(async () => { await browser?.close(); console.log(`[test-wallet-live] screenshots: ${shots}`); });

it.concurrent.each([
  ['giwa', 'Get test dKRW', /Wallet balance\s*100,000(\.00)?\s*dKRW/],
  ['binance', 'Get 1,000 test USD', /1,000 test USD added\./],
] as const)('%s: %s, with fees covered', async (tab, name, done) => {
  const context = await browser.newContext({ ...devices['iPhone 15'] });
  try {
    const page = await context.newPage();
    const fees: number[] = [];
    page.on('response', response => { if (response.url().endsWith('/api/test-fee')) fees.push(response.status()); });
    await page.goto(`${new URL(target).origin}/?tab=${tab}`);
    const screen = page.locator(`#content-${tab}`);
    await screen.getByRole('button', { name, exact: true }).click({ timeout: 60_000 });
    try { await expect.poll(async () => { const alert = screen.locator('[role=alert]'); if (await alert.count()) throw new Error(await alert.first().innerText()); return screen.innerText(); }, { timeout: 150_000 }).toMatch(done); }
    finally { await page.screenshot({ path: path.join(shots, `${tab}.png`), fullPage: true }); }
    expect(fees).toEqual([200]);
  } finally { await context.close(); }
}, 200_000);
