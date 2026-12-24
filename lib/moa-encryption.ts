import type { Provider } from 'ethers';
import type { Eip1193Provider } from 'ethers';
import type { ZamaSDK } from '@zama-fhe/sdk';
import { BSC_TESTNET_CHAIN_ID, BSC_TESTNET_RPC } from './moa-sale';

/**
 * Encrypting a purchase and decrypting one's own amounts.
 *
 * The SDK is loaded on first use, in the browser only: it brings a WebAssembly
 * module and fetches the network's encryption key, which nobody who only looks
 * at the page needs.
 */
export type EncryptedAmount = { handle: string; inputProof: string };
/** An encrypted value and the contract it is read through. */
export type EncryptedRef = { handle: string; contract: string };
export type MoaEncryption = {
  encrypt(amount: bigint, contract: string, user: string): Promise<EncryptedAmount>;
  /** Decrypts values this wallet may read, asking for one signature that covers `contracts`. */
  reveal(values: readonly EncryptedRef[], contracts: readonly string[]): Promise<bigint[]>;
  close(): void;
};

type Hex = `0x${string}`;
const hex = (value: string) => value as Hex;

/** How long a signature that allows decryption lasts, in days. */
export const DECRYPTION_PERMIT_DAYS = 1;
/** A value is computed shortly after its transaction confirms, so reading it at once can be early. */
const REVEAL_ATTEMPTS = 6;
const REVEAL_DELAY_MS = 5000;
const RETRYABLE = ['RELAYER_REQUEST_FAILED', 'DECRYPTION_FAILED', 'RPC_RATE_LIMITED'];
/**
 * The service's own answer when the network has not published a value: it says so
 * only after waiting about 90 seconds, and a busy network can take hours. Asking
 * again at once would keep the page busy for minutes and change nothing.
 */
const STILL_PROCESSING = 'readiness_check_timed_out';
export const AMOUNTS_PROCESSING = 'AMOUNTS_PROCESSING';
/** The reason the encryption service itself gave, when the SDK's error carries one. */
const serviceLabel = (cause: unknown) => (cause as { cause?: { relayerApiError?: { label?: unknown } } })?.cause?.relayerApiError?.label;

/** The three operations the page needs, over a configured SDK. */
export function moaEncryptionFrom(sdk: Pick<ZamaSDK, 'encrypt' | 'permits' | 'decryption' | 'terminate'>, delayMs = REVEAL_DELAY_MS): MoaEncryption {
  return {
    async encrypt(amount, contract, user) {
      const { encryptedValues, inputProof } = await sdk.encrypt({
        values: [{ value: amount, type: 'euint64' }], contractAddress: hex(contract), userAddress: hex(user),
      });
      if (encryptedValues.length !== 1) throw new Error(`Expected one encrypted amount, got ${encryptedValues.length}.`);
      return { handle: encryptedValues[0], inputProof };
    },
    async reveal(values, contracts) {
      await sdk.permits.grantPermit(contracts.map(hex));
      const pairs = values.map(value => ({ encryptedValue: hex(value.handle), contractAddress: hex(value.contract) }));
      for (let attempt = 1; ; attempt++) {
        try {
          const clear = await sdk.decryption.decryptValues(pairs, { type: 'euint64' });
          return pairs.map(({ encryptedValue }) => {
            const amount = clear[encryptedValue];
            if (typeof amount !== 'bigint') throw new Error('An encrypted amount came back without a value.');
            return amount;
          });
        } catch (cause) {
          if (serviceLabel(cause) === STILL_PROCESSING) {
            throw Object.assign(new Error('The network has not published these amounts.', { cause }), { code: AMOUNTS_PROCESSING });
          }
          if (attempt >= REVEAL_ATTEMPTS || !RETRYABLE.includes(String((cause as { code?: unknown })?.code))) throw cause;
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
      }
    },
    close: () => sdk.terminate(),
  };
}

/** The connected wallet's encryption on BSC testnet. */
export async function openMoaEncryption(ethereum: Eip1193Provider, provider: Provider): Promise<MoaEncryption> {
  const [{ ZamaSDK }, { createConfig }, { web }, { bscTestnet }] = await Promise.all([
    import('@zama-fhe/sdk'), import('@zama-fhe/sdk/ethers'), import('@zama-fhe/sdk/web'), import('@zama-fhe/sdk/chains'),
  ]);
  if (bscTestnet.id !== BSC_TESTNET_CHAIN_ID) throw new Error(`The encryption SDK's BSC testnet is chain ${bscTestnet.id}, not ${BSC_TESTNET_CHAIN_ID}.`);
  const config = createConfig({
    chains: [{ ...bscTestnet, network: BSC_TESTNET_RPC }],
    ethereum: ethereum as unknown as Parameters<typeof createConfig>[0]['ethereum'] & object,
    provider,
    relayers: { [bscTestnet.id]: web() },
    permitTTL: DECRYPTION_PERMIT_DAYS,
    telemetry: 'off',
  });
  return moaEncryptionFrom(new ZamaSDK(config));
}
