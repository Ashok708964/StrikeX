import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Search,
} from 'lucide-react';
import type {
  Instrument,
  OptionChainResponse,
  OrderSide,
  OrderType,
  ProductType,
  QuoteTick,
  TradingMode,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatInr, formatPrice } from '../lib/format.ts';
import type { ChartIndexOption } from './ChartPanel.tsx';
import type { ScalperOrderPresets } from './OrderPresetsModal.tsx';

interface ScalperQuickTradeBarProps {
  mode: TradingMode;
  underlying: string;
  spotSymbol: string;
  ceSymbol: string;
  peSymbol: string;
  selectedExpiry?: string;
  indexOptions?: ChartIndexOption[];
  ceInstrument: Instrument | null;
  peInstrument: Instrument | null;
  quotes: Record<string, QuoteTick>;
  unrealizedPnl: number;
  scalperPresets?: ScalperOrderPresets;
  onSelectSymbol: (symbol: string) => void;
  onChangeIndex: (underlying: string, indexSymbol: string) => void;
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
  onNotify: (msg: string, tone?: 'info' | 'error' | 'success') => void;
}

function parseStrikeFromSymbol(symbol: string): number | null {
  const clean = symbol.toUpperCase().replace(/^(NSE|NFO|BSE|BFO|MCX):/, '');
  const m = clean.match(/(\d+(?:\.\d+)?)(CE|PE)$/);
  if (!m) return null;
  // For compact option symbols like NIFTY26DEC25900CE or NIFTY26043025900CE
  const raw = m[1];
  // If raw has leading YYMMDD / DD prefix (> 6 digits), take trailing 5 digits (or 4 for small strikes)
  if (raw.length > 6) {
    const tail5 = Number(raw.slice(-5));
    if (Number.isFinite(tail5) && tail5 >= 1000) return tail5;
    const tail4 = Number(raw.slice(-4));
    if (Number.isFinite(tail4)) return tail4;
  }
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function formatCompactMargin(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return '--';
  if (amount >= 1e5) {
    return `₹${(amount / 1e5).toFixed(2)}L`;
  }
  return formatInr(amount, 0);
}

export function ScalperQuickTradeBar({
  mode,
  underlying,
  spotSymbol,
  ceSymbol,
  peSymbol,
  selectedExpiry,
  indexOptions = [],
  ceInstrument,
  peInstrument,
  quotes,
  unrealizedPnl,
  scalperPresets,
  onSelectSymbol,
  onChangeIndex,
  onPlaceOrder,
  onNotify,
}: ScalperQuickTradeBarProps) {
  const defaultLots = Math.max(1, scalperPresets?.defaultLots ?? 1);
  const activeProduct: ProductType = scalperPresets?.productType ?? 'MARGIN';

  const [ceLots, setCeLots] = useState<number>(defaultLots);
  const [peLots, setPeLots] = useState<number>(defaultLots);
  const [ceOrderType, setCeOrderType] = useState<'LIMIT' | 'MARKET'>('LIMIT');
  const [peOrderType, setPeOrderType] = useState<'LIMIT' | 'MARKET'>('LIMIT');
  const [cePriceInput, setCePriceInput] = useState<string>('');
  const [pePriceInput, setPePriceInput] = useState<string>('');
  const [cePriceTouched, setCePriceTouched] = useState<boolean>(false);
  const [pePriceTouched, setPePriceTouched] = useState<boolean>(false);

  const [ceStrikeMenuOpen, setCeStrikeMenuOpen] = useState<boolean>(false);
  const [peStrikeMenuOpen, setPeStrikeMenuOpen] = useState<boolean>(false);
  const [indexMenuOpen, setIndexMenuOpen] = useState<boolean>(false);
  const [chain, setChain] = useState<OptionChainResponse | null>(null);

  const barRef = useRef<HTMLDivElement | null>(null);
  const chainReqRef = useRef<number>(0);

  const normalizedUnderlying =
    underlying && underlying !== 'INDIAVIX' ? underlying.toUpperCase() : 'NIFTY';

  // Sync lot inputs when scalper order presets default lots change
  useEffect(() => {
    setCeLots(defaultLots);
    setPeLots(defaultLots);
  }, [defaultLots]);

  // Fetch live option chain strikes for the active underlying + expiry so CE & PE strike dropdowns work in 1 click
  useEffect(() => {
    const reqId = ++chainReqRef.current;
    api
      .getOptionChain(normalizedUnderlying, selectedExpiry || undefined)
      .then((res) => {
        if (reqId !== chainReqRef.current) return;
        if (res && Array.isArray(res.rows) && res.rows.length > 0) {
          setChain(res);
        }
      })
      .catch(() => {});
  }, [normalizedUnderlying, selectedExpiry]);

  // Close dropdown menus on outside click
  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setCeStrikeMenuOpen(false);
        setPeStrikeMenuOpen(false);
        setIndexMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  const spotQuote = quotes[spotSymbol];
  const ceQuote = quotes[ceSymbol];
  const peQuote = quotes[peSymbol];

  const activeCeRow = useMemo(
    () => chain?.rows.find((r) => r.ce.symbol === ceSymbol) ?? null,
    [chain, ceSymbol],
  );
  const activePeRow = useMemo(
    () => chain?.rows.find((r) => r.pe.symbol === peSymbol) ?? null,
    [chain, peSymbol],
  );

  const ceLtp = ceQuote?.ltp ?? activeCeRow?.ce.ltp ?? ceInstrument?.basePrice ?? 0;
  const peLtp = peQuote?.ltp ?? activePeRow?.pe.ltp ?? peInstrument?.basePrice ?? 0;
  const spotLtp = spotQuote?.ltp ?? chain?.spotLtp ?? 0;
  const spotChgPct = spotQuote?.changePct ?? 0;

  // Reset limit price sync whenever the CE or PE strike symbol changes
  useEffect(() => {
    setCePriceTouched(false);
    setCePriceInput(ceLtp > 0 ? ceLtp.toFixed(2) : '');
  }, [ceSymbol]);

  useEffect(() => {
    setPePriceTouched(false);
    setPePriceInput(peLtp > 0 ? peLtp.toFixed(2) : '');
  }, [peSymbol]);

  // Keep limit price auto-synced to live LTP until user manually edits it (or while in MARKET mode)
  useEffect(() => {
    if ((!cePriceTouched || ceOrderType === 'MARKET') && ceLtp > 0) {
      setCePriceInput(ceLtp.toFixed(2));
    }
  }, [ceLtp, cePriceTouched, ceOrderType]);

  useEffect(() => {
    if ((!pePriceTouched || peOrderType === 'MARKET') && peLtp > 0) {
      setPePriceInput(peLtp.toFixed(2));
    }
  }, [peLtp, pePriceTouched, peOrderType]);

  const lotSize = Math.max(
    1,
    ceInstrument?.lotSize ?? peInstrument?.lotSize ?? chain?.lotSize ?? 75,
  );
  const ceQty = Math.max(1, ceLots) * lotSize;
  const peQty = Math.max(1, peLots) * lotSize;

  const ceEffectivePrice =
    ceOrderType === 'LIMIT' ? Math.max(0, Number(cePriceInput) || ceLtp) : ceLtp;
  const peEffectivePrice =
    peOrderType === 'LIMIT' ? Math.max(0, Number(pePriceInput) || peLtp) : peLtp;

  const ceStrikeLabel = useMemo(() => {
    const strike =
      ceInstrument?.strike ??
      activeCeRow?.strike ??
      parseStrikeFromSymbol(ceSymbol);
    return strike != null ? String(strike) : normalizedUnderlying;
  }, [ceInstrument?.strike, activeCeRow?.strike, ceSymbol, normalizedUnderlying]);

  const peStrikeLabel = useMemo(() => {
    const strike =
      peInstrument?.strike ??
      activePeRow?.strike ??
      parseStrikeFromSymbol(peSymbol);
    return strike != null ? String(strike) : normalizedUnderlying;
  }, [peInstrument?.strike, activePeRow?.strike, peSymbol, normalizedUnderlying]);

  const isCeTradeable = Boolean(ceSymbol && !ceSymbol.endsWith('-INDEX'));
  const isPeTradeable = Boolean(peSymbol && !peSymbol.endsWith('-INDEX'));

  // Required margin estimates (option buying = exact premium; selling = ~12% SPAN+Exposure estimate)
  const ceBuyMargin = isCeTradeable && ceEffectivePrice > 0 ? ceQty * ceEffectivePrice : 0;
  const ceSellMargin =
    isCeTradeable && spotLtp > 0 ? Math.max(ceBuyMargin, spotLtp * ceQty * 0.12) : 0;
  const peBuyMargin = isPeTradeable && peEffectivePrice > 0 ? peQty * peEffectivePrice : 0;
  const peSellMargin =
    isPeTradeable && spotLtp > 0 ? Math.max(peBuyMargin, spotLtp * peQty * 0.12) : 0;

  const submitQuickOptionOrder = useCallback(
    (leg: 'CE' | 'PE', side: OrderSide) => {
      const symbol = leg === 'CE' ? ceSymbol : peSymbol;
      const tradeable = leg === 'CE' ? isCeTradeable : isPeTradeable;
      const orderType = leg === 'CE' ? ceOrderType : peOrderType;
      const qty = leg === 'CE' ? ceQty : peQty;
      const rawPrice = leg === 'CE' ? Number(cePriceInput) : Number(pePriceInput);
      const ltp = leg === 'CE' ? ceLtp : peLtp;

      if (!tradeable) {
        onNotify(`Select a valid ${leg} strike from the dropdown or option chain first.`, 'error');
        return;
      }

      const limitPrice =
        orderType === 'LIMIT'
          ? Number((Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : ltp).toFixed(2))
          : 0;

      if (orderType === 'LIMIT' && limitPrice <= 0) {
        onNotify(`Enter a valid limit price for ${leg} order.`, 'error');
        return;
      }

      onPlaceOrder({
        symbol,
        side,
        orderType,
        product: activeProduct,
        qty,
        price: limitPrice,
        triggerPrice: 0,
        source: 'MANUAL',
      });
    },
    [
      ceSymbol,
      peSymbol,
      isCeTradeable,
      isPeTradeable,
      ceOrderType,
      peOrderType,
      ceQty,
      peQty,
      cePriceInput,
      pePriceInput,
      ceLtp,
      peLtp,
      activeProduct,
      onPlaceOrder,
      onNotify,
    ],
  );

  // Scalper keyboard shortcuts matching the UI keycaps:
  // Shift + Up = BUY CALL | Shift + Left = SELL CALL | Shift + Down = BUY PUT | Shift + Right = SELL PUT
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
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
      // Do not fire when a dialog/modal is open above the workspace
      if (document.querySelector('[role="dialog"]')) return;

      if (e.key === 'ArrowUp') {
        e.preventDefault();
        submitQuickOptionOrder('CE', 'BUY');
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        submitQuickOptionOrder('CE', 'SELL');
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        submitQuickOptionOrder('PE', 'BUY');
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        submitQuickOptionOrder('PE', 'SELL');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [submitQuickOptionOrder]);

  const toggleCeOrderType = () => {
    setCeOrderType((prev) => {
      const next = prev === 'LIMIT' ? 'MARKET' : 'LIMIT';
      if (next === 'LIMIT' && ceLtp > 0) {
        setCePriceInput(ceLtp.toFixed(2));
        setCePriceTouched(false);
      }
      return next;
    });
  };

  const togglePeOrderType = () => {
    setPeOrderType((prev) => {
      const next = prev === 'LIMIT' ? 'MARKET' : 'LIMIT';
      if (next === 'LIMIT' && peLtp > 0) {
        setPePriceInput(peLtp.toFixed(2));
        setPePriceTouched(false);
      }
      return next;
    });
  };

  const strikeRows = chain?.rows ?? [];

  return (
    <section
      ref={barRef}
      aria-label="Quick Call and Put Scalper Execution Bar"
      className="px-1.5 pb-1.5 select-none"
    >
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.25fr)_minmax(240px,0.72fr)_minmax(0,1.25fr)] gap-2">
        {/* LEFT CARD: CALL (CE) QUICK BUY / SELL */}
        <div className="rounded-[6px] border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.04)] px-3 py-2 flex flex-col justify-between gap-2">
          {/* Top Row: CE Strike Selector + Limit/Market Toggle + Price */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* CE Strike Dropdown */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setCeStrikeMenuOpen((v) => !v);
                  setPeStrikeMenuOpen(false);
                  setIndexMenuOpen(false);
                }}
                title="Switch Call (CE) Strike"
                className="h-8 px-2.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:border-indigo-400 flex items-center gap-2 text-xs font-mono font-semibold text-slate-800 dark:text-slate-100 cursor-pointer"
              >
                <span>{ceStrikeLabel}</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-[10px] font-sans font-semibold text-slate-600 dark:text-slate-300">
                  CE
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
              </button>

              {ceStrikeMenuOpen && (
                <div className="absolute left-0 bottom-9 w-56 max-h-64 overflow-y-auto rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl z-40 py-1">
                  <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-100 dark:border-slate-800">
                    {normalizedUnderlying} Call (CE) Strikes
                  </div>
                  {strikeRows.length === 0 ? (
                    <div className="px-3 py-2 text-[11px] text-slate-400">
                      Loading live strikes...
                    </div>
                  ) : (
                    strikeRows.map((row) => {
                      const active = row.ce.symbol === ceSymbol;
                      const liveLtp = quotes[row.ce.symbol]?.ltp ?? row.ce.ltp;
                      return (
                        <button
                          key={row.ce.symbol}
                          type="button"
                          onClick={() => {
                            onSelectSymbol(row.ce.symbol);
                            setCeStrikeMenuOpen(false);
                          }}
                          className={`w-full px-2.5 py-1.5 text-left text-[11px] font-mono flex items-center justify-between cursor-pointer ${
                            active
                              ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 font-bold'
                              : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                          }`}
                        >
                          <span className="flex items-center gap-1.5">
                            <span>{row.strike} CE</span>
                            {row.isAtm && (
                              <span className="px-1 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 text-[9px] font-sans font-semibold">
                                ATM
                              </span>
                            )}
                          </span>
                          <span className="text-emerald-600 dark:text-emerald-400">
                            ₹{liveLtp.toFixed(2)}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {/* Order Type Toggle (< Limit / Market >) + Price Input */}
            <div className="flex items-center gap-1.5">
              <div className="h-8 rounded border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/80 inline-flex items-center px-1 gap-0.5">
                <button
                  type="button"
                  onClick={toggleCeOrderType}
                  title="Switch between Limit and Market"
                  className="p-0.5 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 rounded cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={toggleCeOrderType}
                  className="px-1.5 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300 min-w-[46px] text-center cursor-pointer"
                >
                  {ceOrderType === 'LIMIT' ? 'Limit' : 'Market'}
                </button>
                <button
                  type="button"
                  onClick={toggleCeOrderType}
                  title="Switch between Limit and Market"
                  className="p-0.5 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 rounded cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="h-8 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 flex items-center gap-1 w-24">
                <span className="text-xs text-slate-400 font-mono">₹</span>
                <input
                  type="number"
                  step={0.05}
                  min={0.05}
                  disabled={ceOrderType === 'MARKET'}
                  value={ceOrderType === 'MARKET' ? (ceLtp > 0 ? ceLtp.toFixed(2) : '') : cePriceInput}
                  onChange={(e) => {
                    setCePriceTouched(true);
                    setCePriceInput(e.target.value);
                  }}
                  placeholder="0.00"
                  aria-label="Call Order Price"
                  className="w-full bg-transparent text-xs font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-100 focus:outline-none disabled:opacity-65"
                />
              </div>
            </div>
          </div>

          {/* Bottom Row: Lots Stepper + BUY CALL + SELL CALL */}
          <div className="grid grid-cols-[118px_1fr_1fr] items-start gap-2">
            {/* Lots Input & Qty caption */}
            <div className="flex flex-col gap-1">
              <div className="h-11 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 flex items-center px-2 gap-1">
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={ceLots}
                  onChange={(e) => {
                    const n = Math.max(1, Math.min(100, Math.floor(Number(e.target.value) || 1)));
                    setCeLots(n);
                  }}
                  aria-label="Call Lots"
                  className="w-10 bg-transparent text-xs font-mono font-semibold text-slate-800 dark:text-slate-100 focus:outline-none"
                />
                <span className="text-[11px] text-slate-500 dark:text-slate-400 flex-1 text-right">
                  Lots
                </span>
                <div className="flex flex-col border-l border-slate-200 dark:border-slate-700 pl-1">
                  <button
                    type="button"
                    onClick={() => setCeLots((l) => Math.min(100, l + 1))}
                    title="Increase Call lots"
                    className="text-slate-500 hover:text-indigo-600 cursor-pointer leading-none"
                  >
                    <ChevronUp className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setCeLots((l) => Math.max(1, l - 1))}
                    title="Decrease Call lots"
                    className="text-slate-500 hover:text-indigo-600 cursor-pointer leading-none"
                  >
                    <ChevronDown className="w-3 h-3" />
                  </button>
                </div>
              </div>
              <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 truncate">
                {ceLots === 1 ? `1 Lot = ${lotSize} qty.` : `${ceLots} Lots = ${ceQty} qty.`}
              </span>
            </div>

            {/* BUY CALL Button + Shortcut Hint */}
            <div className="flex flex-col items-center gap-1">
              <button
                type="button"
                disabled={!isCeTradeable}
                onClick={() => submitQuickOptionOrder('CE', 'BUY')}
                title={`Buy ${ceLots} lot(s) (${ceQty} qty) ${ceStrikeLabel} CE (${ceOrderType} · ${mode})`}
                className="w-full h-11 rounded-[6px] bg-[#008962] hover:bg-[#007352] active:scale-[0.99] disabled:opacity-45 text-white flex flex-col items-center justify-center leading-tight shadow-xs transition-all cursor-pointer"
              >
                <span className="text-[12px] font-bold tracking-wide">BUY CALL</span>
                <span className="text-[10px] font-mono tabular-nums text-emerald-100/95">
                  Req. Margin : {formatCompactMargin(ceBuyMargin)}
                </span>
              </button>
              <div className="flex items-center gap-1 text-[9px] font-mono text-slate-400 dark:text-slate-500">
                <span>SHIFT</span>
                <span className="px-1 py-0.2 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                  ▲
                </span>
              </div>
            </div>

            {/* SELL CALL Button + Shortcut Hint */}
            <div className="flex flex-col items-center gap-1">
              <button
                type="button"
                disabled={!isCeTradeable}
                onClick={() => submitQuickOptionOrder('CE', 'SELL')}
                title={`Sell ${ceLots} lot(s) (${ceQty} qty) ${ceStrikeLabel} CE (${ceOrderType} · ${mode})`}
                className="w-full h-11 rounded-[6px] bg-[#D9433E] hover:bg-[#C23632] active:scale-[0.99] disabled:opacity-45 text-white flex flex-col items-center justify-center leading-tight shadow-xs transition-all cursor-pointer"
              >
                <span className="text-[12px] font-bold tracking-wide">SELL CALL</span>
                <span className="text-[10px] font-mono tabular-nums text-rose-100/95">
                  Req. Margin : {formatCompactMargin(ceSellMargin)}
                </span>
              </button>
              <div className="flex items-center gap-1 text-[9px] font-mono text-slate-400 dark:text-slate-500">
                <span>SHIFT</span>
                <span className="px-1 py-0.2 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                  ◀
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* CENTER CARD: INDEX SPOT BAR + UNREALISED G&L */}
        <div className="rounded-[6px] border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.04)] px-3 py-2 flex flex-col justify-between gap-2">
          {/* Index Strip with quick switcher */}
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setIndexMenuOpen((v) => !v);
                setCeStrikeMenuOpen(false);
                setPeStrikeMenuOpen(false);
              }}
              title="Switch active scalper index"
              className="w-full h-8 px-2.5 rounded border border-slate-200 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-800/70 hover:border-indigo-400 flex items-center justify-between gap-2 cursor-pointer"
            >
              <div className="flex items-center gap-1.5 min-w-0 font-mono tabular-nums text-xs">
                <span className="font-sans font-bold text-slate-800 dark:text-slate-100 truncate">
                  {normalizedUnderlying}
                </span>
                <span
                  className={`font-semibold ${
                    spotChgPct >= 0
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-rose-600 dark:text-rose-400'
                  }`}
                >
                  {spotLtp > 0 ? formatPrice(spotLtp) : '—'}
                </span>
                <span className="text-[10px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                  ({spotChgPct >= 0 ? '+' : ''}
                  {spotChgPct.toFixed(2)}%)
                </span>
              </div>
              <Search className="w-3.5 h-3.5 text-slate-400 shrink-0" />
            </button>

            {indexMenuOpen && indexOptions.length > 0 && (
              <div className="absolute left-0 bottom-9 w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl z-40 py-1 max-h-60 overflow-y-auto">
                {indexOptions.map((idx) => (
                  <button
                    key={idx.underlying}
                    type="button"
                    onClick={() => {
                      onChangeIndex(idx.underlying, idx.symbol);
                      setIndexMenuOpen(false);
                    }}
                    className={`w-full px-3 py-1.5 text-left text-xs flex items-center justify-between cursor-pointer ${
                      idx.underlying === normalizedUnderlying
                        ? 'bg-indigo-600 text-white font-semibold'
                        : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    <span>{idx.label}</span>
                    <span className="text-[10px] font-mono opacity-80">{idx.exchange}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Unrealised G&L Display */}
          <div className="flex-1 flex flex-col items-center justify-center text-center py-0.5">
            <div className="text-xs font-bold tracking-wide text-slate-800 dark:text-slate-100">
              {normalizedUnderlying}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
              Unrealised G&amp;L
            </div>
            <div
              className={`text-sm font-mono tabular-nums font-bold mt-0.5 ${
                unrealizedPnl >= 0
                  ? 'text-[#008962] dark:text-emerald-400'
                  : 'text-[#D9433E] dark:text-rose-400'
              }`}
            >
              {unrealizedPnl < 0 ? '-' : ''}
              {formatInr(Math.abs(unrealizedPnl), 2)}
            </div>
          </div>
        </div>

        {/* RIGHT CARD: PUT (PE) QUICK BUY / SELL */}
        <div className="rounded-[6px] border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.04)] px-3 py-2 flex flex-col justify-between gap-2">
          {/* Top Row: PE Strike Selector + Limit/Market Toggle + Price */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* PE Strike Dropdown */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setPeStrikeMenuOpen((v) => !v);
                  setCeStrikeMenuOpen(false);
                  setIndexMenuOpen(false);
                }}
                title="Switch Put (PE) Strike"
                className="h-8 px-2.5 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:border-indigo-400 flex items-center gap-2 text-xs font-mono font-semibold text-slate-800 dark:text-slate-100 cursor-pointer"
              >
                <span>{peStrikeLabel}</span>
                <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-700 text-[10px] font-sans font-semibold text-slate-600 dark:text-slate-300">
                  PE
                </span>
                <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
              </button>

              {peStrikeMenuOpen && (
                <div className="absolute left-0 bottom-9 w-56 max-h-64 overflow-y-auto rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl z-40 py-1">
                  <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 border-b border-slate-100 dark:border-slate-800">
                    {normalizedUnderlying} Put (PE) Strikes
                  </div>
                  {strikeRows.length === 0 ? (
                    <div className="px-3 py-2 text-[11px] text-slate-400">
                      Loading live strikes...
                    </div>
                  ) : (
                    strikeRows.map((row) => {
                      const active = row.pe.symbol === peSymbol;
                      const liveLtp = quotes[row.pe.symbol]?.ltp ?? row.pe.ltp;
                      return (
                        <button
                          key={row.pe.symbol}
                          type="button"
                          onClick={() => {
                            onSelectSymbol(row.pe.symbol);
                            setPeStrikeMenuOpen(false);
                          }}
                          className={`w-full px-2.5 py-1.5 text-left text-[11px] font-mono flex items-center justify-between cursor-pointer ${
                            active
                              ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 font-bold'
                              : 'text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800'
                          }`}
                        >
                          <span className="flex items-center gap-1.5">
                            <span>{row.strike} PE</span>
                            {row.isAtm && (
                              <span className="px-1 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 text-[9px] font-sans font-semibold">
                                ATM
                              </span>
                            )}
                          </span>
                          <span className="text-rose-600 dark:text-rose-400">
                            ₹{liveLtp.toFixed(2)}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {/* Order Type Toggle (< Limit / Market >) + Price Input */}
            <div className="flex items-center gap-1.5">
              <div className="h-8 rounded border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/80 inline-flex items-center px-1 gap-0.5">
                <button
                  type="button"
                  onClick={togglePeOrderType}
                  title="Switch between Limit and Market"
                  className="p-0.5 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 rounded cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={togglePeOrderType}
                  className="px-1.5 text-[11px] font-semibold text-indigo-600 dark:text-indigo-300 min-w-[46px] text-center cursor-pointer"
                >
                  {peOrderType === 'LIMIT' ? 'Limit' : 'Market'}
                </button>
                <button
                  type="button"
                  onClick={togglePeOrderType}
                  title="Switch between Limit and Market"
                  className="p-0.5 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 rounded cursor-pointer"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="h-8 px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 flex items-center gap-1 w-24">
                <span className="text-xs text-slate-400 font-mono">₹</span>
                <input
                  type="number"
                  step={0.05}
                  min={0.05}
                  disabled={peOrderType === 'MARKET'}
                  value={peOrderType === 'MARKET' ? (peLtp > 0 ? peLtp.toFixed(2) : '') : pePriceInput}
                  onChange={(e) => {
                    setPePriceTouched(true);
                    setPePriceInput(e.target.value);
                  }}
                  placeholder="0.00"
                  aria-label="Put Order Price"
                  className="w-full bg-transparent text-xs font-mono tabular-nums font-semibold text-slate-800 dark:text-slate-100 focus:outline-none disabled:opacity-65"
                />
              </div>
            </div>
          </div>

          {/* Bottom Row: Lots Stepper + BUY PUT + SELL PUT */}
          <div className="grid grid-cols-[118px_1fr_1fr] items-start gap-2">
            {/* Lots Input & Qty caption */}
            <div className="flex flex-col gap-1">
              <div className="h-11 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 flex items-center px-2 gap-1">
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={peLots}
                  onChange={(e) => {
                    const n = Math.max(1, Math.min(100, Math.floor(Number(e.target.value) || 1)));
                    setPeLots(n);
                  }}
                  aria-label="Put Lots"
                  className="w-10 bg-transparent text-xs font-mono font-semibold text-slate-800 dark:text-slate-100 focus:outline-none"
                />
                <span className="text-[11px] text-slate-500 dark:text-slate-400 flex-1 text-right">
                  Lots
                </span>
                <div className="flex flex-col border-l border-slate-200 dark:border-slate-700 pl-1">
                  <button
                    type="button"
                    onClick={() => setPeLots((l) => Math.min(100, l + 1))}
                    title="Increase Put lots"
                    className="text-slate-500 hover:text-indigo-600 cursor-pointer leading-none"
                  >
                    <ChevronUp className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setPeLots((l) => Math.max(1, l - 1))}
                    title="Decrease Put lots"
                    className="text-slate-500 hover:text-indigo-600 cursor-pointer leading-none"
                  >
                    <ChevronDown className="w-3 h-3" />
                  </button>
                </div>
              </div>
              <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 truncate">
                {peLots === 1 ? `1 Lot = ${lotSize} qty.` : `${peLots} Lots = ${peQty} qty.`}
              </span>
            </div>

            {/* BUY PUT Button + Shortcut Hint */}
            <div className="flex flex-col items-center gap-1">
              <button
                type="button"
                disabled={!isPeTradeable}
                onClick={() => submitQuickOptionOrder('PE', 'BUY')}
                title={`Buy ${peLots} lot(s) (${peQty} qty) ${peStrikeLabel} PE (${peOrderType} · ${mode})`}
                className="w-full h-11 rounded-[6px] bg-[#008962] hover:bg-[#007352] active:scale-[0.99] disabled:opacity-45 text-white flex flex-col items-center justify-center leading-tight shadow-xs transition-all cursor-pointer"
              >
                <span className="text-[12px] font-bold tracking-wide">BUY PUT</span>
                <span className="text-[10px] font-mono tabular-nums text-emerald-100/95">
                  Req. Margin : {formatCompactMargin(peBuyMargin)}
                </span>
              </button>
              <div className="flex items-center gap-1 text-[9px] font-mono text-slate-400 dark:text-slate-500">
                <span>SHIFT</span>
                <span className="px-1 py-0.2 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                  ▼
                </span>
              </div>
            </div>

            {/* SELL PUT Button + Shortcut Hint */}
            <div className="flex flex-col items-center gap-1">
              <button
                type="button"
                disabled={!isPeTradeable}
                onClick={() => submitQuickOptionOrder('PE', 'SELL')}
                title={`Sell ${peLots} lot(s) (${peQty} qty) ${peStrikeLabel} PE (${peOrderType} · ${mode})`}
                className="w-full h-11 rounded-[6px] bg-[#D9433E] hover:bg-[#C23632] active:scale-[0.99] disabled:opacity-45 text-white flex flex-col items-center justify-center leading-tight shadow-xs transition-all cursor-pointer"
              >
                <span className="text-[12px] font-bold tracking-wide">SELL PUT</span>
                <span className="text-[10px] font-mono tabular-nums text-rose-100/95">
                  Req. Margin : {formatCompactMargin(peSellMargin)}
                </span>
              </button>
              <div className="flex items-center gap-1 text-[9px] font-mono text-slate-400 dark:text-slate-500">
                <span>SHIFT</span>
                <span className="px-1 py-0.2 rounded bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300">
                  ▶
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
