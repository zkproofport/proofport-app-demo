'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { BrowserProvider, Contract, JsonRpcProvider, ZeroHash, isAddress, type JsonRpcSigner } from 'ethers';
import { ProofportSDK, type RelayProofResult } from '@zkproofport-app/sdk';
import { getPinnedOprfKeyHash } from '@zkproofport-app/core';
import { DEMO_OPRF_DOMAIN, oprfEnvironmentForChain } from './oprf';
import { createSDK } from './sdk';
import { waitForVaultReceipt } from './giwa-vault';
import { guardWalletProvider } from './wallet-provider';
import { activeWallet, openPageWallet, openWallet, startsOnPageWallet, wantsWalletApp, watchWallet, type WalletProvider } from './wallet-connection';
import { DEMO_PROOF_WAIT_MS, describeFailure, isPendingRelayStatus, settleRelayResult } from './relay-outcome';
import { openMoaEncryption, type EncryptedRef, type MoaEncryption } from './moa-encryption';
import {
  BSC_TESTNET_CHAIN_ID, BSC_TESTNET_RPC, BSC_TESTNET_WALLET_PARAMS, CONFIDENTIAL_TOKEN_ABI, MOA_CIRCUIT, MOA_LIMIT, MOA_PROOF_ERRORS,
  MOA_SALE_ABI, MOA_SIGNER_VARIANTS, MOA_VERIFIERS, PAYMENT_APPROVAL_SECONDS, TEST_CASH_ABI, TEST_USD_AMOUNT, assertExpectedSale, buildMoaBuyAction,
  expectedMoaScope, moaErrorMessage, moaErrorName, moaSaleAddress, parseMoaAmount, prepareMoaBuyerProof, purchasedAmountHandle,
  type MoaBuyerProof,
} from './moa-sale';
import { signerVariantArgument } from './verifier-deployments';


/**
 * Where the buyer's proof stands. `ended` is a request the app declined or let
 * expire: neutral, with Try again.
 */
export type MoaPhase = 'idle' | 'requesting' | 'waiting' | 'verifying' | 'ready' | 'ended' | 'blocked';
/** The wallet action under way; each has its own line of text in the screen. */
export type MoaStep =
  | 'usd-mint' | 'usd-approve' | 'usd-wrap' | 'buy-check' | 'buy-approve' | 'buy-encrypt' | 'buy-send' | 'buy-confirm' | 'buy-read' | 'reveal';
export type MoaSaleInfo = { token: string; usd: string; round: bigint; roundEndsAt: number };
/** Decrypted amounts. Null means encrypted: the buyer has not revealed it since it last changed. */
export type MoaBalances = { moa: bigint | null; usd: bigint | null; purchased: bigint | null };
/** A confirmed purchase. `amount` is null until it is decrypted; zero means nothing moved. */
export type MoaPurchase = { hash: string; requested: bigint; amount: bigint | null; handle: string };

const REFRESH_MS = 20000;
const SETTLE_ATTEMPTS = 15;
const SETTLE_DELAY_MS = 1000;
const STALE_WALLET = 'Wallet or network changed. Reconnect the buying wallet and create a new proof.';
const PROVING: readonly MoaPhase[] = ['requesting', 'waiting', 'verifying'];
const HIDDEN: MoaBalances = { moa: null, usd: null, purchased: null };
const BSC_TESTNET = { id: BSC_TESTNET_CHAIN_ID, name: 'BSC testnet' };
const timeout = async <T,>(promise: Promise<T>, ms = 30000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The request timed out. Please try again.')), ms); })]); }
  finally { clearTimeout(timer); }
};

/** The configured sale, or null with the reason; the tab renders a notice instead of guessing an address. */
function configuredSale(): { address: string; error: '' } | { address: null; error: string } {
  try { return { address: moaSaleAddress(), error: '' }; }
  catch (cause) { return { address: null, error: (cause as Error).message }; }
}

export function useMoaSale({ preferTestWallet = false }: { preferTestWallet?: boolean } = {}) {
  const [account, setAccount] = useState('');
  const [phase, setPhase] = useState<MoaPhase>('idle');
  const [step, setStep] = useState<MoaStep | null>(null);
  const [info, setInfo] = useState<MoaSaleInfo | null>(null);
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [qr, setQr] = useState('');
  const [deepLink, setDeepLink] = useState('');
  const [proof, setProof] = useState<MoaBuyerProof | null>(null);
  const [balances, setBalances] = useState<MoaBalances>(HIDDEN);
  const [txHash, setTxHash] = useState('');
  const [purchase, setPurchase] = useState<MoaPurchase | null>(null);
  const [usdAdded, setUsdAdded] = useState(false);
  const [connecting, setConnecting] = useState(false);
  /** The account is the page's own test wallet, which signs without asking. */
  const [testWallet, setTestWallet] = useState(false);
  const pageWallet = useRef<ReturnType<typeof openPageWallet> | null>(null);
  function startTestWallet() {
    pageWallet.current = openPageWallet(BSC_TESTNET_WALLET_PARAMS);
    setAccount(pageWallet.current.account); setTestWallet(true);
  }
  const sale = configuredSale();
  const sdk = useRef<ProofportSDK | null>(null);
  const rpc = useRef<JsonRpcProvider | null>(null);
  const encryption = useRef<Promise<MoaEncryption> | null>(null);
  const proofVersion = useRef(0);
  const walletVersion = useRef(0);
  /** One wallet action, and one proof request, at a time. A proof request that waits for the phone leaves the wallet free. */
  const locked = useRef(false);
  const requesting = useRef(false);
  /** The newest block one of this page's transactions is in; amounts are never read from before it. */
  const seenBlock = useRef(0);
  const readProvider = useCallback(() => {
    if (!rpc.current) rpc.current = new JsonRpcProvider(BSC_TESTNET_RPC, BSC_TESTNET_CHAIN_ID, { staticNetwork: true, cacheTimeout: -1 });
    return rpc.current;
  }, []);
  const saleReader = (address: string) => new Contract(address, MOA_SALE_ABI, readProvider());

  const refresh = useCallback(async () => {
    let address: string;
    try { address = moaSaleAddress(); } catch { return; }
    try {
      const reader = new Contract(address, MOA_SALE_ABI, readProvider());
      const blockTag = await timeout(readProvider().getBlockNumber());
      const [token, usd, round] = await timeout(Promise.all([reader.token({ blockTag }), reader.usd({ blockTag }), reader.currentRound({ blockTag })]));
      const roundEndsAt = Number(await timeout(reader.roundEndsAt(round, { blockTag })));
      setInfo({ token, usd, round, roundEndsAt }); setReadError('');
    } catch { setReadError('The sale could not be read from BSC testnet. Retry in a moment.'); }
  }, [readProvider]);

  /** A wallet that never held test USD has no encrypted balance at all, so zero is known without a signature. */
  const usdToken = info?.usd;
  useEffect(() => {
    if (!testWallet || !account || !usdToken) return;
    let current = true;
    void new Contract(usdToken, CONFIDENTIAL_TOKEN_ABI, readProvider()).confidentialBalanceOf(account).then((handle: string) => {
      if (current && handle === ZeroHash) setBalances(known => known.usd === null ? { ...known, usd: BigInt(0) } : known);
    }, () => {});
    return () => { current = false; };
  }, [testWallet, account, usdToken, readProvider]);

  function closeEncryption() {
    const open = encryption.current;
    encryption.current = null;
    void open?.then(service => service.close(), () => {});
  }
  function dropProof() {
    proofVersion.current++; requesting.current = false;
    sdk.current?.disconnect(); sdk.current = null;
    setProof(null); setQr(''); setDeepLink(''); setNotice('');
  }

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);
  useEffect(() => {
    const changed = () => {
      // The browser's wallet says nothing about a demo that runs on the page's own.
      if (pageWallet.current) return;
      // The proof names the connected wallet, and every amount on the page is that wallet's.
      walletVersion.current++; locked.current = false;
      dropProof(); closeEncryption();
      setAccount(''); setPhase('idle'); setStep(null); setBalances(HIDDEN); setPurchase(null); setUsdAdded(false); setTxHash('');
      setError(STALE_WALLET);
    };
    const unwatch = watchWallet(changed);
    if (preferTestWallet ? !wantsWalletApp() : startsOnPageWallet()) { startTestWallet(); }
    return () => {
      unwatch();
      walletVersion.current++; proofVersion.current++;
      sdk.current?.disconnect(); closeEncryption(); rpc.current?.destroy(); rpc.current = null;
    };
  }, []);

  function clearWallet() {
    dropProof(); setPhase('idle'); setBalances(HIDDEN); setPurchase(null); setUsdAdded(false); setTxHash(''); setError('');
  }
  /** Buy with the page's own test wallet; nothing has to be connected. */
  function connectTestWallet() {
    if (locked.current || requesting.current) return;
    walletVersion.current++; closeEncryption(); clearWallet();
    startTestWallet();
  }

  async function connect() {
    if (locked.current || requesting.current) return;
    locked.current = true; setConnecting(true); setError('');
    try {
      const provider = await openWallet(BSC_TESTNET_WALLET_PARAMS);
      // The switch above fires chainChanged, so the wallet is read again rather than trusted from before it.
      const settled = walletVersion.current;
      const latest = await provider.request({ method: 'eth_accounts' }) as string[];
      if (!latest[0] || !isAddress(latest[0]) || Number(await provider.request({ method: 'eth_chainId' })) !== BSC_TESTNET_CHAIN_ID || settled !== walletVersion.current) {
        throw new Error('Reconnect your wallet on BSC testnet.');
      }
      closeEncryption(); clearWallet(); setTestWallet(false); pageWallet.current = null;
      setAccount(latest[0]);
    } catch (cause) { setError(moaErrorMessage(cause)); }
    finally { setConnecting(false); locked.current = false; }
  }

  /** The connected wallet, checked again right before it signs anything. */
  async function currentWallet(isCurrent: () => boolean): Promise<{ provider: WalletProvider; signer: JsonRpcSigner }> {
    const provider = pageWallet.current ?? activeWallet();
    if (!provider) throw new Error('Connect the buying wallet first.');
    const accounts = await provider.request({ method: 'eth_accounts' }) as string[];
    if (accounts[0]?.toLowerCase() !== account.toLowerCase() || Number(await provider.request({ method: 'eth_chainId' })) !== BSC_TESTNET_CHAIN_ID) {
      throw new Error('Reconnect the buying wallet on BSC testnet.');
    }
    const signer = await new BrowserProvider(guardWalletProvider(provider, BSC_TESTNET, isCurrent, STALE_WALLET)).getSigner(account);
    return { provider, signer };
  }

  function openEncryption(provider: WalletProvider): Promise<MoaEncryption> {
    if (!encryption.current) {
      const opening = openMoaEncryption(provider, readProvider());
      encryption.current = opening;
      // A failed start is forgotten, so the next press tries again.
      opening.catch(() => { if (encryption.current === opening) encryption.current = null; });
    }
    return encryption.current;
  }

  /** Runs one wallet action at a time; a wallet or network change ends it without touching the page again. */
  async function act(work: (isCurrent: () => boolean) => Promise<void>) {
    if (locked.current || !account) return;
    locked.current = true;
    const version = walletVersion.current;
    const isCurrent = () => version === walletVersion.current;
    setError(''); setTxHash('');
    try { await work(isCurrent); }
    catch (cause) {
      if (!isCurrent()) return;
      setError(moaErrorMessage(cause));
      if (MOA_PROOF_ERRORS.includes(moaErrorName(cause) ?? '')) { dropProof(); setPhase('blocked'); }
    } finally { if (isCurrent()) { locked.current = false; setStep(null); } }
  }

  /** Sends one transaction and waits for it, following a fee bump to its new hash. */
  async function send(isCurrent: () => boolean, request: Promise<{ hash: string; wait: () => Promise<unknown> }>) {
    const tx = await request;
    if (isCurrent()) setTxHash(tx.hash);
    const receipt = await waitForVaultReceipt(tx as Parameters<typeof waitForVaultReceipt>[0], hash => { if (isCurrent()) setTxHash(hash); });
    if (!isCurrent()) throw new Error(STALE_WALLET);
    seenBlock.current = Math.max(seenBlock.current, receipt.blockNumber);
    return receipt as Awaited<ReturnType<typeof waitForVaultReceipt>> & { logs: { address: string; topics: string[]; data: string }[] };
  }

  /**
   * Mint free test USD and turn it into its confidential form. Each of the
   * three transactions is skipped when an earlier, interrupted run already did it.
   */
  const getTestUsd = () => act(async isCurrent => {
    setUsdAdded(false);
    const { signer } = await currentWallet(isCurrent);
    const usd = await timeout(saleReader(moaSaleAddress()).usd()) as string;
    const cashAddress = await timeout(new Contract(usd, CONFIDENTIAL_TOKEN_ABI, readProvider()).underlying()) as string;
    const cashReader = new Contract(cashAddress, TEST_CASH_ABI, readProvider());
    const cash = new Contract(cashAddress, TEST_CASH_ABI, signer);
    const options = { chainId: BSC_TESTNET_CHAIN_ID };
    const [held, allowed] = await timeout(Promise.all([cashReader.balanceOf(account), cashReader.allowance(account, usd)])) as [bigint, bigint];
    if (!isCurrent()) return;
    if (held < TEST_USD_AMOUNT) { setStep('usd-mint'); await send(isCurrent, cash.mint(account, TEST_USD_AMOUNT, options)); }
    if (allowed < TEST_USD_AMOUNT) { setStep('usd-approve'); await send(isCurrent, cash.approve(usd, TEST_USD_AMOUNT, options)); }
    setStep('usd-wrap');
    await send(isCurrent, new Contract(usd, CONFIDENTIAL_TOKEN_ABI, signer).wrap(account, TEST_USD_AMOUNT, options));
    // A known balance grows by exactly what was added; an unrevealed one stays hidden.
    setBalances(known => ({ ...known, usd: known.usd === null ? null : known.usd + TEST_USD_AMOUNT }));
    setUsdAdded(true);
  });

  async function requestProof() {
    if (locked.current || requesting.current) return;
    if (!account) { setError('Connect the wallet that will buy first.'); return; }
    const connected = walletVersion.current;
    dropProof(); requesting.current = true;
    const current = proofVersion.current;
    const isCurrent = () => current === proofVersion.current && connected === walletVersion.current;
    setError(''); setPhase('requesting');
    let client: ProofportSDK | undefined;
    try {
      const address = moaSaleAddress();
      const buyer = account;
      const reader = saleReader(address);
      const blockTag = await timeout(readProvider().getBlockNumber());
      const round = await timeout(reader.currentRound({ blockTag })) as bigint;
      const [scope, domainHash, actionHash, oprfDomain, oprfKeyHash, verifiers, signerRoot, limit] = await timeout(Promise.all([
        reader.roundScope(round, { blockTag }), reader.domainSeparator({ blockTag }), reader.buyActionHash(buyer, { blockTag }),
        reader.OPRF_DOMAIN({ blockTag }), reader.oprfKeyHash({ blockTag }),
        Promise.all(MOA_SIGNER_VARIANTS.map(variant => reader.verifierFor(signerVariantArgument(variant), { blockTag }))), reader.signerRoot({ blockTag }),
        reader.LIMIT_PER_ROUND({ blockTag }),
      ]));
      if (!isCurrent()) return;
      const action = buildMoaBuyAction(buyer, address);
      assertExpectedSale({ scope, domainHash, actionHash, oprfDomain, oprfKeyHash, verifiers, signerRoot, limit }, {
        scope: expectedMoaScope(address, round), action, oprfDomain: DEMO_OPRF_DOMAIN,
        oprfKeyHash: getPinnedOprfKeyHash(oprfEnvironmentForChain(BSC_TESTNET_CHAIN_ID), MOA_CIRCUIT), verifiers: MOA_VERIFIERS,
      });
      // The wallet on the phone holds the BABT and signs Buy(buyer); the wallet connected here pays.
      client = createSDK();
      sdk.current = client;
      const pending = await timeout(client.createRelayRequest(MOA_CIRCUIT, { scope, oprfDomain, action }, {
        dappName: 'Moa', dappIcon: `${window.location.origin}/brand/moa-app-icon.png`,
        message: 'Buy MOA with the wallet you connected. Sign with the wallet that holds your BABT.',
      }));
      if (!isCurrent()) return;
      if (!pending.requestId || !pending.deepLink) throw new Error('The proof request is incomplete. Please try again.');
      const image = await client.generateQRCode(pending.deepLink, { width: 1080 });
      if (!isCurrent()) return;
      setQr(image); setDeepLink(pending.deepLink); setPhase('waiting');
      // Every status that is not pending ends the wait; settleRelayResult refuses one it does not know.
      let result: RelayProofResult | undefined;
      const expires = Date.now() + DEMO_PROOF_WAIT_MS;
      while (isCurrent() && Date.now() < expires) {
        const update = await timeout(client.pollResult(pending.requestId));
        if (!isPendingRelayStatus(update.status)) { result = update; break; }
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      if (!isCurrent()) return;
      if (!result) throw new Error('No answer came back from the relay. Please create a new proof.');
      const outcome = settleRelayResult(result);
      setQr(''); setDeepLink('');
      if (outcome.kind === 'cancelled' || outcome.kind === 'expired') { setNotice(outcome.message); setPhase('ended'); return; }
      if (outcome.kind !== 'proof') throw new Error(describeFailure(outcome));
      const bound = prepareMoaBuyerProof(outcome.result, pending.requestId, scope, oprfDomain, action);
      setPhase('verifying');
      const nullifier = await timeout(saleReader(address).verifyBuyer(buyer, bound.signerVariant, bound.proof, bound.publicInputs));
      if (!isCurrent()) return;
      if (nullifier !== bound.nullifier) throw new Error('The sale did not accept this proof.');
      // What this buyer bought earlier in the round is encrypted; only "nothing yet" is readable by all.
      const purchased = await timeout(saleReader(address).purchasedBy(bound.nullifier)) as string;
      if (!isCurrent()) return;
      setBalances(known => ({ ...known, purchased: purchased === ZeroHash ? BigInt(0) : null }));
      setProof(bound); setPhase('ready');
    } catch (cause) {
      if (!isCurrent()) return;
      setQr(''); setDeepLink(''); setError(moaErrorMessage(cause)); setPhase('blocked');
    } finally {
      client?.disconnect();
      if (isCurrent()) requesting.current = false;
    }
  }

  /** Cancels a proof request that is waiting for the phone. */
  function cancelProof() {
    dropProof(); setError(''); setPhase('idle');
  }

  const buy = (typed: string) => act(async isCurrent => {
    if (!proof) return;
    const bound = proof;
    const remaining = balances.purchased === null ? null : MOA_LIMIT - balances.purchased;
    const amount = parseMoaAmount(typed, remaining);
    if (balances.usd !== null && balances.usd < amount) throw new Error('Your confidential test USD does not cover this amount. Get test USD first.');
    if (bound.buyer.toLowerCase() !== account.toLowerCase()) throw new Error(STALE_WALLET);
    setPurchase(null); setUsdAdded(false);
    setStep('buy-check');
    const address = moaSaleAddress();
    const { provider, signer } = await currentWallet(isCurrent);
    // Free to check, and it says why: a proof that aged or a round that ended never reaches the wallet.
    const reader = saleReader(address);
    await timeout(reader.verifyBuyer(account, bound.signerVariant, bound.proof, bound.publicInputs));
    const usd = await timeout(reader.usd()) as string;
    const options = { chainId: BSC_TESTNET_CHAIN_ID };
    // A wallet that never held test USD has no encrypted balance at all, which anyone can see.
    if (await timeout(new Contract(usd, CONFIDENTIAL_TOKEN_ABI, readProvider()).confidentialBalanceOf(account)) === ZeroHash) {
      throw new Error('This wallet has no test USD. Get test USD first.');
    }
    if (!await timeout(new Contract(usd, CONFIDENTIAL_TOKEN_ABI, readProvider()).isOperator(account, address))) {
      if (!isCurrent()) return;
      setStep('buy-approve');
      const until = Math.floor(Date.now() / 1000) + PAYMENT_APPROVAL_SECONDS;
      await send(isCurrent, new Contract(usd, CONFIDENTIAL_TOKEN_ABI, signer).setOperator(address, until, options));
    }
    if (!isCurrent()) return;
    setStep('buy-encrypt');
    const service = await openEncryption(provider);
    const encrypted = await service.encrypt(amount, address, account);
    if (!isCurrent()) return;
    setStep('buy-send');
    const tx = new Contract(address, MOA_SALE_ABI, signer).buy(encrypted.handle, encrypted.inputProof, bound.signerVariant, bound.proof, bound.publicInputs, options) as Promise<{ hash: string; wait: () => Promise<unknown> }>;
    void tx.then(() => { if (isCurrent()) setStep('buy-confirm'); }, () => {});
    const receipt = await send(isCurrent, tx);
    const handle = purchasedAmountHandle(receipt, address, account);
    // Every figure revealed before this purchase is out of date now.
    setBalances(HIDDEN);
    setPurchase({ hash: receipt.hash, requested: amount, amount: null, handle });
    setStep('buy-read');
    await readAmounts(isCurrent, service, handle);
  });

  /**
   * Reads at one block that is not older than this page's own transactions: public
   * RPC servers can trail each other, and an older one would answer with the
   * amounts from before the purchase.
   */
  async function readSettled<T>(read: (blockTag: number) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        const blockTag = await timeout(readProvider().getBlockNumber());
        if (blockTag < seenBlock.current) throw new Error(`BSC testnet has not caught up with block ${seenBlock.current}. Please try again.`);
        return await timeout(read(blockTag));
      } catch (cause) {
        if (attempt >= SETTLE_ATTEMPTS) throw cause;
        await new Promise(resolve => setTimeout(resolve, SETTLE_DELAY_MS));
      }
    }
  }

  /** Decrypts the wallet's amounts, and a purchase's when its handle is given. */
  async function readAmounts(isCurrent: () => boolean, service: MoaEncryption, purchaseHandle?: string) {
    const address = moaSaleAddress();
    const reader = saleReader(address);
    const { token, usd, moaHandle, usdHandle, total } = await readSettled(async blockTag => {
      const [token, usd] = await Promise.all([reader.token({ blockTag }), reader.usd({ blockTag })]) as [string, string];
      const [moaHandle, usdHandle] = await Promise.all([
        new Contract(token, CONFIDENTIAL_TOKEN_ABI, readProvider()).confidentialBalanceOf(account, { blockTag }),
        new Contract(usd, CONFIDENTIAL_TOKEN_ABI, readProvider()).confidentialBalanceOf(account, { blockTag }),
      ]) as [string, string];
      // The round's running total belongs to the proof's nullifier. Only the wallet of its latest
      // purchase may read it, so another wallet of the same buyer keeps it hidden.
      let total: string | null = null;
      if (proof) {
        const handle = await reader.purchasedBy(proof.nullifier, { blockTag }) as string;
        if (handle === ZeroHash || await reader.canReadPurchased(proof.nullifier, account, { blockTag })) total = handle;
      }
      return { token, usd, moaHandle, usdHandle, total };
    });
    const values: (EncryptedRef & { set: (amount: bigint) => void })[] = [
      { handle: moaHandle, contract: token, set: amount => setBalances(known => ({ ...known, moa: amount })) },
      { handle: usdHandle, contract: usd, set: amount => setBalances(known => ({ ...known, usd: amount })) },
    ];
    if (total !== null) values.push({ handle: total, contract: address, set: amount => setBalances(known => ({ ...known, purchased: amount })) });
    if (purchaseHandle) {
      values.push({ handle: purchaseHandle, contract: address, set: amount => setPurchase(known => known && { ...known, amount }) });
    }
    if (!isCurrent()) return;
    const amounts = await service.reveal(values.map(({ handle, contract }) => ({ handle, contract })), [token, usd, address]);
    if (!isCurrent()) return;
    values.forEach((value, index) => value.set(amounts[index]));
  }

  const reveal = () => act(async isCurrent => {
    setStep('reveal');
    const { provider } = await currentWallet(isCurrent);
    const service = await openEncryption(provider);
    await readAmounts(isCurrent, service, purchase?.amount === null ? purchase.handle : undefined);
  });

  return {
    account, testWallet, connectTestWallet, phase, step, info, readError, error, notice, qr, deepLink, proof, balances, txHash, purchase, usdAdded, connecting,
    remaining: balances.purchased === null ? null : MOA_LIMIT - balances.purchased,
    saleAddress: sale.address, configError: sale.error, proving: PROVING.includes(phase), working: step !== null,
    connect, refresh, getTestUsd, requestProof, cancelProof, buy, reveal,
  };
}
