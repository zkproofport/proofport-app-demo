'use client';

import { useEffect, useState } from 'react';
import { ArrowUpRight } from '@phosphor-icons/react';
import { demoById } from '@/lib/demo-catalog';
import CircuitDemo from './CircuitDemo';
import MoaDemo from './MoaDemo';
import './moa.css';

/** The purchase on BSC testnet, which needs a wallet connected to the page. */
export const MOA_SALE_LINK = '?tab=binance&sale=1';

/**
 * Moa opens on the proof, like every other demo: one button, then the app. The
 * purchase is a page of its own, because it cannot start without a wallet and
 * a phone browser has none of its own.
 */
export default function MoaTab() {
  const [sale, setSale] = useState(false);
  useEffect(() => setSale(new URLSearchParams(window.location.search).get('sale') === '1'), []);
  const demo = demoById('binance');
  if (!demo) throw new Error("No demo 'binance' in the catalog.");
  return <>
    {sale ? <MoaDemo /> : <CircuitDemo demo={demo} />}
    <p className="moa-switch">{sale
      ? <a href="?tab=binance">Back to the Binance KYC proof</a>
      : <a href={MOA_SALE_LINK}>Buy MOA test tokens with your own wallet<ArrowUpRight size={14} /></a>}</p>
  </>;
}
