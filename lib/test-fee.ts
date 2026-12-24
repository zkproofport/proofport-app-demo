import { isAddress, parseEther } from 'ethers';

/**
 * Network fees for the page's own test wallets (page-wallet.ts), paid by the
 * demo server in testnet coins. A wallet that still holds half a grant gets
 * nothing; each caller and each day are capped, so the worst a script can do is
 * use up a day's share of worthless coins.
 */
export type FeeChain = { rpc: string; grant: bigint; perDay: number };
export const FEE_CHAINS: Readonly<Record<number, FeeChain>> = Object.freeze({
  97: { rpc: 'https://bsc-testnet-rpc.publicnode.com', grant: parseEther('0.003'), perDay: 20 },
  91342: { rpc: 'https://sepolia-rpc.giwa.io', grant: parseEther('0.00002'), perDay: 40 },
});
export const PER_CALLER_PER_HOUR = 10;
const HOUR = 3_600_000, DAY = 24 * HOUR;

export type FeeSender = { balance(chain: FeeChain, address: string): Promise<bigint>; send(chain: FeeChain, chainId: number, address: string, value: bigint): Promise<string> };
export type FeeAnswer = { status: number; body: { hash?: string; funded?: boolean; error?: string } };
const refuse = (status: number, error: string): FeeAnswer => ({ status, body: { error } });

export function createFeeDesk(sender: FeeSender, now: () => number = Date.now) {
  const granted = new Map<number, number[]>();
  const callers = new Map<string, number[]>();
  let queue: Promise<unknown> = Promise.resolve();

  async function grant(chainId: number, chain: FeeChain, address: string, caller: string): Promise<FeeAnswer> {
    if (await sender.balance(chain, address) * BigInt(2) >= chain.grant) return { status: 200, body: { funded: false } };
    const time = now();
    const today = (granted.get(chainId) ?? []).filter(at => time - at < DAY);
    for (const [key, times] of callers) if (times.every(at => time - at >= HOUR)) callers.delete(key);
    const recent = (callers.get(caller) ?? []).filter(at => time - at < HOUR);
    if (recent.length >= PER_CALLER_PER_HOUR) return refuse(429, 'Too many test wallets were funded from here. Please try again in an hour.');
    if (today.length >= chain.perDay) return refuse(429, 'Today\'s test network fees are used up. Please try again tomorrow, or use your own wallet.');
    const hash = await sender.send(chain, chainId, address, chain.grant);
    granted.set(chainId, [...today, time]); callers.set(caller, [...recent, time]);
    return { status: 200, body: { funded: true, hash } };
  }

  return async (body: unknown, caller: string): Promise<FeeAnswer> => {
    const { chainId, address } = (body && typeof body === 'object' ? body : {}) as { chainId?: unknown; address?: unknown };
    if (typeof chainId !== 'number' || !Object.hasOwn(FEE_CHAINS, chainId)) return refuse(400, `Unknown chain. Known: ${Object.keys(FEE_CHAINS).join(', ')}.`);
    if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address) || !isAddress(address) || /^0x0{40}$/.test(address)) return refuse(400, 'A wallet address is required.');
    // One at a time: the paying wallet's transactions must not share a nonce, and the caps must count each other.
    const answer = queue.then(() => grant(chainId, FEE_CHAINS[chainId], address, caller));
    queue = answer.catch(() => {});
    return answer;
  };
}
