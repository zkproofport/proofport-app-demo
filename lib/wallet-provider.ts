import type { Eip1193Provider } from 'ethers';

/**
 * The wallet a transaction is about to go through, refused the moment the
 * account or network changed under it, and for any transaction that does not
 * name the expected chain.
 */
export function guardWalletProvider(
  provider: Eip1193Provider, chain: { id: number; name: string }, isCurrent: () => boolean, staleMessage: string,
): Eip1193Provider {
  return { request: async (request) => {
    if (!isCurrent()) throw new Error(staleMessage);
    if (request.method === 'eth_sendTransaction') {
      const transaction = Array.isArray(request.params) ? request.params[0] : undefined;
      if (!transaction || Number(transaction.chainId) !== chain.id) {
        throw new Error(`The transaction must explicitly target ${chain.name}.`);
      }
    }
    return provider.request(request);
  } };
}
