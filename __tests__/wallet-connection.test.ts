// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { activeWallet, openWallet, resetWalletConnection, walletApp, watchWallet } from '../lib/wallet-connection';
import { BSC_TESTNET_WALLET_PARAMS as CHAIN } from '../lib/moa-sale';

/**
 * Connecting a wallet in a browser that has one, and in one that does not.
 * WalletConnect itself is replaced here; e2e/phone-wallet-browser.test.ts pairs for real.
 */
const x = vi.hoisted(() => ({ init: vi.fn() }));
vi.mock('../lib/walletconnect-provider', () => ({ DemoEthereumProvider: { init: x.init } }));
const ACCOUNT = '0x1111111111111111111111111111111111111111', OTHER = '0x2222222222222222222222222222222222222222';
const refusal = (code: number | undefined, message: string) => Object.assign(new Error(message), code === undefined ? {} : { code });

class Remote extends EventEmitter {
  session: object | undefined; chainId = 1; accounts: string[] = [];
  known = new Set([1, 97]); asked: string[] = [];
  switchError = refusal(-32603, 'Unrecognized chain ID'); addError: Error | null = null;
  connect = vi.fn(async () => { this.session = {}; this.accounts = [ACCOUNT]; this.emit('accountsChanged'); this.emit('chainChanged'); });
  disconnect = vi.fn(async () => { this.session = undefined; });
  request = vi.fn(async ({ method, params }: { method: string; params?: any[] }) => {
    this.asked.push(method);
    if (method === 'eth_chainId') return this.chainId;
    if (method === 'eth_accounts') return this.accounts;
    if (method === 'wallet_switchEthereumChain') {
      if (!this.known.has(Number(params![0].chainId))) throw this.switchError;
      this.chainId = Number(params![0].chainId); this.emit('chainChanged'); return null;
    }
    if (method === 'wallet_addEthereumChain') { if (this.addError) throw this.addError; this.known.add(Number(params![0].chainId)); return null; }
    throw new Error(`Unexpected ${method}`);
  });
}
let remote: Remote;
beforeEach(() => {
  resetWalletConnection(); localStorage.clear();
  delete (window as { ethereum?: unknown }).ethereum;
  remote = new Remote(); x.init.mockReset(); x.init.mockImplementation(async () => remote);
});

describe('a browser with its own wallet', () => {
  it('uses that wallet and never starts WalletConnect', async () => {
    const own = { request: vi.fn(async ({ method }: { method: string }) => method === 'eth_chainId' ? '0x61' : [ACCOUNT]), on: vi.fn(), removeListener: vi.fn() };
    Object.assign(window, { ethereum: own });
    const changed = vi.fn(); const stop = watchWallet(changed);
    expect(await openWallet(CHAIN)).toBe(own);
    expect(activeWallet()).toBe(own);
    expect(own.on.mock.calls.map(([event]) => event)).toEqual(['accountsChanged', 'chainChanged']);
    stop(); expect(own.removeListener).toHaveBeenCalledTimes(2);
    expect(x.init).not.toHaveBeenCalled();
  });
  it('does not add a network after an unnamed failure', async () => {
    const own = { request: vi.fn(async ({ method }: { method: string }) => { if (method === 'eth_chainId') return '0x1'; if (method === 'wallet_switchEthereumChain') throw refusal(-32603, 'busy'); return [ACCOUNT]; }) };
    Object.assign(window, { ethereum: own });
    await expect(openWallet(CHAIN)).rejects.toThrow('busy');
    expect(own.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: 'wallet_addEthereumChain' }));
  });
});

describe('a browser with no wallet', () => {
  it('connects a wallet app, offering the demo network first, and moves it there', async () => {
    const changed = vi.fn(); watchWallet(changed);
    expect(activeWallet()).toBeUndefined();
    expect(await openWallet(CHAIN)).toBe(remote);
    expect(x.init.mock.calls[0][0]).toMatchObject({ showQrModal: true, optionalChains: [97, 1], rpcMap: { 97: CHAIN.rpcUrls[0] } });
    expect(activeWallet()).toBe(remote);
    expect(remote.asked).not.toContain('wallet_addEthereumChain');
    // The connection's own events are not a change of wallet.
    expect(changed).not.toHaveBeenCalled();
  });
  it.each([[-32603], [4902], [undefined]])('adds the network when the wallet answers a switch with code %s', async code => {
    remote.known = new Set([1]); remote.switchError = refusal(code, 'Unrecognized chain ID');
    await openWallet(CHAIN);
    expect(remote.asked).toContain('wallet_addEthereumChain');
    expect(remote.chainId).toBe(97);
  });
  it.each([4001, 5000, 5001, 5002])('takes a refusal (%s) as final and starts afresh next time', async code => {
    remote.known = new Set([1]); remote.switchError = refusal(code, 'User rejected');
    await expect(openWallet(CHAIN)).rejects.toThrow('User rejected');
    expect(remote.asked).not.toContain('wallet_addEthereumChain');
    expect(remote.disconnect).toHaveBeenCalled(); expect(activeWallet()).toBeUndefined();
  });
  it('says so when the wallet app is closed without connecting, and can be tried again', async () => {
    remote.connect.mockRejectedValueOnce(new Error('Connection request reset. Please try again.'));
    await expect(openWallet(CHAIN)).rejects.toThrow('Connection request reset');
    expect(activeWallet()).toBeUndefined();
    expect(await openWallet(CHAIN)).toBe(remote);
    expect(x.init).toHaveBeenCalledTimes(1);
  });
  it('starts WalletConnect again after it failed to load', async () => {
    x.init.mockRejectedValueOnce(new Error('offline'));
    await expect(openWallet(CHAIN)).rejects.toThrow('offline');
    expect(await openWallet(CHAIN)).toBe(remote);
  });
  it('reuses a session kept from an earlier visit', async () => {
    remote.session = {}; remote.accounts = [ACCOUNT];
    await openWallet(CHAIN);
    expect(remote.connect).not.toHaveBeenCalled();
  });
  it('waits for the account of a network just added, and names the network when none comes', async () => {
    vi.useFakeTimers();
    try {
      remote.connect.mockImplementation(async () => { remote.session = {}; setTimeout(() => { remote.accounts = [ACCOUNT]; }, 1000); });
      const opening = openWallet(CHAIN); await vi.advanceTimersByTimeAsync(1500);
      expect(await opening).toBe(remote);
      await remote.disconnect(); remote.accounts = [];
      remote.connect.mockImplementation(async () => { remote.session = {}; });
      const failing = expect(openWallet(CHAIN)).rejects.toThrow('BNB Smart Chain Testnet');
      await vi.advanceTimersByTimeAsync(6000); await failing;
    } finally { vi.useRealTimers(); }
  });
  it.each([
    ['another account', () => { remote.accounts = [OTHER]; remote.emit('accountsChanged'); }],
    ['another network', () => { remote.chainId = 1; remote.emit('chainChanged'); }],
    ['the wallet disconnecting', () => { remote.session = undefined; remote.emit('disconnect'); }],
  ])('reports %s once, and only while watched', async (_name, change) => {
    const changed = vi.fn(), gone = vi.fn(); watchWallet(changed); watchWallet(gone)();
    await openWallet(CHAIN);
    remote.emit('accountsChanged'); expect(changed).not.toHaveBeenCalled();
    change(); change();
    expect(changed).toHaveBeenCalledTimes(1); expect(gone).not.toHaveBeenCalled();
    expect(activeWallet()).toBeUndefined();
  });
});

describe('the link to the wallet app', () => {
  const choose = (value: string) => localStorage.setItem('WALLETCONNECT_DEEPLINK_CHOICE', value);
  it('names the app that was chosen, only while connected', async () => {
    choose(JSON.stringify({ name: 'MetaMask', href: 'metamask://' }));
    expect(walletApp()).toBeNull();
    await openWallet(CHAIN);
    expect(walletApp()).toEqual({ name: 'MetaMask', href: 'metamask://' });
  });
  it.each(['', 'not json', 'null', '{"name":"x"}', '{"name":1,"href":"a://"}', '{"name":"x","href":"javascript:alert(1)"}', '{"name":"x","href":" data:text/html,x"}'])('offers nothing for %j', async value => {
    await openWallet(CHAIN); choose(value);
    expect(walletApp()).toBeNull();
  });
});
