import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FEE_CHAINS, PER_CALLER_PER_HOUR, createFeeDesk } from '../lib/test-fee';

const wallet = (n: number) => '0x' + n.toString(16).padStart(40, '0');
let time: number, balance: ReturnType<typeof vi.fn>, send: ReturnType<typeof vi.fn>, desk: ReturnType<typeof createFeeDesk>;
beforeEach(() => {
  time = 1_000_000; balance = vi.fn(async () => BigInt(0)); send = vi.fn(async () => '0xabc');
  desk = createFeeDesk({ balance, send } as never, () => time);
});

describe('who gets a test network fee', () => {
  it.each([97, 91342])('an empty wallet on chain %s gets one grant', async chainId => {
    expect(await desk({ chainId, address: wallet(1) }, 'a')).toEqual({ status: 200, body: { funded: true, hash: '0xabc' } });
    expect(send).toHaveBeenCalledWith(FEE_CHAINS[chainId], chainId, wallet(1), FEE_CHAINS[chainId].grant);
  });
  it('a wallet with half a grant left gets nothing, one unit below it does', async () => {
    const half = FEE_CHAINS[97].grant / BigInt(2);
    balance.mockResolvedValue(half);
    expect((await desk({ chainId: 97, address: wallet(1) }, 'a')).body.funded).toBe(false);
    balance.mockResolvedValue(half - BigInt(1));
    expect((await desk({ chainId: 97, address: wallet(1) }, 'a')).body.funded).toBe(true);
  });
  it.each([
    null, undefined, [], 'x', {}, { chainId: 1, address: wallet(1) }, { chainId: 56, address: wallet(1) }, { chainId: '97', address: wallet(1) }, { chainId: 'toString', address: wallet(1) },
    { chainId: 97 }, { chainId: 97, address: '' }, { chainId: 97, address: '  ' }, { chainId: 97, address: 'vitalik.eth' }, { chainId: 97, address: wallet(0) },
    { chainId: 97, address: wallet(1) + '0' }, { chainId: 97, address: '한글' }, { chainId: 97, address: '<b>' }, { chainId: 97, address: '0x' + 'f'.repeat(9000) },
  ])('refuses %j before spending', async body => {
    expect((await desk(body, 'a')).status).toBe(400);
    expect(balance).not.toHaveBeenCalled(); expect(send).not.toHaveBeenCalled();
  });
  it('caps one caller an hour, then lets them on again', async () => {
    const asks = Array.from({ length: PER_CALLER_PER_HOUR + 3 }, (_, i) => desk({ chainId: 91342, address: wallet(i + 1) }, 'a'));
    const statuses = (await Promise.all(asks)).map(answer => answer.status);
    expect(statuses.filter(status => status === 200)).toHaveLength(PER_CALLER_PER_HOUR);
    expect(statuses.slice(-3)).toEqual([429, 429, 429]);
    expect((await desk({ chainId: 91342, address: wallet(99) }, 'b')).status).toBe(200);
    time += 3_600_000;
    expect((await desk({ chainId: 91342, address: wallet(98) }, 'a')).status).toBe(200);
  });
  it('caps each chain a day', async () => {
    for (let i = 0; i < FEE_CHAINS[97].perDay; i++) expect((await desk({ chainId: 97, address: wallet(i + 1) }, `caller${i}`)).status).toBe(200);
    expect((await desk({ chainId: 97, address: wallet(500) }, 'new')).status).toBe(429);
    expect((await desk({ chainId: 91342, address: wallet(500) }, 'new')).status).toBe(200);
    time += 86_400_000;
    expect((await desk({ chainId: 97, address: wallet(500) }, 'new')).status).toBe(200);
  });
  it('pays one at a time, and a failed payment neither counts nor blocks the next', async () => {
    let open = 0, most = 0;
    send.mockImplementation(async () => { most = Math.max(most, ++open); await new Promise(r => setTimeout(r, 5)); open--; return '0x1'; });
    send.mockImplementationOnce(async () => { throw new Error('insufficient funds'); });
    const [failed, ...rest] = await Promise.allSettled([1, 2, 3].map(n => desk({ chainId: 97, address: wallet(n) }, 'a')));
    expect(failed.status).toBe('rejected');
    expect(rest.every(answer => answer.status === 'fulfilled')).toBe(true);
    expect(most).toBe(1);
  });
});

describe('the route', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const post = async (body: string) => {
    const { POST } = await import('../app/api/test-fee/route');
    return POST(new Request('http://x/api/test-fee', { method: 'POST', body }) as never);
  };
  it('says so when this server covers no fees', async () => { vi.stubEnv('DEMO_TESTNET_FEE_KEY', ''); expect((await post('{}')).status).toBe(503); });
  it('refuses bad and oversized bodies', async () => {
    vi.stubEnv('DEMO_TESTNET_FEE_KEY', '0x' + '01'.repeat(32));
    expect((await post('{')).status).toBe(400);
    expect((await post('"' + 'x'.repeat(2000) + '"')).status).toBe(413);
    expect((await post('{"chainId":1}')).status).toBe(400);
  });
});
