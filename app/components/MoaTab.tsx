'use client';

import { useEffect, useState } from 'react';
import { ArrowUpRight } from '@phosphor-icons/react';
import { demoById } from '@/lib/demo-catalog';
import CircuitDemo from './CircuitDemo';
import MoaDemo from './MoaDemo';
import './moa.css';

/** The same purchase paid by the visitor's own wallet. */
export const MOA_SALE_LINK = '?tab=binance&sale=1';
/** The Binance KYC proof alone, with an example order. */
export const MOA_PROOF_LINK = '?tab=binance&proof=1';

/**
 * Moa opens on the purchase, proof first: a test wallet on the page pays, so
 * every browser can finish it. Nothing may stand in front of the proof.
 */
export default function MoaTab() {
  const [view, setView] = useState<'purchase' | 'wallet' | 'proof'>('purchase');
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    setView(query.get('sale') === '1' ? 'wallet' : query.get('proof') === '1' ? 'proof' : 'purchase');
  }, []);
  const demo = demoById('binance');
  if (!demo) throw new Error("No demo 'binance' in the catalog.");
  return <>
    {view === 'proof' ? <CircuitDemo demo={demo} /> : <MoaDemo key={view} testWallet={view === 'purchase'} />}
    <p className="moa-switch">
      {view !== 'purchase' && <a href="?tab=binance">Buy with a test wallet</a>}
      {view !== 'wallet' && <a href={MOA_SALE_LINK}>Buy with your own wallet<ArrowUpRight size={14} /></a>}
      {view !== 'proof' && <a href={MOA_PROOF_LINK}>Try only the proof<ArrowUpRight size={14} /></a>}
    </p>
  </>;
}
