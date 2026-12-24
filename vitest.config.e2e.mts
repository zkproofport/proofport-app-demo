import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export const SSIAT_CLAIM_E2E = 'e2e/ssiat-claim.test.ts';
export const MOA_E2E = ['e2e/moa-sale.test.ts', 'e2e/moa-sale-browser.test.ts', 'e2e/moa-live.test.ts'];
/** Spends the demo's testnet fee wallet: scripts/test-wallet-live-e2e.sh. */
export const TEST_WALLET_LIVE_E2E = 'e2e/test-wallet-live.test.ts';

/**
 * The tests that need a relay answering over HTTP.
 *
 * Kept out of `npm test` because a machine with no relay would fail them for a
 * reason that says nothing about the code. `npm run test:e2e` runs them, and
 * names the relay it is talking to.
 *
 * `e2e/ssiat-claim.test.ts` is excluded: it is a real claim that waits for a
 * person to approve a proof on a phone and needs a funded recipient key, so it
 * refuses to load without SSIAT_E2E_* and failed every plain `npm run test:e2e`
 * run. It has its own command, `npm run test:e2e:ssiat-claim`
 * (vitest.config.ssiat-claim.mts).
 *
 * The Moa files need local chains, not a relay: `npm run test:e2e:moa`
 * (scripts/moa-local-e2e.sh) starts them. `e2e/moa-live.test.ts` spends testnet
 * BNB and has its own command, scripts/moa-live-e2e.sh.
 */
export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('.', import.meta.url)) } },
  oxc: { jsx: { runtime: 'automatic', importSource: 'react' } },
  test: { environment: 'node', include: ['e2e/**/*.test.ts'], exclude: ['**/node_modules/**', SSIAT_CLAIM_E2E, TEST_WALLET_LIVE_E2E, ...MOA_E2E] },
});
