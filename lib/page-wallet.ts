import { Transaction, Wallet, getAddress, keccak256, toQuantity, type Eip1193Provider } from 'ethers';
import { askRpc } from './patience';
import type { WalletChain } from './wallet-connection';

/**
 * A test wallet the page keeps for itself, so a demo can be finished in a
 * browser that carries no wallet, such as Safari on a phone. Its key stays in
 * this browser's storage, it is only ever used on the demos' testnets, and the
 * demo server pays its network fees (app/api/test-fee).
 */
const KEY = 'zkproofport-demo-test-wallet';
/** The testnets it may be used on. A real network is an error, whatever a caller passes. */
const TESTNETS: readonly number[] = [97, 91342];
const FEE_WAIT_MS = 45_000;
const POLL_MS = 1500;

let memoryKey: string | null = null;
function loadKey(): string {
  // Private browsing can refuse storage; the wallet then lasts as long as the page.
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && /^0x[0-9a-f]{64}$/.test(saved)) return saved;
  } catch { /* handled below */ }
  if (!memoryKey) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    memoryKey = '0x' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  try { localStorage.setItem(KEY, memoryKey); } catch { /* kept in memory */ }
  return memoryKey;
}

type RpcCall = { method: string; params?: unknown[] | Record<string, unknown> };

type PageWallet = Eip1193Provider & { readonly account: string; on(event: string, listener: unknown): void; removeListener(event: string, listener: unknown): void };

export function createPageWallet(chain: WalletChain): PageWallet {
  const chainId = Number(chain.chainId);
  if (!TESTNETS.includes(chainId)) throw new Error(`The page's test wallet does not work on chain ${chainId}. Known: ${TESTNETS.join(', ')}.`);
  const wallet = new Wallet(loadKey());
  let nextNonce = 0;
  let queue: Promise<unknown> = Promise.resolve();

  async function rpc(method: string, params: unknown = []): Promise<unknown> {
    const answer = await askRpc<{ result?: unknown; error?: { code: number; message: string; data?: unknown } }>(chain.rpcUrls, { jsonrpc: '2.0', id: 1, method, params });
    if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code, data: answer.error.data });
    return answer.result;
  }

  async function coverFee(cost: bigint) {
    const balance = async () => BigInt(await rpc('eth_getBalance', [wallet.address, 'latest']) as string);
    if (await balance() >= cost) return;
    const response = await fetch('/api/test-fee', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chainId, address: wallet.address }),
    });
    if (!response.ok) {
      const answer = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(answer?.error || 'The test network fee could not be covered. Please try again in a moment.');
    }
    for (const end = Date.now() + FEE_WAIT_MS; Date.now() < end;) {
      if (await balance() >= cost) return;
      await new Promise(resolve => setTimeout(resolve, POLL_MS));
    }
    throw new Error('The test network fee has not arrived. Please try again in a moment.');
  }

  async function send(request: Record<string, string>): Promise<string> {
    if (request.from && getAddress(request.from) !== wallet.address) throw new Error('The transaction names another wallet.');
    if (request.chainId && Number(request.chainId) !== chainId) throw new Error(`The transaction must target ${chain.chainName}.`);
    const value = BigInt(request.value ?? '0x0');
    const call = { from: wallet.address, to: request.to, data: request.data ?? '0x', value: toQuantity(value) };
    const [estimate, price, count] = await Promise.all([
      request.gas ? Promise.resolve(request.gas) : rpc('eth_estimateGas', [call]), rpc('eth_gasPrice'), rpc('eth_getTransactionCount', [wallet.address, 'pending']),
    ]) as [string, string, string];
    const gasLimit = BigInt(estimate) * BigInt(12) / BigInt(10);
    const gasPrice = BigInt(price) * BigInt(15) / BigInt(10);
    await coverFee(gasLimit * gasPrice + value);
    // A public RPC server can trail the last transaction sent from here.
    const nonce = Math.max(nextNonce, Number(count));
    const tx = Transaction.from({ type: 0, chainId, nonce, to: request.to, data: call.data, value, gasLimit, gasPrice });
    const signed = await wallet.signTransaction(tx);
    const hash = keccak256(signed);
    try { await rpc('eth_sendRawTransaction', [signed]); }
    catch (cause) {
      // A repeat of a send whose answer was lost is refused, though the transaction is on its way.
      if (!await rpc('eth_getTransactionByHash', [hash]).catch(() => null)) throw cause;
    }
    nextNonce = nonce + 1;
    return hash;
  }

  return {
    account: wallet.address,
    // Its account and network never change, so there is nothing to tell; the encryption SDK still subscribes.
    on() {}, removeListener() {},
    async request({ method, params }: RpcCall) {
      const list = (Array.isArray(params) ? params : []) as unknown[];
      switch (method) {
        case 'eth_accounts': case 'eth_requestAccounts': return [wallet.address];
        case 'eth_chainId': return toQuantity(chainId);
        case 'net_version': return String(chainId);
        case 'wallet_switchEthereumChain':
          if (Number((list[0] as { chainId: string }).chainId) !== chainId) throw Object.assign(new Error('The test wallet stays on this demo\'s network.'), { code: 4902 });
          return null;
        case 'personal_sign': {
          const message = String(list[0]);
          return wallet.signMessage(/^0x([0-9a-f]{2})*$/i.test(message) ? Uint8Array.from(message.slice(2).match(/../g) ?? [], byte => parseInt(byte, 16)) : message);
        }
        case 'eth_signTypedData_v4': {
          const typed = typeof list[1] === 'string' ? JSON.parse(list[1]) : list[1] as Parameters<typeof JSON.stringify>[0];
          const { EIP712Domain: _domain, ...types } = typed.types;
          return wallet.signTypedData(typed.domain, types, typed.message);
        }
        case 'eth_sendTransaction': {
          // One at a time, so two presses never share a nonce.
          const sent = queue.then(() => send(list[0] as Record<string, string>));
          queue = sent.catch(() => {});
          return sent;
        }
        default: return rpc(method, params);
      }
    },
  };
}
