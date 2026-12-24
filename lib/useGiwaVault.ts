'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { BrowserProvider, Contract, JsonRpcProvider, TypedDataEncoder, isAddress, toBeHex } from 'ethers';
import { CIRCUIT_IDS, ProofportSDK, type RelayProofResult, type SignerVariant } from '@zkproofport-app/sdk';
import { getPinnedOprfKeyHash } from '@zkproofport-app/core';
import { GIWA_CHAIN_ID, prepareGiwaMembershipProof } from './giwa-membership';
import { DEMO_OPRF_DOMAIN, oprfEnvironmentForChain } from './oprf';
import { signerVariantArgument } from './verifier-deployments';
import { createSDK } from './sdk';
import { activeWallet, openPageWallet, openWallet, startsOnPageWallet, watchWallet } from './wallet-connection';
import { DEMO_PROOF_WAIT_MS, describeFailure, isPendingRelayStatus, settleRelayResult } from './relay-outcome';
import { EXPLORER, GIWA_RPC, GIWA_WALLET_PARAMS, TOKEN_ABI, TOKEN_ADDRESS, VAULT_ABI, VAULT_ADDRESS, VAULT_PROOF_ERRORS, buildGiwaDepositAction, guardGiwaWalletProvider, parseVaultAmount, vaultErrorMessage, vaultErrorName, waitForVaultReceipt } from './giwa-vault';

type Phase = 'idle' | 'checking' | 'blocked' | 'requesting' | 'waiting' | 'verifying' | 'ready' | 'minting' | 'approving' | 'depositing' | 'withdrawing' | 'success';
type BoundProof = { proof: string; publicInputs: string[]; scope: string; amount: bigint; account: string; signerVariant: SignerVariant };
type Balances = { wallet: bigint | null; deposited: bigint | null; total: bigint; allowance: bigint | null };
/** What one press of Get test dKRW adds, unless the deposit needs more. */
const TEST_KRW_AMOUNT = parseVaultAmount('100000');
const timeout = async <T,>(promise: Promise<T>, ms = 30000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The request timed out. Please try again.')), ms); })]); }
  finally { clearTimeout(timer); }
};

export function useGiwaVault() {
  const [account, setAccount] = useState('');
  const [amount, setAmount] = useState('10000');
  const [mode, setMode] = useState<'deposit' | 'withdraw'>('deposit');
  const [phase, setPhase] = useState<Phase>('idle');
  const [balances, setBalances] = useState<Balances | null>(null);
  const [readError, setReadError] = useState('');
  const [error, setError] = useState('');
  const [qr, setQr] = useState('');
  const [deepLink, setDeepLink] = useState('');
  const [proof, setProof] = useState<BoundProof | null>(null);
  const [txHash, setTxHash] = useState('');
  const [receipt, setReceipt] = useState<{ hash: string; amount: bigint; action: string } | null>(null);
  const [connecting, setConnecting] = useState(false);
  /** The account is the page's own test wallet, which signs without asking. */
  const [testWallet, setTestWallet] = useState(false);
  const pageWallet = useRef<ReturnType<typeof openPageWallet> | null>(null);
  function startTestWallet() {
    pageWallet.current = openPageWallet(GIWA_WALLET_PARAMS);
    setAccount(pageWallet.current.account); setTestWallet(true);
  }
  const sdk = useRef<ProofportSDK | null>(null);
  const rpc = useRef<JsonRpcProvider | null>(null);
  const version = useRef(0);
  const locked = useRef(false);
  const walletBusy = useRef(false);
  const readVersion = useRef(0);
  const walletVersion = useRef(0);
  const readProvider = useCallback(() => {
    if (!rpc.current) rpc.current = new JsonRpcProvider(GIWA_RPC, GIWA_CHAIN_ID, { staticNetwork: true, cacheTimeout: -1 });
    return rpc.current;
  }, []);
  const vault = () => new Contract(VAULT_ADDRESS, VAULT_ABI, readProvider());

  const refresh = useCallback(async () => {
    const current = ++readVersion.current;
    const address = account;
    try {
      const token = new Contract(TOKEN_ADDRESS, TOKEN_ABI, readProvider());
      const contract = new Contract(VAULT_ADDRESS, VAULT_ABI, readProvider());
      const [wallet, deposited, total, allowance] = await timeout(Promise.all([
        address ? token.balanceOf(address) : null, address ? contract.balanceOf(address) : null,
        contract.totalDeposits(), address ? token.allowance(address, VAULT_ADDRESS) : null,
      ]));
      if (current !== readVersion.current) return;
      setBalances({ wallet, deposited, total, allowance }); setReadError('');
    } catch { if (current === readVersion.current) setReadError('Live balances are unavailable. Retry before submitting a transaction.'); }
  }, [account, readProvider]);

  function reset() {
    version.current++; locked.current = false;
    sdk.current?.disconnect(); sdk.current = null;
    setProof(null); setReceipt(null); setQr(''); setDeepLink(''); setError(''); setPhase('idle'); setTxHash('');
  }
  useEffect(() => {
    setBalances(null); void refresh();
    const timer = setInterval(() => void refresh(), 20000);
    return () => { clearInterval(timer); readVersion.current++; };
  }, [refresh]);
  useEffect(() => {
    const changed = () => {
      // The browser's wallet says nothing about a demo that runs on the page's own.
      if (pageWallet.current) return;
      // Both the proof and transaction belong to the connected account.
      walletVersion.current++; reset(); setAccount(''); setBalances(null);
      setError('Wallet or network changed. Reconnect your wallet and generate a new proof.');
    };
    const unwatch = watchWallet(changed);
    if (startsOnPageWallet()) { startTestWallet(); }
    return () => { unwatch(); version.current++; sdk.current?.disconnect(); rpc.current?.destroy(); rpc.current = null; };
  }, []);

  /** Continue without a wallet: the page's own test wallet deposits. */
  function connectTestWallet() {
    if (walletBusy.current || locked.current) return;
    walletVersion.current++; reset(); setBalances(null);
    startTestWallet();
  }

  async function connect() {
    if (walletBusy.current || locked.current) return;
    walletBusy.current = true; setConnecting(true); setError('');
    try {
      const provider = await openWallet(GIWA_WALLET_PARAMS);
      const connectedVersion = walletVersion.current;
      const latest = await provider.request({ method: 'eth_accounts' }) as string[];
      if (!latest[0] || !isAddress(latest[0]) || Number(await provider.request({ method: 'eth_chainId' })) !== GIWA_CHAIN_ID || connectedVersion !== walletVersion.current) throw new Error('Reconnect your wallet on GIWA Sepolia.');
      reset(); setTestWallet(false); pageWallet.current = null; setAccount(latest[0]);
    } catch (cause) { setError(vaultErrorMessage(cause)); }
    finally { walletBusy.current = false; setConnecting(false); }
  }

  async function signer(isCurrent: () => boolean) {
    const provider = pageWallet.current ?? activeWallet();
    if (!provider || !account) throw new Error('Connect the operational wallet first.');
    const accounts = await provider.request({ method: 'eth_accounts' }) as string[];
    if (accounts[0]?.toLowerCase() !== account.toLowerCase() || Number(await provider.request({ method: 'eth_chainId' })) !== GIWA_CHAIN_ID) throw new Error('Reconnect the operational wallet on GIWA Sepolia.');
    return new BrowserProvider(guardGiwaWalletProvider(provider, isCurrent)).getSigner(account);
  }

  async function requestProof() {
    if (locked.current || walletBusy.current) return;
    if (!account) { setError('Connect your wallet before generating an eligibility proof.'); return; }
    locked.current = true; const current = ++version.current;
    setError(''); setProof(null); setPhase('requesting'); setTxHash('');
    let client: ProofportSDK | undefined;
    try {
      const units = parseVaultAmount(amount);
      const target = account;
      const contract = vault();
      const blockTag = await timeout(readProvider().getBlockNumber());
      const [scope, nonce, domainHash, actionHash, oprfDomain, oprfKeyHash] = await timeout(Promise.all([
        contract.depositScope(target, units, { blockTag }), contract.nonces(target, { blockTag }),
        contract.domainSeparator({ blockTag }), contract.depositActionHash(target, units, { blockTag }),
        contract.OPRF_DOMAIN({ blockTag }), contract.OPRF_KEY_HASH({ blockTag }),
      ]));
      const action = buildGiwaDepositAction(target, units, nonce);
      // The vault pins the OPRF domain and key; a vault pinning others refuses every proof this page asks for.
      if (oprfDomain !== DEMO_OPRF_DOMAIN || String(oprfKeyHash).toLowerCase() !== getPinnedOprfKeyHash(oprfEnvironmentForChain(GIWA_CHAIN_ID), CIRCUIT_IDS.GIWA_ATTESTATION) ||
          TypedDataEncoder.hashDomain(action.domain) !== domainHash ||
          TypedDataEncoder.hashStruct(action.primaryType, action.types, action.message) !== actionHash) {
        throw new Error('The configured Vault uses a different deposit action. Please reload the demo.');
      }
      if (current !== version.current) return;
      // The browser calls the relay directly, as any dApp does. createSDK's random key
      // authenticates only the relay request. The app's attested wallet signs the
      // deposit action; the connected operational wallet moves dKRW.
      client = createSDK();
      sdk.current = client;
      const pending = await timeout(client.createRelayRequest(CIRCUIT_IDS.GIWA_ATTESTATION, { scope, oprfDomain, action }, {
        dappName: 'Gotgan', dappIcon: `${window.location.origin}/brand/gotgan-app-icon.png`,
        message: `Prove eligibility for a ${amount} dKRW deposit into Gotgan from your operational wallet.`,
      }));
      if (current !== version.current) return;
      if (!pending.requestId || !pending.deepLink) throw new Error('The proof request is incomplete. Please try again.');
      const image = await client.generateQRCode(pending.deepLink, { width: 1080 });
      if (current !== version.current) return;
      setQr(image); setDeepLink(pending.deepLink); setPhase('waiting');
      let result: RelayProofResult | undefined;
      // Every status that is not pending ends the wait — error, cancelled and
      // expired included — and settleRelayResult refuses one it does not know.
      const expires = Date.now() + DEMO_PROOF_WAIT_MS;
      while (current === version.current && Date.now() < expires) {
        const update = await timeout(client.pollResult(pending.requestId));
        if (!isPendingRelayStatus(update.status)) { result = update; break; }
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      if (current !== version.current) return;
      if (!result) throw new Error('No answer came back from the relay. Please generate a new proof.');
      const outcome = settleRelayResult(result);
      if (outcome.kind !== 'proof') throw new Error(describeFailure(outcome));
      const response = prepareGiwaMembershipProof(outcome.result, pending.requestId, scope, oprfDomain, action);
      const bound: BoundProof = {
        proof: response.proof!, publicInputs: response.publicInputs!.map(value => toBeHex(BigInt(value), 32)), scope, amount: units, account: target,
        signerVariant: response.signerVariant,
      };
      setPhase('verifying');
      const valid = await timeout(vault().verifyEligibility(target, units, signerVariantArgument(bound.signerVariant), bound.proof, bound.publicInputs));
      if (current !== version.current) return;
      if (!valid) throw new Error('The Vault did not accept this proof.');
      setProof(bound); setPhase('ready'); setQr(''); setDeepLink('');
    } catch (cause) { if (current === version.current) { setError(vaultErrorMessage(cause)); setPhase('blocked'); } }
    finally { client?.disconnect(); if (current === version.current) locked.current = false; }
  }

  async function act(action: 'mint' | 'deposit' | 'approve' | 'withdraw') {
    if (locked.current || !account) return;
    locked.current = true; const current = ++version.current;
    const connectedVersion = walletVersion.current;
    const isCurrent = () => current === version.current && connectedVersion === walletVersion.current;
    setError(''); setTxHash(''); setPhase('checking');
    try {
      const units = parseVaultAmount(amount);
      const contract = vault();
      // A real eth_call against deposit exercises the exact missing-proof branch,
      // without prompting for or broadcasting a transaction destined to revert.
      // The vault refuses an empty proof before it reads the signer package, so
      // there is no package to name; the standard one is passed only to fill the slot.
      if (action === 'deposit' && !proof) {
        await timeout(contract.deposit.staticCall(units, signerVariantArgument('standard'), '0x', [], { from: account }));
        throw new Error('Unexpected Vault response. No transaction was sent.');
      }
      const connectedSigner = await signer(isCurrent);
      if (!isCurrent()) return;
      const token = new Contract(TOKEN_ADDRESS, TOKEN_ABI, connectedSigner);
      if (action === 'mint') {
        // Anyone may mint dKRW: it is a test token with no value.
        setPhase('minting');
        const tx = await token.mint(account, units > TEST_KRW_AMOUNT ? units : TEST_KRW_AMOUNT, { chainId: GIWA_CHAIN_ID });
        if (isCurrent()) setTxHash(tx.hash);
        await waitForVaultReceipt(tx, hash => { if (isCurrent()) setTxHash(hash); });
        if (!isCurrent()) return;
        setTxHash(''); setPhase(proof ? 'ready' : 'idle');
        await refresh();
        return;
      }
      if (action !== 'withdraw') {
        const scope = await timeout(contract.depositScope(account, units));
        if (!isCurrent()) return;
        if (!proof || proof.account.toLowerCase() !== account.toLowerCase() || proof.amount !== units || scope !== proof.scope) {
          setProof(null); throw new Error('The deposit changed. Generate a new eligibility proof.');
        }
        const available: bigint = await timeout(token.balanceOf(account));
        if (available < units) throw new Error('Your wallet does not have enough dKRW. Get test dKRW first.');
      } else if (await timeout(contract.balanceOf(account)) < units) throw new Error('The withdrawal exceeds your deposited balance.');
      if (!isCurrent()) return;
      if (action === 'deposit' && await timeout(token.allowance(account, VAULT_ADDRESS)) < units) throw new Error('Approve dKRW before depositing.');
      if (!isCurrent()) return;
      const writable = new Contract(VAULT_ADDRESS, VAULT_ABI, connectedSigner);
      setPhase(action === 'approve' ? 'approving' : action === 'deposit' ? 'depositing' : 'withdrawing');
      // Each write is a distinct user action with a wallet confirmation.
      const transaction = { chainId: GIWA_CHAIN_ID };
      const tx = action === 'approve' ? await token.approve(VAULT_ADDRESS, units, transaction)
        : action === 'deposit' ? await writable.deposit(units, signerVariantArgument(proof!.signerVariant), proof!.proof, proof!.publicInputs, transaction)
        : await writable.withdraw(units, transaction);
      if (isCurrent()) setTxHash(tx.hash);
      const confirmed = await waitForVaultReceipt(tx, hash => {
        if (isCurrent()) setTxHash(hash);
      });
      if (!isCurrent()) return;
      setTxHash(confirmed.hash);
      if (action === 'approve') setPhase('ready');
      else { setReceipt({ hash: confirmed.hash, amount: units, action }); setProof(null); setPhase('success'); }
      await refresh();
    } catch (cause) {
      if (!isCurrent()) return;
      if (action === 'deposit' && !proof && vaultErrorName(cause) === 'ProofRequired') setPhase('blocked');
      else {
        const invalidProof = VAULT_PROOF_ERRORS.includes(vaultErrorName(cause) ?? '');
        if (invalidProof) setProof(null);
        setError(vaultErrorMessage(cause)); setPhase(invalidProof ? 'blocked' : proof ? 'ready' : 'idle');
      }
    } finally { if (isCurrent()) { locked.current = false; } }
  }

  const busy = ['checking', 'requesting', 'waiting', 'verifying', 'minting', 'approving', 'depositing', 'withdrawing'].includes(phase);
  let units: bigint | null = null;
  try { units = parseVaultAmount(amount); } catch { /* The form keeps editable partial input. */ }
  const approvalNeeded = !!proof && units !== null && (balances?.allowance == null || balances.allowance < units);
  const short = mode === 'deposit' && units !== null && balances?.wallet != null && balances.wallet < units;
  return { account, testWallet, short, connectTestWallet, amount, mode, phase, balances, readError, error, qr, deepLink, proof, txHash, receipt, connecting, busy, units, approvalNeeded,
    connect, refresh, requestProof, act, reset,
    changeAmount: (value: string) => { if (!locked.current) { reset(); setAmount(value); } },
    changeMode: (value: 'deposit' | 'withdraw') => { if (!locked.current) { reset(); setMode(value); } },
  };
}
