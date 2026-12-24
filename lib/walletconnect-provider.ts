import { EthereumProvider, type EthereumProviderOptions } from '@walletconnect/ethereum-provider';

/**
 * WalletConnect's EthereumProvider 2.25.0 answers a wallet's raw "chain
 * changed" notice by asking the wallet to switch to that chain again, without
 * awaiting it. During pairing that request rejects, because the session is not
 * ready. The normalized chainChanged event already updates the chain, so the
 * raw notice is only a notice here. proofport-ai/packages/approval-web carries
 * the same adapter; recheck both when the package moves.
 */
export class DemoEthereumProvider extends EthereumProvider {
  static override async init(options: EthereumProviderOptions): Promise<DemoEthereumProvider> {
    const provider = new DemoEthereumProvider();
    await provider.initialize(options);
    return provider;
  }

  protected override setChainId(_chain: string): void {}
}
