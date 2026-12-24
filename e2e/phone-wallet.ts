import { SignClient } from '@walletconnect/sign-client';
import type { Wallet } from 'ethers';

/** A wallet app reached over WalletConnect that knows `chains` only, and learns a network when asked to add one. */
export async function phoneWallet(projectId: string, wallet: Pick<Wallet, 'address'>, chains: number[]) {
  const asked: string[] = [];
  const client = await SignClient.init({
    projectId, customStoragePrefix: `phone-${Date.now()}`, storageOptions: { database: ':memory:' }, logger: 'silent',
    metadata: { name: 'Test wallet', description: 'e2e', url: 'https://zkproofport.com', icons: [] },
  });
  const known = new Set(chains);
  const namespaces = () => ({ eip155: {
    chains: [...known].map(chain => `eip155:${chain}`), accounts: [...known].map(chain => `eip155:${chain}:${wallet.address}`),
    methods: ['eth_sendTransaction', 'personal_sign', 'eth_signTypedData_v4', 'wallet_switchEthereumChain', 'wallet_addEthereumChain'],
    events: ['chainChanged', 'accountsChanged'],
  } });
  client.on('session_proposal', async ({ id }) => { asked.push('connect'); await (await client.approve({ id, namespaces: namespaces() })).acknowledged(); });
  client.on('session_request', async ({ topic, id, params: { request } }) => {
    asked.push(request.method);
    const answer = (body: object) => client.respond({ topic, response: { id, jsonrpc: '2.0', ...body } as never });
    if (request.method === 'wallet_addEthereumChain') {
      known.add(Number(request.params[0].chainId));
      await (await client.update({ topic, namespaces: namespaces() })).acknowledged();
      return answer({ result: null });
    }
    if (request.method === 'wallet_switchEthereumChain') {
      return known.has(Number(request.params[0].chainId)) ? answer({ result: null }) : answer({ error: { code: -32603, message: 'Unrecognized chain ID' } });
    }
    // Nothing is sent: reaching the wallet is what is tested.
    return answer({ error: { code: 5000, message: 'User rejected.' } });
  });
  return { asked, pair: (uri: string) => client.core.pairing.pair({ uri }), leave: async () => {
    for (const { topic } of client.session.getAll()) await client.disconnect({ topic, reason: { code: 6000, message: 'User disconnected.' } });
  }, close: () => client.core.relayer.transportClose() };
}
