import type { Eip1193Provider } from 'ethers';
import type { DemoEthereumProvider } from './walletconnect-provider';
import { createPageWallet } from './page-wallet';

/**
 * The wallet a demo talks to, in any browser: the one the browser carries when
 * there is one (an extension, or a wallet app's own browser), and otherwise the
 * page's own test wallet (page-wallet.ts), so no demo stops at a wallet step.
 * `?wallet=app` asks for a wallet app over WalletConnect instead; that needs the
 * site on the WalletConnect project's list.
 */
export type WalletProvider = Eip1193Provider & {
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
};
/** A network as `wallet_addEthereumChain` takes it. */
export type WalletChain = {
  readonly chainId: string; readonly chainName: string;
  readonly nativeCurrency: { readonly name: string; readonly symbol: string; readonly decimals: number };
  readonly rpcUrls: readonly string[]; readonly blockExplorerUrls: readonly string[];
};

/** Public by design: every page and app that uses WalletConnect ships its id. The Reown dashboard lists the sites that may use it. */
export const WALLETCONNECT_PROJECT_ID = 'c1194f0c45c964d20fb24a52b2432af4';
/** Every wallet has this network, so one that lacks the demo's testnet can still connect and then add it. */
const COMMON_CHAIN_ID = 1;
const COMMON_CHAIN_RPC = 'https://ethereum-rpc.publicnode.com';
const ACCOUNT_WAIT_MS = 5000;
const USER_REFUSED = [4001, 5000, 5001, 5002];

const injected = () => (window as Window & { ethereum?: WalletProvider }).ethereum;
let remote: Promise<DemoEthereumProvider> | null = null;
/** The WalletConnect wallet in use, on the network and account it was connected with. */
let connected: { provider: DemoEthereumProvider; chain: number; account: string } | null = null;
const watchers = new Set<() => void>();

/** The wallet connected to this page, if any. It never opens anything. */
export const activeWallet = (): WalletProvider | undefined => injected() ?? (connected?.provider as unknown as WalletProvider | undefined);

/** Calls `changed` when the wallet's account or network changes, whichever way it is connected. */
export function watchWallet(changed: () => void): () => void {
  const provider = injected();
  provider?.on?.('accountsChanged', changed); provider?.on?.('chainChanged', changed);
  watchers.add(changed);
  return () => {
    provider?.removeListener?.('accountsChanged', changed); provider?.removeListener?.('chainChanged', changed);
    watchers.delete(changed);
  };
}

/** WalletConnect repeats its state while connecting, so only a real difference from what was connected counts. */
function checkRemote() {
  if (!connected) return;
  const { provider, chain, account } = connected;
  if (provider.session && provider.chainId === chain && provider.accounts[0]?.toLowerCase() === account.toLowerCase()) return;
  connected = null;
  for (const changed of [...watchers]) changed();
}

function remoteProvider(chain: WalletChain): Promise<DemoEthereumProvider> {
  if (!remote) {
    const id = Number(chain.chainId);
    const opening = import('./walletconnect-provider').then(({ DemoEthereumProvider }) => DemoEthereumProvider.init({
      projectId: WALLETCONNECT_PROJECT_ID, showQrModal: true,
      optionalChains: [id, COMMON_CHAIN_ID], rpcMap: { [id]: chain.rpcUrls[0], [COMMON_CHAIN_ID]: COMMON_CHAIN_RPC },
      metadata: { name: 'ZKProofport Demo', description: 'Connect the wallet for this demo.', url: location.origin, icons: [`${location.origin}/favicon.png`] },
    })).then(provider => {
      for (const event of ['accountsChanged', 'chainChanged', 'disconnect'] as const) provider.on(event, checkRemote);
      return provider;
    });
    remote = opening;
    // A failed start is forgotten, so the next press tries again.
    opening.catch(() => { if (remote === opening) remote = null; });
  }
  return remote;
}

const codeOf = (cause: unknown) => (cause as { code?: number } | null)?.code;

async function selectChain(provider: WalletProvider, chain: WalletChain, overWalletConnect: boolean) {
  if (Number(await provider.request({ method: 'eth_chainId' })) === Number(chain.chainId)) return;
  const change = () => provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chain.chainId }] });
  try { await change(); }
  catch (cause) {
    // Wallet apps word "I do not have this network" in many ways over WalletConnect; only a refusal is final.
    const code = codeOf(cause);
    if (code !== 4902 && (!overWalletConnect || (code !== undefined && USER_REFUSED.includes(code)))) throw cause;
    await provider.request({ method: 'wallet_addEthereumChain', params: [chain] });
    await change();
  }
}

/** The page's own test wallet on `chain`. Each demo keeps its own: several stay mounted at once, on different networks. */
export const openPageWallet = (chain: WalletChain): WalletProvider & { readonly account: string } => createPageWallet(chain);
/** Whether a demo starts on the page's own test wallet: there is no other, and no wallet app was asked for. */
export const startsOnPageWallet = () => !injected() && !wantsWalletApp();
export const wantsWalletApp = () => new URLSearchParams(location.search).get('wallet') === 'app';
export const hasBrowserWallet = () => !!injected();

/** Connects a wallet and puts it on `chain`; the caller then reads the account from the result. */
export async function openWallet(chain: WalletChain): Promise<WalletProvider> {
  const own = injected();
  if (own) {
    await own.request({ method: 'eth_requestAccounts' });
    await selectChain(own, chain, false);
    return own;
  }
  connected = null;
  const id = Number(chain.chainId);
  const provider = await remoteProvider(chain);
  if (!provider.session) {
    await provider.connect({ optionalChains: [id, COMMON_CHAIN_ID], rpcMap: { [id]: chain.rpcUrls[0], [COMMON_CHAIN_ID]: COMMON_CHAIN_RPC } });
  }
  const wallet = provider as unknown as WalletProvider;
  try { await selectChain(wallet, chain, true); }
  // A session kept from an earlier visit may be dead or on other terms: the next press pairs afresh.
  catch (cause) { await provider.disconnect().catch(() => {}); throw cause; }
  // A network the wallet has just added reaches the session a moment after the wallet's answer.
  let account: string | undefined;
  for (const end = Date.now() + ACCOUNT_WAIT_MS; ;) {
    account = (await wallet.request({ method: 'eth_accounts' }) as string[])[0];
    if (account || Date.now() > end) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!account) {
    await provider.disconnect().catch(() => {});
    throw new Error(`Your wallet did not share an account on ${chain.chainName}. Add this network in your wallet, then connect again.`);
  }
  provider.accounts = [account]; provider.chainId = id;
  connected = { provider, chain: id, account };
  return wallet;
}

/** The app of a wallet connected over WalletConnect, for a link on a phone whose browser did not open it by itself. */
export function walletApp(): { name: string; href: string } | null {
  if (!connected || injected()) return null;
  try {
    const choice = JSON.parse(localStorage.getItem('WALLETCONNECT_DEEPLINK_CHOICE') ?? 'null') as { name?: unknown; href?: unknown } | null;
    if (typeof choice?.href !== 'string' || typeof choice.name !== 'string' || /^\s*(javascript|data):/i.test(choice.href)) return null;
    return { name: choice.name, href: choice.href };
  } catch { return null; }
}

/** For tests: forget the WalletConnect wallet. */
export function resetWalletConnection() { remote = null; connected = null; watchers.clear(); }
