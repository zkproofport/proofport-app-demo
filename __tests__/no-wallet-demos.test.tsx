// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GiwaDemo from '../app/components/GiwaDemo';
import SsiatDemo from '../app/components/SsiatDemo';
import MoaTab from '../app/components/MoaTab';

/** In a browser with no wallet, every demo with a transaction opens on its proof button. */
vi.mock('ethers', async importOriginal => {
  const ethers = await importOriginal<typeof import('ethers')>();
  return { ...ethers, JsonRpcProvider: class { getBlockNumber = async () => { throw new Error('offline'); }; destroy() {} }, Contract: class { constructor() { return new Proxy({}, { get: (_t, name) => name === 'then' ? undefined : async () => { throw new Error('offline'); } }); } } };
});
let host: HTMLDivElement, root: Root;
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); vi.unstubAllGlobals(); delete (window as { ethereum?: unknown }).ethereum; window.history.replaceState(null, '', '/'); });
const buttons = () => [...host.querySelectorAll('button')].map(b => b.textContent?.trim());

it.each([
  ['Gotgan', GiwaDemo, 'Generate eligibility proof', 'Connect operational wallet'],
  ['Ssiat', SsiatDemo, 'Prove faucet participation', 'Connect recipient wallet'],
  ['Moa', MoaTab, 'Prove with ZKProofport', 'Connect wallet'],
] as const)('%s: the proof button is there, no wallet button in front', async (_name, Demo, prove, connect) => {
  await act(async () => { root.render(<Demo />); });
  expect(buttons()).toContain(prove);
  expect(buttons()).not.toContain(connect);
  expect(buttons()).not.toContain('Connect wallet');
});
it.each([['Gotgan', GiwaDemo, 'Generate eligibility proof', 'Connect operational wallet'], ['Ssiat', SsiatDemo, 'Prove faucet participation', 'Connect recipient wallet']] as const)(
  '%s beside a browser wallet: connects it, or goes on without it', async (_name, Demo, prove, connect) => {
    Object.assign(window, { ethereum: { request: vi.fn(), on: vi.fn(), removeListener: vi.fn() } });
    await act(async () => { root.render(<Demo />); });
    expect(buttons()).toContain(connect);
    await act(async () => { [...host.querySelectorAll('button')].find(b => b.textContent === 'Continue with a test wallet')!.click(); });
    expect(buttons()).toContain(prove);
    // The browser's wallet switching accounts or networks does not touch a demo on the test wallet.
    const listeners = (window as unknown as { ethereum: { on: ReturnType<typeof vi.fn> } }).ethereum.on.mock.calls;
    expect(listeners.length).toBeGreaterThan(0);
    await act(async () => { listeners.forEach(([, changed]) => changed()); });
    expect(buttons()).toContain(prove);
  });
it.each([['&proof=1', 'Get verified'], ['&sale=1', 'Connect wallet']])('Moa keeps its other page %s', async (query, name) => {
  Object.assign(window, { ethereum: { request: vi.fn(), on: vi.fn(), removeListener: vi.fn() } });
  window.history.replaceState(null, '', `/?tab=binance${query}`);
  await act(async () => { root.render(<MoaTab />); });
  expect(buttons()).toContain(name);
});
