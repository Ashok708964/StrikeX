import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Briefcase,
  CandlestickChart,
  ChevronDown,
  Columns3,
  Globe,
  Info,
  LayoutGrid,
  Maximize,
  Minus,
  Moon,
  Plus,
  RefreshCw,
  ShoppingCart,
  Sliders,
  Sun,
  Wallet,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  Instrument,
  OptionChainResponse,
  OrderSide,
  OrderType,
  ProductType,
  QuoteTick,
  TerminalSnapshot,
  TradingMode,
  UserProfile,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatInr, formatPrice, formatShortSymbol, formatTimeIst } from '../lib/format.ts';
import { ChartPanel, type ChartIndexOption } from './ChartPanel.tsx';
import type { ScalperOrderPresets } from './OrderPresetsModal.tsx';

interface ProScalperTerminalProps {
  user: UserProfile;
  mode: TradingMode;
  snapshot: TerminalSnapshot;
  quotes: Record<string, QuoteTick>;
  instrumentMap: Record<string, Instrument>;
  selectedSymbol: string;
  spotSymbol: string;
  ceSymbol: string;
  peSymbol: string;
  indexOptions: ChartIndexOption[];
  expiries: string[];
  selectedExpiry: string;
  scalperPresets: ScalperOrderPresets;
  availableFunds: number;
  brokerConnected?: boolean;
  reloadTrigger?: number;
  lastLiveTickAt?: number;
  onExtraSymbolsChange?: (symbols: string[]) => void;
  onSelectSymbol: (symbol: string) => void;
  onChangeIndex: (underlying: string, indexSymbol: string) => void;
  onChangeExpiry: (expiry: string) => void;
  onSwitchMode: (target: TradingMode) => void;
  onOpenOrderPresets: () => void;
  onPlaceOrder: (params: {
    symbol: string;
    side: OrderSide;
    orderType: OrderType;
    product: ProductType;
    qty: number;
    price: number;
    triggerPrice: number;
    source: 'MANUAL' | 'LADDER' | 'BASKET' | 'BRACKET' | 'ALGO';
  }) => void;
  onCancelOrder: (orderId: string) => void;
  onCancelAllOpenOrders: () => void;
  onFlattenPosition: (symbol: string, product: ProductType, fraction?: number) => void;
  onExitAllPositions: (reason?: string) => void;
  onExitProMode: () => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'success') => void;
}

type BottomDrawerTab = 'POSITIONS' | 'HISTORY' | 'OPEN_ORDERS' | 'CHAIN' | null;

const PRIMARY_TAB_UNDERLYINGS = ['NIFTY', 'SENSEX', 'BANKNIFTY', 'MIDCPNIFTY'];
const TIMEFRAMES: Array<'1m' | '3m' | '5m' | '15m' | '1D'> = ['1m', '3m', '5m', '15m', '1D'];

function formatExpiryShort(exp: string): string {
  if (!exp) return 'EXP';
  // Convert DD-MM-YYYY or YYYY-MM-DD to "29 DEC 26"
  const months = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  const dmy = exp.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (dmy) {
    const mIdx = Math.max(0, Math.min(11, Number(dmy[2]) - 1));
    return `${dmy[1]} ${months[mIdx]} ${dmy[3].slice(-2)}`;
  }
  const ymd = exp.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (ymd) {
    const mIdx = Math.max(0, Math.min(11, Number(ymd[2]) - 1));
    return `${ymd[3]} ${months[mIdx]} ${ymd[1].slice(-2)}`;
  }
  return exp.toUpperCase();
}

function formatExpiryCompact(exp: string): string {
  const s = formatExpiryShort(exp);
  const parts = s.split(' ');
  return parts.length >= 2 ? `${parts[0]}${parts[1]}` : s;
}

function getMoneynessBadge(strike: number, atmStrike: number, step: number, side: 'CE' | 'PE'): string {
  if (!Number.isFinite(strike) || !Number.isFinite(atmStrike) || step <= 0) return 'ATM';
  const diffSteps = Math.round((strike - atmStrike) / step);
  if (diffSteps === 0) return 'ATM';
  if (side === 'CE') {
    return diffSteps < 0 ? `ITM ${Math.abs(diffSteps)}` : `OTM ${diffSteps}`;
  }
  return diffSteps > 0 ? `ITM ${diffSteps}` : `OTM ${Math.abs(diffSteps)}`;
}

function formatIstNow(): string {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toTimeString().slice(0, 8);
  }
}

export function ProScalperTerminal({
  user,
  mode,
  snapshot,
  quotes,
  instrumentMap,
  spotSymbol,
  ceSymbol,
  peSymbol,
  indexOptions,
  expiries,
  selectedExpiry,
  scalperPresets,
  availableFunds,
  brokerConnected = snapshot.brokerStatus.connected,
  reloadTrigger: externalReloadTrigger = 0,
  lastLiveTickAt = 0,
  onExtraSymbolsChange,
  onSelectSymbol,
  onChangeIndex,
  onChangeExpiry,
  onSwitchMode,
  onOpenOrderPresets,
  onPlaceOrder,
  onCancelOrder,
  onCancelAllOpenOrders,
  onFlattenPosition,
  onExitAllPositions,
  onExitProMode,
  onNotify,
}: ProScalperTerminalProps) {
  const [chartTheme, setChartTheme] = useState<'dark' | 'light'>('dark');
  const [timeframe, setTimeframe] = useState<'1m' | '3m' | '5m' | '15m' | '1D'>('5m');
  const [showVwap, setShowVwap] = useState<boolean>(false);
  const [showPositionsOnChart, setShowPositionsOnChart] = useState<boolean>(true);
  const [reloadTrigger, setReloadTrigger] = useState<number>(0);
  const [focusedPane, setFocusedPane] = useState<'SPOT' | 'CE' | 'PE'>('SPOT');
  const [threeChartLayout, setThreeChartLayout] = useState<boolean>(true);
  const [drawerTab, setDrawerTab] = useState<BottomDrawerTab>(null);
  const [showWalletPopup, setShowWalletPopup] = useState<boolean>(false);

  // Independent CE & PE strikes (synced to global ceSymbol / peSymbol by default, can also be picked independently)
  const [localCeSymbol, setLocalCeSymbol] = useState<string>(ceSymbol);
  const [localPeSymbol, setLocalPeSymbol] = useState<string>(peSymbol);

  const [ceLots, setCeLots] = useState<number>(Math.max(1, scalperPresets.defaultLots));
  const [peLots, setPeLots] = useState<number>(Math.max(1, scalperPresets.defaultLots));
  const [orderProduct, setOrderProduct] = useState<ProductType>(
    scalperPresets.productType === 'MARGIN' ? 'INTRADAY' : scalperPresets.productType,
  );

  // Dropdown menus
  const [addIndexMenuOpen, setAddIndexMenuOpen] = useState<boolean>(false);
  const [expiryMenuOpen, setExpiryMenuOpen] = useState<boolean>(false);
  const [ceDropdownOpen, setCeDropdownOpen] = useState<boolean>(false);
  const [peDropdownOpen, setPeDropdownOpen] = useState<boolean>(false);
  const [tfDropdownOpen, setTfDropdownOpen] = useState<boolean>(false);

  const [chain, setChain] = useState<OptionChainResponse | null>(null);
  const [istClock, setIstClock] = useState<string>(formatIstNow);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const chainReqRef = useRef<number>(0);
  const lastEscRef = useRef<number>(0);
  const lastDelRef = useRef<number>(0);

  // Sync local CE/PE when parent switches index/expiry/strike
  useEffect(() => {
    setLocalCeSymbol(ceSymbol);
  }, [ceSymbol]);

  useEffect(() => {
    setLocalPeSymbol(peSymbol);
  }, [peSymbol]);

  useEffect(() => {
    if (!onExtraSymbolsChange) return;
    const extra = [localCeSymbol, localPeSymbol].filter((s) => Boolean(s && !s.endsWith('-INDEX')));
    onExtraSymbolsChange(extra);
  }, [localCeSymbol, localPeSymbol, onExtraSymbolsChange]);

  useEffect(() => {
    if (externalReloadTrigger > 0) {
      setReloadTrigger((n) => n + 1);
    }
  }, [externalReloadTrigger]);

  useEffect(() => {
    const lots = Math.max(1, scalperPresets.defaultLots);
    setCeLots(lots);
    setPeLots(lots);
  }, [scalperPresets.defaultLots]);

  // Live IST clock
  useEffect(() => {
    const t = window.setInterval(() => setIstClock(formatIstNow()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // Derive active underlying from spotSymbol
  const activeUnderlying = useMemo(() => {
    const s = spotSymbol.toUpperCase();
    if (s.includes('NIFTYBANK') || s.includes('BANKNIFTY')) return 'BANKNIFTY';
    if (s.includes('FINNIFTY')) return 'FINNIFTY';
    if (s.includes('MIDCPNIFTY')) return 'MIDCPNIFTY';
    if (s.includes('SENSEX')) return 'SENSEX';
    if (s.includes('BANKEX')) return 'BANKEX';
    if (s.includes('CRUDEOIL')) return 'CRUDEOIL';
    if (s.includes('NATURALGAS')) return 'NATURALGAS';
    if (s.includes('NIFTY')) return 'NIFTY';
    return 'NIFTY';
  }, [spotSymbol]);

  // Fetch & periodically refresh live option chain for active underlying + expiry
  useEffect(() => {
    let cancelled = false;
    const pullChain = () => {
      const reqId = ++chainReqRef.current;
      api
        .getOptionChain(activeUnderlying, selectedExpiry || undefined)
        .then((res) => {
          if (cancelled || reqId !== chainReqRef.current) return;
          if (res && Array.isArray(res.rows) && res.rows.length > 0) {
            setChain(res);
          }
        })
        .catch(() => {});
    };
    pullChain();
    if (!brokerConnected) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(pullChain, 6000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeUnderlying, selectedExpiry, brokerConnected, externalReloadTrigger]);

  // Close menus on outside click
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('[data-pro-menu]')) {
        setAddIndexMenuOpen(false);
        setExpiryMenuOpen(false);
        setCeDropdownOpen(false);
        setPeDropdownOpen(false);
        setTfDropdownOpen(false);
        setShowWalletPopup(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  // Derived quotes, option rows, ATM, and strike step
  const spotQuote = quotes[spotSymbol];
  const niftyQ = quotes['NSE:NIFTY50-INDEX'];
  const sensexQ = quotes['BSE:SENSEX-INDEX'];
  const ceQuote = quotes[localCeSymbol];
  const peQuote = quotes[localPeSymbol];
  const ceInstrument = instrumentMap[localCeSymbol] ?? null;
  const peInstrument = instrumentMap[localPeSymbol] ?? null;
  const spotInstrument = instrumentMap[spotSymbol] ?? null;

  const strikeRows = chain?.rows ?? [];
  const atmIdx = useMemo(() => {
    if (strikeRows.length === 0) return -1;
    const idx = strikeRows.findIndex((r) => r.isAtm);
    return idx >= 0 ? idx : Math.floor(strikeRows.length / 2);
  }, [strikeRows]);

  const atmRow = atmIdx >= 0 ? strikeRows[atmIdx] : null;
  const strikeStep = useMemo(() => {
    if (strikeRows.length >= 2) {
      return Math.abs(strikeRows[1].strike - strikeRows[0].strike) || 50;
    }
    return 50;
  }, [strikeRows]);

  const activeCeRow = useMemo(
    () => strikeRows.find((r) => r.ce.symbol === localCeSymbol) ?? atmRow,
    [strikeRows, localCeSymbol, atmRow],
  );
  const activePeRow = useMemo(
    () => strikeRows.find((r) => r.pe.symbol === localPeSymbol) ?? atmRow,
    [strikeRows, localPeSymbol, atmRow],
  );

  const ceLtp = ceQuote?.ltp ?? activeCeRow?.ce.ltp ?? ceInstrument?.basePrice ?? 0;
  const peLtp = peQuote?.ltp ?? activePeRow?.pe.ltp ?? peInstrument?.basePrice ?? 0;
  const ceChg = ceQuote?.change ?? 0;
  const ceChgPct = ceQuote?.changePct ?? 0;
  const peChg = peQuote?.change ?? 0;
  const peChgPct = peQuote?.changePct ?? 0;
  const spotLtp = spotQuote?.ltp ?? chain?.spotLtp ?? 0;
  const spotChg = spotQuote?.change ?? 0;
  const spotChgPct = spotQuote?.changePct ?? 0;

  const ceStrike = activeCeRow?.strike ?? ceInstrument?.strike ?? 0;
  const peStrike = activePeRow?.strike ?? peInstrument?.strike ?? 0;
  const atmStrike = atmRow?.strike ?? spotLtp;

  const ceMoneyness = getMoneynessBadge(ceStrike, atmStrike, strikeStep, 'CE');
  const peMoneyness = getMoneynessBadge(peStrike, atmStrike, strikeStep, 'PE');

  const lotSize = Math.max(
    1,
    ceInstrument?.lotSize ?? peInstrument?.lotSize ?? chain?.lotSize ?? 75,
  );
  const ceOrderQty = ceLots * lotSize;
  const peOrderQty = peLots * lotSize;

  // Positions, open orders, filled history, P&L
  const openPositions = useMemo(
    () => snapshot.positions.filter((p) => p.netQty !== 0),
    [snapshot.positions],
  );
  const underlyingPositions = useMemo(
    () =>
      snapshot.positions.filter((p) =>
        p.symbol.toUpperCase().includes(activeUnderlying === 'BANKNIFTY' ? 'BANKNIFTY' : activeUnderlying),
      ),
    [snapshot.positions, activeUnderlying],
  );
  const openUnderlyingPositions = useMemo(
    () => underlyingPositions.filter((p) => p.netQty !== 0),
    [underlyingPositions],
  );

  const cePosition = snapshot.positions.find((p) => p.symbol === localCeSymbol && p.netQty !== 0);
  const pePosition = snapshot.positions.find((p) => p.symbol === localPeSymbol && p.netQty !== 0);

  const openOrders = useMemo(
    () =>
      snapshot.orders.filter(
        (o) => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED' || o.status === 'PENDING',
      ),
    [snapshot.orders],
  );
  const filledOrders = useMemo(
    () => snapshot.orders.filter((o) => o.status === 'FILLED'),
    [snapshot.orders],
  );

  const overallPnl =
    mode === 'PAPER'
      ? snapshot.paperAccount.realizedPnl + snapshot.paperAccount.unrealizedPnl
      : snapshot.positions.reduce((acc, p) => acc + p.dayMtm, 0);

  const templatePnl = useMemo(
    () => underlyingPositions.reduce((acc, p) => acc + p.dayMtm, 0),
    [underlyingPositions],
  );

  const ceOpenLots = cePosition ? Math.round(Math.abs(cePosition.netQty) / lotSize) : 0;
  const peOpenLots = pePosition ? Math.round(Math.abs(pePosition.netQty) / lotSize) : 0;

  const isCeTradeable = Boolean(localCeSymbol && !localCeSymbol.endsWith('-INDEX'));
  const isPeTradeable = Boolean(localPeSymbol && !localPeSymbol.endsWith('-INDEX'));

  // Quick ITM1 / ATM / OTM1 strike jumpers (Q/W/E for Call, A/S/D for Put)
  const jumpStrike = useCallback(
    (side: 'CE' | 'PE', target: 'ITM1' | 'ATM' | 'OTM1') => {
      if (strikeRows.length === 0 || atmIdx < 0) return;
      let idx = atmIdx;
      if (side === 'CE') {
        if (target === 'ITM1') idx = Math.max(0, atmIdx - 1);
        else if (target === 'OTM1') idx = Math.min(strikeRows.length - 1, atmIdx + 1);
        const sym = strikeRows[idx]?.ce.symbol;
        if (sym) {
          setLocalCeSymbol(sym);
          onSelectSymbol(sym);
        }
      } else {
        if (target === 'ITM1') idx = Math.min(strikeRows.length - 1, atmIdx + 1);
        else if (target === 'OTM1') idx = Math.max(0, atmIdx - 1);
        const sym = strikeRows[idx]?.pe.symbol;
        if (sym) {
          setLocalPeSymbol(sym);
          onSelectSymbol(sym);
        }
      }
    },
    [strikeRows, atmIdx, onSelectSymbol],
  );

  const placeQuickProOrder = useCallback(
    (leg: 'CE' | 'PE', side: OrderSide) => {
      const symbol = leg === 'CE' ? localCeSymbol : localPeSymbol;
      const tradeable = leg === 'CE' ? isCeTradeable : isPeTradeable;
      const qty = leg === 'CE' ? ceOrderQty : peOrderQty;
      if (!tradeable) {
        onNotify(`Select a valid ${leg} strike before placing an order.`, 'error');
        return;
      }
      onPlaceOrder({
        symbol,
        side,
        orderType: 'MARKET',
        product: orderProduct,
        qty,
        price: 0,
        triggerPrice: 0,
        source: 'MANUAL',
      });
    },
    [
      localCeSymbol,
      localPeSymbol,
      isCeTradeable,
      isPeTradeable,
      ceOrderQty,
      peOrderQty,
      orderProduct,
      onPlaceOrder,
      onNotify,
    ],
  );

  // Pro Scalper Keyboard Shortcuts:
  // Q/W/E = Call ITM1/ATM/OTM1 | A/S/D = Put ITM1/ATM/OTM1
  // Shift + Up/Down = Buy/Sell Call | Alt + Up/Down = Buy/Sell Put
  // Double Esc = Cancel all open orders | Double Delete = Exit all open positions
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;

      // Double Escape -> Cancel all open orders
      if (e.key === 'Escape') {
        const now = Date.now();
        if (now - lastEscRef.current < 550) {
          lastEscRef.current = 0;
          onCancelAllOpenOrders();
        } else {
          lastEscRef.current = now;
        }
        return;
      }

      // Double Delete -> Exit all open positions
      if (e.key === 'Delete') {
        const now = Date.now();
        if (now - lastDelRef.current < 550) {
          lastDelRef.current = 0;
          onExitAllPositions('Pro Scalper Delete x2 Exit All');
        } else {
          lastDelRef.current = now;
        }
        return;
      }

      // Buy / Sell Call (Shift + Up / Down)
      if (e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          placeQuickProOrder('CE', 'BUY');
          return;
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          placeQuickProOrder('CE', 'SELL');
          return;
        }
      }

      // Buy / Sell Put (Alt + Up / Down)
      if (e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          placeQuickProOrder('PE', 'BUY');
          return;
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          placeQuickProOrder('PE', 'SELL');
          return;
        }
      }

      // Plain key strike jumpers Q/W/E & A/S/D
      if (!e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const k = e.key.toLowerCase();
        if (k === 'q') jumpStrike('CE', 'ITM1');
        else if (k === 'w') jumpStrike('CE', 'ATM');
        else if (k === 'e') jumpStrike('CE', 'OTM1');
        else if (k === 'a') jumpStrike('PE', 'ITM1');
        else if (k === 's') jumpStrike('PE', 'ATM');
        else if (k === 'd') jumpStrike('PE', 'OTM1');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [jumpStrike, placeQuickProOrder, onCancelAllOpenOrders, onExitAllPositions]);

  const primaryTabs = useMemo(() => {
    const base = PRIMARY_TAB_UNDERLYINGS.map(
      (u) => indexOptions.find((o) => o.underlying === u),
    ).filter((x): x is ChartIndexOption => Boolean(x));
    if (!base.some((b) => b.underlying === activeUnderlying)) {
      const extra = indexOptions.find((o) => o.underlying === activeUnderlying);
      if (extra) base.push(extra);
    }
    return base;
  }, [indexOptions, activeUnderlying]);

  const extraIndexOptions = useMemo(
    () => indexOptions.filter((o) => !primaryTabs.some((t) => t.underlying === o.underlying)),
    [indexOptions, primaryTabs],
  );

  const activeExpiryStr = selectedExpiry || chain?.expiry || expiries[0] || '';
  const expiryList = expiries.length > 0 ? expiries : (chain?.expiries ?? []);
  const userInitials = (user.displayName || user.email || 'SX')
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  const toggleBrowserFullscreen = () => {
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      void document.exitFullscreen?.().catch(() => {});
    }
  };

  // Margin / estimated brokerage-style compact value below Buy/Sell buttons
  const ceBuyEstK = ceLtp > 0 ? ((ceLtp * ceOrderQty) / 1000).toFixed(2) : '0.00';
  const ceSellEstK = spotLtp > 0 ? ((spotLtp * ceOrderQty * 0.12) / 1000).toFixed(2) : '0.00';
  const peBuyEstK = peLtp > 0 ? ((peLtp * peOrderQty) / 1000).toFixed(2) : '0.00';
  const peSellEstK = spotLtp > 0 ? ((spotLtp * peOrderQty * 0.12) / 1000).toFixed(2) : '0.00';

  return (
    <div
      ref={rootRef}
      className="h-screen w-screen overflow-hidden flex flex-col bg-[#121318] text-slate-100 select-none"
    >
      {/* TOP BAR: SCALPER Brand | Index Tabs | Live NIFTY/SENSEX Tickers | Exit Pro Mode */}
      <header className="h-11 px-3 bg-[#121318] border-b border-[#252834] flex items-center justify-between gap-3 shrink-0 z-30">
        {/* Left: SCALPER logo + Index Quick Tabs */}
        <div className="flex items-center gap-4 min-w-0">
          <button
            type="button"
            onClick={onExitProMode}
            title="Return to Standard Scalper Workspace"
            className="flex items-center gap-0.5 text-sm font-black tracking-wider text-white hover:opacity-90 cursor-pointer shrink-0"
          >
            <span>SC</span>
            <Zap className="w-3.5 h-3.5 text-purple-400 fill-purple-400 -mx-0.5" />
            <span>LPER</span>
          </button>

          <nav className="flex items-center h-11 gap-1 overflow-x-auto">
            {primaryTabs.map((tab) => {
              const isActive = tab.underlying === activeUnderlying;
              return (
                <button
                  key={tab.underlying}
                  type="button"
                  onClick={() => onChangeIndex(tab.underlying, tab.symbol)}
                  className={`h-full px-3 text-[11px] font-semibold tracking-wide transition-colors whitespace-nowrap cursor-pointer border-b-2 ${
                    isActive
                      ? 'border-purple-500 text-purple-300 bg-purple-500/10'
                      : 'border-transparent text-slate-400 hover:text-slate-100'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}

            {/* "+" Add/Switch Other Indices (FINNIFTY, BANKEX, CRUDE OIL, NATURAL GAS) */}
            <div className="relative" data-pro-menu>
              <button
                type="button"
                onClick={() => setAddIndexMenuOpen((v) => !v)}
                title="More Indices & Commodities (FINNIFTY, BANKEX, CRUDE OIL, NATURAL GAS)"
                className="ml-1 w-6 h-6 rounded border border-[#2D3140] bg-[#1A1C24] hover:border-purple-500 text-slate-300 hover:text-white flex items-center justify-center cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
              </button>
              {addIndexMenuOpen && (
                <div className="absolute left-0 top-8 w-48 rounded-md border border-[#2D3140] bg-[#181A22] shadow-2xl py-1 z-50">
                  <div className="px-2.5 py-1 text-[9px] font-semibold uppercase tracking-wider text-slate-400 border-b border-[#252834]">
                    Switch Index / Commodity
                  </div>
                  {(extraIndexOptions.length > 0 ? extraIndexOptions : indexOptions).map((idx) => (
                    <button
                      key={idx.underlying}
                      type="button"
                      onClick={() => {
                        onChangeIndex(idx.underlying, idx.symbol);
                        setAddIndexMenuOpen(false);
                      }}
                      className="w-full px-3 py-1.5 text-left text-[11px] text-slate-200 hover:bg-purple-500/20 hover:text-white flex items-center justify-between cursor-pointer"
                    >
                      <span>{idx.label}</span>
                      <span className="text-[9px] font-mono text-slate-400">{idx.exchange}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </nav>
        </div>

        {/* Right: NIFTY & SENSEX Live Pills + Paper/Live + Exit Pro Mode */}
        <div className="flex items-center gap-2 shrink-0">
          {niftyQ && (
            <div className="hidden lg:flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#1A1C24] border border-[#262936] text-[11px] font-mono tabular-nums">
              <span className="text-slate-400 font-sans font-semibold">NIFTY</span>
              <span className="text-white font-semibold">{formatPrice(niftyQ.ltp)}</span>
              <span className={niftyQ.change >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                {niftyQ.change >= 0 ? '+' : ''}
                {niftyQ.change.toFixed(2)} {niftyQ.changePct.toFixed(2)}%
              </span>
            </div>
          )}

          {sensexQ && (
            <div className="hidden xl:flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#1A1C24] border border-[#262936] text-[11px] font-mono tabular-nums">
              <span className="text-slate-400 font-sans font-semibold">SENSEX</span>
              <span className="text-white font-semibold">{formatPrice(sensexQ.ltp)}</span>
              <span className={sensexQ.change >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                {sensexQ.change >= 0 ? '+' : ''}
                {sensexQ.change.toFixed(2)} {sensexQ.changePct.toFixed(2)}%
              </span>
            </div>
          )}

          {/* Paper / Live Mode Quick Toggle */}
          <button
            type="button"
            onClick={() => onSwitchMode(mode === 'PAPER' ? 'LIVE' : 'PAPER')}
            title="Switch between Paper Trade and Live Execution"
            className={`px-2 py-1 rounded text-[10px] font-bold tracking-wide border cursor-pointer ${
              mode === 'LIVE'
                ? 'bg-rose-600/20 border-rose-500/60 text-rose-300'
                : 'bg-purple-600/20 border-purple-500/50 text-purple-300'
            }`}
          >
            {mode === 'LIVE' ? 'LIVE' : 'PAPER'}
          </button>

          {/* Return to Standard Scalper Layout (matches top-right grid icon in screenshot) */}
          <button
            type="button"
            onClick={onExitProMode}
            title="Exit Pro 3-Chart Mode (Return to Standard Scalper Workspace)"
            className="px-2 py-1 rounded border border-[#2D3140] bg-[#1A1C24] hover:border-purple-400 text-slate-300 hover:text-white flex items-center gap-1.5 text-[11px] font-semibold cursor-pointer"
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            <span className="hidden md:inline">Standard Mode</span>
          </button>
        </div>
      </header>

      {/* BODY: Left Vertical Rail + Main 3-Chart Pro Terminal */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* LEFT VERTICAL ICON RAIL */}
        <aside className="w-11 shrink-0 bg-[#121318] border-r border-[#252834] flex flex-col items-center justify-between py-3">
          <div className="flex flex-col items-center gap-3">
            <button
              type="button"
              onClick={() => setDrawerTab(null)}
              title="3-Chart Pro Scalper Terminal"
              className={`p-2 rounded-md cursor-pointer transition-colors ${
                drawerTab === null
                  ? 'bg-purple-600/20 text-purple-400'
                  : 'text-slate-400 hover:text-white hover:bg-[#1E212B]'
              }`}
            >
              <Columns3 className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setDrawerTab((t) => (t === 'OPEN_ORDERS' ? null : 'OPEN_ORDERS'))}
              title={`Open Orders (${openOrders.length})`}
              className={`p-2 rounded-md cursor-pointer transition-colors relative ${
                drawerTab === 'OPEN_ORDERS'
                  ? 'bg-purple-600/20 text-purple-400'
                  : 'text-slate-400 hover:text-white hover:bg-[#1E212B]'
              }`}
            >
              <ShoppingCart className="w-4 h-4" />
              {openOrders.length > 0 && (
                <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-amber-400" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setDrawerTab((t) => (t === 'POSITIONS' ? null : 'POSITIONS'))}
              title={`Positions (${openPositions.length})`}
              className={`p-2 rounded-md cursor-pointer transition-colors relative ${
                drawerTab === 'POSITIONS'
                  ? 'bg-purple-600/20 text-purple-400'
                  : 'text-slate-400 hover:text-white hover:bg-[#1E212B]'
              }`}
            >
              <Briefcase className="w-4 h-4" />
              {openPositions.length > 0 && (
                <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-emerald-400" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setDrawerTab((t) => (t === 'CHAIN' ? null : 'CHAIN'))}
              title="Quick Option Chain"
              className={`p-2 rounded-md cursor-pointer transition-colors ${
                drawerTab === 'CHAIN'
                  ? 'bg-purple-600/20 text-purple-400'
                  : 'text-slate-400 hover:text-white hover:bg-[#1E212B]'
              }`}
            >
              <Globe className="w-4 h-4" />
            </button>
          </div>

          <div className="flex flex-col items-center gap-3">
            <button
              type="button"
              onClick={() => setChartTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              title={`Switch chart canvas to ${chartTheme === 'dark' ? 'Light' : 'Dark'}`}
              className="p-2 rounded-md text-slate-400 hover:text-white hover:bg-[#1E212B] cursor-pointer"
            >
              {chartTheme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </button>

            <div className="relative" data-pro-menu>
              <button
                type="button"
                onClick={() => setShowWalletPopup((v) => !v)}
                title="Available Trading Margin"
                className="p-2 rounded-md text-slate-400 hover:text-white hover:bg-[#1E212B] cursor-pointer"
              >
                <Wallet className="w-4 h-4" />
              </button>
              {showWalletPopup && (
                <div className="absolute left-11 bottom-0 w-44 rounded-md border border-[#2D3140] bg-[#181A22] shadow-2xl p-2.5 z-50 text-xs">
                  <div className="text-[10px] text-slate-400">Available Margin ({mode})</div>
                  <div className="font-mono font-bold text-emerald-400 mt-0.5">
                    {formatInr(availableFunds, 0)}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={onExitProMode}
              title={`${user.displayName} — Click to return to Standard Scalper`}
              className="w-7 h-7 rounded-full bg-[#242733] border border-[#363A4D] text-[10px] font-bold text-slate-200 hover:border-purple-400 flex items-center justify-center cursor-pointer"
            >
              {userInitials}
            </button>
          </div>
        </aside>

        {/* MAIN TERMINAL COLUMN */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden relative">
          {/* HEADER STRIP ABOVE CHARTS: [Spot + Expiry] | [Call Strike + ITM1/ATM/OTM1] | [Put Strike + ITM1/ATM/OTM1] */}
          <div className="grid grid-cols-3 border-b border-[#252834] bg-[#15171E] shrink-0">
            {/* Column 1: Spot Underlying + Expiry */}
            <div className="px-4 py-2.5 border-r border-[#252834] flex flex-col justify-center gap-1 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-lg font-bold tracking-tight text-white leading-none">
                  {activeUnderlying}
                </h1>
                <span className="px-1.5 py-0.5 rounded bg-[#222530] border border-[#313546] text-[10px] font-semibold text-slate-300">
                  SPOT
                </span>

                {/* Opt Expiry Dropdown */}
                <div className="relative" data-pro-menu>
                  <button
                    type="button"
                    onClick={() => setExpiryMenuOpen((v) => !v)}
                    className="px-2 py-0.5 rounded bg-[#1C1E27] border border-[#2F3344] hover:border-purple-400 text-[11px] flex items-center gap-1.5 cursor-pointer"
                  >
                    <span className="text-slate-400">Opt Expiry</span>
                    <span className="font-semibold text-white">
                      {formatExpiryShort(activeExpiryStr)}
                    </span>
                    <ChevronDown className="w-3 h-3 text-slate-400" />
                  </button>
                  {expiryMenuOpen && expiryList.length > 0 && (
                    <div className="absolute left-0 top-7 w-40 max-h-56 overflow-y-auto rounded-md border border-[#2D3140] bg-[#181A22] shadow-2xl py-1 z-50">
                      {expiryList.map((exp) => (
                        <button
                          key={exp}
                          type="button"
                          onClick={() => {
                            onChangeExpiry(exp);
                            setExpiryMenuOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 text-left text-[11px] font-mono cursor-pointer ${
                            exp === activeExpiryStr
                              ? 'bg-purple-600 text-white font-semibold'
                              : 'text-slate-200 hover:bg-[#232633]'
                          }`}
                        >
                          {formatExpiryShort(exp)}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="flex items-baseline gap-2 font-mono tabular-nums text-xs">
                <span className="text-sm font-bold text-white">
                  {spotLtp > 0 ? formatPrice(spotLtp) : '—'}
                </span>
                <span className={spotChg >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {spotChg >= 0 ? '+' : ''}
                  {spotChg.toFixed(2)} ({spotChgPct >= 0 ? '+' : ''}
                  {spotChgPct.toFixed(2)}%)
                </span>
              </div>
            </div>

            {/* Column 2: Call Selector + Q/W/E */}
            <div className="px-4 py-2 border-r border-[#252834] flex flex-col justify-between gap-1.5 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-bold text-white">Call</span>
                  <span className="text-[11px] font-mono text-slate-400">
                    {formatExpiryCompact(activeExpiryStr)}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-[10px]">
                  {(
                    [
                      ['ITM1', 'ITM 1', 'Q'],
                      ['ATM', 'ATM', 'W'],
                      ['OTM1', 'OTM 1', 'E'],
                    ] as const
                  ).map(([target, label, key]) => (
                    <button
                      key={target}
                      type="button"
                      onClick={() => jumpStrike('CE', target)}
                      title={`Select Call ${label} (Shortcut: ${key})`}
                      className="flex items-center gap-1 text-purple-300 hover:text-white cursor-pointer"
                    >
                      <span className="underline decoration-purple-500/60 underline-offset-2">
                        {label}
                      </span>
                      <kbd className="px-1 py-0.2 rounded bg-[#232633] border border-[#34384B] text-[9px] font-mono text-slate-200">
                        {key}
                      </kbd>
                    </button>
                  ))}
                </div>
              </div>

              {/* Call Strike Selector Dropdown */}
              <div className="relative" data-pro-menu>
                <button
                  type="button"
                  onClick={() => {
                    setCeDropdownOpen((v) => !v);
                    setPeDropdownOpen(false);
                  }}
                  className="w-full h-8 px-2.5 rounded bg-[#1C1F28] border border-[#2D3140] hover:border-purple-400 flex items-center justify-between gap-2 text-xs font-mono tabular-nums cursor-pointer"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="px-1.5 py-0.5 rounded bg-[#2A2E3D] text-[10px] font-sans font-semibold text-slate-300 shrink-0">
                      {ceMoneyness}
                    </span>
                    <span className="font-bold text-white truncate">
                      {ceStrike > 0 ? ceStrike : formatShortSymbol(localCeSymbol)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-white font-semibold">{ceLtp.toFixed(2)}</span>
                    <span
                      className={`text-[11px] ${ceChg >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}
                    >
                      {ceChg >= 0 ? '+' : ''}
                      {ceChg.toFixed(2)} ({ceChgPct >= 0 ? '+' : ''}
                      {ceChgPct.toFixed(2)}%)
                    </span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                  </div>
                </button>

                {ceDropdownOpen && (
                  <div className="absolute left-0 top-9 w-full max-h-64 overflow-y-auto rounded-md border border-[#2D3140] bg-[#181A22] shadow-2xl py-1 z-50">
                    {strikeRows.map((row) => {
                      const active = row.ce.symbol === localCeSymbol;
                      const live = quotes[row.ce.symbol]?.ltp ?? row.ce.ltp;
                      const tag = getMoneynessBadge(row.strike, atmStrike, strikeStep, 'CE');
                      return (
                        <button
                          key={row.ce.symbol}
                          type="button"
                          onClick={() => {
                            setLocalCeSymbol(row.ce.symbol);
                            onSelectSymbol(row.ce.symbol);
                            setCeDropdownOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 text-left text-[11px] font-mono flex items-center justify-between cursor-pointer ${
                            active
                              ? 'bg-purple-600/25 text-white font-bold'
                              : 'text-slate-300 hover:bg-[#232633]'
                          }`}
                        >
                          <span className="flex items-center gap-2">
                            <span className="text-[9px] px-1 rounded bg-[#2A2E3D] text-slate-300 w-10 text-center">
                              {tag}
                            </span>
                            <span>{row.strike} CE</span>
                          </span>
                          <span className="text-emerald-400">{live.toFixed(2)}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="text-[10px] text-slate-400 font-mono truncate">
                Open Positions:{' '}
                {cePosition ? (
                  <span
                    className={
                      cePosition.dayMtm >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'
                    }
                  >
                    {cePosition.netQty > 0 ? `+${cePosition.netQty}` : cePosition.netQty} qty ·{' '}
                    {formatInr(cePosition.dayMtm, 2)}
                  </span>
                ) : (
                  '--'
                )}
              </div>
            </div>

            {/* Column 3: Put Selector + A/S/D */}
            <div className="px-4 py-2 flex flex-col justify-between gap-1.5 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-bold text-white">Put</span>
                  <span className="text-[11px] font-mono text-slate-400">
                    {formatExpiryCompact(activeExpiryStr)}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-[10px]">
                  {(
                    [
                      ['ITM1', 'ITM 1', 'A'],
                      ['ATM', 'ATM', 'S'],
                      ['OTM1', 'OTM 1', 'D'],
                    ] as const
                  ).map(([target, label, key]) => (
                    <button
                      key={target}
                      type="button"
                      onClick={() => jumpStrike('PE', target)}
                      title={`Select Put ${label} (Shortcut: ${key})`}
                      className="flex items-center gap-1 text-purple-300 hover:text-white cursor-pointer"
                    >
                      <span className="underline decoration-purple-500/60 underline-offset-2">
                        {label}
                      </span>
                      <kbd className="px-1 py-0.2 rounded bg-[#232633] border border-[#34384B] text-[9px] font-mono text-slate-200">
                        {key}
                      </kbd>
                    </button>
                  ))}
                </div>
              </div>

              {/* Put Strike Selector Dropdown */}
              <div className="relative" data-pro-menu>
                <button
                  type="button"
                  onClick={() => {
                    setPeDropdownOpen((v) => !v);
                    setCeDropdownOpen(false);
                  }}
                  className="w-full h-8 px-2.5 rounded bg-[#1C1F28] border border-[#2D3140] hover:border-purple-400 flex items-center justify-between gap-2 text-xs font-mono tabular-nums cursor-pointer"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="px-1.5 py-0.5 rounded bg-[#2A2E3D] text-[10px] font-sans font-semibold text-slate-300 shrink-0">
                      {peMoneyness}
                    </span>
                    <span className="font-bold text-white truncate">
                      {peStrike > 0 ? peStrike : formatShortSymbol(localPeSymbol)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-white font-semibold">{peLtp.toFixed(2)}</span>
                    <span
                      className={`text-[11px] ${peChg >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}
                    >
                      {peChg >= 0 ? '+' : ''}
                      {peChg.toFixed(2)} ({peChgPct >= 0 ? '+' : ''}
                      {peChgPct.toFixed(2)}%)
                    </span>
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
                  </div>
                </button>

                {peDropdownOpen && (
                  <div className="absolute left-0 top-9 w-full max-h-64 overflow-y-auto rounded-md border border-[#2D3140] bg-[#181A22] shadow-2xl py-1 z-50">
                    {strikeRows.map((row) => {
                      const active = row.pe.symbol === localPeSymbol;
                      const live = quotes[row.pe.symbol]?.ltp ?? row.pe.ltp;
                      const tag = getMoneynessBadge(row.strike, atmStrike, strikeStep, 'PE');
                      return (
                        <button
                          key={row.pe.symbol}
                          type="button"
                          onClick={() => {
                            setLocalPeSymbol(row.pe.symbol);
                            onSelectSymbol(row.pe.symbol);
                            setPeDropdownOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 text-left text-[11px] font-mono flex items-center justify-between cursor-pointer ${
                            active
                              ? 'bg-purple-600/25 text-white font-bold'
                              : 'text-slate-300 hover:bg-[#232633]'
                          }`}
                        >
                          <span className="flex items-center gap-2">
                            <span className="text-[9px] px-1 rounded bg-[#2A2E3D] text-slate-300 w-10 text-center">
                              {tag}
                            </span>
                            <span>{row.strike} PE</span>
                          </span>
                          <span className="text-rose-400">{live.toFixed(2)}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="text-[10px] text-slate-400 font-mono truncate">
                Open Positions:{' '}
                {pePosition ? (
                  <span
                    className={
                      pePosition.dayMtm >= 0 ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'
                    }
                  >
                    {pePosition.netQty > 0 ? `+${pePosition.netQty}` : pePosition.netQty} qty ·{' '}
                    {formatInr(pePosition.dayMtm, 2)}
                  </span>
                ) : (
                  '--'
                )}
              </div>
            </div>
          </div>

          {/* SHARED CHART TOOLBAR: 5m | Candles | fx Indicators | Refresh  ...  Layout | Show Positions Toggle */}
          <div className="h-9 px-3 bg-[#15171E] border-b border-[#252834] flex items-center justify-between gap-2 shrink-0 text-xs">
            <div className="flex items-center gap-3">
              {/* Timeframe Dropdown */}
              <div className="relative" data-pro-menu>
                <button
                  type="button"
                  onClick={() => setTfDropdownOpen((v) => !v)}
                  className="px-2 py-1 rounded hover:bg-[#222530] font-semibold text-white flex items-center gap-1 cursor-pointer"
                >
                  <span>{timeframe}</span>
                  <ChevronDown className="w-3 h-3 text-slate-400" />
                </button>
                {tfDropdownOpen && (
                  <div className="absolute left-0 top-8 w-24 rounded border border-[#2D3140] bg-[#181A22] shadow-xl py-1 z-50">
                    {TIMEFRAMES.map((tf) => (
                      <button
                        key={tf}
                        type="button"
                        onClick={() => {
                          setTimeframe(tf);
                          setTfDropdownOpen(false);
                        }}
                        className={`w-full px-3 py-1 text-left text-xs font-mono cursor-pointer ${
                          timeframe === tf
                            ? 'bg-purple-600 text-white font-semibold'
                            : 'text-slate-300 hover:bg-[#232633]'
                        }`}
                      >
                        {tf}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <span className="h-4 w-px bg-[#282B38]" />

              <CandlestickChart className="w-4 h-4 text-slate-400" />

              <span className="h-4 w-px bg-[#282B38]" />

              <button
                type="button"
                onClick={() => setShowVwap((v) => !v)}
                className={`px-2 py-1 rounded flex items-center gap-1.5 cursor-pointer transition-colors ${
                  showVwap
                    ? 'bg-purple-600/20 text-purple-300'
                    : 'text-slate-300 hover:text-white hover:bg-[#222530]'
                }`}
              >
                <span className="font-serif italic font-semibold">fx</span>
                <span>Indicators</span>
              </button>

              <span className="h-4 w-px bg-[#282B38]" />

              <button
                type="button"
                onClick={() => setReloadTrigger((n) => n + 1)}
                title="Refresh all 3 charts"
                className="p-1 rounded text-slate-400 hover:text-white hover:bg-[#222530] cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setThreeChartLayout((v) => !v)}
                title={
                  threeChartLayout
                    ? 'Switch to 2-Chart (Call + Put Only)'
                    : 'Switch to 3-Chart (Spot + Call + Put)'
                }
                className="p-1 rounded text-slate-300 hover:text-white hover:bg-[#222530] cursor-pointer"
              >
                <Columns3 className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={toggleBrowserFullscreen}
                title="Toggle Browser Fullscreen"
                className="p-1 rounded text-slate-300 hover:text-white hover:bg-[#222530] cursor-pointer"
              >
                <Maximize className="w-3.5 h-3.5" />
              </button>

              <span className="h-4 w-px bg-[#282B38]" />

              {/* Show Positions Purple Switch */}
              <button
                type="button"
                onClick={() => setShowPositionsOnChart((v) => !v)}
                className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer"
              >
                <span>Show Positions</span>
                <span
                  className={`w-8 h-4 rounded-full p-0.5 transition-colors flex items-center ${
                    showPositionsOnChart ? 'bg-purple-500 justify-end' : 'bg-[#2C3040] justify-start'
                  }`}
                >
                  <span className="w-3 h-3 rounded-full bg-white shadow" />
                </span>
              </button>
            </div>
          </div>

          {/* 3-COLUMN SIDE-BY-SIDE CHARTS: [Spot Chart] | [Call Chart] | [Put Chart] */}
          <div
            className={`flex-1 min-h-0 grid ${
              threeChartLayout ? 'grid-cols-3' : 'grid-cols-2'
            } bg-[#0B1019]`}
          >
            {/* Chart 1: Spot Index */}
            {threeChartLayout && (
              <div
                onClick={() => setFocusedPane('SPOT')}
                className={`min-h-0 min-w-0 border-r ${
                  focusedPane === 'SPOT'
                    ? 'border-purple-500/80 ring-1 ring-inset ring-purple-500/70'
                    : 'border-[#252834]'
                }`}
              >
                <ChartPanel
                  symbol={spotSymbol}
                  instrument={spotInstrument}
                  theme={chartTheme}
                  timeframe={timeframe}
                  onChangeTimeframe={setTimeframe}
                  quote={spotQuote}
                  isIndexChart
                  variant="tradingview"
                  hideTopToolbar
                  hideDrawingRail
                  hideBottomBar
                  externalShowVwap={showVwap}
                  externalShowOverlays={showPositionsOnChart}
                  brokerConnected={brokerConnected}
                  reloadTrigger={reloadTrigger}
                  onChangeIndex={onChangeIndex}
                  onSelectSymbol={onSelectSymbol}
                />
              </div>
            )}

            {/* Chart 2: Call (CE) Option */}
            <div
              onClick={() => setFocusedPane('CE')}
              className={`min-h-0 min-w-0 border-r ${
                focusedPane === 'CE'
                  ? 'border-purple-500/80 ring-1 ring-inset ring-purple-500/70'
                  : 'border-[#252834]'
              }`}
            >
              <ChartPanel
                symbol={localCeSymbol}
                instrument={ceInstrument}
                theme={chartTheme}
                timeframe={timeframe}
                onChangeTimeframe={setTimeframe}
                quote={ceQuote}
                position={cePosition}
                openOrders={snapshot.orders}
                activeBrackets={snapshot.brackets}
                variant="tradingview"
                hideTopToolbar
                hideDrawingRail
                hideBottomBar
                externalShowVwap={showVwap}
                externalShowOverlays={showPositionsOnChart}
                brokerConnected={brokerConnected}
                reloadTrigger={reloadTrigger}
                onChangeIndex={onChangeIndex}
                onSelectSymbol={onSelectSymbol}
              />
            </div>

            {/* Chart 3: Put (PE) Option */}
            <div
              onClick={() => setFocusedPane('PE')}
              className={`min-h-0 min-w-0 ${
                focusedPane === 'PE' ? 'ring-1 ring-inset ring-purple-500/70' : ''
              }`}
            >
              <ChartPanel
                symbol={localPeSymbol}
                instrument={peInstrument}
                theme={chartTheme}
                timeframe={timeframe}
                onChangeTimeframe={setTimeframe}
                quote={peQuote}
                position={pePosition}
                openOrders={snapshot.orders}
                activeBrackets={snapshot.brackets}
                variant="tradingview"
                hideTopToolbar
                hideDrawingRail
                hideBottomBar
                externalShowVwap={showVwap}
                externalShowOverlays={showPositionsOnChart}
                brokerConnected={brokerConnected}
                reloadTrigger={reloadTrigger}
                onChangeIndex={onChangeIndex}
                onSelectSymbol={onSelectSymbol}
              />
            </div>
          </div>

          {/* UNIFIED CHART FOOTER STRIP: Timeframe Shortcuts | Live IST Clock */}
          <div className="h-7 px-3 bg-[#15171E] border-y border-[#252834] flex items-center justify-between text-[11px] text-slate-400 shrink-0">
            <div className="flex items-center gap-3 font-mono">
              {TIMEFRAMES.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => setTimeframe(tf)}
                  className={`cursor-pointer transition-colors ${
                    timeframe === tf ? 'text-purple-400 font-bold' : 'hover:text-white'
                  }`}
                >
                  {tf}
                </button>
              ))}
              <span className="hidden sm:inline text-slate-600">|</span>
              {(() => {
                const isStreaming = brokerConnected && lastLiveTickAt > 0 && Date.now() - lastLiveTickAt < 12000;
                const dotColor = !brokerConnected
                  ? 'bg-rose-500'
                  : isStreaming
                    ? 'bg-emerald-400'
                    : 'bg-amber-400 animate-pulse';
                const feedName = snapshot.liveFeedProvider ?? snapshot.brokerStatus.brokerName;
                const labelText = !brokerConnected
                  ? `${feedName} Disconnected`
                  : isStreaming
                    ? `Live ${feedName} Feed`
                    : `Syncing ${feedName} Feed`;
                return (
                  <span className="hidden sm:inline-flex items-center gap-1.5 text-[10px] font-sans text-slate-400">
                    <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
                    <span>{labelText}</span>
                  </span>
                );
              })()}
            </div>
            <div className="flex items-center gap-3 font-mono tabular-nums text-[11px]">
              <span className="text-slate-300">{istClock} (UTC+5:30)</span>
              <span className="text-slate-500">%</span>
              <span className="text-slate-500">log</span>
              <span className="text-purple-400 font-semibold">auto</span>
            </div>
          </div>

          {/* BOTTOM 3-COLUMN EXECUTION DECK: [P&L + Cancel/Exit] | [Sell/Buy Call] | [Sell/Buy Put] */}
          <div className="grid grid-cols-3 bg-[#13151C] shrink-0">
            {/* Column 1: Overall P&L, Template P&L, Cancel Orders (esc x2), Exit Positions (delete x2) */}
            <div className="px-4 py-3 border-r border-[#252834] flex flex-col justify-between gap-3">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <div
                    className={`text-xl font-mono tabular-nums font-bold ${
                      overallPnl > 0
                        ? 'text-emerald-400'
                        : overallPnl < 0
                          ? 'text-rose-400'
                          : 'text-white'
                    }`}
                  >
                    {overallPnl.toFixed(2)}
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5">Scalper Overall P&amp;L</div>
                </div>
                <div>
                  <div
                    className={`text-xl font-mono tabular-nums font-bold ${
                      templatePnl > 0
                        ? 'text-emerald-400'
                        : templatePnl < 0
                          ? 'text-rose-400'
                          : 'text-white'
                    }`}
                  >
                    {templatePnl.toFixed(2)}
                  </div>
                  <div className="text-[11px] text-slate-400 mt-0.5">Template P&amp;L</div>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={openOrders.length === 0}
                  onClick={onCancelAllOpenOrders}
                  title="Cancel all working open orders (Shortcut: press Esc twice)"
                  className="flex-1 h-9 px-2.5 rounded border border-[#2D3140] bg-[#191C24] hover:border-amber-400/70 hover:text-white disabled:opacity-45 text-slate-300 text-[11px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <span className="truncate">Cancel order(s)</span>
                  <kbd className="px-1.5 py-0.5 rounded bg-[#252836] text-[9px] font-mono text-slate-400 shrink-0">
                    esc x2
                  </kbd>
                </button>
                <button
                  type="button"
                  disabled={openPositions.length === 0}
                  onClick={() => onExitAllPositions('Pro Scalper Exit All')}
                  title="Exit all open positions (Shortcut: press Delete twice)"
                  className="flex-1 h-9 px-2.5 rounded border border-[#2D3140] bg-[#191C24] hover:border-rose-400/70 hover:text-white disabled:opacity-45 text-slate-300 text-[11px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <span className="truncate">Exit position(s)</span>
                  <kbd className="px-1.5 py-0.5 rounded bg-[#252836] text-[9px] font-mono text-slate-400 shrink-0">
                    delete x2
                  </kbd>
                </button>
                <button
                  type="button"
                  onClick={onOpenOrderPresets}
                  title="Scalper Order Presets (SL/Target, Trailing SL, Default Lots)"
                  className="h-9 w-9 shrink-0 rounded border border-[#2D3140] bg-[#191C24] hover:border-purple-400 text-slate-300 hover:text-white flex items-center justify-center cursor-pointer"
                >
                  <Sliders className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {/* Column 2: Call (CE) Execution Pad */}
            <div className="px-4 py-2.5 border-r border-[#252834] flex flex-col justify-between gap-2">
              {/* Top 4 stats: Lots | LTP | Average Price | CE P&L */}
              <div className="grid grid-cols-4 gap-2 text-xs font-mono tabular-nums">
                <div>
                  <div className="text-white font-semibold">{ceOpenLots}</div>
                  <div className="text-[10px] font-sans text-slate-400">
                    Lots ({Math.abs(cePosition?.netQty ?? 0)} qty.)
                  </div>
                </div>
                <div className="text-center">
                  <div className="text-white font-semibold">{ceLtp.toFixed(2)}</div>
                  <div className="text-[10px] font-sans text-slate-400">LTP</div>
                </div>
                <div className="text-center">
                  <div className="text-white font-semibold">
                    {(cePosition?.avgPrice ?? 0).toFixed(2)}
                  </div>
                  <div className="text-[10px] font-sans text-slate-400">Average Price</div>
                </div>
                <div className="text-right">
                  <div
                    className={`font-semibold ${
                      (cePosition?.dayMtm ?? 0) > 0
                        ? 'text-emerald-400'
                        : (cePosition?.dayMtm ?? 0) < 0
                          ? 'text-rose-400'
                          : 'text-white'
                    }`}
                  >
                    {(cePosition?.dayMtm ?? 0).toFixed(0)}
                  </div>
                  <div className="text-[10px] font-sans text-slate-400 truncate">
                    {ceStrike > 0 ? `${ceStrike} CE P&L` : 'CE P&L'}
                  </div>
                </div>
              </div>

              {/* Execution Row: [Sell Call shift ↓] [ - 1 lots (qty) + ] [Buy Call shift ↑] */}
              <div className="grid grid-cols-[1fr_1.35fr_1fr] items-center gap-2">
                <button
                  type="button"
                  disabled={!isCeTradeable}
                  onClick={() => placeQuickProOrder('CE', 'SELL')}
                  title={`Sell ${ceLots} lot(s) (${ceOrderQty} qty) CE — Shortcut: Shift + Down`}
                  className="h-12 px-2.5 rounded-[5px] bg-[#C85A4B] hover:bg-[#D86555] active:scale-[0.99] disabled:opacity-45 text-white flex flex-col items-start justify-center cursor-pointer transition-all"
                >
                  <span className="text-xs font-bold">Sell Call</span>
                  <span className="mt-0.5 flex items-center gap-1 text-[9px] font-mono">
                    <kbd className="px-1 rounded bg-black/25">shift</kbd>
                    <kbd className="px-1 rounded bg-black/25">↓</kbd>
                  </span>
                </button>

                <div className="flex flex-col items-center gap-1">
                  <div className="w-full h-9 px-2 rounded border border-[#2D3140] bg-[#191C24] flex items-center justify-between gap-1">
                    <button
                      type="button"
                      onClick={() => setCeLots((l) => Math.max(1, l - 1))}
                      className="p-1 text-slate-300 hover:text-white cursor-pointer"
                    >
                      <Minus className="w-3.5 h-3.5" />
                    </button>
                    <span className="text-[11px] font-mono text-white font-semibold whitespace-nowrap">
                      {ceLots} lots
                      <span className="text-slate-400 font-normal">({ceOrderQty} qty.)</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setCeLots((l) => Math.min(100, l + 1))}
                      className="p-1 text-slate-300 hover:text-white cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setOrderProduct((p) => (p === 'INTRADAY' ? 'MARGIN' : 'INTRADAY'))
                    }
                    title="Click to toggle Intraday (MIS) vs Carryforward (NRML)"
                    className="flex items-center gap-1 text-[10px] text-slate-400 hover:text-purple-300 cursor-pointer"
                  >
                    <Zap className="w-2.5 h-2.5 text-slate-300" />
                    <span>
                      {orderProduct === 'INTRADAY' ? 'Intraday Market Order' : 'NRML Market Order'}
                    </span>
                  </button>
                </div>

                <button
                  type="button"
                  disabled={!isCeTradeable}
                  onClick={() => placeQuickProOrder('CE', 'BUY')}
                  title={`Buy ${ceLots} lot(s) (${ceOrderQty} qty) CE — Shortcut: Shift + Up`}
                  className="h-12 px-2.5 rounded-[5px] bg-[#468E73] hover:bg-[#51A384] active:scale-[0.99] disabled:opacity-45 text-white flex flex-col items-end justify-center cursor-pointer transition-all"
                >
                  <span className="text-xs font-bold">Buy Call</span>
                  <span className="mt-0.5 flex items-center gap-1 text-[9px] font-mono">
                    <kbd className="px-1 rounded bg-black/25">shift</kbd>
                    <kbd className="px-1 rounded bg-black/25">↑</kbd>
                  </span>
                </button>
              </div>

              {/* Margin micro-footer */}
              <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
                <span className="flex items-center gap-1" title="Estimated Sell Margin (₹ in thousands)">
                  <Info className="w-2.5 h-2.5 opacity-60" />
                  <span>₹{ceSellEstK}K</span>
                </span>
                <span className="flex items-center gap-1" title="Estimated Buy Margin (₹ in thousands)">
                  <span>₹{ceBuyEstK}K</span>
                </span>
              </div>
            </div>

            {/* Column 3: Put (PE) Execution Pad */}
            <div className="px-4 py-2.5 flex flex-col justify-between gap-2">
              {/* Top 4 stats: Lots | LTP | Average Price | PE P&L */}
              <div className="grid grid-cols-4 gap-2 text-xs font-mono tabular-nums">
                <div>
                  <div className="text-white font-semibold">{peOpenLots}</div>
                  <div className="text-[10px] font-sans text-slate-400">
                    Lots ({Math.abs(pePosition?.netQty ?? 0)} qty.)
                  </div>
                </div>
                <div className="text-center">
                  <div className="text-white font-semibold">{peLtp.toFixed(2)}</div>
                  <div className="text-[10px] font-sans text-slate-400">LTP</div>
                </div>
                <div className="text-center">
                  <div className="text-white font-semibold">
                    {(pePosition?.avgPrice ?? 0).toFixed(2)}
                  </div>
                  <div className="text-[10px] font-sans text-slate-400">Average Price</div>
                </div>
                <div className="text-right">
                  <div
                    className={`font-semibold ${
                      (pePosition?.dayMtm ?? 0) > 0
                        ? 'text-emerald-400'
                        : (pePosition?.dayMtm ?? 0) < 0
                          ? 'text-rose-400'
                          : 'text-white'
                    }`}
                  >
                    {(pePosition?.dayMtm ?? 0).toFixed(0)}
                  </div>
                  <div className="text-[10px] font-sans text-slate-400 truncate">
                    {peStrike > 0 ? `${peStrike} PE P&L` : 'PE P&L'}
                  </div>
                </div>
              </div>

              {/* Execution Row: [Sell Put alt ↓] [ - 1 lots (qty) + ] [Buy Put alt ↑] */}
              <div className="grid grid-cols-[1fr_1.35fr_1fr] items-center gap-2">
                <button
                  type="button"
                  disabled={!isPeTradeable}
                  onClick={() => placeQuickProOrder('PE', 'SELL')}
                  title={`Sell ${peLots} lot(s) (${peOrderQty} qty) PE — Shortcut: Alt + Down`}
                  className="h-12 px-2.5 rounded-[5px] bg-[#C85A4B] hover:bg-[#D86555] active:scale-[0.99] disabled:opacity-45 text-white flex flex-col items-start justify-center cursor-pointer transition-all"
                >
                  <span className="text-xs font-bold">Sell Put</span>
                  <span className="mt-0.5 flex items-center gap-1 text-[9px] font-mono">
                    <kbd className="px-1 rounded bg-black/25">alt</kbd>
                    <kbd className="px-1 rounded bg-black/25">↓</kbd>
                  </span>
                </button>

                <div className="flex flex-col items-center gap-1">
                  <div className="w-full h-9 px-2 rounded border border-[#2D3140] bg-[#191C24] flex items-center justify-between gap-1">
                    <button
                      type="button"
                      onClick={() => setPeLots((l) => Math.max(1, l - 1))}
                      className="p-1 text-slate-300 hover:text-white cursor-pointer"
                    >
                      <Minus className="w-3.5 h-3.5" />
                    </button>
                    <span className="text-[11px] font-mono text-white font-semibold whitespace-nowrap">
                      {peLots} lots
                      <span className="text-slate-400 font-normal">({peOrderQty} qty.)</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setPeLots((l) => Math.min(100, l + 1))}
                      className="p-1 text-slate-300 hover:text-white cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setOrderProduct((p) => (p === 'INTRADAY' ? 'MARGIN' : 'INTRADAY'))
                    }
                    title="Click to toggle Intraday (MIS) vs Carryforward (NRML)"
                    className="flex items-center gap-1 text-[10px] text-slate-400 hover:text-purple-300 cursor-pointer"
                  >
                    <Zap className="w-2.5 h-2.5 text-slate-300" />
                    <span>
                      {orderProduct === 'INTRADAY' ? 'Intraday Market Order' : 'NRML Market Order'}
                    </span>
                  </button>
                </div>

                <button
                  type="button"
                  disabled={!isPeTradeable}
                  onClick={() => placeQuickProOrder('PE', 'BUY')}
                  title={`Buy ${peLots} lot(s) (${peOrderQty} qty) PE — Shortcut: Alt + Up`}
                  className="h-12 px-2.5 rounded-[5px] bg-[#468E73] hover:bg-[#51A384] active:scale-[0.99] disabled:opacity-45 text-white flex flex-col items-end justify-center cursor-pointer transition-all"
                >
                  <span className="text-xs font-bold">Buy Put</span>
                  <span className="mt-0.5 flex items-center gap-1 text-[9px] font-mono">
                    <kbd className="px-1 rounded bg-black/25">alt</kbd>
                    <kbd className="px-1 rounded bg-black/25">↑</kbd>
                  </span>
                </button>
              </div>

              {/* Margin micro-footer */}
              <div className="flex items-center justify-between text-[10px] font-mono text-slate-400">
                <span className="flex items-center gap-1" title="Estimated Sell Margin (₹ in thousands)">
                  <Info className="w-2.5 h-2.5 opacity-60" />
                  <span>₹{peSellEstK}K</span>
                </span>
                <span className="flex items-center gap-1" title="Estimated Buy Margin (₹ in thousands)">
                  <span>₹{peBuyEstK}K</span>
                </span>
              </div>
            </div>
          </div>

          {/* SLIDE-UP DRAWER (Positions / Scalping History / Open Orders / Option Chain) */}
          {drawerTab && (
            <div className="absolute left-0 right-0 bottom-8 max-h-64 bg-[#161822] border-t border-[#2D3140] shadow-2xl flex flex-col z-30">
              <div className="h-8 px-3 border-b border-[#252834] flex items-center justify-between text-xs">
                <span className="font-semibold text-white">
                  {drawerTab === 'POSITIONS'
                    ? `Positions (${openPositions.length} open)`
                    : drawerTab === 'HISTORY'
                      ? `Scalping History (${filledOrders.length})`
                      : drawerTab === 'OPEN_ORDERS'
                        ? `Open Orders (${openOrders.length})`
                        : `${activeUnderlying} Quick Option Chain`}
                </span>
                <button
                  type="button"
                  onClick={() => setDrawerTab(null)}
                  className="p-1 text-slate-400 hover:text-white cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-2 text-[11px] font-mono">
                {drawerTab === 'POSITIONS' &&
                  (snapshot.positions.length === 0 ? (
                    <div className="py-6 text-center text-slate-500 font-sans">
                      No positions yet. Use Buy/Sell Call or Put to scalp.
                    </div>
                  ) : (
                    <table className="w-full border-collapse tabular-nums">
                      <thead className="text-slate-400 border-b border-[#252834]">
                        <tr>
                          <th className="py-1.5 px-2 text-left">Instrument</th>
                          <th className="py-1.5 px-2 text-right">Qty</th>
                          <th className="py-1.5 px-2 text-right">Avg</th>
                          <th className="py-1.5 px-2 text-right">LTP</th>
                          <th className="py-1.5 px-2 text-right">P&amp;L</th>
                          <th className="py-1.5 px-2 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snapshot.positions.map((pos) => (
                          <tr key={pos.id} className="border-b border-[#212430] hover:bg-[#1E212E]">
                            <td className="py-1.5 px-2 text-white font-semibold">
                              {formatShortSymbol(pos.symbol)}
                            </td>
                            <td
                              className={`py-1.5 px-2 text-right font-bold ${
                                pos.netQty > 0
                                  ? 'text-emerald-400'
                                  : pos.netQty < 0
                                    ? 'text-rose-400'
                                    : 'text-slate-500'
                              }`}
                            >
                              {pos.netQty}
                            </td>
                            <td className="py-1.5 px-2 text-right text-slate-300">
                              {formatPrice(pos.avgPrice)}
                            </td>
                            <td className="py-1.5 px-2 text-right text-slate-300">
                              {formatPrice(quotes[pos.symbol]?.ltp ?? pos.ltp)}
                            </td>
                            <td
                              className={`py-1.5 px-2 text-right font-bold ${
                                pos.dayMtm >= 0 ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {formatInr(pos.dayMtm, 2)}
                            </td>
                            <td className="py-1.5 px-2 text-right">
                              {pos.netQty !== 0 ? (
                                <button
                                  type="button"
                                  onClick={() => onFlattenPosition(pos.symbol, pos.product, 1)}
                                  className="px-2 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-sans font-semibold cursor-pointer"
                                >
                                  Exit
                                </button>
                              ) : (
                                <span className="text-slate-500">Closed</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ))}

                {drawerTab === 'OPEN_ORDERS' &&
                  (openOrders.length === 0 ? (
                    <div className="py-6 text-center text-slate-500 font-sans">
                      No open working orders.
                    </div>
                  ) : (
                    <table className="w-full border-collapse tabular-nums">
                      <thead className="text-slate-400 border-b border-[#252834]">
                        <tr>
                          <th className="py-1.5 px-2 text-left">Time</th>
                          <th className="py-1.5 px-2 text-left">Side</th>
                          <th className="py-1.5 px-2 text-left">Instrument</th>
                          <th className="py-1.5 px-2 text-right">Qty</th>
                          <th className="py-1.5 px-2 text-right">Price</th>
                          <th className="py-1.5 px-2 text-right">Cancel</th>
                        </tr>
                      </thead>
                      <tbody>
                        {openOrders.map((o) => (
                          <tr key={o.id} className="border-b border-[#212430] hover:bg-[#1E212E]">
                            <td className="py-1.5 px-2 text-slate-400">{formatTimeIst(o.createdAt)}</td>
                            <td
                              className={`py-1.5 px-2 font-bold ${
                                o.side === 'BUY' ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {o.side}
                            </td>
                            <td className="py-1.5 px-2 text-white">{formatShortSymbol(o.symbol)}</td>
                            <td className="py-1.5 px-2 text-right text-slate-300">{o.qty}</td>
                            <td className="py-1.5 px-2 text-right text-slate-300">
                              {o.price > 0 ? formatPrice(o.price) : 'MKT'}
                            </td>
                            <td className="py-1.5 px-2 text-right">
                              <button
                                type="button"
                                onClick={() => onCancelOrder(o.id)}
                                className="text-rose-400 hover:text-rose-300 cursor-pointer"
                              >
                                <XCircle className="w-3.5 h-3.5 inline" />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ))}

                {drawerTab === 'HISTORY' &&
                  (filledOrders.length === 0 ? (
                    <div className="py-6 text-center text-slate-500 font-sans">
                      No executed scalps yet.
                    </div>
                  ) : (
                    <table className="w-full border-collapse tabular-nums">
                      <thead className="text-slate-400 border-b border-[#252834]">
                        <tr>
                          <th className="py-1.5 px-2 text-left">Time</th>
                          <th className="py-1.5 px-2 text-left">Side</th>
                          <th className="py-1.5 px-2 text-left">Instrument</th>
                          <th className="py-1.5 px-2 text-right">Qty</th>
                          <th className="py-1.5 px-2 text-right">Avg Price</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filledOrders.slice(0, 30).map((o) => (
                          <tr key={o.id} className="border-b border-[#212430] hover:bg-[#1E212E]">
                            <td className="py-1.5 px-2 text-slate-400">{formatTimeIst(o.updatedAt)}</td>
                            <td
                              className={`py-1.5 px-2 font-bold ${
                                o.side === 'BUY' ? 'text-emerald-400' : 'text-rose-400'
                              }`}
                            >
                              {o.side}
                            </td>
                            <td className="py-1.5 px-2 text-white">{formatShortSymbol(o.symbol)}</td>
                            <td className="py-1.5 px-2 text-right text-slate-300">{o.qty}</td>
                            <td className="py-1.5 px-2 text-right text-slate-300">
                              {formatPrice(o.avgFillPrice || o.price)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ))}

                {drawerTab === 'CHAIN' && (
                  <table className="w-full border-collapse tabular-nums">
                    <thead className="text-slate-400 border-b border-[#252834]">
                      <tr>
                        <th className="py-1.5 px-2 text-right">CE LTP (Load)</th>
                        <th className="py-1.5 px-2 text-center">Strike</th>
                        <th className="py-1.5 px-2 text-left">PE LTP (Load)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {strikeRows.map((row) => (
                        <tr
                          key={row.strike}
                          className={`border-b border-[#212430] ${
                            row.isAtm ? 'bg-purple-500/15' : 'hover:bg-[#1E212E]'
                          }`}
                        >
                          <td className="py-1 px-2 text-right">
                            <button
                              type="button"
                              onClick={() => {
                                setLocalCeSymbol(row.ce.symbol);
                                onSelectSymbol(row.ce.symbol);
                                setDrawerTab(null);
                              }}
                              className="text-emerald-400 hover:underline font-semibold cursor-pointer"
                            >
                              {(quotes[row.ce.symbol]?.ltp ?? row.ce.ltp).toFixed(2)}
                            </button>
                          </td>
                          <td className="py-1 px-2 text-center text-white font-bold">
                            {row.strike}
                          </td>
                          <td className="py-1 px-2 text-left">
                            <button
                              type="button"
                              onClick={() => {
                                setLocalPeSymbol(row.pe.symbol);
                                onSelectSymbol(row.pe.symbol);
                                setDrawerTab(null);
                              }}
                              className="text-rose-400 hover:underline font-semibold cursor-pointer"
                            >
                              {(quotes[row.pe.symbol]?.ltp ?? row.pe.ltp).toFixed(2)}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* BOTTOM STATUS FOOTER BAR: Positions | Scalping history | Open orders */}
          <footer className="h-8 px-4 bg-[#101117] border-t border-[#252834] grid grid-cols-3 items-center text-[11px] shrink-0 z-20">
            <button
              type="button"
              onClick={() => setDrawerTab((t) => (t === 'POSITIONS' ? null : 'POSITIONS'))}
              className={`flex items-center gap-2 justify-self-start cursor-pointer transition-colors ${
                drawerTab === 'POSITIONS' ? 'text-purple-300 font-semibold' : 'text-slate-300 hover:text-white'
              }`}
            >
              <span>Positions</span>
              <span className="text-slate-500 font-mono text-[10px]">{activeUnderlying}</span>
              <span className="px-1.5 py-0.2 rounded bg-[#222530] text-slate-200 font-mono text-[10px]">
                {openUnderlyingPositions.length}/{underlyingPositions.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setDrawerTab((t) => (t === 'HISTORY' ? null : 'HISTORY'))}
              className={`flex items-center gap-2 justify-self-center cursor-pointer transition-colors ${
                drawerTab === 'HISTORY' ? 'text-purple-300 font-semibold' : 'text-slate-300 hover:text-white'
              }`}
            >
              <span>Scalping history</span>
              <span className="px-1.5 py-0.2 rounded bg-[#222530] text-slate-200 font-mono text-[10px]">
                {filledOrders.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setDrawerTab((t) => (t === 'OPEN_ORDERS' ? null : 'OPEN_ORDERS'))}
              className={`flex items-center gap-2 justify-self-end cursor-pointer transition-colors ${
                drawerTab === 'OPEN_ORDERS' ? 'text-purple-300 font-semibold' : 'text-slate-300 hover:text-white'
              }`}
            >
              <span>Open orders</span>
              <span className="px-1.5 py-0.2 rounded bg-[#222530] text-slate-200 font-mono text-[10px]">
                {openOrders.length}
              </span>
            </button>
          </footer>
        </div>
      </div>
    </div>
  );
}
