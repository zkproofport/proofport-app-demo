// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { Interface, TypedDataEncoder, ZeroHash } from 'ethers';
import { getPinnedOprfKeyHash, getPinnedVerifier, type RelayProofResult } from '@zkproofport-app/sdk';
import MoaDemo from '../app/components/MoaDemo';
import { MOA_LIMIT, MOA_SALE_ABI, MOA_VERIFIERS, expectedMoaScope } from '../lib/moa-sale';
import { networkName, verifierLink } from '../lib/demo-policy';
import { DEMO_OPRF_DOMAIN } from '../lib/oprf';
import { cardResult } from './fixtures/card-proofs';
import { buyAction, MOA_SIGNER_ROOT, MOA_TEST_BUYER as BUYER, MOA_TEST_NULLIFIER, MOA_TEST_SALE as SALE, moaResult } from './fixtures/moa';

/**
 * The Moa tab, driven through its screen. Only the relay, the RPC and wallet
 * transport, and the encryption service are replaced; the matrix is in
 * moa-sale.test.ts, and this file covers what depends on order and time.
 */
const TOKEN = '0x3333333333333333333333333333333333333333';
const USD = '0x4444444444444444444444444444444444444444';
const CASH = '0x5555555555555555555555555555555555555555';
const OTHER = '0x6666666666666666666666666666666666666666';
const H = { moa: '0x' + 'a1'.repeat(32), usd: '0x' + 'a2'.repeat(32), total: '0x' + 'a3'.repeat(32), paid: '0x' + 'a4'.repeat(32), input: '0x' + 'a5'.repeat(32) };
type Call = (...args: any[]) => Promise<any>;
const B = (value: number) => BigInt(value);

const x = vi.hoisted(() => ({
  sale: '' as string, reads: {} as Record<string, Mock<Call>>, sends: {} as Record<string, Mock<Call>>, order: [] as string[],
  create: vi.fn(), poll: vi.fn(), qr: vi.fn(), block: vi.fn(), encrypt: vi.fn(), reveal: vi.fn(), open: vi.fn(), close: vi.fn(), walletConnect: vi.fn(),
}));
vi.mock('../lib/moa-sale', async importOriginal => {
  const lib = await importOriginal<typeof import('../lib/moa-sale')>();
  return { ...lib, moaSaleAddress: () => lib.moaSaleAddress(x.sale) };
});
vi.mock('../lib/moa-encryption', async importOriginal => ({ ...await importOriginal<object>(), openMoaEncryption: x.open }));
vi.mock('../lib/walletconnect-provider', () => ({ DemoEthereumProvider: { init: x.walletConnect } }));
vi.mock('../lib/sdk', async importOriginal => ({
  real: await importOriginal<typeof import('../lib/sdk')>(),
  createSDK: () => ({ createRelayRequest: x.create, pollResult: x.poll, generateQRCode: x.qr, disconnect: () => {} }),
}));
vi.mock('ethers', async importOriginal => {
  const ethers = await importOriginal<typeof import('ethers')>();
  return { ...ethers,
    JsonRpcProvider: class { getBlockNumber = x.block; destroy() {} },
    BrowserProvider: class { async getSigner(account: string) { return { account }; } },
    Contract: class {
      constructor(address: string, _abi: unknown, runner: { account?: string }) {
        return new Proxy({}, { get: (_target, name) => typeof name !== 'string' || name === 'then' ? undefined : (...args: unknown[]) => {
          const key = `${address}.${name}`;
          const table = runner.account ? x.sends : x.reads;
          x.order.push(runner.account ? `send ${name}` : `read ${name}`);
          if (!table[key]) throw new Error(`Unexpected ${runner.account ? 'transaction' : 'read'} ${key}`);
          return table[key](...args);
        } });
      }
    },
  };
});

const abi = new Interface(MOA_SALE_ABI);
const revert = (name: string, args: unknown[] = []) => Object.assign(new Error('execution reverted'), { data: abi.encodeErrorResult(name, args) });
const scope = expectedMoaScope(SALE, B(3));
let nonce = 0;
const tx = (extra: object = {}) => { const hash = '0x' + (++nonce).toString(16).padStart(64, '0'); return { hash, wait: async () => ({ hash, status: 1, blockNumber: 100, logs: [], ...extra }) }; };
const purchaseLog = (buyer = BUYER) => ({ address: SALE, ...abi.encodeEventLog('Purchased', [B(3), MOA_TEST_NULLIFIER, buyer, H.paid]) });

let host: HTMLDivElement;
let root: Root;
let wallet: { chain: string; accounts: string[]; request: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; removeListener: ReturnType<typeof vi.fn> };
let revealed: Record<string, bigint>;
const button = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim() === text) as HTMLButtonElement;
const alert = () => host.querySelector('[role="alert"]')?.textContent ?? '';
const text = () => host.textContent ?? '';
const input = () => host.querySelector('#moa-amount') as HTMLInputElement;
const press = async (label: string) => { expect(button(label), label).toBeTruthy(); await act(async () => { button(label).click(); }); };
async function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => { setter.call(input(), value); input().dispatchEvent(new Event('input', { bubbles: true })); });
}
async function buy(value: string) {
  await type(value);
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
}
const fire = (event: string) => act(async () => { wallet.on.mock.calls.filter(([name]) => name === event).forEach(([, listener]) => listener()); });
const connect = () => press('Connect wallet');
async function prove() { await connect(); await press('Prove with ZKProofport'); expect(text()).toContain('Proof accepted.'); }

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  x.sale = SALE; x.order.length = 0; nonce = 0;
  const action = buyAction();
  const answer = (value: unknown): Mock<Call> => vi.fn(async () => value);
  x.reads = {
    [`${SALE}.token`]: answer(TOKEN), [`${SALE}.usd`]: answer(USD), [`${SALE}.currentRound`]: answer(B(3)), [`${SALE}.roundEndsAt`]: answer(B(1800000000)),
    [`${SALE}.roundScope`]: answer(scope), [`${SALE}.domainSeparator`]: answer(TypedDataEncoder.hashDomain(action.domain)),
    [`${SALE}.buyActionHash`]: answer(TypedDataEncoder.hashStruct('Buy', action.types, action.message)), [`${SALE}.OPRF_DOMAIN`]: answer(DEMO_OPRF_DOMAIN),
    [`${SALE}.oprfKeyHash`]: answer(getPinnedOprfKeyHash('staging', 'binance_attestation')), [`${SALE}.verifierFor`]: vi.fn(async (variant: number) => MOA_VERIFIERS[variant]),
    [`${SALE}.signerRoot`]: answer(MOA_SIGNER_ROOT), [`${SALE}.LIMIT_PER_ROUND`]: answer(MOA_LIMIT), [`${SALE}.verifyBuyer`]: answer(MOA_TEST_NULLIFIER),
    [`${SALE}.purchasedBy`]: answer(ZeroHash), [`${SALE}.canReadPurchased`]: answer(true),
    [`${TOKEN}.confidentialBalanceOf`]: answer(H.moa), [`${USD}.confidentialBalanceOf`]: answer(H.usd), [`${USD}.isOperator`]: answer(false),
    [`${USD}.underlying`]: answer(CASH), [`${CASH}.balanceOf`]: answer(B(0)), [`${CASH}.allowance`]: answer(B(0)),
  };
  x.sends = {
    [`${CASH}.mint`]: vi.fn(async () => tx()), [`${CASH}.approve`]: vi.fn(async () => tx()), [`${USD}.wrap`]: vi.fn(async () => tx()),
    [`${USD}.setOperator`]: vi.fn(async () => tx()),
    [`${SALE}.buy`]: vi.fn(async () => { x.reads[`${SALE}.purchasedBy`] = answer(H.total); return tx({ logs: [purchaseLog()] }); }),
  };
  revealed = { [H.moa]: B(250e6), [H.usd]: B(750e6), [H.total]: B(250e6), [H.paid]: B(250e6), [ZeroHash]: B(0) };
  x.block.mockResolvedValue(100);
  x.encrypt.mockResolvedValue({ handle: H.input, inputProof: '0x0102' });
  x.reveal.mockImplementation(async (values: { handle: string }[]) => values.map(value => revealed[value.handle]));
  x.open.mockImplementation(async () => ({ encrypt: x.encrypt, reveal: x.reveal, close: x.close }));
  x.create.mockResolvedValue({ requestId: 'current-request', deepLink: 'zkproofport://proof-request?test=1' });
  x.qr.mockResolvedValue('data:image/png;base64,test');
  x.poll.mockImplementation(async () => moaResult(scope));
  wallet = { chain: '0x61', accounts: [BUYER], on: vi.fn(), removeListener: vi.fn(), request: vi.fn(async ({ method }: { method: string }) => {
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') return wallet.accounts;
    if (method === 'eth_chainId') return wallet.chain;
    if (method === 'wallet_switchEthereumChain') { wallet.chain = '0x61'; return null; }
    if (method === 'wallet_addEthereumChain') return null;
    throw new Error(`Unexpected wallet request ${method}`);
  }) };
  Object.defineProperty(window, 'ethereum', { configurable: true, value: wallet });
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<MoaDemo />); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); }); host.remove();
  delete (window as Window & { ethereum?: unknown }).ethereum;
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals(); vi.useRealTimers();
});

describe('before a purchase', () => {
  it('with no sale address, says the sale is closed and offers no wallet action', async () => {
    x.sale = '';
    await act(async () => { root.render(<MoaDemo key="closed" />); });
    expect(text()).toContain('The sale is closed');
    expect(button('Connect wallet')).toBeUndefined();
    expect(text()).not.toContain('MOA_SALE_ADDRESS');
  });
  it('says what it is: fictional, testnet, no value, and what stays public', () => {
    for (const words of ['Testnet demo', 'fictional brand, not affiliated with Binance', 'no value', 'buying wallet’s address', 'are public']) expect(text()).toContain(words);
    expect(text()).toContain('1,000 MOA a round');
  });
  it('without a wallet in the browser, reaches for a wallet app and says beside the button why it did not connect', async () => {
    delete (window as Window & { ethereum?: unknown }).ethereum;
    window.history.replaceState(null, '', '/?wallet=app');
    x.walletConnect.mockRejectedValue(new Error('Connection request reset. Please try again.'));
    await connect();
    expect(x.walletConnect).toHaveBeenCalledTimes(1);
    expect(alert()).toBe('Connection request reset. Please try again.');
    expect(button('Connect wallet').closest('li')!.contains(host.querySelector('[role="alert"]'))).toBe(true);
    expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);
  });
  it('on the Moa tab, starts at the proof with no wallet step, even beside a browser wallet', async () => {
    localStorage.clear();
    await act(async () => { root.render(<MoaDemo key="tab" testWallet />); });
    expect([...host.querySelectorAll('.moa-steps h3')].map(h => h.textContent?.replace(' (done)', ''))).toEqual(['Prove you completed Binance KYC', 'Get test USD', 'Buy MOA']);
    expect(button('Connect wallet')).toBeUndefined();
    expect(wallet.request).not.toHaveBeenCalled();
    x.poll.mockImplementation(() => new Promise(() => {}));
    const payer = JSON.parse(JSON.stringify(localStorage)) as Record<string, string>;
    expect(Object.values(payer)[0]).toMatch(/^0x[0-9a-f]{64}$/);
    const { Wallet } = await import('ethers');
    const buyer = new Wallet(Object.values(payer)[0]).address;
    const action = buyAction(buyer);
    x.reads[`${SALE}.buyActionHash`] = vi.fn(async () => TypedDataEncoder.hashStruct('Buy', action.types, action.message));
    await press('Prove with ZKProofport');
    expect(x.create.mock.calls[0][1].action.message.buyer).toBe(buyer);
    expect(host.querySelector('a[href^="zkproofport://"]')).toBeTruthy();
  });
  it('a test wallet buys right after a proof, and is told to top up when it runs short', async () => {
    localStorage.clear();
    x.reads[`${USD}.confidentialBalanceOf`] = vi.fn(async () => ZeroHash);
    await act(async () => { root.render(<MoaDemo key="tab" testWallet />); });
    const { Wallet } = await import('ethers');
    const buyer = new Wallet(Object.values({ ...localStorage })[0] as string).address;
    const action = buyAction(buyer);
    x.reads[`${SALE}.buyActionHash`] = vi.fn(async () => TypedDataEncoder.hashStruct('Buy', action.types, action.message));
    x.poll.mockImplementation(async () => moaResult(scope, action));
    await press('Prove with ZKProofport');
    expect(text()).toContain('Proof accepted.');
    expect(input().value).toBe('100');
    await buy('100');
    expect(alert()).toMatch(/Get test USD first/);
    expect(x.sends[`${SALE}.buy`]).not.toHaveBeenCalled();
    await press('Get 1,000 test USD');
    expect(text()).toContain('1,000 test USD added.');
    x.reads[`${USD}.confidentialBalanceOf`] = vi.fn(async () => H.usd);
    x.sends[`${SALE}.buy`] = vi.fn(async () => tx({ logs: [purchaseLog(buyer)] }));
    await buy('100');
    expect(x.sends[`${SALE}.buy`]).toHaveBeenCalledTimes(1);
    expect(text()).not.toContain('Confirm in your wallet');
  });
  it('without a browser wallet, the purchase page uses the test wallet instead of waiting for one', async () => {
    delete (window as Window & { ethereum?: unknown }).ethereum;
    await act(async () => { root.render(<MoaDemo key="none" />); });
    expect(button('Prove with ZKProofport')).toBeTruthy();
    expect(x.walletConnect).not.toHaveBeenCalled();
  });
  it('adds BSC testnet to a wallet that does not know it', async () => {
    wallet.chain = '0x1';
    const answer = wallet.request.getMockImplementation() as Call;
    let known = false;
    wallet.request.mockImplementation(async (call: { method: string }) => {
      if (call.method === 'wallet_addEthereumChain') known = true;
      if (call.method === 'wallet_switchEthereumChain' && !known) throw { code: 4902 };
      return answer(call);
    });
    await connect();
    expect(wallet.request).toHaveBeenCalledWith({ method: 'wallet_addEthereumChain', params: [expect.objectContaining({ chainId: '0x61' })] });
    expect(text()).toContain('on BSC testnet');
  });
  it('a declined connection is reported in words', async () => {
    wallet.request.mockRejectedValue({ code: 4001, message: 'User rejected the request.' });
    await connect();
    expect(alert()).toBe('The wallet request was declined. You can try again.');
  });
});

describe('test USD', () => {
  it('mints, approves and wraps 1,000', async () => {
    await connect(); await press('Get 1,000 test USD');
    expect(x.sends[`${CASH}.mint`]).toHaveBeenCalledWith(BUYER, B(1e9), { chainId: 97 });
    expect(x.sends[`${CASH}.approve`]).toHaveBeenCalledWith(USD, B(1e9), { chainId: 97 });
    expect(x.sends[`${USD}.wrap`]).toHaveBeenCalledWith(BUYER, B(1e9), { chainId: 97 });
    expect(text()).toContain('1,000 test USD added.');
  });
  it('picks up where an interrupted run stopped', async () => {
    x.reads[`${CASH}.balanceOf`].mockResolvedValue(B(1e9)); x.reads[`${CASH}.allowance`].mockResolvedValue(B(1e9));
    await connect(); await press('Get 1,000 test USD');
    expect(x.order.filter(item => item.startsWith('send'))).toEqual(['send wrap']);
  });
  it('a wallet with no tBNB is told so, and nothing is marked added', async () => {
    x.sends[`${CASH}.mint`].mockRejectedValue({ code: 'INSUFFICIENT_FUNDS' });
    await connect(); await press('Get 1,000 test USD');
    expect(alert()).toMatch(/no tBNB/);
    expect(text()).not.toContain('test USD added');
    expect(button('Get 1,000 test USD').disabled).toBe(false);
  });
});

describe('the proof request', () => {
  it('carries this round\'s scope, the OPRF domain and Buy(buyer), read at one block', async () => {
    await prove();
    expect(x.create).toHaveBeenCalledExactlyOnceWith('binance_attestation', { scope, oprfDomain: DEMO_OPRF_DOMAIN, action: buyAction() }, expect.objectContaining({ dappName: 'Moa' }));
    expect(x.create.mock.calls[0][2]).not.toHaveProperty('returnScheme');
    expect(x.reads[`${SALE}.roundScope`]).toHaveBeenCalledWith(B(3), { blockTag: 100 });
    expect(x.reads[`${SALE}.verifyBuyer`]).toHaveBeenCalledWith(BUYER, 0, expect.any(String), expect.any(Array));
    expect(text()).toContain('1,000 MOA');
  });
  it.each([
    ['oprfKeyHash', '0x' + '22'.repeat(32)], ['OPRF_DOMAIN', 'x'], ['signerRoot', ZeroHash], ['verifierFor', OTHER], ['LIMIT_PER_ROUND', B(1)], ['roundScope', 'moa-sale:v1:' + '0'.repeat(64)],
  ] as const)('is not sent to a sale with another %s', async (name, value) => {
    x.reads[`${SALE}.${name}`].mockResolvedValue(value);
    await connect(); await press('Prove with ZKProofport');
    expect(alert()).toMatch(/not the Moa sale this page expects/);
    expect(x.create).not.toHaveBeenCalled();
  });
  it.each([['cancelled'], ['expired']])('%s ends neutrally, with another try', async status => {
    x.poll.mockResolvedValue({ requestId: 'current-request', status } as RelayProofResult);
    await connect(); await press('Prove with ZKProofport');
    expect(alert()).toBe('');
    expect(button('Try again')).toBeTruthy();
  });
  it('a proof for another buyer never reaches the contract', async () => {
    x.poll.mockResolvedValue(moaResult(scope, buyAction(OTHER)));
    await connect(); await press('Prove with ZKProofport');
    expect(alert()).toMatch(/different buying wallet/);
    expect(x.reads[`${SALE}.verifyBuyer`]).not.toHaveBeenCalled();
    expect(input()).toBeNull();
  });
  it('a proof the contract refuses is explained and opens nothing', async () => {
    x.reads[`${SALE}.verifyBuyer`].mockRejectedValue(revert('InvalidProof'));
    await connect(); await press('Prove with ZKProofport');
    expect(alert()).toMatch(/did not pass the check/);
    expect(input()).toBeNull();
  });
  it('cancelled on the page, a late answer changes nothing', async () => {
    let answer!: (value: RelayProofResult) => void;
    x.poll.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await connect(); await press('Prove with ZKProofport');
    await press('Cancel proof request');
    await act(async () => { answer(moaResult(scope)); });
    expect(input()).toBeNull();
    expect(button('Prove with ZKProofport')).toBeTruthy();
  });
  it('a wallet change while waiting drops the request', async () => {
    let answer!: (value: RelayProofResult) => void;
    x.poll.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    await connect(); await press('Prove with ZKProofport');
    await fire('accountsChanged');
    await act(async () => { answer(moaResult(scope)); });
    expect(alert()).toMatch(/Wallet or network changed/);
    expect(input()).toBeNull();
    expect(button('Connect wallet')).toBeTruthy();
  });
});

describe('a purchase', () => {
  it('checks, approves for an hour, encrypts for the sale, buys, then reads the amounts', async () => {
    await prove(); x.order.length = 0;
    const before = Math.floor(Date.now() / 1000);
    await buy('250');
    expect(alert()).toBe('');
    expect(x.order.filter(item => item.startsWith('send'))).toEqual(['send setOperator', 'send buy']);
    expect(x.order.indexOf('read verifyBuyer')).toBeLessThan(x.order.indexOf('send setOperator'));
    const [operator, until] = x.sends[`${USD}.setOperator`].mock.calls[0];
    expect(operator).toBe(SALE);
    expect(until - before).toBeGreaterThanOrEqual(3600); expect(until - before).toBeLessThan(3610);
    expect(x.encrypt).toHaveBeenCalledExactlyOnceWith(B(250e6), SALE, BUYER);
    const [handle, inputProof, signerVariant, proof, inputs, options] = x.sends[`${SALE}.buy`].mock.calls[0];
    expect([handle, inputProof, options]).toEqual([H.input, '0x0102', { chainId: 97 }]);
    expect(signerVariant).toBe(0); expect(proof).toMatch(/^0x/); expect(inputs).toHaveLength(133);
    // The typed amount leaves the page only as an argument of the encryption.
    expect(JSON.stringify([proof, inputs.slice(0, 132)])).not.toContain((250e6).toString(16).padStart(64, '0'));
    expect(x.reveal.mock.calls[0][1]).toEqual([TOKEN, USD, SALE]);
    expect(text()).toContain('You bought 250 MOA');
    expect(text()).toContain('750 MOA');
  });
  it('again with the same proof, held to the rest of the limit', async () => {
    await prove(); await buy('250'); await buy('750.000001');
    expect(alert()).toBe('You can buy 750 more MOA in this round.');
    x.reads[`${USD}.isOperator`].mockResolvedValue(true);
    await buy('750');
    expect(x.sends[`${SALE}.buy`]).toHaveBeenCalledTimes(2);
    expect(x.sends[`${USD}.setOperator`]).toHaveBeenCalledTimes(1);
  });
  it('that moved nothing says so, never "bought"', async () => {
    await prove();
    revealed[H.paid] = B(0);
    await buy('250');
    expect(text()).toContain('Nothing was bought'); expect(text()).toContain('You paid nothing');
    expect(text()).not.toContain('You bought');
  });
  it('with an amount outside the limit sends nothing', async () => {
    await prove();
    for (const bad of ['', '0', '1000.000001', '한', '<b>1</b>']) { await buy(bad); expect(alert(), bad).toMatch(/Enter|One buyer/); }
    expect(x.encrypt).not.toHaveBeenCalled(); expect(x.sends[`${SALE}.buy`]).not.toHaveBeenCalled();
  });
  it('without any test USD is stopped before the wallet opens', async () => {
    x.reads[`${USD}.confidentialBalanceOf`].mockResolvedValue(ZeroHash);
    await prove(); await buy('1');
    expect(alert()).toMatch(/no test USD/);
    expect(x.order.some(item => item.startsWith('send'))).toBe(false);
  });
  it.each([['AttestedAtTooOld', [1, 2], /expired/], ['WrongRoundScope', [4], /new sale round/]] as const)('with a proof refused by %s asks for a new one and sends nothing', async (name, args, words) => {
    await prove();
    x.reads[`${SALE}.verifyBuyer`].mockRejectedValue(revert(name, [...args]));
    await buy('1');
    expect(alert()).toMatch(words);
    expect(input()).toBeNull(); expect(button('Try again')).toBeTruthy();
    expect(x.order.some(item => item.startsWith('send'))).toBe(false);
  });
  it('declined in the wallet keeps the proof', async () => {
    x.sends[`${SALE}.buy`].mockRejectedValue({ code: 'ACTION_REJECTED' });
    await prove(); await buy('1');
    expect(alert()).toMatch(/declined/); expect(input().disabled).toBe(false);
    expect(text()).not.toContain('Purchase confirmed');
  });
  it('that reverted is not a purchase', async () => {
    x.sends[`${SALE}.buy`].mockImplementation(async () => tx({ status: 0 }));
    await prove(); await buy('1');
    expect(alert()).not.toBe(''); expect(text()).not.toContain('Purchase confirmed');
  });
  it('whose encryption fails sends nothing, and the next try starts it again', async () => {
    x.open.mockRejectedValueOnce(Object.assign(new Error('worker'), { code: 'ENCRYPT_OFFLOAD_UNAVAILABLE' }));
    await prove(); await buy('1');
    expect(alert()).toMatch(/could not start encryption/); expect(x.sends[`${SALE}.buy`]).not.toHaveBeenCalled();
    await buy('1');
    expect(x.open).toHaveBeenCalledTimes(2); expect(x.sends[`${SALE}.buy`]).toHaveBeenCalledTimes(1);
  });
  it('confirmed but unread stays a confirmed purchase, readable later', async () => {
    x.reveal.mockRejectedValueOnce({ code: 'SIGNING_REJECTED' });
    await prove(); await buy('250');
    expect(text()).toContain('Purchase confirmed'); expect(alert()).toMatch(/amounts stay hidden/);
    await press('Show my amounts');
    expect(text()).toContain('You bought 250 MOA'); expect(alert()).toBe('');
  });
  it('is one at a time, however often Buy is pressed', async () => {
    let release!: () => void;
    x.encrypt.mockImplementation(() => new Promise(resolve => { release = () => resolve({ handle: H.input, inputProof: '0x01' }); }));
    await prove(); await buy('1'); await buy('1');
    expect(x.encrypt).toHaveBeenCalledTimes(1);
    await act(async () => { release(); });
    expect(x.sends[`${SALE}.buy`]).toHaveBeenCalledTimes(1);
  });
  it('interrupted by a wallet change is not sent', async () => {
    let release!: () => void;
    x.encrypt.mockImplementation(() => new Promise(resolve => { release = () => resolve({ handle: H.input, inputProof: '0x01' }); }));
    await prove(); await buy('1'); await fire('accountsChanged');
    await act(async () => { release(); });
    expect(x.sends[`${SALE}.buy`]).not.toHaveBeenCalled();
    expect(alert()).toMatch(/Wallet or network changed/); expect(x.close).toHaveBeenCalled();
  });
});

describe('reading amounts', () => {
  it('asks only for what this wallet may read', async () => {
    x.reads[`${SALE}.purchasedBy`].mockResolvedValue(H.total); x.reads[`${SALE}.canReadPurchased`].mockResolvedValue(false);
    await prove(); await press('Show my amounts');
    expect(x.reveal.mock.calls[0][0]).toEqual([{ handle: H.moa, contract: TOKEN }, { handle: H.usd, contract: USD }]);
    expect(text()).toContain('You can still buyEncrypted');
  });
  it('waits for a server that is behind the purchase', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    await prove();
    x.block.mockResolvedValueOnce(98).mockResolvedValue(100);
    x.reads[`${TOKEN}.confidentialBalanceOf`].mockClear();
    await buy('250');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(x.reads[`${TOKEN}.confidentialBalanceOf`].mock.calls).toEqual([[BUYER, { blockTag: 100 }]]);
    expect(text()).toContain('You bought 250 MOA');
  });
});

describe('a proof from an Android phone', () => {
  it.each([['android', 1], ['android_factory', 2]] as const)('of the %s package is checked and bought with argument %i', async (variant, argument) => {
    x.poll.mockResolvedValue(moaResult(scope, buyAction(), 'current-request', variant));
    await prove(); await buy('250');
    expect(alert()).toBe('');
    const checks = x.reads[`${SALE}.verifyBuyer`].mock.calls;
    expect(checks.length).toBeGreaterThan(1);
    for (const call of checks) expect(call[1]).toBe(argument);
    expect(x.sends[`${SALE}.buy`]).toHaveBeenCalledTimes(1);
    expect(x.sends[`${SALE}.buy`].mock.calls[0][2]).toBe(argument);
    expect(text()).toContain('You bought 250 MOA');
  });
});

describe('the verifier', () => {
  it('is named and linked on BSC testnet', () => {
    expect(networkName(97)).toBe('BSC testnet');
    const pinned = getPinnedVerifier('binance_attestation', 97).address;
    expect(verifierLink(cardResult('binance', 'r', scope) as Parameters<typeof verifierLink>[0])).toBe(`https://testnet.bscscan.com/address/${pinned}`);
  });
});
