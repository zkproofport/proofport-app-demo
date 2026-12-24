import type { Page } from 'playwright-core';
import type { HDNodeWallet, JsonRpcProvider, Wallet } from 'ethers';

/** Gives the page a `window.ethereum` on BSC testnet that signs in this process with `wallet`'s key. */
export async function injectWallet(page: Page, wallet: Wallet | HDNodeWallet, provider: JsonRpcProvider, note: (text: string) => void = () => {}): Promise<void> {
  async function answer({ method, params = [] }: { method: string; params?: any[] }): Promise<unknown> {
    if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [wallet.address];
    if (method === 'eth_chainId') return '0x61';
    if (method === 'eth_sendTransaction') {
      const { from: _from, gas, ...tx } = params[0];
      return (await wallet.sendTransaction({ ...tx, gasLimit: gas })).hash;
    }
    if (method === 'eth_signTypedData_v4') {
      const { domain, types: { EIP712Domain: _domain, ...types }, message } = JSON.parse(params[1]);
      return wallet.signTypedData(domain, types, message);
    }
    return provider.send(method, params);
  }
  await page.exposeFunction('__walletRequest', async (call: any) => {
    note(`wallet ${call.method}`);
    try { return { result: await answer(call) }; }
    catch (cause) { const error = cause as any; return { error: { message: String(error.message), code: error.code, data: error.data ?? error.info?.error?.data } }; }
  });
  await page.addInitScript(() => {
    (window as any).ethereum = {
      on() {}, removeListener() {},
      request: async (call: any) => {
        const { result, error } = await (window as any).__walletRequest(JSON.parse(JSON.stringify(call)));
        if (error) throw Object.assign(new Error(error.message), error);
        return result;
      },
    };
  });
}
