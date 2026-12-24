'use client';

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowUpRight, ArrowsClockwise, Check, Coins, LockKey } from '@phosphor-icons/react';
import { useMoaSale, type MoaPhase, type MoaStep } from '@/lib/useMoaSale';
import { BSC_TESTNET_EXPLORER, BSC_TESTNET_FAUCET, MOA_LIMIT, MOA_PROOF_LIFETIME_SECONDS, MOA_SIGNER_VARIANTS, MOA_VERIFIERS, displayAmount } from '@/lib/moa-sale';
import { ZKPROOFPORT_SYMBOL } from '@/lib/brand';
import { isMobileDevice } from '@/lib/device';
import { walletApp } from '@/lib/wallet-connection';
import AppDownloads from './AppDownloads';
import './moa.css';

const short = (value: string) => `${value.slice(0, 6)}…${value.slice(-4)}`;
const addressLink = (address: string) => `${BSC_TESTNET_EXPLORER}/address/${address}`;
const txLink = (hash: string) => `${BSC_TESTNET_EXPLORER}/tx/${hash}`;
const clock = (seconds: number) => new Date(seconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const day = (seconds: number) => new Date(seconds * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

const VERIFIER_NAMES: Record<(typeof MOA_SIGNER_VARIANTS)[number], string> = {
  standard: 'iPhone proof verifier', android: 'Android proof verifier', android_factory: 'Android proof verifier (factory key)',
};

/** What the page says while each wallet action runs. */
const STEP_TEXT: Record<MoaStep, string> = {
  'usd-mint': 'Minting test USD. Confirm in your wallet (1 of 3).',
  'usd-approve': 'Allowing the test USD to be made confidential. Confirm in your wallet (2 of 3).',
  'usd-wrap': 'Making your test USD confidential. Confirm in your wallet (3 of 3).',
  'buy-check': 'Checking your proof on BSC testnet.',
  'buy-approve': 'Allowing the sale to take your payment for one hour. Confirm in your wallet.',
  'buy-encrypt': 'Encrypting your amount. The first time takes a little longer.',
  'buy-send': 'Confirm the purchase in your wallet.',
  'buy-confirm': 'Purchase sent. Waiting for confirmation.',
  'buy-read': 'Purchase confirmed. Sign in your wallet to read your amounts. This can take two minutes.',
  reveal: 'Sign in your wallet to read your amounts. This can take two minutes.',
};
/** The same steps when the page's own test wallet signs by itself. */
const TEST_WALLET_STEP_TEXT: Record<MoaStep, string> = {
  'usd-mint': 'Minting test USD (1 of 3).',
  'usd-approve': 'Allowing the test USD to be made confidential (2 of 3).',
  'usd-wrap': 'Making your test USD confidential (3 of 3).',
  'buy-check': 'Checking your proof on BSC testnet.',
  'buy-approve': 'Allowing the sale to take your payment for one hour.',
  'buy-encrypt': 'Encrypting your amount. The first time takes a little longer.',
  'buy-send': 'Sending your purchase.',
  'buy-confirm': 'Purchase sent. Waiting for confirmation.',
  'buy-read': 'Purchase confirmed. Reading your amounts. This can take two minutes.',
  reveal: 'Reading your amounts. This can take two minutes.',
};
/** What the proof step says while a request is open. */
const WAITING_TEXT: Partial<Record<MoaPhase, string>> = {
  requesting: 'Preparing the proof request',
  waiting: 'Continue on your phone',
  verifying: 'Checking the proof on BSC testnet',
};
const USD_STEPS: readonly MoaStep[] = ['usd-mint', 'usd-approve', 'usd-wrap'];

function Step({ number, title, done, children }: { number: number; title: string; done: boolean; children?: ReactNode }) {
  return <li data-done={done}><span className="moa-step-number" aria-hidden="true">{done ? <Check size={16} weight="bold" /> : number}</span><div><h3>{title}{done && <span className="sr-only"> (done)</span>}</h3>{children}</div></li>;
}

/** `testWallet`: start on the page's own test wallet, so the proof is the first step in any browser. */
export default function MoaDemo({ testWallet: preferTestWallet = false }: { testWallet?: boolean }) {
  const flow = useMoaSale({ preferTestWallet });
  const { testWallet } = flow;
  const [amount, setAmount] = useState('');
  const [mobile, setMobile] = useState(false);
  useEffect(() => setMobile(isMobileDevice()), []);
  useEffect(() => { if (testWallet) setAmount('100'); }, [testWallet]);
  const { account, phase, step, info, proof, balances, purchase, working, proving } = flow;
  const open = flow.saleAddress !== null;
  const waitingText = proving ? WAITING_TEXT[phase] : undefined;
  if (proving && !waitingText) throw new Error(`No Moa wording for phase '${phase}'. Known: ${Object.keys(WAITING_TEXT).join(', ')}.`);
  const locked = working || proving || flow.connecting;
  // A phone browser may not open the wallet app by itself for each confirmation.
  const app = mobile && step && !testWallet ? walletApp() : null;
  const running = <p className="moa-pending" role="status"><span className="moa-spinner" />{step && (testWallet ? TEST_WALLET_STEP_TEXT : STEP_TEXT)[step]}{app && <a href={app.href}>Open {app.name}<ArrowUpRight size={14} /></a>}</p>;
  const usdRunning = step !== null && USD_STEPS.includes(step);

  function submit(event: FormEvent) {
    event.preventDefault();
    void flow.buy(amount);
  }

  const walletStep = <Step number={1} title="Connect the wallet that pays" done={!!account}>
      {account ? <p title={account}>{short(account)} on BSC testnet</p> : <>
        <p>This can be any wallet. It does not need to hold your BABT.</p>
        <button type="button" className="moa-primary" onClick={() => void flow.connect()} disabled={locked}>{flow.connecting ? 'Connecting…' : 'Connect wallet'}</button>
        {flow.error && <p className="moa-error" role="alert">{flow.error}</p>}
      </>}
    </Step>;
  const usdStep = <Step number={2} title="Get test USD" done={flow.usdAdded || purchase !== null || (balances.usd !== null && balances.usd > BigInt(0))}>
      {testWallet ? <p>Free, with no value. Get more whenever your balance runs short.</p>
              : <p>Free, with no value. Network fees need a little tBNB from the <a href={BSC_TESTNET_FAUCET} target="_blank" rel="noreferrer">testnet faucet<ArrowUpRight size={13} /></a></p>}
      {account && <button type="button" className="moa-secondary" onClick={() => void flow.getTestUsd()} disabled={locked}>Get 1,000 test USD</button>}
      {usdRunning && running}
      {flow.usdAdded && <p role="status">1,000 test USD added.</p>}
    </Step>;
  const proofStep = <Step number={testWallet ? 1 : 3} title="Prove you completed Binance KYC" done={!!proof}>
      {proof ? <>
        <p role="status">Proof accepted. <span suppressHydrationWarning>Buy before {clock(proof.attestedAt + MOA_PROOF_LIFETIME_SECONDS)}.</span></p>
        <button type="button" className="moa-link" onClick={() => void flow.requestProof()} disabled={locked}>Create a new proof</button>
      </> : proving ? <div className="moa-request" aria-live="polite">
        <p className="moa-pending"><span className="moa-spinner" />{waitingText}</p>
        {phase === 'waiting' && <>
          {!mobile && <img src={flow.qr} width={300} height={300} alt="Scan with ZKProofport to prove Binance KYC for this purchase" />}
          <p>{mobile ? 'Open ZKProofport and sign with the wallet that holds your BABT.' : 'Scan with ZKProofport, and sign with the wallet that holds your BABT.'}</p>
          <a href={flow.deepLink}>Open ZKProofport<ArrowUpRight size={14} /></a>
          <AppDownloads compact />
        </>}
        <button type="button" className="moa-link" onClick={flow.cancelProof}>Cancel proof request</button>
      </div> : <>
        {phase === 'ended' && <p role="status">{flow.notice}</p>}
        <p>Use the wallet that holds your Binance Account Bound Token (BABT). Its address is not in the proof.</p>
        {account && <button type="button" className="moa-primary" onClick={() => void flow.requestProof()} disabled={locked}>{phase === 'ended' || phase === 'blocked' ? 'Try again' : 'Prove with ZKProofport'}</button>}
      </>}
    </Step>;
  const buyStep = <Step number={testWallet ? 3 : 4} title="Buy MOA" done={purchase !== null && purchase.amount !== null && purchase.amount > BigInt(0)}>
      {proof && <form onSubmit={submit}>
        <label htmlFor="moa-amount">Amount of MOA</label>
        <input id="moa-amount" inputMode="decimal" autoComplete="off" value={amount} placeholder="100" maxLength={32} disabled={working} onChange={event => setAmount(event.target.value)} />
        <button type="submit" className="moa-primary" disabled={locked}>Buy MOA</button>
      </form>}
      {step !== null && step !== 'reveal' && !usdRunning && running}
      {purchase && <div className="moa-note" role="status">
        {purchase.amount === null ? <><h3>Purchase confirmed</h3><p>{working ? 'Reading the amount.' : 'Press Show my amounts to see how much you bought.'}</p></>
          : purchase.amount === BigInt(0) ? <><h3>Nothing was bought</h3><p>{displayAmount(purchase.requested)} MOA is over what you can still buy or over your test USD. You paid nothing.</p></>
          : <><h3>You bought {displayAmount(purchase.amount)} MOA</h3><p>You paid {displayAmount(purchase.amount)} test USD.</p></>}
        <a href={txLink(purchase.hash)} target="_blank" rel="noreferrer">View transaction<ArrowUpRight size={14} /></a>
      </div>}
    </Step>;

  return <main className="circuit-demo demo-binance" id="content-binance" tabIndex={-1}>
    <header className="experience-masthead"><div className="experience-wordmark">Moa</div><span>Token sale for verified people</span><span className="experience-demo-label">Testnet demo</span></header>
    <div className="country-layout moa-layout">
      <section className="country-statement">
        <Coins size={56} weight="light" /><h1>Verified buyers.<br /><span>Private amounts.</span></h1>
        <p>Moa (Masked Order Amounts)<br />A token sale for verified buyers, where your order amount stays off the public record.</p>
        <p>You prove Binance KYC without showing which wallet holds your BABT.</p>
        <div className="moa-sale" role="group" aria-label="Sale">
          <div className="moa-card-title"><h2>MOA community round</h2><button type="button" onClick={() => void flow.refresh()} disabled={!open} aria-label="Refresh sale"><ArrowsClockwise size={18} /></button></div>
          <dl>
            <div><dt>Price</dt><dd>1 test USD</dd></div>
            <div><dt>Limit per person</dt><dd>{displayAmount(MOA_LIMIT)} MOA a round</dd></div>
            <div><dt>This round ends</dt><dd suppressHydrationWarning>{info ? day(info.roundEndsAt) : '—'}</dd></div>
          </dl>
          {flow.readError && <p role="status">{flow.readError}</p>}
        </div>
        <div className="moa-sale" role="group" aria-label="Your amounts">
          <div className="moa-card-title"><h2>Your encrypted amounts</h2><LockKey size={20} /></div>
          <dl>
            <div><dt>Your MOA</dt><dd>{balances.moa === null ? 'Encrypted' : displayAmount(balances.moa)}</dd></div>
            <div><dt>Your test USD</dt><dd>{balances.usd === null ? 'Encrypted' : displayAmount(balances.usd)}</dd></div>
            <div><dt>You can still buy</dt><dd>{flow.remaining !== null ? `${displayAmount(flow.remaining)} MOA` : proof ? 'Encrypted' : 'Shown after your proof'}</dd></div>
          </dl>
          <button type="button" className="moa-secondary" onClick={() => void flow.reveal()} disabled={!account || !open || locked}>Show my amounts</button>
          {step === 'reveal' && running}
        </div>
      </section>

      <section className="moa-buy" aria-label="Buy MOA">
        {!open ? <div className="moa-note" role="status"><h3>The sale is closed</h3><p>Moa is not taking purchases right now.</p></div> : <ol className="moa-steps">
          {testWallet ? <>{proofStep}{usdStep}{buyStep}</> : <>{walletStep}{usdStep}{proofStep}{buyStep}</>}
        </ol>}
        {testWallet && account && <p>Paid by a test wallet this page made for you, {short(account)}. Its network fees are covered.</p>}
        {account && flow.error && <p className="moa-error" role="alert">{flow.error}</p>}
        {flow.txHash && !purchase && <a className="moa-tx" href={txLink(flow.txHash)} target="_blank" rel="noreferrer">Track transaction<ArrowUpRight size={14} /></a>}
      </section>
    </div>
    <footer className="demo-footer"><a href="https://zkproofport.com" target="_blank" rel="noreferrer"><img src={ZKPROOFPORT_SYMBOL} alt="" width={20} height={20} />Powered by ZKProofport<ArrowUpRight size={13} /></a>
      <details><summary>About this demo</summary>
        <p>Moa is a fictional brand, not affiliated with Binance. MOA and test USD are test tokens with no value. Amounts are confidential tokens (ERC-7984) on the Zama Protocol: you can read yours, and Moa can read what each purchase paid. The buying wallet&rsquo;s address and the time of each purchase are public.</p>
        <p className="moa-contracts">
          {flow.saleAddress && <a href={addressLink(flow.saleAddress)} target="_blank" rel="noreferrer">Sale<ArrowUpRight size={13} /></a>}
          {info && <><a href={addressLink(info.token)} target="_blank" rel="noreferrer">MOA token<ArrowUpRight size={13} /></a><a href={addressLink(info.usd)} target="_blank" rel="noreferrer">Test USD<ArrowUpRight size={13} /></a></>}
          {MOA_SIGNER_VARIANTS.map((variant, index) => <a key={variant} href={addressLink(MOA_VERIFIERS[index])} target="_blank" rel="noreferrer">{VERIFIER_NAMES[variant]}<ArrowUpRight size={13} /></a>)}
        </p>
      </details></footer>
  </main>;
}
