// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Transaction, verifyMessage, verifyTypedData } from 'ethers';
import { createPageWallet } from '../lib/page-wallet';
import { openPageWallet, resetWalletConnection, startsOnPageWallet } from '../lib/wallet-connection';
import { GIWA_WALLET_PARAMS as GIWA } from '../lib/giwa-vault';
import { BSC_TESTNET_WALLET_PARAMS as BSC } from '../lib/moa-sale';

const TO = '0x1111111111111111111111111111111111111111';
let balance: bigint, feeStatus: number, sent: Transaction[], asked: string[], count: number;
beforeEach(() => {
  localStorage.clear(); resetWalletConnection();
  balance = BigInt(0); feeStatus = 200; sent = []; asked = []; count = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    if (url === '/api/test-fee') {
      asked.push(`fee ${body.chainId} ${body.address}`);
      if (feeStatus === 200) balance = BigInt(10) ** BigInt(16);
      return { ok: feeStatus === 200, json: async () => ({ error: 'Fees are used up.' }) };
    }
    asked.push(body.method);
    const answers: Record<string, () => unknown> = {
      eth_getBalance: () => '0x' + balance.toString(16), eth_estimateGas: () => '0x186a0', eth_gasPrice: () => '0xf4240',
      eth_getTransactionCount: () => '0x' + count.toString(16), eth_blockNumber: () => '0x10',
      eth_sendRawTransaction: () => { sent.push(Transaction.from(body.params[0])); return sent.at(-1)!.hash; },
    };
    if (!answers[body.method]) return { ok: true, json: async () => ({ error: { code: -32601, message: 'no such method', data: '0x12' } }) };
    return { ok: true, json: async () => ({ result: answers[body.method]() }) };
  }));
});
afterEach(() => { vi.unstubAllGlobals(); delete (window as { ethereum?: unknown }).ethereum; window.history.replaceState(null, '', '/'); });

describe("the page's own test wallet", () => {
  it('stays the same wallet on the next visit and on both testnets', () => {
    expect(createPageWallet(BSC).account).toBe(createPageWallet(GIWA).account);
  });
  it.each(['', '0x12', '<script>', '0x' + 'g'.repeat(64)])('replaces a broken saved key %j', saved => {
    localStorage.setItem('zkproofport-demo-test-wallet', saved);
    expect(createPageWallet(GIWA).account).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });
  it('works without storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    expect(createPageWallet(GIWA).account).toBe(createPageWallet(BSC).account);
    vi.restoreAllMocks();
  });
  it('takes the subscriptions the encryption SDK makes on every wallet', () => {
    const wallet = createPageWallet(BSC);
    for (const name of ['on', 'removeListener'] as const) expect(() => wallet[name]('accountsChanged', () => {})).not.toThrow();
  });
  it('never opens on a real network', () => {
    expect(() => createPageWallet({ ...BSC, chainId: '0x38' })).toThrow(/does not work on chain 56/);
  });
  it('has its fee covered once, then sends with rising nonces even from a trailing server', async () => {
    const wallet = createPageWallet(GIWA);
    const send = () => wallet.request({ method: 'eth_sendTransaction', params: [{ from: wallet.account, to: TO, data: '0x1234', chainId: '0x164ce' }] });
    await Promise.all([send(), send()]);
    expect(asked.filter(name => name.startsWith('fee'))).toEqual([`fee 91342 ${wallet.account}`]);
    expect(sent.map(tx => [tx.nonce, tx.from, tx.to, tx.data, Number(tx.chainId)])).toEqual([[0, wallet.account, TO, '0x1234', 91342], [1, wallet.account, TO, '0x1234', 91342]]);
  });
  it('a send whose answer was lost, and whose repeat is refused as known, counts as sent', async () => {
    const answer = vi.mocked(fetch).getMockImplementation()!;
    let sends = 0, known: string | null = null;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const body = JSON.parse(String(init!.body));
      if (body.method === 'eth_sendRawTransaction') {
        known = Transaction.from(body.params[0]).hash;
        if (sends++ === 0) throw new TypeError('Load failed');
        return { ok: true, json: async () => ({ error: { code: -32000, message: 'already known' } }) } as Response;
      }
      if (body.method === 'eth_getTransactionByHash') return { ok: true, json: async () => ({ result: body.params[0] === known ? { hash: known } : null }) } as Response;
      return answer(url, init);
    });
    const wallet = createPageWallet(GIWA);
    const hash = await wallet.request({ method: 'eth_sendTransaction', params: [{ to: TO }] });
    expect(hash).toBe(known);
    expect(sends).toBe(2);
  });
  it('sends nothing when the fee is refused, and says why', async () => {
    feeStatus = 429;
    const wallet = createPageWallet(GIWA);
    await expect(wallet.request({ method: 'eth_sendTransaction', params: [{ to: TO }] })).rejects.toThrow('Fees are used up.');
    expect(sent).toEqual([]);
  });
  it('refuses another chain and another sender', async () => {
    const wallet = createPageWallet(GIWA);
    await expect(wallet.request({ method: 'eth_sendTransaction', params: [{ to: TO, chainId: '0x1' }] })).rejects.toThrow(/must target/);
    await expect(wallet.request({ method: 'eth_sendTransaction', params: [{ to: TO, from: TO }] })).rejects.toThrow(/another wallet/);
    expect(sent).toEqual([]);
  });
  it('signs messages and typed data as itself, and passes a revert through with its data', async () => {
    const wallet = createPageWallet(BSC);
    expect(verifyMessage('안녕', await wallet.request({ method: 'personal_sign', params: ['안녕', wallet.account] }) as string)).toBe(wallet.account);
    const types = { Buy: [{ name: 'buyer', type: 'address' }] }, domain = { name: 'Moa', chainId: 97 }, message = { buyer: TO };
    const typed = JSON.stringify({ domain, primaryType: 'Buy', message, types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }], ...types } });
    const signature = await wallet.request({ method: 'eth_signTypedData_v4', params: [wallet.account, typed] }) as string;
    expect(verifyTypedData(domain, types, message, signature)).toBe(wallet.account);
    await expect(wallet.request({ method: 'eth_call', params: [] })).rejects.toMatchObject({ code: -32601, data: '0x12' });
  });
});

describe('which wallet a demo uses', () => {
  const injected = { request: vi.fn(async ({ method }: { method: string }) => method === 'eth_chainId' ? GIWA.chainId : [TO]), on: vi.fn(), removeListener: vi.fn() };
  it('starts on the test wallet only when the browser has none and no wallet app was asked for', () => {
    expect(startsOnPageWallet()).toBe(true);
    window.history.replaceState(null, '', '/?wallet=app');
    expect(startsOnPageWallet()).toBe(false);
    window.history.replaceState(null, '', '/');
    Object.assign(window, { ethereum: injected });
    expect(startsOnPageWallet()).toBe(false);
  });
  it('two demos on different networks each keep their own', async () => {
    const [giwa, bsc] = [openPageWallet(GIWA), openPageWallet(BSC)];
    expect(giwa.account).toBe(bsc.account);
    expect([await giwa.request({ method: 'eth_chainId' }), await bsc.request({ method: 'eth_chainId' })].map(Number)).toEqual([91342, 97]);
  });
});
