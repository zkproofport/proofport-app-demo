'use client';

import { useState } from 'react';

/** What the example wallet starts with, and what one press of the button adds. */
export const EXAMPLE_USD = 1000;
const MAX_ORDER = 1000;
const show = (value: number) => value.toLocaleString('en-US');

/**
 * The example order on the proof screen: a balance that lives on this page, so
 * an order can run short and be topped up on any browser, with no wallet. The
 * purchase on BSC testnet is MoaDemo.
 */
export default function MoaOrder({ verified }: { verified: boolean }) {
  const [amount, setAmount] = useState('100');
  const [usd, setUsd] = useState(EXAMPLE_USD);
  const [moa, setMoa] = useState(0);
  const [placed, setPlaced] = useState(0);
  const typed = amount.trim();
  const order = /^[1-9]\d{0,3}$/.test(typed) && Number(typed) <= MAX_ORDER ? Number(typed) : null;
  const short = order !== null && order > usd;

  const status = !verified ? 'Orders open after your proof passes.'
    : order === null ? `Enter a whole number from 1 to ${show(MAX_ORDER)}.`
    : short ? `You need ${show(order - usd)} more test USD. Press Get ${show(EXAMPLE_USD)} test USD.`
    : placed ? `Example order for ${show(placed)} MOA placed on this page. No payment was taken.`
    : 'Verified. You can place an example order.';

  function place() {
    if (!verified || order === null || short) return;
    setUsd(usd - order); setMoa(moa + order); setPlaced(order);
  }

  return <div className="moa-order" role="group" aria-label="Example order">
    <span>Example sale</span><strong>MOA community round</strong>
    <dl>
      <div><dt>Price</dt><dd>1 test USD</dd></div>
      <div><dt>Order size</dt><dd>1 to {show(MAX_ORDER)} MOA</dd></div>
      <div><dt>Your example balance</dt><dd>{show(usd)} test USD</dd></div>
      <div><dt>Your example MOA</dt><dd>{show(moa)} MOA</dd></div>
    </dl>
    <label htmlFor="moa-amount">Amount of MOA</label>
    <input id="moa-amount" inputMode="numeric" autoComplete="off" value={amount} disabled={!verified} aria-describedby="moa-order-status" onChange={event => { setAmount(event.target.value); setPlaced(0); }} />
    <div className="moa-order-actions">
      <button type="button" disabled={!verified || order === null || short} onClick={place}>Place example order</button>
      <button type="button" className="moa-top-up" disabled={!verified} onClick={() => { setUsd(usd + EXAMPLE_USD); setPlaced(0); }}>Get {show(EXAMPLE_USD)} test USD</button>
    </div>
    <p id="moa-order-status" role="status">{status}</p>
  </div>;
}
