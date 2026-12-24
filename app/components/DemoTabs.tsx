'use client';

import { useEffect, useState, type ComponentType, type ReactNode, type KeyboardEvent } from 'react';
import { CircleHalf } from '@phosphor-icons/react';
import { DEMOS, type DemoDefinition, type DemoId } from '@/lib/demo-catalog';
import CircuitDemo from './CircuitDemo';
import GiwaDemo from './GiwaDemo';
import SsiatDemo from './SsiatDemo';
import MoaDemo from './MoaDemo';
import AppDownloads from './AppDownloads';
import './demos.css';
import ZKProofportWordmark from './ZKProofportWordmark';
import { ZKPROOFPORT_SYMBOL } from '@/lib/brand';

type Tab = DemoId | 'all';
type Theme = 'system' | 'light' | 'dark';
type TabRow = { id: Tab; label: string; status?: 'Live' | 'PoC' };
const TABS: readonly TabRow[] = [
  { id: 'kyc', label: 'Markets', status: 'Live' },
  { id: 'country', label: 'Borderless', status: 'Live' },
  { id: 'email', label: 'zk blind', status: 'Live' },
  { id: 'passport', label: 'Townhall', status: 'Live' },
  { id: 'giwa', label: 'Gotgan', status: 'PoC' },
  { id: 'ssiat', label: 'Ssiat', status: 'PoC' },
  { id: 'binance', label: 'Moa', status: 'PoC' },
  { id: 'all', label: 'All demos' },
];

/**
 * The tabs a visitor sees, in this order. This list is the one switch: a tab
 * left out keeps its demo code, its catalog row and its tests, but gets no
 * button, and its panel is not in the page. All demos is left out with the
 * others because its page is the Markets, Borderless and zk blind cards.
 *
 * Opening `?tab=<id>` for a left-out tab still shows it: the browser E2E
 * (e2e/relay-outcomes-browser.test.ts) checks how a relay request ends through
 * `?tab=kyc` and `?tab=all`.
 */
export const SHOWN_TABS: readonly [Tab, ...Tab[]] = ['giwa', 'ssiat', 'passport', 'binance'];
function tabRow(id: Tab): TabRow {
  const row = TABS.find(item => item.id === id);
  if (!row) throw new Error(`No tab '${id}'. Known: ${TABS.map(item => item.id).join(', ')}.`);
  return row;
}
const tabs = SHOWN_TABS.map(tabRow);
const isShown = (id: Tab) => SHOWN_TABS.includes(id);
const DEFAULT_TAB: Tab = SHOWN_TABS[0];

/**
 * Demos with a screen of their own instead of the shared CircuitDemo, with the
 * browser title and icon that screen uses. Every other demo renders through
 * CircuitDemo, whose DemoExperience throws for a demo it has no branch for.
 */
export const DEDICATED_SCREENS: Partial<Record<DemoId, { Screen: ComponentType; title: string; icon: { href: string; type: string } }>> = {
  giwa: { Screen: GiwaDemo, title: 'Gotgan — A KYC-gated vault on GIWA', icon: { href: '/brand/gotgan-app-icon.svg', type: 'image/svg+xml' } },
  ssiat: { Screen: SsiatDemo, title: 'Ssiat — A testnet seed drop on GIWA Sepolia', icon: { href: '/brand/ssiat-app-icon.svg', type: 'image/svg+xml' } },
  binance: { Screen: MoaDemo, title: 'Moa — A confidential token sale on BSC testnet', icon: { href: '/brand/moa-app-icon.svg', type: 'image/svg+xml' } },
};
const SHARED_ICON = { href: '/favicon.png', type: 'image/png' };

export default function DemoTabs({ children }: { children: ReactNode }) {
  const [tab, setTab] = useState<Tab>(DEFAULT_TAB);
  const [visited, setVisited] = useState<Set<Tab>>(() => new Set([DEFAULT_TAB]));
  const [theme, setTheme] = useState<Theme>('system');
  useEffect(() => {
    const sync = () => {
      const value = new URLSearchParams(window.location.search).get('tab');
      const next: Tab = value === 'all' ? 'all' : DEMOS.find(item => item.id === value)?.id ?? DEFAULT_TAB;
      setTab(next);
      setVisited(previous => new Set([...previous, next]));
    };
    sync();
    try {
      const saved = localStorage.getItem('proofport-demo-theme');
      if (saved === 'light' || saved === 'dark') setTheme(saved);
    } catch { /* System preference remains available when storage is disabled. */ }
    window.addEventListener('popstate', sync);
    return () => window.removeEventListener('popstate', sync);
  }, []);
  useEffect(() => {
    const dedicated = tab === 'all' ? undefined : DEDICATED_SCREENS[tab];
    const title = tab === 'all' ? 'All demos | ZKProofport' : dedicated ? dedicated.title : `${DEMOS.find(demo => demo.id === tab)?.brand} | ZKProofport demos`;
    const syncTitle = () => { if (document.title !== title) document.title = title; };
    syncTitle();
    const frame = requestAnimationFrame(syncTitle);
    const icon = document.createElement('link');
    const { href, type } = dedicated ? dedicated.icon : SHARED_ICON;
    icon.rel = 'icon'; icon.type = type; icon.href = href; icon.sizes.add('any');
    document.head.appendChild(icon);
    return () => { cancelAnimationFrame(frame); icon.remove(); };
  }, [tab]);

  // On a phone the tab row scrolls: a demo opened by its address must not leave
  // its own tab outside the screen.
  useEffect(() => {
    document.getElementById(`demo-tab-${tab}`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [tab]);

  function select(next: Tab) {
    setTab(next);
    setVisited(previous => new Set([...previous, next]));
    const url = new URL(window.location.href);
    url.searchParams.set('tab', next);
    window.history.replaceState(null, '', url);
  }
  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length;
    select(tabs[next].id);
    document.getElementById(`demo-tab-${tabs[next].id}`)?.focus();
  }
  function changeTheme(value: Theme) {
    setTheme(value);
    try { localStorage.setItem('proofport-demo-theme', value); } catch { /* Theme still works for this session. */ }
  }

  return <div className="demo-suite" data-theme={theme} data-active={tab}>
    <a className="demo-skip" href={tab === 'all' ? '#demo-panel-all' : `#content-${tab}`}>Skip to demo</a>
    <nav className="demo-switcher" aria-label="ZKProofport demos">
      <button className="demo-switcher-brand" onClick={() => select(DEFAULT_TAB)} aria-label="ZKProofport demo home"><img src={ZKPROOFPORT_SYMBOL} alt="" width={32} height={32} /><span><ZKProofportWordmark /><small>Live demos</small></span></button>
      <div role="tablist" aria-label="Choose a demo">
        {tabs.map((item, index) => <button key={item.id} id={`demo-tab-${item.id}`} role="tab" aria-selected={tab === item.id} aria-controls={`demo-panel-${item.id}`} tabIndex={item.id === (isShown(tab) ? tab : DEFAULT_TAB) ? 0 : -1} onClick={() => select(item.id)} onKeyDown={event => navigate(event, index)}>
          {item.label}
          {item.status && <span className="demo-status-badge" data-status={item.status}>{item.status}</span>}
        </button>)}
      </div>
      <label className="theme-control"><CircleHalf size={18} /><span className="sr-only">Color theme</span><select aria-label="Color theme" value={theme} onChange={event => changeTheme(event.target.value as Theme)}><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
    </nav>
    {tab !== 'all' && <AppDownloads />}
    {DEMOS.filter(demo => isShown(demo.id) || visited.has(demo.id)).map(demo => <div key={demo.id} id={`demo-panel-${demo.id}`} role="tabpanel" aria-labelledby={`demo-tab-${demo.id}`} hidden={tab !== demo.id}>{visited.has(demo.id) && <DemoScreen demo={demo} />}</div>)}
    {(isShown('all') || visited.has('all')) && <div id="demo-panel-all" className="explorer-panel" role="tabpanel" aria-labelledby="demo-tab-all" tabIndex={-1} hidden={tab !== 'all'}>{children}</div>}
  </div>;
}

function DemoScreen({ demo }: { demo: DemoDefinition }) {
  const dedicated = DEDICATED_SCREENS[demo.id];
  if (dedicated) return <dedicated.Screen />;
  return <CircuitDemo demo={demo} />;
}
