import { NextRequest, NextResponse } from 'next/server';
import { JsonRpcProvider, Wallet } from 'ethers';
import { createFeeDesk, type FeeChain, type FeeSender } from '@/lib/test-fee';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const providers = new Map<string, JsonRpcProvider>();
function provider(chain: FeeChain) {
  let open = providers.get(chain.rpc);
  if (!open) { open = new JsonRpcProvider(chain.rpc, undefined, { cacheTimeout: -1 }); providers.set(chain.rpc, open); }
  return open;
}
let desk: ReturnType<typeof createFeeDesk> | null = null;
function feeDesk(key: string) {
  const sender: FeeSender = {
    balance: (chain, address) => provider(chain).getBalance(address),
    async send(chain, chainId, address, value) {
      const rpc = provider(chain);
      const gasPrice = BigInt(await rpc.send('eth_gasPrice', [])) * BigInt(15) / BigInt(10);
      const tx = await new Wallet(key, rpc).sendTransaction({ to: address, value, chainId, type: 0, gasPrice });
      // Mined before the next grant, so the next nonce is right on any RPC server.
      const receipt = await tx.wait(1, 40_000);
      if (receipt?.status !== 1) throw new Error(`The fee transaction ${tx.hash} failed.`);
      return tx.hash;
    },
  };
  return createFeeDesk(sender);
}

/** Pays a test wallet's network fee on a demo testnet. */
export async function POST(request: NextRequest) {
  const key = process.env.DEMO_TESTNET_FEE_KEY;
  if (!key) return NextResponse.json({ error: 'Test network fees are not covered here. Please use your own wallet.' }, { status: 503 });
  const text = await request.text();
  if (text.length > 1000) return NextResponse.json({ error: 'The request is too large.' }, { status: 413 });
  let body: unknown;
  try { body = JSON.parse(text); } catch { return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 }); }
  // The last entry is the one the platform wrote; anything before it is the caller's own claim.
  const caller = request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() || 'direct';
  try {
    desk ??= feeDesk(key);
    const answer = await desk(body, caller);
    return NextResponse.json(answer.body, { status: answer.status });
  } catch (cause) {
    console.error('[test-fee]', (cause as { shortMessage?: string }).shortMessage ?? (cause as Error).message);
    return NextResponse.json({ error: 'The test network fee could not be sent. Please try again in a moment.' }, { status: 502 });
  }
}
