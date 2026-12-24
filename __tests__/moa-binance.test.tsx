// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPinnedVerifier } from '@zkproofport-app/sdk';
import { BINANCE_ATTESTATION_PUBLIC_INPUT_LAYOUT as BINANCE } from '@zkproofport-app/core';
import CircuitDemo from '../app/components/CircuitDemo';
import { demoById } from '../lib/demo-catalog';
import { cardScope } from '../lib/demo-scopes';
import { networkName, verifierLink } from '../lib/demo-policy';
import { DEMO_OPRF_DOMAIN } from '../lib/oprf';
import { cardResult, field } from './fixtures/card-proofs';

/**
 * The Moa tab (binance_attestation) through the shared credential flow. The
 * relay is the boundary. `real` in the last block uses the published SDK's own
 * verification instead of a stand-in.
 */
const external = vi.hoisted(() => ({ create: vi.fn(), qr: vi.fn(), wait: vi.fn(), onchain: vi.fn(), offchain: vi.fn() }));
vi.mock('../lib/sdk', async importOriginal => ({
  real: await importOriginal<typeof import('../lib/sdk')>(),
  createSDK: () => ({ createRelayRequest: external.create, generateQRCode: external.qr, waitForProof: external.wait, disconnect: () => {} }),
  createVerifierSDK: () => ({ verifyResponseOnChain: external.onchain, verifyResponseOffChain: external.offchain }),
}));

const REQUEST_ID = '0b6f4c1e-8f5a-4d2b-9c3e-7a1d2f3b4c5d';
const PINNED = getPinnedVerifier('binance_attestation', 97).address;
const scope = cardScope('binance');
let host: HTMLDivElement;
let root: Root;

const amount = () => host.querySelector('#moa-amount') as HTMLInputElement;
const button = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === text) as HTMLButtonElement;
const alert = () => host.querySelector('[role="alert"]')?.textContent ?? '';
async function submit() {
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
}
async function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(amount(), value); amount().dispatchEvent(new Event('input', { bubbles: true })); });
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  external.create.mockResolvedValue({ requestId: REQUEST_ID, deepLink: 'zkproofport://proof-request?test=1' });
  external.wait.mockImplementation(async () => cardResult('binance', REQUEST_ID, scope));
  external.qr.mockResolvedValue('data:image/png;base64,test');
  external.onchain.mockResolvedValue({ valid: true });
  external.offchain.mockResolvedValue({ valid: true });
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<CircuitDemo demo={demoById('binance')!} />); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); }); host.remove(); vi.unstubAllGlobals();
});

describe('Moa: a sale for wallets that hold a BABT', () => {
  it('shows its own screen, with orders locked', () => {
    expect(host.querySelector('.experience-wordmark')?.textContent).toBe('Moa');
    expect(amount().disabled).toBe(true);
    expect(button('Place example order').disabled).toBe(true);
    expect(host.textContent).toContain('Orders open after your proof passes.');
  });

  it('requests binance_attestation with the scope and OPRF domain, nothing else', async () => {
    await submit();
    expect(external.create).toHaveBeenCalledTimes(1);
    const [circuit, inputs, options] = external.create.mock.calls[0];
    expect(circuit).toBe('binance_attestation');
    expect(inputs).toEqual({ scope, oprfDomain: DEMO_OPRF_DOMAIN });
    expect(options).toMatchObject({ dappName: 'Moa' });
    expect(options).not.toHaveProperty('returnScheme');
  });

  it.each([['Onchain', 'onchain'], ['In browser', 'offchain']] as const)('%s verification opens orders', async (label, path) => {
    await submit();
    await act(async () => { button(label).click(); });
    await act(async () => { button('Verify proof').click(); });
    const told = path === 'onchain' ? external.onchain.mock.calls[0][2] : external.offchain.mock.calls[0][1];
    expect(told).toEqual({ request: { scope, requestId: REQUEST_ID, oprfDomain: DEMO_OPRF_DOMAIN } });
    expect(amount().disabled).toBe(false);
    for (const bad of ['', '   ', '0', '-1', '1.5', '1001', '2000', '1e3', '백', '<b>1</b>', '%', '9'.repeat(400)]) {
      await type(bad);
      expect(button('Place example order').disabled, JSON.stringify(bad)).toBe(true);
    }
    for (const good of ['1', '999', ' 1000 ']) {
      await type(good);
      expect(button('Place example order').disabled, good).toBe(false);
    }
    await act(async () => { button('Place example order').click(); });
    expect(host.textContent).toContain('0 test USD');
    expect(host.textContent).toContain('Your example MOA1,000 MOA');
  });

  it('can order at once after the proof, and top up when the balance runs short', async () => {
    const press = (name: string) => act(async () => { button(name).click(); });
    expect(button('Get 1,000 test USD').disabled).toBe(true);
    await submit(); await press('Verify proof');
    expect(amount().value).toBe('100');
    expect(button('Place example order').disabled).toBe(false);
    await press('Place example order');
    expect(host.textContent).toContain('Example order for 100 MOA placed on this page. No payment was taken.');
    expect(host.textContent).toContain('Your example balance900 test USD');
    await type('901');
    expect(host.textContent).toContain('You need 1 more test USD.');
    expect(button('Place example order').disabled).toBe(true);
    await press('Get 1,000 test USD');
    expect(host.textContent).toContain('Your example balance1,900 test USD');
    await press('Place example order');
    expect(host.textContent).toContain('Your example balance999 test USD');
    expect(host.textContent).toContain('Your example MOA1,001 MOA');
  });

  it('a verification the SDK refuses keeps orders locked', async () => {
    await submit();
    external.onchain.mockResolvedValue({ valid: false, error: 'The proof is stale.' });
    await act(async () => { button('Verify proof').click(); });
    expect(alert()).toContain('The proof is stale.');
    expect(amount().disabled).toBe(true);
  });

  it.each([
    ['another issuer list', (r: ReturnType<typeof cardResult>) => { r.publicInputs![BINANCE.MERKLE_ROOT_START] = field(0); }, /issuer/],
    ['another scope', (r: ReturnType<typeof cardResult>) => { r.publicInputs![BINANCE.SCOPE] = field(7); }, /requested session/],
    ['a missing input', (r: ReturnType<typeof cardResult>) => { r.publicInputs!.pop(); }, /public-input format/],
    ['the token chain instead of the verifier chain', (r: ReturnType<typeof cardResult>) => { r.chainId = 56; }, /configured verifier/],
    ['another contract', (r: ReturnType<typeof cardResult>) => { r.verifierAddress = '0x' + '22'.repeat(20); }, /configured verifier/],
    ['another circuit', (r: ReturnType<typeof cardResult>) => { r.circuit = 'coinbase_attestation'; }, /different demo request/],
  ] as const)('refuses a proof with %s before any verify button', async (_name, change, message) => {
    external.wait.mockImplementation(async () => { const r = cardResult('binance', REQUEST_ID, scope); change(r); return r; });
    await submit();
    expect(alert()).toMatch(message);
    expect(button('Verify proof')).toBeUndefined();
    expect(amount().disabled).toBe(true);
  });
});

describe('the verifier', () => {
  it('is named and linked on BSC testnet', () => {
    expect(networkName(97)).toBe('BSC testnet');
    expect(verifierLink(cardResult('binance', REQUEST_ID, scope) as Parameters<typeof verifierLink>[0])).toBe(`https://testnet.bscscan.com/address/${PINNED}`);
  });
  it("the published SDK is configured with core's contract on chain 97", async () => {
    const { real } = await import('../lib/sdk') as unknown as { real: typeof import('../lib/sdk') };
    const sdk = real.createVerifierSDK(cardResult('binance', REQUEST_ID, scope) as Parameters<typeof real.createVerifierSDK>[0]);
    expect(sdk.getVerifierAddress('binance_attestation')).toBe(PINNED);
    expect(sdk.getVerifierChainId('binance_attestation')).toBe(97);
  });
});
