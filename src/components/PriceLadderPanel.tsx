import React, { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  Bookmark,
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  Crosshair,
  Settings,
  ShieldAlert,
  TrendingUp,
  X,
  XCircle,
} from 'lucide-react';
import type {
  Instrument,
  OptionChainResponse,
  OrderRecord,
  OrderSide,
  OrderType,
  PositionRecord,
  ProductType,
  QuoteTick,
  TradingMode,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatPrice, formatSignedInr } from '../lib/format.ts';

interface PriceLadderPanelProps {
  mode: TradingMode;
  symbol?: string;
  instrument: Instrument | null;
  quote: QuoteTick | undefined;
  openOrders: OrderRecord[];
  position: PositionRecord | undefined;
  variant?: 'default' | 'optionx-scalper';
  defaultFullDepth?: boolean;
  defaultProduct?: ProductType;
  defaultLots?: number;
  brokerConnected?: boolean;
  reloadTrigger?: number;
  onSelectSymbol: (symbol: string) => void;
  onQuoteUpdate?: (tick: QuoteTick) => void;
  onPlaceLadderOrder: (params: {
    symbol: string;
    side: OrderSide;
    orderType: OrderType;
    product: ProductType;
    qty: number;
    price: number;
    triggerPrice: number;
    bracket?: { enabled: boolean; targetPoints: number; slPoints: number; trailingPoints: number };
  }) => void;
  onCancelOrder: (orderId: string) => void;
  onCancelOrdersBySide: (symbol: string, side?: OrderSide) => void;
  onFlattenSymbol: (symbol: string, product: ProductType, fraction?: number) => void;
}

const UNDERLYINGS = [
  'NIFTY',
  'BANKNIFTY',
  'SENSEX',
  'BANKEX',
  'FINNIFTY',
  'MIDCPNIFTY',
  'CRUDEOIL',
  'NATURALGAS',
];

export function PriceLadderPanel({
  mode,
  symbol,
  instrument,
  quote,
  openOrders,
  position,
  variant = 'default',
  defaultFullDepth = false,
  defaultProduct,
  defaultLots,
  brokerConnected = false,
  reloadTrigger = 0,
  onSelectSymbol,
  onQuoteUpdate,
  onPlaceLadderOrder,
  onCancelOrder,
  onCancelOrdersBySide,
  onFlattenSymbol,
}: PriceLadderPanelProps) {
  const lotSize = instrument?.lotSize ?? 75;
  const baseTick = instrument?.tickSize ?? 0.05;
  const effectiveDefaultLots = Math.max(1, defaultLots ?? 1);

  const [fullMode, setFullMode] = useState(defaultFullDepth || variant !== 'optionx-scalper');
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [product, setProduct] = useState<ProductType>(defaultProduct ?? 'MARGIN');
  const [orderTypeSel, setOrderTypeSel] = useState<'MARKET' | 'LIMIT' | 'SL'>('MARKET');
  const [bracketMode, setBracketMode] = useState<'SINGLE' | 'BRACKET' | 'COVER'>('SINGLE');
  const [targetPts, setTargetPts] = useState(15);
  const [slPts, setSlPts] = useState(10);
  const [autoTrail, setAutoTrail] = useState(false);
  const [trailPts, setTrailPts] = useState(5);
  const [qty, setQty] = useState(lotSize * effectiveDefaultLots);
  const [qtyPresetsOpen, setQtyPresetsOpen] = useState(false);
  const [bidOfferOpen, setBidOfferOpen] = useState(false);
  const [ladderStep, setLadderStep] = useState(1.0);
  const [exitPct, setExitPct] = useState(100);
  const [centerPrice, setCenterPrice] = useState<number>(quote?.ltp ?? 0);
  const [autoCenter, setAutoCenter] = useState(true);
  const [depthRefreshing, setDepthRefreshing] = useState(false);

  const [chain, setChain] = useState<OptionChainResponse | null>(null);
  const currentUnderlying =
    instrument?.underlying && UNDERLYINGS.includes(instrument.underlying)
      ? instrument.underlying
      : 'NIFTY';

  useEffect(() => {
    api
      .getOptionChain(currentUnderlying, instrument?.expiry)
      .then(setChain)
      .catch(() => {});
  }, [currentUnderlying, instrument?.expiry, brokerConnected, reloadTrigger]);

  const targetSymbol = instrument?.symbol ?? symbol ?? '';
  const isIndex = instrument
    ? instrument.instrumentType === 'INDEX'
    : targetSymbol.toUpperCase().endsWith('-INDEX');

  // Immediately pull live 5-level broker market depth whenever the active tradable contract changes
  const refreshLiveDepth = () => {
    if (!targetSymbol || isIndex) return;
    setDepthRefreshing(true);
    api
      .getDepth(targetSymbol)
      .then((res) => {
        if (res?.quote) onQuoteUpdate?.(res.quote);
      })
      .catch(() => {})
      .finally(() => setDepthRefreshing(false));
  };

  useEffect(() => {
    if (!targetSymbol || isIndex) return;
    let cancelled = false;
    setDepthRefreshing(true);
    const pull = () =>
      api
        .getDepth(targetSymbol)
        .then((res) => {
          if (!cancelled && res?.quote) {
            onQuoteUpdate?.(res.quote);
            return true;
          }
          return false;
        })
        .catch(() => false);

    let retryTimer: number | null = null;
    void pull().then((ok) => {
      if (!cancelled) setDepthRefreshing(false);
      if (!cancelled && !ok) {
        retryTimer = window.setTimeout(() => {
          void pull();
        }, 1200);
      }
    });

    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [targetSymbol, isIndex, brokerConnected, reloadTrigger, onQuoteUpdate]);

  useEffect(() => {
    if (quote && quote.ltp > 0 && autoCenter) {
      setCenterPrice(quote.ltp);
    } else if (!quote || quote.ltp <= 0) {
      setCenterPrice(0);
    }
  }, [targetSymbol, quote?.ltp, autoCenter]);

  useEffect(() => {
    if (defaultProduct) {
      setProduct(defaultProduct);
    }
  }, [defaultProduct]);

  useEffect(() => {
    setQty(lotSize * effectiveDefaultLots);
    setLadderStep(variant === 'optionx-scalper' ? 1.0 : (quote?.ltp ?? 100) > 200 ? 1.0 : 0.5);
  }, [targetSymbol, lotSize, effectiveDefaultLots, variant]);
  const symbolOpenOrders = openOrders.filter(
    (o) =>
      o.symbol === targetSymbol &&
      (o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED'),
  );
  const openBuyCount = symbolOpenOrders.filter((o) => o.side === 'BUY').length;
  const openSellCount = symbolOpenOrders.filter((o) => o.side === 'SELL').length;

  const sliceEstimate =
    instrument && instrument.freezeQty > 0
      ? Math.max(1, Math.ceil(qty / instrument.freezeQty))
      : 1;

  // Build 23-row vertical price ladder centered around live centerPrice
  const priceRows = useMemo(() => {
    if (centerPrice <= 0) return [];
    const step = Math.max(baseTick, ladderStep);
    const base = Math.round(centerPrice / step) * step;
    const rows: number[] = [];
    for (let i = 11; i >= -11; i--) {
      rows.push(Number(Math.max(baseTick, base + i * step).toFixed(2)));
    }
    return rows;
  }, [centerPrice, ladderStep, baseTick]);

  // Map real Fyers 5-level depth levels to nearest ladder steps + real exchange-wide totals
  const { bidMap, askMap, bidOrdersMap, askOrdersMap, maxDepthQty, totalBidQty, totalAskQty } =
    useMemo(() => {
      const bMap = new Map<number, number>();
      const aMap = new Map<number, number>();
      const bOrd = new Map<number, number>();
      const aOrd = new Map<number, number>();
      const step = Math.max(baseTick, ladderStep);
      const snap = (p: number) => Number((Math.round(p / step) * step).toFixed(2));
      let sumBid = 0;
      let sumAsk = 0;
      for (const b of quote?.bids ?? []) {
        if (b.price <= 0 || b.qty <= 0) continue;
        const k = snap(b.price);
        bMap.set(k, (bMap.get(k) ?? 0) + b.qty);
        bOrd.set(k, (bOrd.get(k) ?? 0) + b.orders);
        sumBid += b.qty;
      }
      for (const a of quote?.asks ?? []) {
        if (a.price <= 0 || a.qty <= 0) continue;
        const k = snap(a.price);
        aMap.set(k, (aMap.get(k) ?? 0) + a.qty);
        aOrd.set(k, (aOrd.get(k) ?? 0) + a.orders);
        sumAsk += a.qty;
      }
      const maxQ = Math.max(1, ...Array.from(bMap.values()), ...Array.from(aMap.values()));
      return {
        bidMap: bMap,
        askMap: aMap,
        bidOrdersMap: bOrd,
        askOrdersMap: aOrd,
        maxDepthQty: maxQ,
        totalBidQty: quote?.totalBuyQty && quote.totalBuyQty > 0 ? quote.totalBuyQty : sumBid,
        totalAskQty: quote?.totalSellQty && quote.totalSellQty > 0 ? quote.totalSellQty : sumAsk,
      };
    }, [quote?.bids, quote?.asks, quote?.totalBuyQty, quote?.totalSellQty, ladderStep, baseTick]);

  const myOrdersByPrice = useMemo(() => {
    const step = Math.max(baseTick, ladderStep);
    const snap = (p: number) => Number((Math.round(p / step) * step).toFixed(2));
    const buys = new Map<number, OrderRecord[]>();
    const sells = new Map<number, OrderRecord[]>();
    for (const ord of symbolOpenOrders) {
      const pKey = snap(ord.price || ord.triggerPrice || quote?.ltp || 0);
      const map = ord.side === 'BUY' ? buys : sells;
      const list = map.get(pKey) ?? [];
      list.push(ord);
      map.set(pKey, list);
    }
    return { buys, sells };
  }, [symbolOpenOrders, ladderStep, baseTick, quote?.ltp]);

  const ltpSnapped = quote
    ? Number(
        (
          Math.round(quote.ltp / Math.max(baseTick, ladderStep)) * Math.max(baseTick, ladderStep)
        ).toFixed(2),
      )
    : 0;

  const buildBracketPayload = () => {
    if (bracketMode === 'SINGLE') return undefined;
    return {
      enabled: true,
      targetPoints: bracketMode === 'COVER' ? Math.max(targetPts, 100) : targetPts,
      slPoints: slPts,
      trailingPoints: autoTrail ? trailPts : 0,
    };
  };

  const handleClickLadderPrice = (side: OrderSide, price: number) => {
    if (!instrument || isIndex) return;
    const isSl = orderTypeSel === 'SL';
    onPlaceLadderOrder({
      symbol: instrument.symbol,
      side,
      orderType: isSl ? 'SL-M' : 'LIMIT',
      product,
      qty,
      price: isSl ? 0 : price,
      triggerPrice: isSl ? price : 0,
      bracket: buildBracketPayload(),
    });
  };

  const handleQuickSideOrder = (side: OrderSide, atBidAsk = false) => {
    if (!instrument || isIndex) return;
    if (atBidAsk && quote) {
      const px = side === 'BUY' ? quote.bid || quote.ltp : quote.ask || quote.ltp;
      onPlaceLadderOrder({
        symbol: instrument.symbol,
        side,
        orderType: 'LIMIT',
        product,
        qty,
        price: px,
        triggerPrice: 0,
        bracket: buildBracketPayload(),
      });
      return;
    }
    if (orderTypeSel === 'MARKET') {
      onPlaceLadderOrder({
        symbol: instrument.symbol,
        side,
        orderType: 'MARKET',
        product,
        qty,
        price: 0,
        triggerPrice: 0,
        bracket: buildBracketPayload(),
      });
    } else if (orderTypeSel === 'LIMIT') {
      onPlaceLadderOrder({
        symbol: instrument.symbol,
        side,
        orderType: 'LIMIT',
        product,
        qty,
        price: quote?.ltp ?? centerPrice,
        triggerPrice: 0,
        bracket: buildBracketPayload(),
      });
    } else {
      onPlaceLadderOrder({
        symbol: instrument.symbol,
        side,
        orderType: 'SL-M',
        product,
        qty,
        price: 0,
        triggerPrice: quote?.ltp ?? centerPrice,
        bracket: buildBracketPayload(),
      });
    }
  };

  const handleSwitchContract = (u: string, exp: string, strike: number, optType: 'CE' | 'PE') => {
    const pickFromChain = (c: OptionChainResponse) => {
      const exact = c.rows.find((r) => r.strike === strike);
      const fallback = exact ?? c.rows.find((r) => r.isAtm) ?? c.rows[0];
      if (!fallback) return;
      const sym = optType === 'CE' ? fallback.ce.symbol : fallback.pe.symbol;
      if (sym) onSelectSymbol(sym);
    };

    if (chain && chain.underlying === u && chain.expiry === exp) {
      pickFromChain(chain);
      return;
    }

    api
      .getOptionChain(u, exp)
      .then((nextChain) => {
        setChain(nextChain);
        pickFromChain(nextChain);
      })
      .catch(() => {});
  };

  const lotCount = Math.max(1, Math.round(qty / Math.max(1, lotSize)));

  // =========================================================================
  // EXACT OPTIONX SCALPER PRICE LADDER VARIANT (MATCHING SCREENSHOT)
  // =========================================================================
  if (variant === 'optionx-scalper') {
    const isUp = (quote?.change ?? 0) >= 0;
    const segmentLabel =
      instrument?.exchange === 'MCX' ? 'MCX' : instrument?.exchange === 'BSE' ? 'BFO' : 'NFO';

    return (
      <section className="h-full flex flex-col ox-surface select-none min-h-0">
        {/* Soft Ice-Blue OptionX Contract Info Header */}
        <div className="px-3 py-2 bg-[#EEF3FF] dark:bg-indigo-950/35 border-b ox-border shrink-0">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-baseline gap-1.5 min-w-0">
              <span className="text-[12px] font-bold ox-text truncate">
                {instrument ? instrument.displayName : 'Select Option Contract'}
              </span>
              <span className="text-[10px] font-medium ox-muted shrink-0">{segmentLabel}</span>
            </div>
            <div className="flex items-center gap-1.5 ox-muted shrink-0">
              <button
                type="button"
                onClick={() => {
                  if (quote?.ltp) setCenterPrice(quote.ltp);
                  setAutoCenter((v) => !v);
                }}
                title="Re-center ladder on LTP"
                className={`p-0.5 rounded cursor-pointer ${
                  autoCenter ? 'text-indigo-600 dark:text-indigo-400' : 'hover:text-indigo-600'
                }`}
              >
                <Crosshair className="w-3.5 h-3.5" />
              </button>
              <Settings className="w-3.5 h-3.5 opacity-70" />
              <Bell className="w-3.5 h-3.5 opacity-70" />
              <TrendingUp className="w-3.5 h-3.5 opacity-70" />
              <Bookmark className="w-3.5 h-3.5 opacity-70" />
            </div>
          </div>

          <div className="mt-1.5 flex items-center justify-between gap-2 font-mono tabular-nums text-[11px]">
            {quote ? (
              <div
                className={`font-bold whitespace-nowrap ${
                  isUp ? 'text-[#059669] dark:text-emerald-400' : 'text-[#DC2626] dark:text-rose-400'
                }`}
              >
                {quote.ltp.toFixed(2)}{' '}
                <span className="font-semibold">
                  {quote.change >= 0 ? '' : '-'}
                  {Math.abs(quote.change).toFixed(2)} ({quote.changePct.toFixed(2)}%)
                </span>
              </div>
            ) : (
              <span className="ox-muted">—</span>
            )}
            {quote && (
              <div className="flex items-center gap-2 text-[10px] ox-muted truncate">
                <span>O: {quote.open.toFixed(2)}</span>
                <span>H: {quote.high.toFixed(1)}</span>
                <span>L: {quote.low.toFixed(2)}</span>
                <span>C: {quote.prevClose.toFixed(2)}</span>
              </div>
            )}
          </div>
        </div>

        {/* Body: Left OptionX Control Column + Collapse Handle + 5-Column Price Ladder */}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          {!railCollapsed && (
            <div className="w-[172px] shrink-0 border-r ox-border ox-surface overflow-y-auto px-2.5 py-2 space-y-2.5 text-[11px]">
              {/* Lite | Full Segmented Switch */}
              <div className="grid grid-cols-2 p-0.5 rounded-md bg-slate-100 dark:bg-slate-800/80 border ox-border">
                <button
                  type="button"
                  onClick={() => setFullMode(false)}
                  className={`py-1 rounded text-[11px] font-semibold cursor-pointer transition-colors ${
                    !fullMode
                      ? 'bg-white dark:bg-slate-900 ox-text shadow-xs'
                      : 'ox-muted hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Lite
                </button>
                <button
                  type="button"
                  onClick={() => setFullMode(true)}
                  className={`py-1 rounded text-[11px] font-semibold cursor-pointer transition-colors ${
                    fullMode
                      ? 'bg-white dark:bg-slate-900 ox-text shadow-xs'
                      : 'ox-muted hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Full
                </button>
              </div>

              {/* Net Pos / P & L / Avg Price Compact Grid */}
              <div className="space-y-1">
                <div className="flex items-center justify-between px-2 py-1 rounded bg-slate-100/80 dark:bg-slate-800/50 text-[10px]">
                  <span className="ox-muted">Net Pos</span>
                  <span
                    className={`font-mono font-semibold tabular-nums ${
                      (position?.netQty ?? 0) > 0
                        ? 'text-emerald-600'
                        : (position?.netQty ?? 0) < 0
                          ? 'text-rose-600'
                          : 'ox-text'
                    }`}
                  >
                    {position?.netQty ?? 0}
                  </span>
                </div>
                <div className="flex items-center justify-between px-2 py-1 rounded bg-slate-100/80 dark:bg-slate-800/50 text-[10px]">
                  <span className="ox-muted">P &amp; L</span>
                  <span
                    className={`font-mono font-semibold tabular-nums ${
                      (position?.dayMtm ?? 0) > 0
                        ? 'text-emerald-600'
                        : (position?.dayMtm ?? 0) < 0
                          ? 'text-rose-600'
                          : 'ox-text'
                    }`}
                  >
                    {(position?.dayMtm ?? 0).toFixed(2)}
                  </span>
                </div>
                <div className="flex items-center justify-between px-2 py-1 rounded bg-slate-100/80 dark:bg-slate-800/50 text-[10px]">
                  <span className="ox-muted">Avg Price</span>
                  <span className="font-mono font-semibold tabular-nums ox-text">
                    {position && position.netQty !== 0 ? position.avgPrice.toFixed(2) : '-'}
                  </span>
                </div>

                {/* Exit All Button */}
                <button
                  type="button"
                  disabled={!position || position.netQty === 0}
                  onClick={() =>
                    position && onFlattenSymbol(position.symbol, position.product, exitPct / 100)
                  }
                  className={`w-full py-1.5 rounded text-[11px] font-semibold transition-colors cursor-pointer ${
                    position && position.netQty !== 0
                      ? 'bg-rose-600 hover:bg-rose-500 text-white'
                      : 'bg-slate-100 dark:bg-slate-800/70 text-slate-400 cursor-not-allowed'
                  }`}
                >
                  Exit All
                </button>
              </div>

              {/* NRML | MIS Product Toggle */}
              <div className="grid grid-cols-2 p-0.5 rounded-md bg-slate-100 dark:bg-slate-800/80 border ox-border">
                {(
                  [
                    ['MARGIN', 'NRML'],
                    ['INTRADAY', 'MIS'],
                  ] as const
                ).map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setProduct(val)}
                    className={`py-1 rounded text-[11px] font-semibold cursor-pointer ${
                      product === val
                        ? 'bg-white dark:bg-slate-900 ox-text shadow-xs'
                        : 'ox-muted'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {/* Lavender-Tinted Contract Dropdowns (Underlying / Expiry / Strike + Call|Put) */}
              {chain && (
                <div className="space-y-1.5">
                  <select
                    value={currentUnderlying}
                    onChange={(e) => {
                      const nextU = e.target.value;
                      api.getOptionChain(nextU).then((c) => {
                        const atm = c.rows.find((r) => r.isAtm) ?? c.rows[0];
                        if (atm) onSelectSymbol(atm.ce.symbol);
                      });
                    }}
                    className="w-full px-2 py-1.5 rounded bg-[#E6ECFF] dark:bg-indigo-950/60 border border-[#D4DFFF] dark:border-indigo-800/60 text-[11px] font-medium ox-text focus:outline-none cursor-pointer"
                  >
                    {UNDERLYINGS.map((u) => (
                      <option key={u} value={u}>
                        {u === 'CRUDEOIL'
                          ? 'CRUDE OIL'
                          : u === 'NATURALGAS'
                            ? 'NATURAL GAS'
                            : u === 'MIDCPNIFTY'
                              ? 'MIDCAPNIFTY'
                              : u}{' '}
                        (
                        {u === 'CRUDEOIL' || u === 'NATURALGAS'
                          ? 'MCX'
                          : u === 'SENSEX' || u === 'BANKEX'
                            ? 'BFO'
                            : 'NFO'}
                        )
                      </option>
                    ))}
                  </select>

                  <select
                    value={instrument?.expiry || chain.expiry}
                    onChange={(e) =>
                      handleSwitchContract(
                        currentUnderlying,
                        e.target.value,
                        instrument?.strike || chain.rows.find((r) => r.isAtm)?.strike || 24500,
                        instrument?.optionType || 'CE',
                      )
                    }
                    className="w-full px-2 py-1.5 rounded bg-[#E6ECFF] dark:bg-indigo-950/60 border border-[#D4DFFF] dark:border-indigo-800/60 text-[11px] font-medium ox-text focus:outline-none cursor-pointer"
                  >
                    {chain.expiries.map((ex) => (
                      <option key={ex} value={ex}>
                        {ex}
                      </option>
                    ))}
                  </select>

                  <div className="flex items-center gap-1">
                    <select
                      value={instrument?.strike || chain.rows.find((r) => r.isAtm)?.strike || ''}
                      onChange={(e) =>
                        handleSwitchContract(
                          currentUnderlying,
                          instrument?.expiry || chain.expiry,
                          Number(e.target.value),
                          instrument?.optionType || 'CE',
                        )
                      }
                      className="flex-1 min-w-0 px-1.5 py-1.5 rounded bg-[#E6ECFF] dark:bg-indigo-950/60 border border-[#D4DFFF] dark:border-indigo-800/60 text-[11px] font-mono font-semibold ox-text focus:outline-none cursor-pointer"
                    >
                      {chain.rows.map((r) => (
                        <option key={r.strike} value={r.strike}>
                          {r.strike}
                        </option>
                      ))}
                    </select>
                    {(['CE', 'PE'] as const).map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() =>
                          handleSwitchContract(
                            currentUnderlying,
                            instrument?.expiry || chain.expiry,
                            instrument?.strike || chain.rows.find((r) => r.isAtm)?.strike || 24500,
                            t,
                          )
                        }
                        className={`px-2 py-1.5 rounded text-[11px] font-semibold cursor-pointer ${
                          instrument?.optionType === t
                            ? 'bg-[#DCE5FF] dark:bg-indigo-600 text-indigo-900 dark:text-white'
                            : 'bg-slate-100 dark:bg-slate-800 ox-muted hover:text-indigo-600'
                        }`}
                      >
                        {t === 'CE' ? 'Call' : 'Put'}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Quantity <> (1 Lots) */}
              <div className="space-y-1">
                <div className="flex items-center justify-between text-[10px]">
                  <span className="ox-muted">Quantity &lt;&gt;</span>
                  <span className="text-indigo-600 dark:text-indigo-400 font-semibold font-mono">
                    ({lotCount} {lotCount === 1 ? 'Lots' : 'Lots'})
                  </span>
                </div>
                <div className="flex items-center rounded border ox-border ox-input overflow-hidden">
                  <input
                    type="number"
                    min={lotSize}
                    step={lotSize}
                    value={qty}
                    onChange={(e) => setQty(Math.max(lotSize, Number(e.target.value)))}
                    className="w-full px-2 py-1 text-[11px] font-mono font-semibold bg-transparent ox-text focus:outline-none"
                  />
                  <div className="flex flex-col border-l ox-border">
                    <button
                      type="button"
                      onClick={() => setQty((prev) => prev + lotSize)}
                      className="px-1 text-[9px] leading-tight ox-muted hover:text-indigo-600 cursor-pointer"
                    >
                      +
                    </button>
                    <button
                      type="button"
                      onClick={() => setQty((prev) => Math.max(lotSize, prev - lotSize))}
                      className="px-1 text-[9px] leading-tight ox-muted hover:text-indigo-600 border-t ox-border cursor-pointer"
                    >
                      -
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setQty(lotSize)}
                    title="Reset to 1 lot"
                    className="px-1.5 py-1 border-l ox-border ox-muted hover:text-rose-500 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setQtyPresetsOpen((v) => !v)}
                    title="Quick lot presets"
                    className="px-1.5 py-1 border-l ox-border ox-muted hover:text-indigo-600 cursor-pointer"
                  >
                    <ChevronDown className="w-3 h-3" />
                  </button>
                </div>

                {(qtyPresetsOpen || fullMode) && (
                  <div className="grid grid-cols-3 gap-1 pt-0.5 font-mono">
                    {[1, 2, 5, 10, 20, 30].map((l) => (
                      <button
                        key={l}
                        type="button"
                        onClick={() => setQty((prev) => prev + l * lotSize)}
                        className="py-0.5 rounded border ox-border ox-surface-alt ox-muted hover:text-indigo-600 hover:border-indigo-400 cursor-pointer text-[9px]"
                      >
                        +{l * lotSize}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Order Category: Single | Bracket | Cover */}
              <div className="space-y-1">
                <div className="text-[10px] ox-muted">Order Category</div>
                <div className="grid grid-cols-3 gap-1">
                  {(['SINGLE', 'BRACKET', 'COVER'] as const).map((bm) => (
                    <button
                      key={bm}
                      type="button"
                      onClick={() => setBracketMode(bm)}
                      className={`py-1 rounded text-[10px] font-semibold cursor-pointer ${
                        bracketMode === bm
                          ? 'bg-[#DCE5FF] dark:bg-indigo-600 text-indigo-900 dark:text-white'
                          : 'bg-slate-100/80 dark:bg-slate-800 ox-muted hover:text-indigo-600'
                      }`}
                    >
                      {bm === 'SINGLE' ? 'Single' : bm === 'BRACKET' ? 'Bracket' : 'Cover'}
                    </button>
                  ))}
                </div>
                {bracketMode !== 'SINGLE' && (
                  <div className="grid grid-cols-2 gap-1 pt-0.5 font-mono text-[10px]">
                    <label className="flex items-center justify-between px-1.5 py-0.5 rounded border ox-input">
                      <span className="text-emerald-600 text-[9px]">Tgt</span>
                      <input
                        type="number"
                        min={1}
                        step={0.5}
                        value={targetPts}
                        onChange={(e) => setTargetPts(Number(e.target.value))}
                        className="w-10 bg-transparent text-right focus:outline-none"
                      />
                    </label>
                    <label className="flex items-center justify-between px-1.5 py-0.5 rounded border ox-input">
                      <span className="text-rose-600 text-[9px]">SL</span>
                      <input
                        type="number"
                        min={1}
                        step={0.5}
                        value={slPts}
                        onChange={(e) => setSlPts(Number(e.target.value))}
                        className="w-10 bg-transparent text-right focus:outline-none"
                      />
                    </label>
                  </div>
                )}
              </div>

              {/* Order Type: Market | Limit | SL */}
              <div className="space-y-1">
                <div className="text-[10px] ox-muted">Order Type</div>
                <div className="grid grid-cols-3 gap-1">
                  {(['MARKET', 'LIMIT', 'SL'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setOrderTypeSel(t)}
                      className={`py-1 rounded text-[10px] font-semibold cursor-pointer ${
                        orderTypeSel === t
                          ? 'bg-[#DCE5FF] dark:bg-indigo-600 text-indigo-900 dark:text-white'
                          : 'bg-slate-100/80 dark:bg-slate-800 ox-muted hover:text-indigo-600'
                      }`}
                    >
                      {t === 'MARKET' ? 'Market' : t === 'LIMIT' ? 'Limit' : 'SL'}
                    </button>
                  ))}
                </div>
              </div>

              {/* Pastel Green Buy / Pastel Pink Sell Buttons */}
              <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                <button
                  type="button"
                  disabled={!instrument || isIndex}
                  onClick={() => handleQuickSideOrder('BUY')}
                  className="py-1.5 rounded bg-[#E0F5EA] hover:bg-emerald-600 text-[#15803D] hover:text-white dark:bg-emerald-600/20 dark:text-emerald-400 dark:hover:bg-emerald-600 dark:hover:text-white font-semibold text-xs transition-colors disabled:opacity-40 cursor-pointer"
                >
                  Buy
                </button>
                <button
                  type="button"
                  disabled={!instrument || isIndex}
                  onClick={() => handleQuickSideOrder('SELL')}
                  className="py-1.5 rounded bg-[#FDE8E8] hover:bg-rose-600 text-[#DC2626] hover:text-white dark:bg-rose-600/20 dark:text-rose-400 dark:hover:bg-rose-600 dark:hover:text-white font-semibold text-xs transition-colors disabled:opacity-40 cursor-pointer"
                >
                  Sell
                </button>
              </div>

              {/* Place at Bid / Offer Collapsible */}
              <div className="border-t ox-border pt-1.5 space-y-1.5">
                <button
                  type="button"
                  onClick={() => setBidOfferOpen((v) => !v)}
                  className="w-full flex items-center justify-between text-[10px] ox-muted hover:text-indigo-600 cursor-pointer"
                >
                  <span>Place at Bid / Offer</span>
                  <ChevronDown
                    className={`w-3 h-3 transition-transform ${bidOfferOpen ? 'rotate-180' : ''}`}
                  />
                </button>
                {bidOfferOpen && (
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      type="button"
                      disabled={!instrument || isIndex}
                      onClick={() => handleQuickSideOrder('BUY', true)}
                      className="py-1 rounded border border-emerald-300 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-600 hover:text-white text-[10px] font-semibold cursor-pointer"
                    >
                      Buy @ Bid
                    </button>
                    <button
                      type="button"
                      disabled={!instrument || isIndex}
                      onClick={() => handleQuickSideOrder('SELL', true)}
                      className="py-1 rounded border border-rose-300 text-rose-700 dark:text-rose-400 hover:bg-rose-600 hover:text-white text-[10px] font-semibold cursor-pointer"
                    >
                      Sell @ Ask
                    </button>
                  </div>
                )}
              </div>

              {/* Cancel Orders + Full-Mode Extras */}
              <div className="border-t ox-border pt-1.5 space-y-1">
                <div className="text-[10px] ox-muted">Cancel Orders</div>
                <button
                  type="button"
                  disabled={!instrument || symbolOpenOrders.length === 0}
                  onClick={() => instrument && onCancelOrdersBySide(instrument.symbol)}
                  className="w-full py-1 rounded bg-amber-50 dark:bg-amber-500/15 border border-amber-200 dark:border-amber-500/40 text-amber-700 dark:text-amber-400 hover:bg-amber-500 hover:text-white text-[10px] font-semibold disabled:opacity-40 cursor-pointer"
                >
                  Cancel All ({symbolOpenOrders.length})
                </button>
                {fullMode && (
                  <div className="space-y-1.5 pt-1 text-[10px]">
                    <div className="grid grid-cols-2 gap-1">
                      <button
                        type="button"
                        disabled={!instrument || openBuyCount === 0}
                        onClick={() => instrument && onCancelOrdersBySide(instrument.symbol, 'BUY')}
                        className="py-0.5 rounded border border-emerald-300 text-emerald-700 disabled:opacity-40 cursor-pointer"
                      >
                        Buy ({openBuyCount})
                      </button>
                      <button
                        type="button"
                        disabled={!instrument || openSellCount === 0}
                        onClick={() => instrument && onCancelOrdersBySide(instrument.symbol, 'SELL')}
                        className="py-0.5 rounded border border-rose-300 text-rose-700 disabled:opacity-40 cursor-pointer"
                      >
                        Sell ({openSellCount})
                      </button>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="ox-muted">Tick Step</span>
                      <select
                        value={ladderStep}
                        onChange={(e) => setLadderStep(Number(e.target.value))}
                        className="px-1.5 py-0.5 rounded border ox-input font-mono text-[10px]"
                      >
                        <option value={0.05}>0.05</option>
                        <option value={0.25}>0.25</option>
                        <option value={0.5}>0.50</option>
                        <option value={1}>1.00</option>
                        <option value={2}>2.00</option>
                      </select>
                    </div>
                    <label className="flex items-center justify-between ox-muted cursor-pointer">
                      <span>Auto SL Trail</span>
                      <input
                        type="checkbox"
                        checked={autoTrail}
                        onChange={(e) => setAutoTrail(e.target.checked)}
                        className="accent-indigo-600"
                      />
                    </label>
                    {autoTrail && (
                      <div className="flex items-center justify-between">
                        <span className="ox-muted">Trail pts</span>
                        <input
                          type="number"
                          min={0.5}
                          step={0.5}
                          value={trailPts}
                          onChange={(e) => setTrailPts(Number(e.target.value))}
                          className="w-14 px-1.5 py-0.5 rounded border ox-input text-right font-mono"
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Collapse/Expand Rail Strip («) matching OptionX */}
          <div className="w-3.5 shrink-0 bg-slate-100/80 dark:bg-slate-800/60 border-r ox-border flex items-start justify-center pt-14">
            <button
              type="button"
              onClick={() => setRailCollapsed((v) => !v)}
              title={railCollapsed ? 'Expand controls' : 'Collapse controls'}
              className="ox-muted hover:text-indigo-600 cursor-pointer"
            >
              {railCollapsed ? (
                <ChevronsRight className="w-3 h-3" />
              ) : (
                <ChevronsLeft className="w-3 h-3" />
              )}
            </button>
          </div>

          {/* Right 5-Column OptionX Price Ladder (Buy | Bids | Price | Offers | Sell) */}
          <div className="flex-1 flex flex-col min-w-0 min-h-0 ox-surface">
            <div className="grid grid-cols-[1fr_0.95fr_1.15fr_0.95fr_0.85fr] gap-0.5 text-[9.5px] font-medium ox-muted border-b ox-border py-1.5 px-1 text-center shrink-0 bg-slate-50/70 dark:bg-slate-900/40">
              <span className="truncate">Buy</span>
              <span className="truncate">Bids</span>
              <span className="truncate">Price</span>
              <span className="truncate">Offers</span>
              <span className="truncate">Sell</span>
            </div>

            <div className="flex-1 overflow-y-auto min-h-0 font-mono tabular-nums text-[11px]">
              {isIndex ? (
                <div className="p-4 text-center text-xs ox-muted space-y-2">
                  <ShieldAlert className="w-5 h-5 text-amber-500 mx-auto" />
                  <p>Select a Call/Put strike to trade directly on the StrikeX ladder.</p>
                </div>
              ) : priceRows.length === 0 ? (
                <div className="p-4 text-center text-xs ox-muted space-y-2.5">
                  <p>
                    {depthRefreshing
                      ? `Fetching live market depth for ${instrument?.displayName ?? targetSymbol}...`
                      : `Waiting for live market depth for ${instrument?.displayName ?? targetSymbol}...`}
                  </p>
                  <button
                    type="button"
                    onClick={refreshLiveDepth}
                    disabled={depthRefreshing}
                    className="px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-700 text-white text-[10px] font-sans font-semibold cursor-pointer disabled:opacity-50"
                  >
                    {depthRefreshing ? 'Fetching Depth...' : 'Refresh Live Depth'}
                  </button>
                </div>
              ) : (
                priceRows.map((price) => {
                  const bidQty = bidMap.get(price) ?? 0;
                  const askQty = askMap.get(price) ?? 0;
                  const bidOrds = bidOrdersMap.get(price) ?? 0;
                  const askOrds = askOrdersMap.get(price) ?? 0;
                  const isLtp = Math.abs(price - ltpSnapped) < Math.max(baseTick, ladderStep) * 0.55;
                  const isAboveLtp = price > ltpSnapped && !isLtp;
                  const isBelowLtp = price < ltpSnapped && !isLtp;
                  const myBuys = myOrdersByPrice.buys.get(price) ?? [];
                  const mySells = myOrdersByPrice.sells.get(price) ?? [];

                  return (
                    <div
                      key={price}
                      className={`grid grid-cols-[1fr_0.95fr_1.15fr_0.95fr_0.85fr] items-center h-[24px] text-center border-b ${
                        isLtp
                          ? 'border-b-2 border-[#3B5BDB]'
                          : 'border-slate-100 dark:border-slate-800/80 hover:bg-indigo-50/40 dark:hover:bg-indigo-500/10'
                      }`}
                    >
                      {/* Buy working order / click to buy */}
                      <div className="h-full flex items-center justify-center border-r border-slate-100 dark:border-slate-800/70">
                        {myBuys.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => onCancelOrder(myBuys[0].id)}
                            title="Cancel working Buy order"
                            className="px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[9px] font-bold flex items-center gap-0.5 hover:bg-rose-600 cursor-pointer"
                          >
                            <span>{myBuys.reduce((s, o) => s + (o.qty - o.filledQty), 0)}</span>
                            <XCircle className="w-2.5 h-2.5" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleClickLadderPrice('BUY', price)}
                            title={`BUY ${qty} @ ${price.toFixed(2)} (${mode})`}
                            className="w-full h-full hover:bg-emerald-500/15 cursor-pointer"
                          />
                        )}
                      </div>

                      {/* Bids Column (soft pastel mint green at & below LTP + depth bar) */}
                      <button
                        type="button"
                        onClick={() => handleClickLadderPrice('BUY', price)}
                        title={
                          bidQty > 0
                            ? `Bid ${bidQty.toLocaleString('en-IN')} (${bidOrds} ord) · BUY ${qty} @ ${price.toFixed(2)}`
                            : `BUY ${qty} @ ${price.toFixed(2)} (${mode})`
                        }
                        className={`relative h-full flex items-center justify-center text-[10px] border-r border-slate-100 dark:border-slate-800/70 cursor-pointer transition-colors overflow-hidden ${
                          isBelowLtp || isLtp
                            ? 'bg-[#E3F3E8] dark:bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-200 dark:hover:bg-emerald-500/30'
                            : 'hover:bg-emerald-50 dark:hover:bg-emerald-500/10 text-emerald-600'
                        }`}
                      >
                        {bidQty > 0 && (
                          <span
                            className="absolute inset-y-0 right-0 bg-emerald-400/25 dark:bg-emerald-400/20 pointer-events-none"
                            style={{ width: `${Math.min(100, Math.round((bidQty / maxDepthQty) * 100))}%` }}
                          />
                        )}
                        <span className="relative z-10">{bidQty > 0 ? bidQty : ''}</span>
                      </button>

                      {/* Center Price Cell (Golden Amber highlight at LTP!) */}
                      <div
                        className={`h-full flex items-center justify-center border-r border-slate-100 dark:border-slate-800/70 ${
                          isLtp
                            ? 'bg-[#FBE2A4] text-slate-900 font-bold'
                            : 'ox-text font-normal'
                        }`}
                      >
                        {isLtp && quote ? quote.ltp.toFixed(2) : Number.isInteger(price) ? price : price.toFixed(2)}
                      </div>

                      {/* Offers Column (soft pastel pink at & above LTP + depth bar) */}
                      <button
                        type="button"
                        onClick={() => handleClickLadderPrice('SELL', price)}
                        title={
                          askQty > 0
                            ? `Offer ${askQty.toLocaleString('en-IN')} (${askOrds} ord) · SELL ${qty} @ ${price.toFixed(2)}`
                            : `SELL ${qty} @ ${price.toFixed(2)} (${mode})`
                        }
                        className={`relative h-full flex items-center justify-center text-[10px] border-r border-slate-100 dark:border-slate-800/70 cursor-pointer transition-colors overflow-hidden ${
                          isAboveLtp || isLtp
                            ? 'bg-[#FCEAEA] dark:bg-rose-500/15 text-rose-800 dark:text-rose-300 hover:bg-rose-200 dark:hover:bg-rose-500/30'
                            : 'hover:bg-rose-50 dark:hover:bg-rose-500/10 text-rose-600'
                        }`}
                      >
                        {askQty > 0 && (
                          <span
                            className="absolute inset-y-0 left-0 bg-rose-400/25 dark:bg-rose-400/20 pointer-events-none"
                            style={{ width: `${Math.min(100, Math.round((askQty / maxDepthQty) * 100))}%` }}
                          />
                        )}
                        <span className="relative z-10">{askQty > 0 ? askQty : ''}</span>
                      </button>

                      {/* Sell working order / click to sell */}
                      <div className="h-full flex items-center justify-center">
                        {mySells.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => onCancelOrder(mySells[0].id)}
                            title="Cancel working Sell order"
                            className="px-1 py-0.5 rounded bg-rose-600 text-white text-[9px] font-bold flex items-center gap-0.5 hover:bg-rose-700 cursor-pointer"
                          >
                            <span>{mySells.reduce((s, o) => s + (o.qty - o.filledQty), 0)}</span>
                            <XCircle className="w-2.5 h-2.5" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleClickLadderPrice('SELL', price)}
                            title={`SELL ${qty} @ ${price.toFixed(2)} (${mode})`}
                            className="w-full h-full hover:bg-rose-500/15 cursor-pointer"
                          />
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Full Depth Real Exchange Total Bid vs Offer Imbalance Strip */}
            {!isIndex && (totalBidQty > 0 || totalAskQty > 0) && (
              <div className="px-2 py-1 border-t ox-border bg-slate-50/90 dark:bg-slate-900/70 shrink-0 font-mono tabular-nums text-[10px]">
                <div className="flex items-center justify-between gap-1">
                  <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
                    Bids {totalBidQty.toLocaleString('en-IN')}
                  </span>
                  {quote && quote.vwap > 0 && (
                    <span className="text-[9px] text-slate-500 dark:text-slate-400">
                      ATP {quote.vwap.toFixed(2)}
                    </span>
                  )}
                  <span className="text-rose-700 dark:text-rose-400 font-semibold">
                    Offers {totalAskQty.toLocaleString('en-IN')}
                  </span>
                </div>
                <div className="mt-1 h-1.5 rounded-full overflow-hidden flex bg-slate-200 dark:bg-slate-800">
                  <div
                    className="h-full bg-emerald-500"
                    style={{
                      width: `${Math.round(
                        (totalBidQty / Math.max(1, totalBidQty + totalAskQty)) * 100,
                      )}%`,
                    }}
                  />
                  <div className="h-full bg-rose-400 flex-1" />
                </div>
              </div>
            )}
          </div>
        </div>
      </section>
    );
  }

  // =========================================================================
  // DEFAULT FULL-DESK PRICE LADDER VARIANT
  // =========================================================================
  return (
    <section className="h-full flex flex-col ox-surface border-r ox-border select-none min-h-0">
      {/* OptionX Ladder Header Bar */}
      <div className="px-2.5 py-1.5 border-b ox-border ox-surface-alt flex items-center justify-between gap-2 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-bold ox-text truncate">
              {instrument ? instrument.displayName : 'Select Contract'}
            </span>
            {quote && (
              <span
                className={`text-[11px] font-mono font-bold tabular-nums ${
                  quote.change >= 0 ? 'text-emerald-500' : 'text-rose-500'
                }`}
              >
                ₹{formatPrice(quote.ltp)} ({quote.change >= 0 ? '+' : ''}
                {quote.changePct.toFixed(2)}%)
              </span>
            )}
          </div>
          {quote && (
            <div className="text-[9px] font-mono tabular-nums ox-muted flex items-center gap-2 mt-0.5">
              <span>O {quote.open.toFixed(2)}</span>
              <span>H {quote.high.toFixed(2)}</span>
              <span>L {quote.low.toFixed(2)}</span>
              <span>C {quote.prevClose.toFixed(2)}</span>
              <span className="text-indigo-400">VWAP {quote.vwap.toFixed(2)}</span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => {
              if (quote?.ltp) setCenterPrice(quote.ltp);
              setAutoCenter((v) => !v);
            }}
            title="Re-center / Toggle Auto-Center"
            className={`p-1 rounded border text-[10px] cursor-pointer ${
              autoCenter
                ? 'border-indigo-500/60 bg-indigo-500/15 text-indigo-400'
                : 'ox-border ox-muted'
            }`}
          >
            <Crosshair className="w-3.5 h-3.5" />
          </button>
          <label className="flex items-center gap-1 text-[10px] ox-muted cursor-pointer">
            <span>Full</span>
            <input
              type="checkbox"
              checked={fullMode}
              onChange={(e) => setFullMode(e.target.checked)}
              className="accent-indigo-500"
            />
          </label>
        </div>
      </div>

      {/* Dual-Column Body: OptionX Left Control Rail + Right Price Ladder */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {fullMode && (
          <div className="w-[178px] shrink-0 border-r ox-border ox-surface-alt overflow-y-auto p-2 space-y-2 text-[10px]">
            <div className="p-1.5 rounded border ox-border ox-surface space-y-1">
              <div className="flex items-center justify-between font-mono">
                <span className="ox-muted">Net Pos</span>
                <strong
                  className={
                    (position?.netQty ?? 0) > 0
                      ? 'text-emerald-500'
                      : (position?.netQty ?? 0) < 0
                        ? 'text-rose-500'
                        : 'ox-text'
                  }
                >
                  {position?.netQty ?? 0}
                </strong>
              </div>
              <div className="flex items-center justify-between font-mono">
                <span className="ox-muted">P&amp;L</span>
                <strong
                  className={
                    (position?.dayMtm ?? 0) >= 0 ? 'text-emerald-500' : 'text-rose-500'
                  }
                >
                  {formatSignedInr(position?.dayMtm ?? 0, 0)}
                </strong>
              </div>
              <div className="flex items-center gap-1 pt-0.5">
                <select
                  value={exitPct}
                  onChange={(e) => setExitPct(Number(e.target.value))}
                  className="w-14 px-1 py-0.5 rounded border ox-input font-mono text-[10px]"
                >
                  <option value={100}>100%</option>
                  <option value={50}>50%</option>
                  <option value={25}>25%</option>
                </select>
                <button
                  type="button"
                  disabled={!position || position.netQty === 0}
                  onClick={() =>
                    position && onFlattenSymbol(position.symbol, position.product, exitPct / 100)
                  }
                  className="flex-1 py-0.5 px-1.5 rounded bg-rose-500/15 border border-rose-500/40 text-rose-400 hover:bg-rose-600 hover:text-white font-semibold disabled:opacity-35 cursor-pointer"
                >
                  Exit ({Math.abs(position?.netQty ?? 0)})
                </button>
              </div>
            </div>

            <div>
              <div className="text-[9px] ox-muted mb-1">Product Type</div>
              <div className="grid grid-cols-2 gap-1">
                {(
                  [
                    ['MARGIN', 'NRML'],
                    ['INTRADAY', 'MIS'],
                  ] as const
                ).map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setProduct(val)}
                    className={`py-1 rounded border font-semibold cursor-pointer ${
                      product === val
                        ? 'bg-indigo-600/20 border-indigo-500 text-indigo-400'
                        : 'ox-border ox-surface ox-muted'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            {chain && (
              <div className="space-y-1">
                <select
                  value={currentUnderlying}
                  onChange={(e) => {
                    const nextU = e.target.value;
                    api.getOptionChain(nextU).then((c) => {
                      const atm = c.rows.find((r) => r.isAtm) ?? c.rows[0];
                      if (atm) onSelectSymbol(atm.ce.symbol);
                    });
                  }}
                  className="w-full px-1.5 py-1 rounded border ox-input font-mono text-[10px]"
                >
                  {UNDERLYINGS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
                <div className="grid grid-cols-2 gap-1">
                  <select
                    value={instrument?.expiry || chain.expiry}
                    onChange={(e) =>
                      handleSwitchContract(
                        currentUnderlying,
                        e.target.value,
                        instrument?.strike || chain.rows.find((r) => r.isAtm)?.strike || 24500,
                        instrument?.optionType || 'CE',
                      )
                    }
                    className="px-1 py-1 rounded border ox-input font-mono text-[10px]"
                  >
                    {chain.expiries.map((ex) => (
                      <option key={ex} value={ex}>
                        {ex}
                      </option>
                    ))}
                  </select>
                  <select
                    value={instrument?.strike || chain.rows.find((r) => r.isAtm)?.strike || ''}
                    onChange={(e) =>
                      handleSwitchContract(
                        currentUnderlying,
                        instrument?.expiry || chain.expiry,
                        Number(e.target.value),
                        instrument?.optionType || 'CE',
                      )
                    }
                    className="px-1 py-1 rounded border ox-input font-mono text-[10px]"
                  >
                    {chain.rows.map((r) => (
                      <option key={r.strike} value={r.strike}>
                        {r.strike}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {(['CE', 'PE'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() =>
                        handleSwitchContract(
                          currentUnderlying,
                          instrument?.expiry || chain.expiry,
                          instrument?.strike || chain.rows.find((r) => r.isAtm)?.strike || 24500,
                          t,
                        )
                      }
                      className={`py-1 rounded border font-semibold cursor-pointer ${
                        instrument?.optionType === t
                          ? 'bg-indigo-600/20 border-indigo-500 text-indigo-400'
                          : 'ox-border ox-surface ox-muted'
                      }`}
                    >
                      {t === 'CE' ? 'Call' : 'Put'}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-1">
              <div className="text-[9px] ox-muted">Order Type</div>
              <div className="grid grid-cols-2 gap-1">
                {(['LIMIT', 'SL'] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setOrderTypeSel(t)}
                    className={`py-1 rounded border font-semibold cursor-pointer ${
                      orderTypeSel === t
                        ? 'bg-indigo-600/20 border-indigo-500 text-indigo-400'
                        : 'ox-border ox-surface ox-muted'
                    }`}
                  >
                    {t === 'LIMIT' ? 'Limit' : 'SL'}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-3 gap-1">
                {(['SINGLE', 'BRACKET', 'COVER'] as const).map((bm) => (
                  <button
                    key={bm}
                    type="button"
                    onClick={() => setBracketMode(bm)}
                    className={`py-1 rounded border text-[9px] font-semibold cursor-pointer ${
                      bracketMode === bm
                        ? 'bg-indigo-600/20 border-indigo-500 text-indigo-400'
                        : 'ox-border ox-surface ox-muted'
                    }`}
                  >
                    {bm === 'SINGLE' ? 'Single' : bm === 'BRACKET' ? 'Bracket' : 'Cover'}
                  </button>
                ))}
              </div>
              {bracketMode !== 'SINGLE' && (
                <div className="grid grid-cols-2 gap-1 pt-0.5 font-mono">
                  <label className="flex items-center justify-between px-1 py-0.5 rounded border ox-input">
                    <span className="text-emerald-500 text-[9px]">Tgt</span>
                    <input
                      type="number"
                      min={1}
                      step={0.5}
                      value={targetPts}
                      onChange={(e) => setTargetPts(Number(e.target.value))}
                      className="w-10 bg-transparent text-right focus:outline-none"
                    />
                  </label>
                  <label className="flex items-center justify-between px-1 py-0.5 rounded border ox-input">
                    <span className="text-rose-500 text-[9px]">SL</span>
                    <input
                      type="number"
                      min={1}
                      step={0.5}
                      value={slPts}
                      onChange={(e) => setSlPts(Number(e.target.value))}
                      className="w-10 bg-transparent text-right focus:outline-none"
                    />
                  </label>
                </div>
              )}
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[9px] ox-muted">
                <span>Qty ({lotCount}L)</span>
                <button
                  type="button"
                  onClick={() => setQty(lotSize)}
                  className="text-indigo-400 hover:underline cursor-pointer"
                >
                  Reset
                </button>
              </div>
              <input
                type="number"
                min={lotSize}
                step={lotSize}
                value={qty}
                onChange={(e) => setQty(Math.max(lotSize, Number(e.target.value)))}
                className="w-full px-2 py-1 rounded border ox-input font-mono font-semibold text-[11px]"
              />
              <div className="grid grid-cols-3 gap-1 font-mono">
                {[1, 2, 5, 10, 20, 30].map((l) => (
                  <button
                    key={l}
                    type="button"
                    onClick={() => setQty((prev) => prev + l * lotSize)}
                    className="py-0.5 rounded border ox-border ox-surface ox-muted hover:text-indigo-400 hover:border-indigo-500 cursor-pointer text-[9px]"
                  >
                    +{l * lotSize}
                  </button>
                ))}
              </div>
              <div className="grid grid-cols-2 gap-1 pt-0.5 font-mono">
                <div className="px-1.5 py-1 rounded border ox-border ox-surface">
                  <div className="text-[8px] ox-muted">Qty Slice</div>
                  <div className="font-semibold ox-text">
                    {sliceEstimate > 1 ? `${sliceEstimate} slices` : '1 (Auto)'}
                  </div>
                </div>
                <label className="px-1.5 py-1 rounded border ox-border ox-surface block">
                  <span className="text-[8px] ox-muted block">Tick Step</span>
                  <select
                    value={ladderStep}
                    onChange={(e) => setLadderStep(Number(e.target.value))}
                    className="w-full bg-transparent ox-text font-semibold focus:outline-none text-[10px]"
                  >
                    <option value={0.05}>0.05</option>
                    <option value={0.25}>0.25</option>
                    <option value={0.5}>0.50</option>
                    <option value={1}>1.00</option>
                    <option value={2}>2.00</option>
                  </select>
                </label>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-1.5 pt-0.5">
              <button
                type="button"
                disabled={!instrument || isIndex}
                onClick={() => handleQuickSideOrder('BUY')}
                className="py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-bold disabled:opacity-40 cursor-pointer"
              >
                Buy MKT
              </button>
              <button
                type="button"
                disabled={!instrument || isIndex}
                onClick={() => handleQuickSideOrder('SELL')}
                className="py-1.5 rounded bg-rose-600 hover:bg-rose-500 text-white font-bold disabled:opacity-40 cursor-pointer"
              >
                Sell MKT
              </button>
            </div>

            <div className="pt-1 border-t ox-border space-y-1">
              <div className="text-[9px] ox-muted">Cancel Order</div>
              <button
                type="button"
                disabled={!instrument || symbolOpenOrders.length === 0}
                onClick={() => instrument && onCancelOrdersBySide(instrument.symbol)}
                className="w-full py-1 rounded bg-amber-500/15 border border-amber-500/40 text-amber-400 hover:bg-amber-500 hover:text-slate-950 font-semibold disabled:opacity-35 cursor-pointer"
              >
                Cancel All ({symbolOpenOrders.length})
              </button>
              <div className="grid grid-cols-2 gap-1">
                <button
                  type="button"
                  disabled={!instrument || openBuyCount === 0}
                  onClick={() => instrument && onCancelOrdersBySide(instrument.symbol, 'BUY')}
                  className="py-0.5 rounded border border-emerald-500/40 text-emerald-400 hover:bg-emerald-600 hover:text-white disabled:opacity-35 cursor-pointer"
                >
                  Buy ({openBuyCount})
                </button>
                <button
                  type="button"
                  disabled={!instrument || openSellCount === 0}
                  onClick={() => instrument && onCancelOrdersBySide(instrument.symbol, 'SELL')}
                  className="py-0.5 rounded border border-rose-500/40 text-rose-400 hover:bg-rose-600 hover:text-white disabled:opacity-35 cursor-pointer"
                >
                  Sell ({openSellCount})
                </button>
              </div>
            </div>

            <div className="pt-1 border-t ox-border space-y-1">
              <label className="flex items-center justify-between ox-muted cursor-pointer">
                <span>Auto SL Trailing</span>
                <input
                  type="checkbox"
                  checked={autoTrail}
                  onChange={(e) => setAutoTrail(e.target.checked)}
                  className="accent-indigo-500"
                />
              </label>
              {autoTrail && (
                <label className="flex items-center justify-between px-1.5 py-0.5 rounded border ox-input font-mono">
                  <span className="text-[9px] ox-muted">Trail pts</span>
                  <input
                    type="number"
                    min={0.5}
                    step={0.5}
                    value={trailPts}
                    onChange={(e) => setTrailPts(Number(e.target.value))}
                    className="w-12 bg-transparent text-right focus:outline-none"
                  />
                </label>
              )}
            </div>
          </div>
        )}

        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          <div className="grid grid-cols-5 text-[9px] font-mono ox-muted ox-surface-alt border-b ox-border py-1 text-center shrink-0">
            <span>Buy</span>
            <span>Bids</span>
            <span>Price</span>
            <span>Offers</span>
            <span>Sell</span>
          </div>

          <div className="flex-1 overflow-y-auto min-h-0 font-mono tabular-nums text-[10px]">
            {isIndex ? (
              <div className="p-4 text-center text-xs ox-muted space-y-2">
                <ShieldAlert className="w-5 h-5 text-amber-400 mx-auto" />
                <p>Select a Call/Put strike or Future to trade directly on the StrikeX ladder.</p>
              </div>
            ) : priceRows.length === 0 ? (
              <div className="p-4 text-center text-xs ox-muted space-y-2">
                <p>
                  {depthRefreshing
                    ? 'Fetching live market depth...'
                    : 'Waiting for live market depth...'}
                </p>
                <button
                  type="button"
                  onClick={refreshLiveDepth}
                  disabled={depthRefreshing}
                  className="px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-700 text-white text-[10px] font-sans font-semibold cursor-pointer disabled:opacity-50"
                >
                  {depthRefreshing ? 'Fetching Depth...' : 'Refresh Live Depth'}
                </button>
              </div>
            ) : (
              priceRows.map((price) => {
                const bidQty = bidMap.get(price) ?? 0;
                const askQty = askMap.get(price) ?? 0;
                const bidBar = Math.min(100, (bidQty / maxDepthQty) * 100);
                const askBar = Math.min(100, (askQty / maxDepthQty) * 100);
                const isLtp = Math.abs(price - ltpSnapped) < Math.max(baseTick, ladderStep) * 0.55;
                const myBuys = myOrdersByPrice.buys.get(price) ?? [];
                const mySells = myOrdersByPrice.sells.get(price) ?? [];

                return (
                  <div
                    key={price}
                    className={`grid grid-cols-5 items-center border-b ox-border h-[22px] text-center ${
                      isLtp ? 'bg-amber-500/20' : 'hover:bg-indigo-500/10'
                    }`}
                  >
                    <div className="h-full flex items-center justify-center px-0.5">
                      {myBuys.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => onCancelOrder(myBuys[0].id)}
                          title="Click to cancel working Buy order"
                          className="px-1 rounded bg-emerald-600 text-white text-[9px] font-bold flex items-center gap-0.5 hover:bg-rose-600 cursor-pointer"
                        >
                          <span>{myBuys.reduce((s, o) => s + (o.qty - o.filledQty), 0)}</span>
                          <XCircle className="w-2.5 h-2.5" />
                        </button>
                      ) : (
                        <span className="opacity-20">·</span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => handleClickLadderPrice('BUY', price)}
                      title={`${orderTypeSel} BUY ${qty} @ ${price.toFixed(2)} (${mode})`}
                      className="relative h-full flex items-center justify-end pr-1.5 text-emerald-500 hover:bg-emerald-500/25 cursor-pointer"
                    >
                      {bidQty > 0 && (
                        <div
                          className="absolute inset-y-0.5 right-0 bg-emerald-500/20 pointer-events-none"
                          style={{ width: `${bidBar}%` }}
                        />
                      )}
                      <span className="relative">{bidQty > 0 ? bidQty : ''}</span>
                    </button>

                    <div
                      className={`h-full flex items-center justify-center font-bold border-x ox-border ${
                        isLtp ? 'bg-amber-400 text-slate-950' : 'ox-text ox-surface-alt'
                      }`}
                    >
                      {price.toFixed(2)}
                    </div>

                    <button
                      type="button"
                      onClick={() => handleClickLadderPrice('SELL', price)}
                      title={`${orderTypeSel} SELL ${qty} @ ${price.toFixed(2)} (${mode})`}
                      className="relative h-full flex items-center justify-start pl-1.5 text-rose-500 hover:bg-rose-500/25 cursor-pointer"
                    >
                      {askQty > 0 && (
                        <div
                          className="absolute inset-y-0.5 left-0 bg-rose-500/20 pointer-events-none"
                          style={{ width: `${askBar}%` }}
                        />
                      )}
                      <span className="relative">{askQty > 0 ? askQty : ''}</span>
                    </button>

                    <div className="h-full flex items-center justify-center px-0.5">
                      {mySells.length > 0 ? (
                        <button
                          type="button"
                          onClick={() => onCancelOrder(mySells[0].id)}
                          title="Click to cancel working Sell order"
                          className="px-1 rounded bg-rose-600 text-white text-[9px] font-bold flex items-center gap-0.5 hover:bg-rose-700 cursor-pointer"
                        >
                          <span>{mySells.reduce((s, o) => s + (o.qty - o.filledQty), 0)}</span>
                          <XCircle className="w-2.5 h-2.5" />
                        </button>
                      ) : (
                        <span className="opacity-20">·</span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
