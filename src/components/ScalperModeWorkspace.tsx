import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowRightLeft,
  Download,
  GripVertical,
  Link2,
  LogOut,
  Maximize2,
  Minimize2,
  Pencil,
  RefreshCw,
  Search,
  ShieldCheck,
  TrendingUp,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AuditLogRecord,
  Instrument,
  OrderRecord,
  OrderSide,
  OrderType,
  ProductType,
  QuoteTick,
  TerminalSnapshot,
  TradingMode,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import {
  formatInr,
  formatPrice,
  formatShortSymbol,
  formatSignedInr,
  formatTimeIst,
} from '../lib/format.ts';
import { ChartPanel, type ChartIndexOption } from './ChartPanel.tsx';
import { OptionAnalyticsPanel } from './OptionAnalyticsPanel.tsx';
import type { ScalperOrderPresets } from './OrderPresetsModal.tsx';
import { PriceLadderPanel } from './PriceLadderPanel.tsx';
import { ScalperOptionChainPanel } from './ScalperOptionChainPanel.tsx';
import { ScalperQuickTradeBar } from './ScalperQuickTradeBar.tsx';

type SectionFilter = 'ALL' | 'OPEN_ORDERS' | 'EXECUTED_ORDERS' | 'POSITIONS' | 'LOGS';
type PositionSubTab =
  | 'POSITIONS'
  | 'ADJUSTMENTS'
  | 'SET_SL_TARGET'
  | 'STRATEGIES'
  | 'PROFIT_PROTECTION'
  | 'AUTOMATIONS';
type OpenOrderSubTab = 'LADDER' | 'LADDER_XY' | 'SPREAD' | 'AUTO_SPREADER' | 'ALGO';
type ExecutedSubTab = 'COMPLETED' | 'REJECTED' | 'CANCELLED';
type LogsSubTab = 'TRADE_LOGS' | 'ACTION_LOGS';
type MaximizedPanel = 'LADDER' | 'SPOT' | 'CE' | 'PE' | 'ANALYTICS' | 'CHAIN' | null;

interface ScalperModeWorkspaceProps {
  mode: TradingMode;
  theme: 'dark' | 'light';
  snapshot: TerminalSnapshot;
  quotes: Record<string, QuoteTick>;
  instrumentMap: Record<string, Instrument>;
  selectedSymbol: string;
  spotSymbol: string;
  ceSymbol: string;
  peSymbol: string;
  indexOptions?: ChartIndexOption[];
  expiries?: string[];
  selectedExpiry?: string;
  scalperPresets?: ScalperOrderPresets;
  brokerConnected?: boolean;
  reloadTrigger?: number;
  onSelectSymbol: (symbol: string) => void;
  onChangeIndex: (underlying: string, indexSymbol: string) => void;
  onChangeExpiry?: (expiry: string) => void;
  onQuoteUpdate?: (tick: QuoteTick) => void;
  onPlaceOrder: (params: {
    symbol: string;
    side: OrderSide;
    orderType: OrderType;
    product: ProductType;
    qty: number;
    price: number;
    triggerPrice: number;
    source: 'MANUAL' | 'LADDER' | 'BASKET' | 'BRACKET' | 'ALGO';
    bracket?: { enabled: boolean; targetPoints: number; slPoints: number; trailingPoints: number };
  }) => void;
  onCancelOrder: (orderId: string) => void;
  onCancelOrdersBySide: (symbol: string, side?: OrderSide) => void;
  onModifyOrder: (orderId: string, price: number, triggerPrice: number, qty: number) => void;
  onFlattenPosition: (symbol: string, product: ProductType, fraction?: number) => void;
  onExitAllPositions: (reason?: string) => void;
  onReconcileLive: () => void;
  onSwitchToFullDesk: () => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'success') => void;
}

function downloadCsv(filename: string, headers: string[], rows: Array<Array<string | number>>) {
  const escapeCell = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
  const csv = [headers.map(escapeCell).join(','), ...rows.map((r) => r.map(escapeCell).join(','))].join(
    '\n',
  );
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function ScalperModeWorkspace({
  mode,
  theme,
  snapshot,
  quotes,
  instrumentMap,
  selectedSymbol,
  spotSymbol,
  ceSymbol,
  peSymbol,
  indexOptions,
  expiries,
  selectedExpiry,
  scalperPresets,
  brokerConnected = false,
  reloadTrigger = 0,
  onSelectSymbol,
  onChangeIndex,
  onChangeExpiry,
  onQuoteUpdate,
  onPlaceOrder,
  onCancelOrder,
  onCancelOrdersBySide,
  onModifyOrder,
  onFlattenPosition,
  onExitAllPositions,
  onReconcileLive,
  onSwitchToFullDesk,
  onNotify,
}: ScalperModeWorkspaceProps) {
  // Independent scalping chart timeframes (default 1m like OptionX Scalper - Option Buying)
  const [spotTf, setSpotTf] = useState<'1m' | '3m' | '5m' | '15m' | '1D'>('1m');
  const [ceTf, setCeTf] = useState<'1m' | '3m' | '5m' | '15m' | '1D'>('1m');
  const [peTf, setPeTf] = useState<'1m' | '3m' | '5m' | '15m' | '1D'>('1m');
  const [maximizedPanel, setMaximizedPanel] = useState<MaximizedPanel>(null);

  // Bottom #table-order-components state
  const [sectionFilter, setSectionFilter] = useState<SectionFilter>('ALL');
  const [pageSize, setPageSize] = useState<number>(10);
  const [posSubTab, setPosSubTab] = useState<PositionSubTab>('POSITIONS');
  const [hideClosed, setHideClosed] = useState<boolean>(false);
  const [showLivePnlCard, setShowLivePnlCard] = useState<boolean>(false);
  const [openOrderSubTab, setOpenOrderSubTab] = useState<OpenOrderSubTab>('LADDER');
  const [openOrderSearch, setOpenOrderSearch] = useState<string>('');
  const [execSubTab, setExecSubTab] = useState<ExecutedSubTab>('COMPLETED');
  const [execSearch, setExecSearch] = useState<string>('');
  const [logsSubTab, setLogsSubTab] = useState<LogsSubTab>('TRADE_LOGS');
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([]);
  const [loadingLogs, setLoadingLogs] = useState<boolean>(false);

  // Profit Protection state (wired to live MTM)
  const [profitProtection, setProfitProtection] = useState<boolean>(false);
  const [mtmTarget, setMtmTarget] = useState<number>(50000);
  const [mtmSl, setMtmSl] = useState<number>(-25000);
  const [trailStepIncr, setTrailStepIncr] = useState<number>(1000);
  const [trailSlMove, setTrailSlMove] = useState<number>(500);
  const peakMtmRef = useRef<number>(0);

  // Inline Order Modify state
  const [editingOrder, setEditingOrder] = useState<OrderRecord | null>(null);
  const [editPrice, setEditPrice] = useState<number>(0);
  const [editTrigger, setEditTrigger] = useState<number>(0);
  const [editQty, setEditQty] = useState<number>(0);

  // Quick SL / Target inputs per position id
  const [slTargetDrafts, setSlTargetDrafts] = useState<
    Record<string, { sl: string; target: string }>
  >({});

  const selectedInstrument = instrumentMap[selectedSymbol] ?? null;
  const spotInstrument = instrumentMap[spotSymbol] ?? null;
  const ceInstrument = instrumentMap[ceSymbol] ?? null;
  const peInstrument = instrumentMap[peSymbol] ?? null;

  const activePosition = snapshot.positions.find(
    (p) => p.symbol === selectedSymbol && p.netQty !== 0,
  );
  const cePosition = snapshot.positions.find((p) => p.symbol === ceSymbol && p.netQty !== 0);
  const pePosition = snapshot.positions.find((p) => p.symbol === peSymbol && p.netQty !== 0);

  const openPositions = useMemo(
    () => snapshot.positions.filter((p) => p.netQty !== 0),
    [snapshot.positions],
  );
  const visiblePositions = useMemo(
    () => (hideClosed ? openPositions : snapshot.positions),
    [hideClosed, openPositions, snapshot.positions],
  );

  const totalDayMtm =
    mode === 'PAPER'
      ? snapshot.paperAccount.realizedPnl + snapshot.paperAccount.unrealizedPnl
      : snapshot.positions.reduce((acc, p) => acc + p.dayMtm, 0);
  const realizedPnl =
    mode === 'PAPER'
      ? snapshot.paperAccount.realizedPnl
      : snapshot.positions.reduce((acc, p) => acc + p.realizedPnl, 0);
  const unrealizedPnl =
    mode === 'PAPER'
      ? snapshot.paperAccount.unrealizedPnl
      : snapshot.positions.reduce((acc, p) => acc + p.unrealizedPnl, 0);

  // Profit protection live evaluator
  useEffect(() => {
    if (!profitProtection || openPositions.length === 0) return;

    if (totalDayMtm > peakMtmRef.current && trailStepIncr > 0 && trailSlMove > 0) {
      const steps = Math.floor((totalDayMtm - peakMtmRef.current) / trailStepIncr);
      if (steps > 0) {
        peakMtmRef.current += steps * trailStepIncr;
        setMtmSl((prev) => prev + steps * trailSlMove);
      }
    }

    if (mtmTarget > 0 && totalDayMtm >= mtmTarget) {
      setProfitProtection(false);
      onExitAllPositions(`MTM Target hit (${formatSignedInr(totalDayMtm)})`);
    } else if (totalDayMtm <= mtmSl) {
      setProfitProtection(false);
      onExitAllPositions(`Profit Protection MTM SL hit (${formatSignedInr(totalDayMtm)})`);
    }
  }, [
    totalDayMtm,
    profitProtection,
    mtmTarget,
    mtmSl,
    trailStepIncr,
    trailSlMove,
    openPositions.length,
    onExitAllPositions,
  ]);

  const loadAuditLogs = async () => {
    setLoadingLogs(true);
    try {
      const res = await api.getAuditLogs('ALL', 100);
      setAuditLogs(res.logs);
    } catch {
      // ignore transient error
    } finally {
      setLoadingLogs(false);
    }
  };

  useEffect(() => {
    if (logsSubTab === 'ACTION_LOGS') {
      void loadAuditLogs();
    }
  }, [logsSubTab, snapshot.orders.length, snapshot.trades.length]);

  // Derived order buckets
  const openOrdersAll = useMemo(
    () =>
      snapshot.orders.filter(
        (o) => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED' || o.status === 'PENDING',
      ),
    [snapshot.orders],
  );
  const ladderOpenOrders = useMemo(
    () => openOrdersAll.filter((o) => o.source !== 'ALGO'),
    [openOrdersAll],
  );
  const algoOpenOrders = useMemo(
    () => openOrdersAll.filter((o) => o.source === 'ALGO'),
    [openOrdersAll],
  );

  const filteredOpenOrders = useMemo(() => {
    let base: OrderRecord[] = [];
    if (openOrderSubTab === 'LADDER') base = ladderOpenOrders;
    else if (openOrderSubTab === 'ALGO') base = algoOpenOrders;
    else base = [];
    const q = openOrderSearch.trim().toLowerCase();
    if (!q) return base.slice(0, pageSize);
    return base
      .filter(
        (o) =>
          o.symbol.toLowerCase().includes(q) ||
          o.orderTag.toLowerCase().includes(q) ||
          (o.brokerOrderId ?? '').toLowerCase().includes(q),
      )
      .slice(0, pageSize);
  }, [openOrderSubTab, ladderOpenOrders, algoOpenOrders, openOrderSearch, pageSize]);

  const completedOrders = useMemo(
    () => snapshot.orders.filter((o) => o.status === 'FILLED'),
    [snapshot.orders],
  );
  const rejectedOrders = useMemo(
    () => snapshot.orders.filter((o) => o.status === 'REJECTED'),
    [snapshot.orders],
  );
  const cancelledOrders = useMemo(
    () => snapshot.orders.filter((o) => o.status === 'CANCELLED'),
    [snapshot.orders],
  );

  const filteredExecutedOrders = useMemo(() => {
    const base =
      execSubTab === 'COMPLETED'
        ? completedOrders
        : execSubTab === 'REJECTED'
          ? rejectedOrders
          : cancelledOrders;
    const q = execSearch.trim().toLowerCase();
    if (!q) return base.slice(0, pageSize);
    return base
      .filter(
        (o) =>
          o.symbol.toLowerCase().includes(q) ||
          o.orderTag.toLowerCase().includes(q) ||
          (o.brokerOrderId ?? '').toLowerCase().includes(q),
      )
      .slice(0, pageSize);
  }, [execSubTab, completedOrders, rejectedOrders, cancelledOrders, execSearch, pageSize]);

  const showPositionsSection = sectionFilter === 'ALL' || sectionFilter === 'POSITIONS';
  const showOpenOrdersSection = sectionFilter === 'ALL' || sectionFilter === 'OPEN_ORDERS';
  const showExecutedSection = sectionFilter === 'ALL' || sectionFilter === 'EXECUTED_ORDERS';
  const showLogsSection = sectionFilter === 'ALL' || sectionFilter === 'LOGS';

  const getLotCount = (symbol: string, qty: number) => {
    const lotSize = Math.max(1, instrumentMap[symbol]?.lotSize ?? 75);
    return Number((Math.abs(qty) / lotSize).toFixed(1));
  };

  const toggleMaximize = (panel: Exclude<MaximizedPanel, null>) => {
    setMaximizedPanel((prev) => (prev === panel ? null : panel));
  };

  const isCeActive = selectedSymbol === ceSymbol;
  const isPeActive = selectedSymbol === peSymbol;

  const handleLoadInLadder = (sym: string) => {
    if (!sym) return;
    onSelectSymbol(sym);
    if (!sym.endsWith('-INDEX')) {
      void api
        .getDepth(sym)
        .then((res) => onQuoteUpdate?.(res.quote))
        .catch(() => {});
    }
  };

  const formatTabContract = (sym: string) =>
    sym.replace(/^(NSE|NFO|BSE|BFO|MCX):/, '').replace(/-EQ$/, '');

  const isVixChart = spotSymbol.toUpperCase().includes('INDIAVIX');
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
    if (spotInstrument?.underlying && spotInstrument.underlying !== 'INDIAVIX') {
      return spotInstrument.underlying;
    }
    return selectedInstrument?.underlying || 'NIFTY';
  }, [spotSymbol, spotInstrument?.underlying, selectedInstrument?.underlying]);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-[#EFF1F5] dark:bg-slate-950">
      {/* UPPER 5-COLUMN SCALPER WORKSPACE: 1 Full Depth | 2 Index Chart | 3 CE+PE Charts | 4 Option Analytics | 5 Option Chain */}
      <div className="p-1.5 overflow-x-auto">
        <div
          className={`h-[calc(100vh-208px)] min-h-[470px] grid gap-1.5 ${
            maximizedPanel
              ? 'grid-cols-1'
              : 'min-w-[1400px] grid-cols-[minmax(280px,1.1fr)_minmax(275px,1.1fr)_minmax(265px,1.05fr)_minmax(255px,0.95fr)_minmax(290px,1.15fr)]'
          }`}
        >
          {/* COLUMN 1: FULL DEPTH (Price Ladder & Market Depth) */}
          {(!maximizedPanel || maximizedPanel === 'LADDER') && (
            <div className="min-h-0 h-full flex flex-col rounded-[4px] overflow-hidden border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              {/* FlexLayout White Panel Tabbar */}
              <div className="h-8 px-1.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-2 shrink-0 select-none">
                <div className="flex items-center gap-1 min-w-0">
                  <GripVertical className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <div className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#F1F3F6] dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 min-w-0 max-w-[190px]">
                    <Link2 className="w-3 h-3 text-slate-500 dark:text-slate-400 shrink-0" />
                    <span
                      className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate"
                      title={`Full Depth · ${formatShortSymbol(selectedSymbol)}`}
                    >
                      Full Depth · {formatTabContract(selectedSymbol)}
                    </span>
                    <X className="w-3 h-3 text-slate-400 shrink-0" />
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0 text-slate-500 dark:text-slate-400">
                  {ceSymbol && !ceSymbol.endsWith('-INDEX') && peSymbol && !peSymbol.endsWith('-INDEX') && (
                    <div className="inline-flex items-center rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-0.5 text-[10px] font-semibold">
                      <button
                        type="button"
                        onClick={() => onSelectSymbol(ceSymbol)}
                        title={`Load Call (${formatTabContract(ceSymbol)}) in Full Depth`}
                        className={`px-1.5 py-0.5 rounded transition-colors cursor-pointer ${
                          isCeActive
                            ? 'bg-emerald-600 text-white'
                            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        CE
                      </button>
                      <button
                        type="button"
                        onClick={() => onSelectSymbol(peSymbol)}
                        title={`Load Put (${formatTabContract(peSymbol)}) in Full Depth`}
                        className={`px-1.5 py-0.5 rounded transition-colors cursor-pointer ${
                          isPeActive
                            ? 'bg-rose-600 text-white'
                            : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                        }`}
                      >
                        PE
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => toggleMaximize('LADDER')}
                    title={maximizedPanel === 'LADDER' ? 'Restore Panel' : 'Maximize Panel'}
                    className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-indigo-600 cursor-pointer"
                  >
                    {maximizedPanel === 'LADDER' ? (
                      <Minimize2 className="w-3.5 h-3.5" />
                    ) : (
                      <Maximize2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                  {maximizedPanel === 'LADDER' && (
                    <button
                      type="button"
                      onClick={() => setMaximizedPanel(null)}
                      title="Close Fullscreen"
                      className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-800 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
              <div className="flex-1 min-h-0">
                <PriceLadderPanel
                  mode={mode}
                  variant="optionx-scalper"
                  defaultFullDepth
                  defaultProduct={scalperPresets?.productType}
                  defaultLots={scalperPresets?.defaultLots}
                  brokerConnected={brokerConnected}
                  reloadTrigger={reloadTrigger}
                  symbol={selectedSymbol}
                  instrument={selectedInstrument}
                  quote={quotes[selectedSymbol]}
                  openOrders={snapshot.orders}
                  position={activePosition}
                  onSelectSymbol={onSelectSymbol}
                  onQuoteUpdate={onQuoteUpdate}
                  onPlaceLadderOrder={(params) =>
                    onPlaceOrder({
                      ...params,
                      source: 'LADDER',
                    })
                  }
                  onCancelOrder={onCancelOrder}
                  onCancelOrdersBySide={onCancelOrdersBySide}
                  onFlattenSymbol={onFlattenPosition}
                />
              </div>
            </div>
          )}

          {/* COLUMN 2: Full-Height TradingView-Styled Spot Index Chart */}
          {(!maximizedPanel || maximizedPanel === 'SPOT') && (
            <div className="min-h-0 h-full flex flex-col rounded-[4px] overflow-hidden border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              <div className="h-8 px-1.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-2 shrink-0 select-none">
                <div className="flex items-center gap-1 min-w-0">
                  <GripVertical className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <div className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#F1F3F6] dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 min-w-0">
                    <Link2 className="w-3 h-3 text-slate-500 dark:text-slate-400 shrink-0" />
                    <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
                      {spotInstrument ? spotInstrument.displayName : formatShortSymbol(spotSymbol)}
                    </span>
                    <X className="w-3 h-3 text-slate-400 shrink-0" />
                  </div>
                </div>
                <div className="flex items-center gap-0.5 shrink-0 text-slate-500 dark:text-slate-400">
                  <button
                    type="button"
                    onClick={() => toggleMaximize('SPOT')}
                    title={maximizedPanel === 'SPOT' ? 'Restore Panel' : 'Maximize Panel'}
                    className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-indigo-600 cursor-pointer"
                  >
                    {maximizedPanel === 'SPOT' ? (
                      <Minimize2 className="w-3.5 h-3.5" />
                    ) : (
                      <Maximize2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                  {maximizedPanel === 'SPOT' && (
                    <button
                      type="button"
                      onClick={() => setMaximizedPanel(null)}
                      title="Close Fullscreen"
                      className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-800 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
              <div className="flex-1 min-h-0">
                <ChartPanel
                  symbol={spotSymbol}
                  instrument={spotInstrument}
                  theme={theme}
                  timeframe={spotTf}
                  onChangeTimeframe={setSpotTf}
                  quote={quotes[spotSymbol]}
                  isIndexChart
                  variant="tradingview"
                  indexOptions={indexOptions}
                  expiries={expiries}
                  selectedExpiry={selectedExpiry}
                  onChangeIndex={onChangeIndex}
                  onChangeExpiry={onChangeExpiry}
                  onSelectSymbol={onSelectSymbol}
                  brokerConnected={brokerConnected}
                  reloadTrigger={reloadTrigger}
                />
              </div>
            </div>
          )}

          {/* COLUMN 3: Vertically Stacked CE (Top 50%) + PE (Bottom 50%) TradingView Charts */}
          {(!maximizedPanel || maximizedPanel === 'CE' || maximizedPanel === 'PE') && (
            <div className="min-h-0 h-full flex flex-col gap-1.5">
              {/* Top 50%: Call (CE) Chart */}
              {(!maximizedPanel || maximizedPanel === 'CE') && (
                <div className="flex-1 min-h-0 flex flex-col rounded-[4px] overflow-hidden border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
                  <div className="h-8 px-1.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-1.5 shrink-0 select-none">
                    <div className="flex items-center gap-1 min-w-0">
                      <GripVertical className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <button
                        type="button"
                        onClick={() => handleLoadInLadder(ceSymbol)}
                        title={
                          isCeActive
                            ? 'Call option is active in Price Ladder — click to refresh'
                            : 'Click to load Call option in Price Ladder'
                        }
                        className={`flex items-center gap-1 px-2 py-0.5 rounded border min-w-0 max-w-[165px] cursor-pointer transition-colors ${
                          isCeActive
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-700/70'
                            : 'bg-[#F1F3F6] dark:bg-slate-800 border-slate-200/70 dark:border-slate-700/70 hover:bg-slate-200/70'
                        }`}
                      >
                        <Link2
                          className={`w-3 h-3 shrink-0 ${
                            isCeActive ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500'
                          }`}
                        />
                        <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
                          {formatTabContract(ceSymbol)}
                        </span>
                      </button>
                    </div>
                    <div className="flex items-center gap-1 shrink-0 text-slate-500 dark:text-slate-400">
                      <button
                        type="button"
                        onClick={() => handleLoadInLadder(ceSymbol)}
                        title={
                          isCeActive
                            ? 'Call option is active in Price Ladder — click to refresh'
                            : 'Click to load Call option in Price Ladder'
                        }
                        className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold flex items-center gap-1 whitespace-nowrap cursor-pointer transition-colors ${
                          isCeActive
                            ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-700/70 dark:bg-emerald-950/50 dark:text-emerald-300'
                            : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:border-indigo-400 hover:text-indigo-600'
                        }`}
                      >
                        <ArrowRightLeft className="w-2.5 h-2.5 shrink-0" />
                        <span>{isCeActive ? 'In Ladder' : 'Ladder'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => toggleMaximize('CE')}
                        title={maximizedPanel === 'CE' ? 'Restore Panel' : 'Maximize Panel'}
                        className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-indigo-600 cursor-pointer"
                      >
                        {maximizedPanel === 'CE' ? (
                          <Minimize2 className="w-3.5 h-3.5" />
                        ) : (
                          <Maximize2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                      {maximizedPanel === 'CE' && (
                        <button
                          type="button"
                          onClick={() => setMaximizedPanel(null)}
                          title="Close Fullscreen"
                          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-800 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="flex-1 min-h-0">
                    <ChartPanel
                      symbol={ceSymbol}
                      instrument={ceInstrument}
                      theme={theme}
                      timeframe={ceTf}
                      onChangeTimeframe={setCeTf}
                      quote={quotes[ceSymbol]}
                      position={cePosition}
                      openOrders={snapshot.orders}
                      activeBrackets={snapshot.brackets}
                      variant="tradingview"
                      onChangeIndex={onChangeIndex}
                      onSelectSymbol={onSelectSymbol}
                      brokerConnected={brokerConnected}
                      reloadTrigger={reloadTrigger}
                      onLoadInLadder={() => handleLoadInLadder(ceSymbol)}
                      isInLadder={isCeActive}
                      optionSide="CE"
                      defaultProduct={scalperPresets?.productType}
                      defaultLots={scalperPresets?.defaultLots}
                      onQuickChartOrder={({ side, qty, product }) =>
                        onPlaceOrder({
                          symbol: ceSymbol,
                          side,
                          orderType: 'MARKET',
                          product,
                          qty,
                          price: 0,
                          triggerPrice: 0,
                          source: 'MANUAL',
                        })
                      }
                    />
                  </div>
                </div>
              )}

              {/* Bottom 50%: Put (PE) Chart */}
              {(!maximizedPanel || maximizedPanel === 'PE') && (
                <div className="flex-1 min-h-0 flex flex-col rounded-[4px] overflow-hidden border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
                  <div className="h-8 px-1.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-1.5 shrink-0 select-none">
                    <div className="flex items-center gap-1 min-w-0">
                      <GripVertical className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <button
                        type="button"
                        onClick={() => handleLoadInLadder(peSymbol)}
                        title={
                          isPeActive
                            ? 'Put option is active in Price Ladder — click to refresh'
                            : 'Click to load Put option in Price Ladder'
                        }
                        className={`flex items-center gap-1 px-2 py-0.5 rounded border min-w-0 max-w-[165px] cursor-pointer transition-colors ${
                          isPeActive
                            ? 'bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-700/70'
                            : 'bg-[#F1F3F6] dark:bg-slate-800 border-slate-200/70 dark:border-slate-700/70 hover:bg-slate-200/70'
                        }`}
                      >
                        <Link2
                          className={`w-3 h-3 shrink-0 ${
                            isPeActive ? 'text-rose-600 dark:text-rose-400' : 'text-slate-500'
                          }`}
                        />
                        <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
                          {formatTabContract(peSymbol)}
                        </span>
                      </button>
                    </div>
                    <div className="flex items-center gap-1 shrink-0 text-slate-500 dark:text-slate-400">
                      <button
                        type="button"
                        onClick={() => handleLoadInLadder(peSymbol)}
                        title={
                          isPeActive
                            ? 'Put option is active in Price Ladder — click to refresh'
                            : 'Click to load Put option in Price Ladder'
                        }
                        className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold flex items-center gap-1 whitespace-nowrap cursor-pointer transition-colors ${
                          isPeActive
                            ? 'border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-700/70 dark:bg-rose-950/50 dark:text-rose-300'
                            : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:border-indigo-400 hover:text-indigo-600'
                        }`}
                      >
                        <ArrowRightLeft className="w-2.5 h-2.5 shrink-0" />
                        <span>{isPeActive ? 'In Ladder' : 'Ladder'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => toggleMaximize('PE')}
                        title={maximizedPanel === 'PE' ? 'Restore Panel' : 'Maximize Panel'}
                        className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-indigo-600 cursor-pointer"
                      >
                        {maximizedPanel === 'PE' ? (
                          <Minimize2 className="w-3.5 h-3.5" />
                        ) : (
                          <Maximize2 className="w-3.5 h-3.5" />
                        )}
                      </button>
                      {maximizedPanel === 'PE' && (
                        <button
                          type="button"
                          onClick={() => setMaximizedPanel(null)}
                          title="Close Fullscreen"
                          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-800 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="flex-1 min-h-0">
                    <ChartPanel
                      symbol={peSymbol}
                      instrument={peInstrument}
                      theme={theme}
                      timeframe={peTf}
                      onChangeTimeframe={setPeTf}
                      quote={quotes[peSymbol]}
                      position={pePosition}
                      openOrders={snapshot.orders}
                      activeBrackets={snapshot.brackets}
                      variant="tradingview"
                      onChangeIndex={onChangeIndex}
                      onSelectSymbol={onSelectSymbol}
                      brokerConnected={brokerConnected}
                      reloadTrigger={reloadTrigger}
                      onLoadInLadder={() => handleLoadInLadder(peSymbol)}
                      isInLadder={isPeActive}
                      optionSide="PE"
                      defaultProduct={scalperPresets?.productType}
                      defaultLots={scalperPresets?.defaultLots}
                      onQuickChartOrder={({ side, qty, product }) =>
                        onPlaceOrder({
                          symbol: peSymbol,
                          side,
                          orderType: 'MARKET',
                          product,
                          qty,
                          price: 0,
                          triggerPrice: 0,
                          source: 'MANUAL',
                        })
                      }
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {/* COLUMN 4: Option Analytics */}
          {(!maximizedPanel || maximizedPanel === 'ANALYTICS') && (
            <div className="min-h-0 h-full flex flex-col rounded-[4px] overflow-hidden border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              <div className="h-8 px-1.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-2 shrink-0 select-none">
                <div className="flex items-center gap-1 min-w-0">
                  <GripVertical className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <div className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#F1F3F6] dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 min-w-0">
                    <Link2 className="w-3 h-3 text-slate-500 dark:text-slate-400 shrink-0" />
                    <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
                      Option Analytics
                    </span>
                    <X className="w-3 h-3 text-slate-400 shrink-0" />
                  </div>
                </div>
                <div className="flex items-center gap-0.5 shrink-0 text-slate-500 dark:text-slate-400">
                  <button
                    type="button"
                    onClick={() => toggleMaximize('ANALYTICS')}
                    title={maximizedPanel === 'ANALYTICS' ? 'Restore Panel' : 'Maximize Panel'}
                    className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-indigo-600 cursor-pointer"
                  >
                    {maximizedPanel === 'ANALYTICS' ? (
                      <Minimize2 className="w-3.5 h-3.5" />
                    ) : (
                      <Maximize2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                  {maximizedPanel === 'ANALYTICS' && (
                    <button
                      type="button"
                      onClick={() => setMaximizedPanel(null)}
                      title="Close Fullscreen"
                      className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-800 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
              <div className="flex-1 min-h-0">
                <OptionAnalyticsPanel
                  underlying={activeUnderlying}
                  expiry={selectedExpiry || selectedInstrument?.expiry}
                  spotQuote={quotes[spotSymbol]}
                  ceSymbol={ceSymbol}
                  peSymbol={peSymbol}
                  quotes={quotes}
                  brokerConnected={brokerConnected}
                  reloadTrigger={reloadTrigger}
                  onSelectSymbol={onSelectSymbol}
                />
              </div>
            </div>
          )}

          {/* COLUMN 5: Option Chain (Auto-synced to Column 2 Index Chart) */}
          {(!maximizedPanel || maximizedPanel === 'CHAIN') && (
            <div className="min-h-0 h-full flex flex-col rounded-[4px] overflow-hidden border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
              <div className="h-8 px-1.5 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 flex items-center justify-between gap-2 shrink-0 select-none">
                <div className="flex items-center gap-1 min-w-0">
                  <GripVertical className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <div className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#F1F3F6] dark:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 min-w-0">
                    <Link2 className="w-3 h-3 text-indigo-600 dark:text-indigo-400 shrink-0" />
                    <span className="text-[11px] font-medium text-slate-700 dark:text-slate-200 truncate">
                      {activeUnderlying} Option Chain
                    </span>
                    <X className="w-3 h-3 text-slate-400 shrink-0" />
                  </div>
                </div>
                <div className="flex items-center gap-0.5 shrink-0 text-slate-500 dark:text-slate-400">
                  <button
                    type="button"
                    onClick={() => toggleMaximize('CHAIN')}
                    title={maximizedPanel === 'CHAIN' ? 'Restore Panel' : 'Maximize Panel'}
                    className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-indigo-600 cursor-pointer"
                  >
                    {maximizedPanel === 'CHAIN' ? (
                      <Minimize2 className="w-3.5 h-3.5" />
                    ) : (
                      <Maximize2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                  {maximizedPanel === 'CHAIN' && (
                    <button
                      type="button"
                      onClick={() => setMaximizedPanel(null)}
                      title="Close Fullscreen"
                      className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-800 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>
              <div className="flex-1 min-h-0">
                <ScalperOptionChainPanel
                  mode={mode}
                  underlying={activeUnderlying}
                  isVixSelected={isVixChart}
                  spotQuote={quotes[spotSymbol]}
                  selectedSymbol={selectedSymbol}
                  ceSymbol={ceSymbol}
                  peSymbol={peSymbol}
                  selectedExpiry={selectedExpiry}
                  brokerConnected={brokerConnected}
                  reloadTrigger={reloadTrigger}
                  onChangeExpiry={onChangeExpiry}
                  defaultProduct={scalperPresets?.productType}
                  defaultLots={scalperPresets?.defaultLots}
                  quotes={quotes}
                  onSelectSymbol={onSelectSymbol}
                  onQuickOrder={({ symbol, side, qty, product }) =>
                    onPlaceOrder({
                      symbol,
                      side,
                      orderType: 'MARKET',
                      product,
                      qty,
                      price: 0,
                      triggerPrice: 0,
                      source: 'MANUAL',
                    })
                  }
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* QUICK CE / INDEX G&L / PE SCALPING EXECUTION BAR (Below Charts, Above Orders/Positions Tabs) */}
      <ScalperQuickTradeBar
        mode={mode}
        underlying={activeUnderlying}
        spotSymbol={spotSymbol}
        ceSymbol={ceSymbol}
        peSymbol={peSymbol}
        selectedExpiry={selectedExpiry}
        indexOptions={indexOptions}
        ceInstrument={ceInstrument}
        peInstrument={peInstrument}
        quotes={quotes}
        unrealizedPnl={unrealizedPnl}
        scalperPresets={scalperPresets}
        onSelectSymbol={onSelectSymbol}
        onChangeIndex={onChangeIndex}
        onPlaceOrder={onPlaceOrder}
        onNotify={onNotify}
      />

      {/* LOWER MULTI-SECTION ORDER & POSITION MANAGEMENT AREA (#table-order-components) */}
      <div id="table-order-components" className="px-2 pb-6 pt-1 space-y-3">
        {/* Top Segmented Section Filter & Per-Page Control */}
        <div className="flex flex-wrap items-center justify-between gap-2 ox-surface border ox-border rounded-md px-3 py-2">
          <div className="flex items-center gap-1 overflow-x-auto">
            {(
              [
                ['ALL', 'All'],
                ['OPEN_ORDERS', `Open Orders (${openOrdersAll.length})`],
                ['EXECUTED_ORDERS', `Executed Orders (${completedOrders.length})`],
                ['POSITIONS', `Positions (${openPositions.length})`],
                ['LOGS', 'Logs'],
              ] as Array<[SectionFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setSectionFilter(key)}
                className={`px-3 py-1 rounded text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  sectionFilter === key
                    ? 'bg-indigo-600 text-white'
                    : 'ox-muted hover:text-indigo-500 hover:bg-indigo-500/10'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {mode === 'LIVE' && (
              <button
                type="button"
                onClick={onReconcileLive}
                className="px-2.5 py-1 rounded border border-indigo-500/40 bg-indigo-500/10 text-indigo-500 hover:bg-indigo-600 hover:text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Reconcile</span>
              </button>
            )}
            <select
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
              className="px-2.5 py-1 rounded border ox-input text-[11px] font-mono font-semibold"
            >
              <option value={10}>10 PER PAGE</option>
              <option value={25}>25 PER PAGE</option>
              <option value={50}>50 PER PAGE</option>
            </select>
          </div>
        </div>

        {/* SECTION 1: MANAGE POSITIONS */}
        {showPositionsSection && (
          <section className="ox-surface border ox-border rounded-md overflow-hidden">
            {/* Positions Header + Sub-Tabs + Hide Closed */}
            <div className="px-3 pt-2.5 border-b ox-border ox-surface-alt flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-4 overflow-x-auto">
                <h2 className="text-xs font-bold tracking-wide ox-text whitespace-nowrap pb-2">
                  MANAGE POSITIONS
                </h2>
                <div className="flex items-center gap-1">
                  {(
                    [
                      ['POSITIONS', 'Positions'],
                      ['ADJUSTMENTS', 'Adjustments'],
                      ['SET_SL_TARGET', 'Set SL & Target'],
                      ['STRATEGIES', 'Strategies'],
                      ['PROFIT_PROTECTION', 'Profit Protection'],
                      ['AUTOMATIONS', 'Automations'],
                    ] as Array<[PositionSubTab, string]>
                  ).map(([tabId, label]) => (
                    <button
                      key={tabId}
                      type="button"
                      onClick={() => setPosSubTab(tabId)}
                      className={`px-2.5 pb-2 pt-0.5 text-[11px] font-semibold border-b-2 whitespace-nowrap cursor-pointer ${
                        posSubTab === tabId
                          ? 'border-indigo-600 text-indigo-600 dark:text-indigo-400'
                          : 'border-transparent ox-muted hover:text-indigo-500'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex items-center gap-1.5 text-[11px] ox-muted pb-2 cursor-pointer whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={hideClosed}
                  onChange={(e) => setHideClosed(e.target.checked)}
                  className="accent-indigo-600"
                />
                <span>Hide Closed</span>
              </label>
            </div>

            {/* Positions Action Toolbar: [Payoff] [Profit Protection] [Live P&L] [Exit] | Current MTM */}
            <div className="px-3 py-2 border-b ox-border flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={onSwitchToFullDesk}
                  className="px-2.5 py-1 rounded border ox-border ox-surface-alt hover:border-indigo-500 ox-text text-[11px] font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  <TrendingUp className="w-3.5 h-3.5 text-indigo-500" />
                  <span>Payoff</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const next = !profitProtection;
                    if (next) peakMtmRef.current = totalDayMtm;
                    setProfitProtection(next);
                    if (next) setPosSubTab('PROFIT_PROTECTION');
                    onNotify(
                      next
                        ? `MTM Profit Protection armed (${mode}).`
                        : 'MTM Profit Protection turned off.',
                      'info',
                    );
                  }}
                  className={`px-2.5 py-1 rounded border text-[11px] font-semibold flex items-center gap-1.5 cursor-pointer ${
                    profitProtection
                      ? 'border-emerald-500 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                      : 'ox-border ox-surface-alt ox-text hover:border-indigo-500'
                  }`}
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Profit Protection {profitProtection ? 'ON' : ''}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowLivePnlCard((v) => !v)}
                  className={`px-2.5 py-1 rounded border text-[11px] font-semibold flex items-center gap-1.5 cursor-pointer ${
                    showLivePnlCard
                      ? 'border-indigo-500 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400'
                      : 'ox-border ox-surface-alt ox-text hover:border-indigo-500'
                  }`}
                >
                  <Activity className="w-3.5 h-3.5" />
                  <span>Live P&amp;L</span>
                </button>
                <button
                  type="button"
                  disabled={openPositions.length === 0}
                  onClick={() => onExitAllPositions('Scalper Exit All')}
                  className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Exit ({openPositions.length})</span>
                </button>
              </div>

              <div className="flex items-center gap-2 font-mono tabular-nums">
                <span className="text-[11px] ox-muted font-sans">Current MTM</span>
                <strong
                  className={`text-sm font-bold ${
                    totalDayMtm >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
                  }`}
                >
                  {formatSignedInr(totalDayMtm)}
                </strong>
              </div>
            </div>

            {/* Optional Live P&L Breakdown Strip */}
            {showLivePnlCard && (
              <div className="px-3 py-2 border-b ox-border ox-surface-alt flex flex-wrap items-center gap-6 text-xs font-mono tabular-nums">
                <div>
                  <span className="ox-muted font-sans mr-2">Realized P&amp;L:</span>
                  <strong className={realizedPnl >= 0 ? 'text-emerald-500' : 'text-rose-500'}>
                    {formatSignedInr(realizedPnl)}
                  </strong>
                </div>
                <div>
                  <span className="ox-muted font-sans mr-2">Unrealized P&amp;L:</span>
                  <strong className={unrealizedPnl >= 0 ? 'text-emerald-500' : 'text-rose-500'}>
                    {formatSignedInr(unrealizedPnl)}
                  </strong>
                </div>
                <div>
                  <span className="ox-muted font-sans mr-2">Open Positions:</span>
                  <strong className="ox-text">{openPositions.length}</strong>
                </div>
                <div>
                  <span className="ox-muted font-sans mr-2">Available Funds:</span>
                  <strong className="ox-text">
                    {formatInr(
                      mode === 'PAPER'
                        ? snapshot.paperAccount.availableCash
                        : (snapshot.brokerStatus.liveFunds?.availableBalance ?? 0),
                      0,
                    )}
                  </strong>
                </div>
              </div>
            )}

            {/* Profit Protection Config Strip */}
            {(profitProtection || posSubTab === 'PROFIT_PROTECTION') && (
              <div className="px-3 py-2 border-b ox-border bg-indigo-500/5 flex flex-wrap items-center gap-4 text-[11px] font-mono">
                <label className="flex items-center gap-1.5 ox-text font-sans">
                  <span>MTM Target ₹</span>
                  <input
                    type="number"
                    step={1000}
                    value={mtmTarget}
                    onChange={(e) => setMtmTarget(Number(e.target.value))}
                    className="w-24 px-2 py-0.5 rounded border ox-input font-mono text-right"
                  />
                </label>
                <label className="flex items-center gap-1.5 ox-text font-sans">
                  <span>MTM SL ₹</span>
                  <input
                    type="number"
                    step={1000}
                    value={mtmSl}
                    onChange={(e) => setMtmSl(Number(e.target.value))}
                    className="w-24 px-2 py-0.5 rounded border ox-input font-mono text-right"
                  />
                </label>
                <label className="flex items-center gap-1.5 ox-text font-sans">
                  <span>For every +₹</span>
                  <input
                    type="number"
                    min={100}
                    step={100}
                    value={trailStepIncr}
                    onChange={(e) => setTrailStepIncr(Number(e.target.value))}
                    className="w-20 px-2 py-0.5 rounded border ox-input font-mono text-right"
                  />
                </label>
                <label className="flex items-center gap-1.5 ox-text font-sans">
                  <span>Trail SL by ₹</span>
                  <input
                    type="number"
                    min={50}
                    step={50}
                    value={trailSlMove}
                    onChange={(e) => setTrailSlMove(Number(e.target.value))}
                    className="w-20 px-2 py-0.5 rounded border ox-input font-mono text-right"
                  />
                </label>
              </div>
            )}

            {/* Positions Table or Sub-Tab View */}
            {posSubTab === 'AUTOMATIONS' ? (
              <div className="p-4 text-xs ox-muted flex items-center justify-between">
                <span>
                  Active conditional algo rules: <strong className="ox-text">{snapshot.algoRules.filter((r) => r.active).length}</strong>{' '}
                  · Active brackets/OCO: <strong className="ox-text">{snapshot.brackets.filter((b) => b.status === 'ARMED' || b.status === 'ACTIVE').length}</strong>
                </span>
                <button
                  type="button"
                  onClick={onSwitchToFullDesk}
                  className="px-3 py-1 rounded bg-indigo-600 text-white font-semibold cursor-pointer"
                >
                  Configure in Full Desk
                </button>
              </div>
            ) : posSubTab === 'STRATEGIES' ? (
              <div className="p-4 text-xs ox-muted flex items-center justify-between">
                <span>
                  Open multi-leg strategy builder and payoff chart in the Full Desk view.
                </span>
                <button
                  type="button"
                  onClick={onSwitchToFullDesk}
                  className="px-3 py-1 rounded bg-indigo-600 text-white font-semibold cursor-pointer"
                >
                  Open Strategy Builder
                </button>
              </div>
            ) : visiblePositions.length === 0 ? (
              <div className="py-8 text-center text-xs ox-muted">
                No open positions yet. Click any bid/ask row on the Price Ladder or Buy/Sell MKT to scalp.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
                  <thead className="ox-surface-alt ox-muted border-b ox-border">
                    <tr>
                      <th className="py-2 px-3 text-left font-medium">Trade Instrument</th>
                      <th className="py-2 px-2 text-left font-medium">Product Type</th>
                      <th className="py-2 px-2 text-right font-medium">Lots</th>
                      <th className="py-2 px-2 text-right font-medium">Quantity</th>
                      <th className="py-2 px-2 text-right font-medium">Avg Price</th>
                      <th className="py-2 px-2 text-right font-medium">LTP</th>
                      <th className="py-2 px-2 text-right font-medium">P &amp; L</th>
                      {posSubTab === 'SET_SL_TARGET' && (
                        <th className="py-2 px-2 text-center font-medium">SL / Target Exit</th>
                      )}
                      <th className="py-2 px-3 text-right font-medium">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visiblePositions.slice(0, pageSize).map((pos) => {
                      const draft = slTargetDrafts[pos.id] ?? { sl: '', target: '' };
                      return (
                        <tr key={pos.id} className="border-b ox-border hover:bg-indigo-500/5">
                          <td className="py-2 px-3">
                            <button
                              type="button"
                              onClick={() => onSelectSymbol(pos.symbol)}
                              className="font-semibold ox-text hover:text-indigo-500 cursor-pointer"
                            >
                              {formatShortSymbol(pos.symbol)}
                            </button>
                            <span className="ml-1.5 text-[9px] ox-muted">{pos.exchange}</span>
                          </td>
                          <td className="py-2 px-2 ox-muted">
                            {pos.product === 'INTRADAY'
                              ? 'MIS'
                              : pos.product === 'MARGIN'
                                ? 'NRML'
                                : 'CNC'}
                          </td>
                          <td className="py-2 px-2 text-right ox-text">
                            {getLotCount(pos.symbol, pos.netQty)}
                          </td>
                          <td
                            className={`py-2 px-2 text-right font-bold ${
                              pos.netQty > 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : pos.netQty < 0
                                  ? 'text-rose-600 dark:text-rose-400'
                                  : 'ox-muted'
                            }`}
                          >
                            {pos.netQty > 0 ? `+${pos.netQty}` : pos.netQty}
                          </td>
                          <td className="py-2 px-2 text-right ox-text">
                            {formatPrice(pos.avgPrice)}
                          </td>
                          <td className="py-2 px-2 text-right ox-text">
                            {formatPrice(quotes[pos.symbol]?.ltp ?? pos.ltp)}
                          </td>
                          <td
                            className={`py-2 px-2 text-right font-bold ${
                              pos.dayMtm >= 0
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : 'text-rose-600 dark:text-rose-400'
                            }`}
                          >
                            {formatSignedInr(pos.dayMtm)}
                          </td>
                          {posSubTab === 'SET_SL_TARGET' && (
                            <td className="py-2 px-2">
                              {pos.netQty !== 0 ? (
                                <div className="flex items-center justify-center gap-1">
                                  <input
                                    type="number"
                                    step={0.05}
                                    placeholder="SL"
                                    value={draft.sl}
                                    onChange={(e) =>
                                      setSlTargetDrafts((prev) => ({
                                        ...prev,
                                        [pos.id]: { ...draft, sl: e.target.value },
                                      }))
                                    }
                                    className="w-16 px-1.5 py-0.5 rounded border ox-input text-right text-[10px]"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const trig = Number(draft.sl);
                                      if (!trig || trig <= 0) return;
                                      onPlaceOrder({
                                        symbol: pos.symbol,
                                        side: pos.netQty > 0 ? 'SELL' : 'BUY',
                                        orderType: 'SL-M',
                                        product: pos.product,
                                        qty: Math.abs(pos.netQty),
                                        price: 0,
                                        triggerPrice: trig,
                                        source: 'MANUAL',
                                      });
                                    }}
                                    className="px-1.5 py-0.5 rounded bg-rose-600 text-white text-[9px] font-sans font-semibold cursor-pointer"
                                  >
                                    Set SL
                                  </button>
                                  <input
                                    type="number"
                                    step={0.05}
                                    placeholder="Tgt"
                                    value={draft.target}
                                    onChange={(e) =>
                                      setSlTargetDrafts((prev) => ({
                                        ...prev,
                                        [pos.id]: { ...draft, target: e.target.value },
                                      }))
                                    }
                                    className="w-16 px-1.5 py-0.5 rounded border ox-input text-right text-[10px]"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const lim = Number(draft.target);
                                      if (!lim || lim <= 0) return;
                                      onPlaceOrder({
                                        symbol: pos.symbol,
                                        side: pos.netQty > 0 ? 'SELL' : 'BUY',
                                        orderType: 'LIMIT',
                                        product: pos.product,
                                        qty: Math.abs(pos.netQty),
                                        price: lim,
                                        triggerPrice: 0,
                                        source: 'MANUAL',
                                      });
                                    }}
                                    className="px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[9px] font-sans font-semibold cursor-pointer"
                                  >
                                    Set Tgt
                                  </button>
                                </div>
                              ) : (
                                <span className="ox-muted block text-center">—</span>
                              )}
                            </td>
                          )}
                          <td className="py-2 px-3 text-right">
                            {pos.netQty !== 0 ? (
                              <div className="inline-flex items-center gap-1.5">
                                {posSubTab === 'ADJUSTMENTS' && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const lot = Math.max(
                                        1,
                                        instrumentMap[pos.symbol]?.lotSize ?? 75,
                                      );
                                      onPlaceOrder({
                                        symbol: pos.symbol,
                                        side: pos.netQty > 0 ? 'BUY' : 'SELL',
                                        orderType: 'MARKET',
                                        product: pos.product,
                                        qty: lot,
                                        price: 0,
                                        triggerPrice: 0,
                                        source: 'MANUAL',
                                      });
                                    }}
                                    className="px-2 py-0.5 text-[10px] font-sans font-semibold rounded border border-emerald-500/40 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-600 hover:text-white cursor-pointer"
                                  >
                                    +1 Lot
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => onFlattenPosition(pos.symbol, pos.product, 0.5)}
                                  className="px-2 py-0.5 text-[10px] font-sans font-semibold rounded border ox-border ox-muted hover:text-indigo-500 cursor-pointer"
                                >
                                  50%
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onFlattenPosition(pos.symbol, pos.product, 1)}
                                  className="px-2 py-0.5 text-[10px] font-sans font-semibold rounded bg-rose-500/15 border border-rose-500/40 text-rose-500 hover:bg-rose-600 hover:text-white cursor-pointer"
                                >
                                  Exit
                                </button>
                              </div>
                            ) : (
                              <span className="text-[10px] ox-muted">Closed</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* SECTION 2: OPEN ORDERS */}
        {showOpenOrdersSection && (
          <section className="ox-surface border ox-border rounded-md overflow-hidden">
            <div className="px-3 pt-2.5 border-b ox-border ox-surface-alt flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-4 overflow-x-auto">
                <h2 className="text-xs font-bold tracking-wide ox-text whitespace-nowrap pb-2">
                  OPEN ORDERS
                </h2>
                <div className="flex items-center gap-1">
                  {(
                    [
                      ['LADDER', `Price Ladder (${ladderOpenOrders.length})`],
                      ['LADDER_XY', 'Price Ladder XY (0)'],
                      ['SPREAD', 'Spread Ladder (0)'],
                      ['AUTO_SPREADER', 'Auto Spreader (0)'],
                      ['ALGO', `Algo Orders (${algoOpenOrders.length})`],
                    ] as Array<[OpenOrderSubTab, string]>
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setOpenOrderSubTab(id)}
                      className={`px-2.5 pb-2 pt-0.5 text-[11px] font-semibold border-b-2 whitespace-nowrap cursor-pointer ${
                        openOrderSubTab === id
                          ? 'border-indigo-600 text-indigo-600 dark:text-indigo-400'
                          : 'border-transparent ox-muted hover:text-indigo-500'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2 pb-2">
                <div className="relative w-44">
                  <Search className="w-3.5 h-3.5 ox-muted absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={openOrderSearch}
                    onChange={(e) => setOpenOrderSearch(e.target.value)}
                    placeholder="Search open orders..."
                    className="w-full pl-7 pr-2 py-1 text-[11px] rounded border ox-input focus:outline-none focus:border-indigo-500"
                  />
                </div>
              </div>
            </div>

            {/* Inline Order Modify Bar */}
            {editingOrder && (
              <div className="px-3 py-1.5 bg-indigo-500/10 border-b border-indigo-500/30 flex flex-wrap items-center justify-between gap-2 text-xs font-mono">
                <span className="text-indigo-600 dark:text-indigo-300 font-semibold">
                  Modify {editingOrder.orderTag} ({formatShortSymbol(editingOrder.symbol)})
                </span>
                <div className="flex items-center gap-2">
                  <label className="text-[10px] ox-text flex items-center gap-1">
                    Qty
                    <input
                      type="number"
                      value={editQty}
                      onChange={(e) => setEditQty(Number(e.target.value))}
                      className="w-16 px-1.5 py-0.5 rounded border ox-input"
                    />
                  </label>
                  <label className="text-[10px] ox-text flex items-center gap-1">
                    Price
                    <input
                      type="number"
                      step={0.05}
                      value={editPrice}
                      onChange={(e) => setEditPrice(Number(e.target.value))}
                      className="w-20 px-1.5 py-0.5 rounded border ox-input"
                    />
                  </label>
                  <label className="text-[10px] ox-text flex items-center gap-1">
                    Trigger
                    <input
                      type="number"
                      step={0.05}
                      value={editTrigger}
                      onChange={(e) => setEditTrigger(Number(e.target.value))}
                      className="w-20 px-1.5 py-0.5 rounded border ox-input"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      onModifyOrder(editingOrder.id, editPrice, editTrigger, editQty);
                      setEditingOrder(null);
                    }}
                    className="px-2.5 py-0.5 rounded bg-indigo-600 text-white text-[11px] font-sans font-semibold cursor-pointer"
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingOrder(null)}
                    className="px-2 py-0.5 rounded border ox-border ox-muted text-[11px] font-sans cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {filteredOpenOrders.length === 0 ? (
              <div className="py-7 text-center text-xs ox-muted">
                No working open orders in this queue.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
                  <thead className="ox-surface-alt ox-muted border-b ox-border">
                    <tr>
                      <th className="py-2 px-3 text-left font-medium">Time</th>
                      <th className="py-2 px-2 text-left font-medium">Order Id</th>
                      <th className="py-2 px-2 text-left font-medium">Exchange Id</th>
                      <th className="py-2 px-2 text-left font-medium">Type</th>
                      <th className="py-2 px-2 text-left font-medium">Trade Instrument</th>
                      <th className="py-2 px-2 text-left font-medium">Product</th>
                      <th className="py-2 px-2 text-left font-medium">Order Type</th>
                      <th className="py-2 px-2 text-right font-medium">Lots</th>
                      <th className="py-2 px-2 text-right font-medium">Quantity</th>
                      <th className="py-2 px-2 text-right font-medium">Price</th>
                      <th className="py-2 px-2 text-right font-medium">Trigger</th>
                      <th className="py-2 px-2 text-right font-medium">LTP</th>
                      <th className="py-2 px-3 text-right font-medium">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredOpenOrders.map((ord) => (
                      <tr key={ord.id} className="border-b ox-border hover:bg-indigo-500/5">
                        <td className="py-2 px-3 ox-muted">{formatTimeIst(ord.createdAt)}</td>
                        <td className="py-2 px-2 ox-muted">{ord.orderTag}</td>
                        <td className="py-2 px-2 ox-muted">{ord.brokerOrderId || 'LOCAL'}</td>
                        <td
                          className={`py-2 px-2 font-bold ${
                            ord.side === 'BUY' ? 'text-emerald-500' : 'text-rose-500'
                          }`}
                        >
                          {ord.side}
                        </td>
                        <td className="py-2 px-2">
                          <button
                            type="button"
                            onClick={() => onSelectSymbol(ord.symbol)}
                            className="font-semibold ox-text hover:text-indigo-500 cursor-pointer"
                          >
                            {formatShortSymbol(ord.symbol)}
                          </button>
                        </td>
                        <td className="py-2 px-2 ox-muted">
                          {ord.product === 'INTRADAY' ? 'MIS' : ord.product === 'MARGIN' ? 'NRML' : 'CNC'}
                        </td>
                        <td className="py-2 px-2 ox-text">{ord.orderType}</td>
                        <td className="py-2 px-2 text-right ox-text">
                          {getLotCount(ord.symbol, ord.qty)}
                        </td>
                        <td className="py-2 px-2 text-right ox-text">
                          {ord.filledQty}/{ord.qty}
                        </td>
                        <td className="py-2 px-2 text-right ox-text">
                          {ord.price > 0 ? formatPrice(ord.price) : 'MKT'}
                        </td>
                        <td className="py-2 px-2 text-right ox-muted">
                          {ord.triggerPrice > 0 ? formatPrice(ord.triggerPrice) : '—'}
                        </td>
                        <td className="py-2 px-2 text-right ox-text">
                          {quotes[ord.symbol] ? formatPrice(quotes[ord.symbol].ltp) : '—'}
                        </td>
                        <td className="py-2 px-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingOrder(ord);
                                setEditPrice(ord.price);
                                setEditTrigger(ord.triggerPrice);
                                setEditQty(ord.qty);
                              }}
                              title="Modify Order"
                              className="p-0.5 ox-muted hover:text-indigo-500 cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onCancelOrder(ord.id)}
                              title="Cancel Order"
                              className="p-0.5 ox-muted hover:text-rose-500 cursor-pointer"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* SECTION 3: EXECUTED ORDERS */}
        {showExecutedSection && (
          <section className="ox-surface border ox-border rounded-md overflow-hidden">
            <div className="px-3 pt-2.5 border-b ox-border ox-surface-alt flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-4 overflow-x-auto">
                <h2 className="text-xs font-bold tracking-wide ox-text whitespace-nowrap pb-2">
                  EXECUTED ORDERS
                </h2>
                <div className="flex items-center gap-1">
                  {(
                    [
                      ['COMPLETED', `Completed (${completedOrders.length})`],
                      ['REJECTED', `Rejected (${rejectedOrders.length})`],
                      ['CANCELLED', `Cancelled (${cancelledOrders.length})`],
                    ] as Array<[ExecutedSubTab, string]>
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setExecSubTab(id)}
                      className={`px-2.5 pb-2 pt-0.5 text-[11px] font-semibold border-b-2 whitespace-nowrap cursor-pointer ${
                        execSubTab === id
                          ? 'border-indigo-600 text-indigo-600 dark:text-indigo-400'
                          : 'border-transparent ox-muted hover:text-indigo-500'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2 pb-2">
                <div className="relative w-44">
                  <Search className="w-3.5 h-3.5 ox-muted absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={execSearch}
                    onChange={(e) => setExecSearch(e.target.value)}
                    placeholder="Search executed..."
                    className="w-full pl-7 pr-2 py-1 text-[11px] rounded border ox-input focus:outline-none focus:border-indigo-500"
                  />
                </div>
                <button
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      `strikex_executed_${execSubTab.toLowerCase()}.csv`,
                      [
                        'Time',
                        'OrderId',
                        'ExchangeOrderId',
                        'Side',
                        'Symbol',
                        'Product',
                        'OrderType',
                        'Qty',
                        'AvgPrice',
                        'Status',
                      ],
                      filteredExecutedOrders.map((o) => [
                        formatTimeIst(o.updatedAt),
                        o.orderTag,
                        o.brokerOrderId || 'LOCAL',
                        o.side,
                        o.symbol,
                        o.product,
                        o.orderType,
                        o.qty,
                        o.avgFillPrice || o.price,
                        o.status,
                      ]),
                    )
                  }
                  className="px-2.5 py-1 rounded border ox-border ox-surface hover:border-indigo-500 ox-text text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>CSV</span>
                </button>
              </div>
            </div>

            {filteredExecutedOrders.length === 0 ? (
              <div className="py-7 text-center text-xs ox-muted">
                No {execSubTab.toLowerCase()} orders recorded yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
                  <thead className="ox-surface-alt ox-muted border-b ox-border">
                    <tr>
                      <th className="py-2 px-3 text-left font-medium">Time</th>
                      <th className="py-2 px-2 text-left font-medium">Order Id</th>
                      <th className="py-2 px-2 text-left font-medium">Exchange Id</th>
                      <th className="py-2 px-2 text-left font-medium">Type</th>
                      <th className="py-2 px-2 text-left font-medium">Trade Instrument</th>
                      <th className="py-2 px-2 text-left font-medium">Product</th>
                      <th className="py-2 px-2 text-left font-medium">Order Type</th>
                      <th className="py-2 px-2 text-right font-medium">Lots</th>
                      <th className="py-2 px-2 text-right font-medium">Quantity</th>
                      <th className="py-2 px-2 text-right font-medium">Avg Price</th>
                      <th className="py-2 px-2 text-left font-medium">Status</th>
                      <th className="py-2 px-3 text-left font-medium">Remarks</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredExecutedOrders.map((ord) => (
                      <tr key={ord.id} className="border-b ox-border hover:bg-indigo-500/5">
                        <td className="py-2 px-3 ox-muted">{formatTimeIst(ord.updatedAt)}</td>
                        <td className="py-2 px-2 ox-muted">{ord.orderTag}</td>
                        <td className="py-2 px-2 ox-muted">{ord.brokerOrderId || 'LOCAL'}</td>
                        <td
                          className={`py-2 px-2 font-bold ${
                            ord.side === 'BUY' ? 'text-emerald-500' : 'text-rose-500'
                          }`}
                        >
                          {ord.side}
                        </td>
                        <td className="py-2 px-2 font-semibold ox-text">
                          {formatShortSymbol(ord.symbol)}
                        </td>
                        <td className="py-2 px-2 ox-muted">
                          {ord.product === 'INTRADAY' ? 'MIS' : ord.product === 'MARGIN' ? 'NRML' : 'CNC'}
                        </td>
                        <td className="py-2 px-2 ox-text">{ord.orderType}</td>
                        <td className="py-2 px-2 text-right ox-text">
                          {getLotCount(ord.symbol, ord.qty)}
                        </td>
                        <td className="py-2 px-2 text-right ox-text">
                          {ord.filledQty}/{ord.qty}
                        </td>
                        <td className="py-2 px-2 text-right ox-text">
                          {ord.avgFillPrice > 0
                            ? `₹${formatPrice(ord.avgFillPrice)}`
                            : ord.price > 0
                              ? `₹${formatPrice(ord.price)}`
                              : '—'}
                        </td>
                        <td className="py-2 px-2">
                          <span
                            className={
                              ord.status === 'FILLED'
                                ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                : 'text-rose-500 font-semibold'
                            }
                          >
                            {ord.status}
                          </span>
                        </td>
                        <td className="py-2 px-3 ox-muted truncate max-w-[200px]">
                          {ord.rejectReason || (ord.mode === 'PAPER' ? 'Paper Fill (Live Feed)' : ord.intentStatus)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* SECTION 4: LOGS */}
        {showLogsSection && (
          <section className="ox-surface border ox-border rounded-md overflow-hidden">
            <div className="px-3 pt-2.5 border-b ox-border ox-surface-alt flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-4">
                <h2 className="text-xs font-bold tracking-wide ox-text whitespace-nowrap pb-2">
                  LOGS
                </h2>
                <div className="flex items-center gap-1">
                  {(
                    [
                      ['TRADE_LOGS', `Trade Logs (${snapshot.trades.length})`],
                      ['ACTION_LOGS', 'Action Logs'],
                    ] as Array<[LogsSubTab, string]>
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setLogsSubTab(id)}
                      className={`px-2.5 pb-2 pt-0.5 text-[11px] font-semibold border-b-2 whitespace-nowrap cursor-pointer ${
                        logsSubTab === id
                          ? 'border-indigo-600 text-indigo-600 dark:text-indigo-400'
                          : 'border-transparent ox-muted hover:text-indigo-500'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2 pb-2">
                {logsSubTab === 'ACTION_LOGS' && (
                  <button
                    type="button"
                    onClick={() => void loadAuditLogs()}
                    className="px-2.5 py-1 rounded border ox-border ox-surface hover:border-indigo-500 ox-text text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingLogs ? 'animate-spin' : ''}`} />
                    <span>Refresh</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (logsSubTab === 'TRADE_LOGS') {
                      downloadCsv(
                        `strikex_trade_logs_${mode.toLowerCase()}.csv`,
                        ['Time_IST', 'Symbol', 'Side', 'Product', 'Qty', 'FillPrice', 'Slippage', 'Charges'],
                        snapshot.trades.map((t) => [
                          formatTimeIst(t.executedAt),
                          t.symbol,
                          t.side,
                          t.product,
                          t.qty,
                          t.price,
                          t.slippage,
                          t.charges,
                        ]),
                      );
                    } else {
                      downloadCsv(
                        `strikex_action_logs_${mode.toLowerCase()}.csv`,
                        ['ID', 'Time_IST', 'Mode', 'EventType', 'Symbol', 'Summary'],
                        auditLogs.map((l) => [
                          l.id,
                          formatTimeIst(l.createdAt),
                          l.mode,
                          l.eventType,
                          l.symbol || '',
                          l.summary,
                        ]),
                      );
                    }
                  }}
                  className="px-2.5 py-1 rounded border ox-border ox-surface hover:border-indigo-500 ox-text text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download</span>
                </button>
              </div>
            </div>

            {logsSubTab === 'TRADE_LOGS' ? (
              snapshot.trades.length === 0 ? (
                <div className="py-7 text-center text-xs ox-muted">
                  No trade fills logged yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
                    <thead className="ox-surface-alt ox-muted border-b ox-border">
                      <tr>
                        <th className="py-2 px-3 text-left font-medium">Time (IST)</th>
                        <th className="py-2 px-2 text-left font-medium">Instrument</th>
                        <th className="py-2 px-2 text-left font-medium">Side / Product</th>
                        <th className="py-2 px-2 text-right font-medium">Qty</th>
                        <th className="py-2 px-2 text-right font-medium">Fill Price</th>
                        <th className="py-2 px-2 text-right font-medium">Slippage</th>
                        <th className="py-2 px-3 text-right font-medium">Charges</th>
                      </tr>
                    </thead>
                    <tbody>
                      {snapshot.trades.slice(0, pageSize).map((tr) => (
                        <tr key={tr.id} className="border-b ox-border hover:bg-indigo-500/5">
                          <td className="py-2 px-3 ox-muted">{formatTimeIst(tr.executedAt)}</td>
                          <td className="py-2 px-2 font-semibold ox-text">
                            {formatShortSymbol(tr.symbol)}
                          </td>
                          <td
                            className={`py-2 px-2 font-bold ${
                              tr.side === 'BUY' ? 'text-emerald-500' : 'text-rose-500'
                            }`}
                          >
                            {tr.side} · {tr.product}
                          </td>
                          <td className="py-2 px-2 text-right ox-text">{tr.qty}</td>
                          <td className="py-2 px-2 text-right ox-text">₹{formatPrice(tr.price)}</td>
                          <td className="py-2 px-2 text-right text-amber-500">
                            ₹{tr.slippage.toFixed(2)}
                          </td>
                          <td className="py-2 px-3 text-right ox-muted">{formatInr(tr.charges)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            ) : auditLogs.length === 0 ? (
              <div className="py-7 text-center text-xs ox-muted">
                {loadingLogs ? 'Loading action logs...' : 'No action logs recorded yet.'}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
                  <thead className="ox-surface-alt ox-muted border-b ox-border">
                    <tr>
                      <th className="py-2 px-3 text-left font-medium">Time (IST)</th>
                      <th className="py-2 px-2 text-left font-medium">Mode</th>
                      <th className="py-2 px-2 text-left font-medium">Event</th>
                      <th className="py-2 px-2 text-left font-medium">Symbol</th>
                      <th className="py-2 px-3 text-left font-medium">Summary</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditLogs.slice(0, pageSize).map((log) => (
                      <tr key={log.id} className="border-b ox-border hover:bg-indigo-500/5">
                        <td className="py-2 px-3 ox-muted whitespace-nowrap">
                          {formatTimeIst(log.createdAt)}
                        </td>
                        <td className="py-2 px-2 font-semibold ox-text">{log.mode}</td>
                        <td className="py-2 px-2 text-indigo-500">{log.eventType}</td>
                        <td className="py-2 px-2 ox-text">
                          {log.symbol ? formatShortSymbol(log.symbol) : '—'}
                        </td>
                        <td className="py-2 px-3 ox-muted">{log.summary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* Quick Mode Return Footnote */}
        <div className="flex items-center justify-between text-[11px] ox-muted px-1">
          <span>StrikeX · Scalper - Option Buying Workspace</span>
          <button
            type="button"
            onClick={onSwitchToFullDesk}
            className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium flex items-center gap-1 cursor-pointer"
          >
            <ArrowRightLeft className="w-3 h-3" />
            <span>Switch to Full Desk</span>
          </button>
        </div>
      </div>
    </div>
  );
}
