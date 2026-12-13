import React, { useEffect, useRef, useState } from 'react';
import {
  Bell,
  Copy,
  Download,
  KeyRound,
  LogOut,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Trash2,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  AlertRule,
  AlgoRule,
  AuditLogRecord,
  BasketLeg,
  BracketGroup,
  BrokerStatus,
  Instrument,
  OrderRecord,
  OrderSide,
  PaperAccount,
  PositionRecord,
  ProductType,
  QuoteTick,
  TradeRecord,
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
import { OptionChainPanel } from './OptionChainPanel.tsx';

export type BlotterTab =
  | 'POSITIONS'
  | 'ORDERS'
  | 'BRACKETS'
  | 'TRADES'
  | 'CHAIN'
  | 'ALGO'
  | 'ALERTS'
  | 'AUDIT';

interface BottomBlotterProps {
  mode: TradingMode;
  activeTab: BlotterTab;
  onChangeTab: (tab: BlotterTab) => void;
  selectedSymbol: string;
  selectedUnderlying: string;
  selectedInstrument: Instrument | null;
  quotes: Record<string, QuoteTick>;
  paperAccount: PaperAccount;
  brokerStatus: BrokerStatus;
  positions: PositionRecord[];
  orders: OrderRecord[];
  brackets: BracketGroup[];
  trades: TradeRecord[];
  alerts: AlertRule[];
  algoRules: AlgoRule[];
  onChangeUnderlying: (u: string) => void;
  onSelectSymbol: (symbol: string) => void;
  onQuickOptionOrder: (params: { symbol: string; side: OrderSide; price: number }) => void;
  onAddBasketLeg: (leg: Omit<BasketLeg, 'id'>) => void;
  onFlattenPosition: (symbol: string, product: ProductType) => void;
  onExitAllPositions: (reason?: string) => void;
  onCancelOrder: (orderId: string) => void;
  onModifyOrder: (orderId: string, price: number, triggerPrice: number, qty: number) => void;
  onDisarmBracket: (bracketId: string) => void;
  onReconcileLive: () => void;
  onRefreshSnapshot: () => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'success') => void;
}

export function BottomBlotter({
  mode,
  activeTab,
  onChangeTab,
  selectedSymbol,
  selectedUnderlying,
  selectedInstrument,
  quotes,
  paperAccount,
  brokerStatus,
  positions,
  orders,
  brackets,
  trades,
  alerts,
  algoRules,
  onChangeUnderlying,
  onSelectSymbol,
  onQuickOptionOrder,
  onAddBasketLeg,
  onFlattenPosition,
  onExitAllPositions,
  onCancelOrder,
  onModifyOrder,
  onDisarmBracket,
  onReconcileLive,
  onRefreshSnapshot,
  onNotify,
}: BottomBlotterProps) {
  // OptionX Signature Profit Protection & MTM Auto-Trailing Controls
  const [profitProtection, setProfitProtection] = useState(false);
  const [mtmTarget, setMtmTarget] = useState(50000);
  const [mtmSl, setMtmSl] = useState(-25000);
  const [trailStepIncr, setTrailStepIncr] = useState(1000);
  const [trailSlMove, setTrailSlMove] = useState(500);
  const peakMtmRef = useRef<number>(0);

  // Order modify state
  const [editingOrder, setEditingOrder] = useState<OrderRecord | null>(null);
  const [editPrice, setEditPrice] = useState(0);
  const [editTrigger, setEditTrigger] = useState(0);
  const [editQty, setEditQty] = useState(0);

  // Alert state
  const [alertMetric, setAlertMetric] = useState<'LTP' | 'IV' | 'MTM'>('LTP');
  const [alertCond, setAlertCond] = useState<'ABOVE' | 'BELOW'>('ABOVE');
  const [alertThreshold, setAlertThreshold] = useState('');
  const [alertNote, setAlertNote] = useState('');

  // Algo & API keys state
  const [algoName, setAlgoName] = useState('');
  const [algoMetric, setAlgoMetric] = useState<
    'LTP_ABOVE' | 'LTP_BELOW' | 'VWAP_CROSS_ABOVE' | 'VWAP_CROSS_BELOW'
  >('LTP_ABOVE');
  const [algoThreshold, setAlgoThreshold] = useState(0);
  const [algoSide, setAlgoSide] = useState<OrderSide>('BUY');
  const [apiKeys, setApiKeys] = useState<
    Array<{ id: string; label: string; key_prefix: string; allowed_mode: TradingMode }>
  >([]);
  const [newKeyLabel, setNewKeyLabel] = useState('');
  const [issuedKeyOnce, setIssuedKeyOnce] = useState<string | null>(null);

  // Audit log state
  const [auditFilter, setAuditFilter] = useState<'ALL' | 'PAPER' | 'LIVE' | 'SYSTEM'>('ALL');
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([]);

  const totalDayMtm =
    mode === 'PAPER'
      ? paperAccount.realizedPnl + paperAccount.unrealizedPnl
      : positions.reduce((acc, p) => acc + p.dayMtm, 0);

  const openPositions = positions.filter((p) => p.netQty !== 0);

  // OptionX Live Profit Protection & Trailing MTM Stop-Loss Evaluator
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
  }, [totalDayMtm, profitProtection, mtmTarget, mtmSl, trailStepIncr, trailSlMove, openPositions.length]);

  useEffect(() => {
    if (activeTab === 'AUDIT') {
      api
        .getAuditLogs(auditFilter, 180)
        .then((r) => setAuditLogs(r.logs))
        .catch(() => {});
    }
    if (activeTab === 'ALGO') {
      api
        .listApiKeys()
        .then((r) => setApiKeys(r.keys))
        .catch(() => {});
    }
  }, [activeTab, auditFilter, orders.length, trades.length]);

  const openOrdersCount = orders.filter(
    (o) => o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED' || o.status === 'PENDING',
  ).length;
  const activeBracketsCount = brackets.filter(
    (b) => b.status === 'ARMED' || b.status === 'ACTIVE',
  ).length;
  const activeAlertsCount = alerts.filter((a) => a.active).length;

  const availableFunds =
    mode === 'PAPER'
      ? paperAccount.availableCash
      : (brokerStatus.liveFunds?.availableBalance ?? 0);
  const usedMargin =
    mode === 'PAPER'
      ? paperAccount.usedMargin
      : (brokerStatus.liveFunds?.utilizedAmount ?? 0);

  const handleExportAuditCsv = () => {
    const header = 'ID,Timestamp_IST,Mode,EventType,Symbol,Summary\n';
    const rows = auditLogs
      .map((l) => {
        const safe = (v: string) => `"${v.replace(/"/g, '""')}"`;
        return [
          l.id,
          safe(new Date(l.createdAt).toISOString()),
          l.mode,
          safe(l.eventType),
          safe(l.symbol || ''),
          safe(l.summary),
        ].join(',');
      })
      .join('\n');
    const blob = new Blob([header + rows], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `strikex_audit_${mode.toLowerCase()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="h-full flex flex-col ox-surface border-t ox-border min-h-0">
      {/* OptionX MANAGE POSITIONS Tab Strip */}
      <div className="px-3 ox-surface-alt border-b ox-border flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 overflow-x-auto">
          <span className="text-[10px] font-bold tracking-wider ox-muted mr-2 whitespace-nowrap hidden xl:inline">
            MANAGE POSITIONS
          </span>
          {(
            [
              ['POSITIONS', `Positions (${openPositions.length})`],
              ['ORDERS', `Orders (${openOrdersCount}/${orders.length})`],
              ['BRACKETS', `Brackets / OCO (${activeBracketsCount})`],
              ['TRADES', `Trades (${trades.length})`],
              ['CHAIN', 'Option Chain'],
              ['ALGO', `Algo & API (${algoRules.filter((r) => r.active).length})`],
              ['ALERTS', `Alerts (${activeAlertsCount})`],
              ['AUDIT', 'Audit Log'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => onChangeTab(id)}
              className={`px-2.5 py-1.5 text-[11px] font-semibold border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                activeTab === id
                  ? 'border-indigo-500 text-indigo-400'
                  : 'border-transparent ox-muted hover:text-indigo-300'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums py-1 shrink-0">
          <span className="hidden sm:inline">
            <span className="ox-muted">Avail </span>
            <strong className="ox-text">{formatInr(availableFunds, 0)}</strong>
          </span>
          <span className="ox-muted hidden md:inline">·</span>
          <span className="hidden md:inline">
            <span className="ox-muted">Margin </span>
            <strong className="ox-text">{formatInr(usedMargin, 0)}</strong>
          </span>
          {mode === 'LIVE' && (
            <button
              type="button"
              onClick={onReconcileLive}
              className="px-2 py-0.5 text-[10px] font-sans font-semibold rounded border border-indigo-500/50 bg-indigo-500/15 text-indigo-400 hover:bg-indigo-600 hover:text-white flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Reconcile</span>
            </button>
          )}
        </div>
      </div>

      {/* OptionX Signature Profit Protection & MTM Auto-Trailing Control Strip (on Positions tab) */}
      {activeTab === 'POSITIONS' && (
        <div className="px-3 py-1.5 border-b ox-border ox-surface flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono shrink-0">
          <div className="flex flex-wrap items-center gap-3">
            <span>
              <span className="ox-muted font-sans">Current MTM </span>
              <strong
                className={`text-xs font-bold ${
                  totalDayMtm >= 0 ? 'text-emerald-500' : 'text-rose-500'
                }`}
              >
                {formatSignedInr(totalDayMtm)}
              </strong>
            </span>

            <label className="flex items-center gap-1.5 font-sans font-semibold ox-text cursor-pointer">
              <ShieldCheck
                className={`w-3.5 h-3.5 ${profitProtection ? 'text-emerald-500' : 'ox-muted'}`}
              />
              <span>Profit Protection</span>
              <input
                type="checkbox"
                checked={profitProtection}
                onChange={(e) => {
                  peakMtmRef.current = totalDayMtm;
                  setProfitProtection(e.target.checked);
                  onNotify(
                    e.target.checked
                      ? `MTM Profit Protection armed (${mode}).`
                      : 'MTM Profit Protection turned off.',
                    'info',
                  );
                }}
                className="accent-indigo-500"
              />
            </label>

            <label className="flex items-center gap-1 ox-muted">
              <span className="font-sans">MTM Target</span>
              <input
                type="number"
                step={1000}
                value={mtmTarget}
                onChange={(e) => setMtmTarget(Number(e.target.value))}
                className="w-20 px-1.5 py-0.5 rounded border ox-input text-right"
              />
            </label>

            <label className="flex items-center gap-1 ox-muted">
              <span className="font-sans">MTM SL</span>
              <input
                type="number"
                step={1000}
                value={mtmSl}
                onChange={(e) => setMtmSl(Number(e.target.value))}
                className="w-20 px-1.5 py-0.5 rounded border ox-input text-right"
              />
            </label>

            <div className="hidden xl:flex items-center gap-1 ox-muted">
              <span className="font-sans">For every +₹</span>
              <input
                type="number"
                min={100}
                step={100}
                value={trailStepIncr}
                onChange={(e) => setTrailStepIncr(Number(e.target.value))}
                className="w-16 px-1 py-0.5 rounded border ox-input text-right"
              />
              <span className="font-sans">Trail SL by ₹</span>
              <input
                type="number"
                min={50}
                step={50}
                value={trailSlMove}
                onChange={(e) => setTrailSlMove(Number(e.target.value))}
                className="w-16 px-1 py-0.5 rounded border ox-input text-right"
              />
            </div>
          </div>

          <button
            type="button"
            disabled={openPositions.length === 0}
            onClick={() => onExitAllPositions('Manual EXIT ALL')}
            className="px-2.5 py-1 rounded bg-rose-500/15 border border-rose-500/50 text-rose-400 hover:bg-rose-600 hover:text-white font-sans font-bold disabled:opacity-35 flex items-center gap-1 cursor-pointer"
          >
            <LogOut className="w-3 h-3" />
            <span>EXIT ALL ({openPositions.length})</span>
          </button>
        </div>
      )}

      {/* Inline Order Modification Strip */}
      {editingOrder && (
        <div className="px-3 py-1.5 bg-indigo-500/15 border-b border-indigo-500/40 flex flex-wrap items-center justify-between gap-2 text-xs font-mono shrink-0">
          <span className="text-indigo-300 font-semibold">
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

      {/* Main Tab Body */}
      <div className="flex-1 overflow-auto min-h-0">
        {/* POSITIONS */}
        {activeTab === 'POSITIONS' &&
          (positions.length === 0 ? (
            <div className="p-5 text-center text-xs ox-muted">
              No {mode.toLowerCase()} positions open. Click any price on the StrikeX Ladder, Watchlist B/S, or Strategy Builder to trade.
            </div>
          ) : (
            <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
              <thead className="sticky top-0 ox-surface-alt ox-muted border-b ox-border">
                <tr>
                  <th className="py-1.5 px-3 text-left font-medium">Instrument</th>
                  <th className="py-1.5 px-2 text-left font-medium">Product</th>
                  <th className="py-1.5 px-2 text-left font-medium">Source</th>
                  <th className="py-1.5 px-2 text-right font-medium">Qty</th>
                  <th className="py-1.5 px-2 text-right font-medium">Avg Price</th>
                  <th className="py-1.5 px-2 text-right font-medium">LTP</th>
                  <th className="py-1.5 px-2 text-right font-medium">Realized</th>
                  <th className="py-1.5 px-2 text-right font-medium">P&amp;L</th>
                  <th className="py-1.5 px-3 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                {positions.map((pos) => (
                  <tr key={pos.id} className="border-b ox-border hover:bg-indigo-500/5">
                    <td className="py-1.5 px-3">
                      <button
                        type="button"
                        onClick={() => onSelectSymbol(pos.symbol)}
                        className="font-semibold ox-text hover:text-indigo-400 cursor-pointer"
                      >
                        {formatShortSymbol(pos.symbol)}
                      </button>
                      <span className="ml-1.5 text-[9px] ox-muted">{pos.exchange}</span>
                    </td>
                    <td className="py-1.5 px-2 ox-muted">
                      {pos.product === 'INTRADAY' ? 'MIS' : pos.product === 'MARGIN' ? 'NRML' : 'CNC'}
                    </td>
                    <td className="py-1.5 px-2 text-[10px]">
                      <span
                        className={
                          pos.stateSource === 'BROKER_CONFIRMED'
                            ? 'text-emerald-500'
                            : 'text-amber-400'
                        }
                      >
                        {pos.stateSource === 'BROKER_CONFIRMED' ? 'Broker Confirmed' : 'Paper (Live Feed)'}
                      </span>
                    </td>
                    <td
                      className={`py-1.5 px-2 text-right font-bold ${
                        pos.netQty > 0
                          ? 'text-emerald-500'
                          : pos.netQty < 0
                            ? 'text-rose-500'
                            : 'ox-muted'
                      }`}
                    >
                      {pos.netQty > 0 ? `+${pos.netQty}` : pos.netQty}
                    </td>
                    <td className="py-1.5 px-2 text-right ox-text">{formatPrice(pos.avgPrice)}</td>
                    <td className="py-1.5 px-2 text-right ox-text">{formatPrice(pos.ltp)}</td>
                    <td
                      className={`py-1.5 px-2 text-right ${
                        pos.realizedPnl >= 0 ? 'text-emerald-500' : 'text-rose-500'
                      }`}
                    >
                      {formatSignedInr(pos.realizedPnl)}
                    </td>
                    <td
                      className={`py-1.5 px-2 text-right font-bold ${
                        pos.dayMtm >= 0 ? 'text-emerald-500' : 'text-rose-500'
                      }`}
                    >
                      {formatSignedInr(pos.dayMtm)}
                    </td>
                    <td className="py-1.5 px-3 text-right">
                      {pos.netQty !== 0 ? (
                        <button
                          type="button"
                          onClick={() => onFlattenPosition(pos.symbol, pos.product)}
                          className="px-2 py-0.5 text-[10px] font-sans font-semibold rounded bg-rose-500/15 border border-rose-500/50 text-rose-400 hover:bg-rose-600 hover:text-white cursor-pointer"
                        >
                          Exit
                        </button>
                      ) : (
                        <span className="text-[10px] ox-muted">Closed</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}

        {/* ORDERS */}
        {activeTab === 'ORDERS' &&
          (orders.length === 0 ? (
            <div className="p-5 text-center text-xs ox-muted">
              No {mode.toLowerCase()} orders recorded yet.
            </div>
          ) : (
            <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
              <thead className="sticky top-0 ox-surface-alt ox-muted border-b ox-border">
                <tr>
                  <th className="py-1.5 px-3 text-left font-medium">Time</th>
                  <th className="py-1.5 px-2 text-left font-medium">Symbol</th>
                  <th className="py-1.5 px-2 text-left font-medium">Side / Type</th>
                  <th className="py-1.5 px-2 text-right font-medium">Filled / Qty</th>
                  <th className="py-1.5 px-2 text-right font-medium">Price / Avg</th>
                  <th className="py-1.5 px-2 text-left font-medium">Tag / Slice</th>
                  <th className="py-1.5 px-2 text-left font-medium">Intent vs Broker</th>
                  <th className="py-1.5 px-2 text-left font-medium">Status</th>
                  <th className="py-1.5 px-3 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((ord) => {
                  const canEdit = ord.status === 'OPEN' || ord.status === 'PARTIALLY_FILLED';
                  return (
                    <tr key={ord.id} className="border-b ox-border hover:bg-indigo-500/5">
                      <td className="py-1.5 px-3 ox-muted">{formatTimeIst(ord.createdAt)}</td>
                      <td className="py-1.5 px-2">
                        <button
                          type="button"
                          onClick={() => onSelectSymbol(ord.symbol)}
                          className="font-semibold ox-text hover:text-indigo-400 cursor-pointer"
                        >
                          {formatShortSymbol(ord.symbol)}
                        </button>
                        {ord.bracketRole && (
                          <span className="ml-1 text-[9px] text-indigo-400">· {ord.bracketRole}</span>
                        )}
                      </td>
                      <td className="py-1.5 px-2">
                        <span
                          className={
                            ord.side === 'BUY' ? 'text-emerald-500 font-bold' : 'text-rose-500 font-bold'
                          }
                        >
                          {ord.side}
                        </span>
                        <span className="ox-muted">
                          {' '}
                          · {ord.orderType} · {ord.product}
                        </span>
                      </td>
                      <td className="py-1.5 px-2 text-right ox-text">
                        {ord.filledQty} / {ord.qty}
                      </td>
                      <td className="py-1.5 px-2 text-right ox-text">
                        {ord.avgFillPrice > 0
                          ? `₹${formatPrice(ord.avgFillPrice)}`
                          : ord.price > 0
                            ? `₹${formatPrice(ord.price)}`
                            : ord.triggerPrice > 0
                              ? `SL ₹${formatPrice(ord.triggerPrice)}`
                              : 'MKT'}
                      </td>
                      <td className="py-1.5 px-2 text-[10px] ox-muted">
                        {ord.orderTag}
                        {ord.sliceTotal > 1 ? ` (${ord.sliceIndex}/${ord.sliceTotal})` : ''}
                      </td>
                      <td className="py-1.5 px-2 text-[10px]">
                        <span
                          className={
                            ord.intentStatus === 'BROKER_CONFIRMED'
                              ? 'text-emerald-500'
                              : ord.intentStatus === 'AMBIGUOUS_RECONCILING'
                                ? 'text-amber-400 font-bold'
                                : ord.intentStatus === 'REJECTED'
                                  ? 'text-rose-500'
                                  : 'ox-muted'
                          }
                        >
                          {ord.intentStatus === 'BROKER_CONFIRMED'
                            ? `Broker #${ord.brokerOrderId?.slice(-6) || 'OK'}`
                            : ord.intentStatus === 'AMBIGUOUS_RECONCILING'
                              ? 'Ambiguous — Reconcile'
                                : ord.intentStatus === 'PAPER_SIMULATED'
                                  ? 'Paper (Live Feed)'
                                  : ord.intentStatus}
                        </span>
                      </td>
                      <td className="py-1.5 px-2">
                        <span
                          className={
                            ord.status === 'FILLED'
                              ? 'text-emerald-500 font-semibold'
                              : ord.status === 'REJECTED' || ord.status === 'CANCELLED'
                                ? 'text-rose-500'
                                : 'text-amber-400 font-semibold'
                          }
                        >
                          {ord.status}
                        </span>
                      </td>
                      <td className="py-1.5 px-3 text-right">
                        {canEdit ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingOrder(ord);
                                setEditPrice(ord.price);
                                setEditTrigger(ord.triggerPrice);
                                setEditQty(ord.qty);
                              }}
                              className="p-0.5 ox-muted hover:text-indigo-400 cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onCancelOrder(ord.id)}
                              className="p-0.5 ox-muted hover:text-rose-400 cursor-pointer"
                            >
                              <XCircle className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ) : (
                          <span className="ox-muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ))}

        {/* BRACKETS / OCO */}
        {activeTab === 'BRACKETS' &&
          (brackets.length === 0 ? (
            <div className="p-5 text-center text-xs ox-muted">
              No Bracket/OCO groups yet. Select &ldquo;Bracket&rdquo; or &ldquo;Cover&rdquo; inside the StrikeX Price Ladder rail.
            </div>
          ) : (
            <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
              <thead className="sticky top-0 ox-surface-alt ox-muted border-b ox-border">
                <tr>
                  <th className="py-1.5 px-3 text-left font-medium">Symbol</th>
                  <th className="py-1.5 px-2 text-left font-medium">Side</th>
                  <th className="py-1.5 px-2 text-right font-medium">Entry Filled</th>
                  <th className="py-1.5 px-2 text-right font-medium">Target (LIMIT)</th>
                  <th className="py-1.5 px-2 text-right font-medium">SL (SL-M)</th>
                  <th className="py-1.5 px-2 text-right font-medium">Trailing</th>
                  <th className="py-1.5 px-2 text-left font-medium">Status</th>
                  <th className="py-1.5 px-3 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody>
                {brackets.map((b) => (
                  <tr key={b.id} className="border-b ox-border hover:bg-indigo-500/5">
                    <td className="py-1.5 px-3 font-semibold ox-text">
                      {formatShortSymbol(b.symbol)}
                    </td>
                    <td
                      className={`py-1.5 px-2 font-bold ${
                        b.side === 'BUY' ? 'text-emerald-500' : 'text-rose-500'
                      }`}
                    >
                      {b.side} · {b.product}
                    </td>
                    <td className="py-1.5 px-2 text-right ox-text">
                      {b.filledEntryQty} / {b.totalQty}
                    </td>
                    <td className="py-1.5 px-2 text-right text-emerald-500">
                      ₹{formatPrice(b.targetPrice)}
                    </td>
                    <td className="py-1.5 px-2 text-right text-rose-500">
                      ₹{formatPrice(b.stopLossPrice)}
                    </td>
                    <td className="py-1.5 px-2 text-right text-indigo-400">
                      {b.trailingPoints > 0 ? `${b.trailingPoints} pts` : 'Off'}
                    </td>
                    <td className="py-1.5 px-2 font-semibold ox-text">{b.status}</td>
                    <td className="py-1.5 px-3 text-right">
                      {b.status === 'ARMED' || b.status === 'ACTIVE' ? (
                        <button
                          type="button"
                          onClick={() => onDisarmBracket(b.id)}
                          className="px-2 py-0.5 text-[10px] font-sans rounded border border-rose-500/50 text-rose-400 hover:bg-rose-600 hover:text-white cursor-pointer"
                        >
                          Disarm
                        </button>
                      ) : (
                        <span className="ox-muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}

        {/* TRADES */}
        {activeTab === 'TRADES' &&
          (trades.length === 0 ? (
            <div className="p-5 text-center text-xs ox-muted">No fills recorded yet.</div>
          ) : (
            <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
              <thead className="sticky top-0 ox-surface-alt ox-muted border-b ox-border">
                <tr>
                  <th className="py-1.5 px-3 text-left font-medium">Executed (IST)</th>
                  <th className="py-1.5 px-2 text-left font-medium">Symbol</th>
                  <th className="py-1.5 px-2 text-left font-medium">Side</th>
                  <th className="py-1.5 px-2 text-right font-medium">Qty</th>
                  <th className="py-1.5 px-2 text-right font-medium">Fill Price</th>
                  <th className="py-1.5 px-2 text-right font-medium">Slippage</th>
                  <th className="py-1.5 px-3 text-right font-medium">Charges</th>
                </tr>
              </thead>
              <tbody>
                {trades.map((tr) => (
                  <tr key={tr.id} className="border-b ox-border hover:bg-indigo-500/5">
                    <td className="py-1.5 px-3 ox-muted">{formatTimeIst(tr.executedAt)}</td>
                    <td className="py-1.5 px-2 font-semibold ox-text">
                      {formatShortSymbol(tr.symbol)}
                    </td>
                    <td
                      className={`py-1.5 px-2 font-bold ${
                        tr.side === 'BUY' ? 'text-emerald-500' : 'text-rose-500'
                      }`}
                    >
                      {tr.side} · {tr.product}
                    </td>
                    <td className="py-1.5 px-2 text-right ox-text">{tr.qty}</td>
                    <td className="py-1.5 px-2 text-right ox-text">₹{formatPrice(tr.price)}</td>
                    <td className="py-1.5 px-2 text-right text-amber-400">
                      ₹{tr.slippage.toFixed(2)}
                    </td>
                    <td className="py-1.5 px-3 text-right ox-muted">{formatInr(tr.charges)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}

        {/* OPTION CHAIN TAB */}
        {activeTab === 'CHAIN' && (
          <OptionChainPanel
            mode={mode}
            underlying={selectedUnderlying}
            onChangeUnderlying={onChangeUnderlying}
            selectedSymbol={selectedSymbol}
            quotes={quotes}
            onSelectSymbol={onSelectSymbol}
            onQuickOrder={onQuickOptionOrder}
            onAddBasketLeg={onAddBasketLeg}
          />
        )}

        {/* ALGO & PERSONAL API KEYS TAB */}
        {activeTab === 'ALGO' && (
          <div className="p-3 grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
            {/* Conditional Algo Rules */}
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 font-semibold ox-text">
                <Zap className="w-3.5 h-3.5 text-amber-400" />
                <span>Conditional Algo Rules ({mode})</span>
              </div>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!selectedInstrument || selectedInstrument.instrumentType === 'INDEX') {
                    onNotify('Select a tradable option/future/equity contract first.', 'error');
                    return;
                  }
                  try {
                    const resolvedThreshold = algoMetric.startsWith('VWAP')
                      ? 0
                      : algoThreshold > 0
                        ? algoThreshold
                        : quotes[selectedSymbol]?.ltp ?? 0;
                    if (!algoMetric.startsWith('VWAP') && !(resolvedThreshold > 0)) {
                      onNotify('Enter a trigger price or wait for live Fyers quote.', 'error');
                      return;
                    }
                    await api.createAlgoRule({
                      mode,
                      name: algoName || `${formatShortSymbol(selectedInstrument.symbol)} Trigger`,
                      symbol: selectedInstrument.symbol,
                      triggerMetric: algoMetric,
                      triggerValue: resolvedThreshold,
                      side: algoSide,
                      qty: selectedInstrument.lotSize,
                      product: 'INTRADAY',
                      orderType: 'MARKET',
                      targetPoints: 0,
                      slPoints: 0,
                    });
                    setAlgoName('');
                    onRefreshSnapshot();
                    onNotify('Algo rule armed.', 'success');
                  } catch (err) {
                    onNotify(err instanceof Error ? err.message : 'Failed.', 'error');
                  }
                }}
                className="flex flex-wrap items-center gap-1.5"
              >
                <input
                  type="text"
                  value={algoName}
                  onChange={(e) => setAlgoName(e.target.value)}
                  placeholder="Rule name"
                  className="px-2 py-1 text-[11px] rounded border ox-input w-28"
                />
                <select
                  value={algoMetric}
                  onChange={(e) => setAlgoMetric(e.target.value as typeof algoMetric)}
                  className="px-2 py-1 text-[11px] font-mono rounded border ox-input"
                >
                  <option value="LTP_ABOVE">LTP &gt;=</option>
                  <option value="LTP_BELOW">LTP &lt;=</option>
                  <option value="VWAP_CROSS_ABOVE">LTP &gt; VWAP</option>
                  <option value="VWAP_CROSS_BELOW">LTP &lt; VWAP</option>
                </select>
                <input
                  type="number"
                  step={0.05}
                  value={algoThreshold}
                  onChange={(e) => setAlgoThreshold(Number(e.target.value))}
                  disabled={algoMetric.startsWith('VWAP')}
                  placeholder="Price"
                  className="w-20 px-2 py-1 text-[11px] font-mono rounded border ox-input disabled:opacity-40"
                />
                <select
                  value={algoSide}
                  onChange={(e) => setAlgoSide(e.target.value as OrderSide)}
                  className="px-2 py-1 text-[11px] font-mono rounded border ox-input"
                >
                  <option value="BUY">BUY</option>
                  <option value="SELL">SELL</option>
                </select>
                <button
                  type="submit"
                  className="px-2.5 py-1 rounded bg-indigo-600 text-white text-[11px] font-semibold cursor-pointer"
                >
                  Arm
                </button>
              </form>

              <div className="space-y-1">
                {algoRules.map((r) => (
                  <div
                    key={r.id}
                    className="px-2.5 py-1.5 rounded border ox-border ox-surface-alt flex items-center justify-between text-[10px] font-mono"
                  >
                    <span>
                      <strong className="ox-text">{r.name}</strong> · {formatShortSymbol(r.symbol)}{' '}
                      · {r.triggerMetric} {r.triggerValue} · {r.side} {r.qty}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={async () => {
                          await api.toggleAlgoRule(r.id, !r.active);
                          onRefreshSnapshot();
                        }}
                        className={`px-1.5 py-0.5 rounded border cursor-pointer ${
                          r.active
                            ? 'border-emerald-500/60 text-emerald-400'
                            : 'ox-border ox-muted'
                        }`}
                      >
                        {r.active ? 'ARMED' : 'OFF'}
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await api.deleteAlgoRule(r.id);
                          onRefreshSnapshot();
                        }}
                        className="ox-muted hover:text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Scoped Personal API Order Keys */}
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 font-semibold ox-text">
                <KeyRound className="w-3.5 h-3.5 text-indigo-400" />
                <span>Personal API Order Keys (/api/v1/algo/order)</span>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={newKeyLabel}
                  onChange={(e) => setNewKeyLabel(e.target.value)}
                  placeholder={`Key label (${mode} scoped)`}
                  className="flex-1 px-2 py-1 text-[11px] rounded border ox-input"
                />
                <button
                  type="button"
                  onClick={async () => {
                    const res = await api.createApiKey({
                      label: newKeyLabel || `${mode} Webhook`,
                      allowedMode: mode,
                    });
                    setIssuedKeyOnce(res.secretKeyOnce);
                    setNewKeyLabel('');
                    const list = await api.listApiKeys();
                    setApiKeys(list.keys);
                  }}
                  className="px-2.5 py-1 rounded bg-indigo-600 text-white text-[11px] font-semibold cursor-pointer"
                >
                  Issue {mode} Key
                </button>
              </div>
              {issuedKeyOnce && (
                <div className="p-2 rounded bg-amber-500/15 border border-amber-500/40 font-mono text-[10px] flex items-center justify-between gap-2">
                  <span className="truncate ox-text">{issuedKeyOnce}</span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard.writeText(issuedKeyOnce);
                      onNotify('API Key copied.', 'info');
                    }}
                    className="ox-text hover:text-indigo-400 cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
              <div className="space-y-1">
                {apiKeys.map((k) => (
                  <div
                    key={k.id}
                    className="px-2.5 py-1 rounded border ox-border ox-surface-alt flex items-center justify-between text-[10px] font-mono"
                  >
                    <span className="ox-text">
                      {k.label} · {k.key_prefix} · <strong>{k.allowed_mode}</strong>
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        await api.deleteApiKey(k.id);
                        const list = await api.listApiKeys();
                        setApiKeys(list.keys);
                      }}
                      className="ox-muted hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* ALERTS */}
        {activeTab === 'ALERTS' && (
          <div className="p-3 space-y-2.5">
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const num = Number(alertThreshold);
                if (!Number.isFinite(num)) return;
                await api.createAlert({
                  mode,
                  symbol: alertMetric === 'MTM' ? 'PORTFOLIO' : selectedSymbol,
                  metric: alertMetric,
                  condition: alertCond,
                  threshold: num,
                  note: alertNote,
                });
                setAlertThreshold('');
                setAlertNote('');
                onRefreshSnapshot();
                onNotify('Alert created.', 'success');
              }}
              className="flex flex-wrap items-center gap-2 text-xs"
            >
              <span className="font-mono ox-text font-semibold">
                {alertMetric === 'MTM' ? 'PORTFOLIO' : formatShortSymbol(selectedSymbol)}
              </span>
              <select
                value={alertMetric}
                onChange={(e) => setAlertMetric(e.target.value as 'LTP' | 'IV' | 'MTM')}
                className="px-2 py-1 text-[11px] font-mono rounded border ox-input"
              >
                <option value="LTP">LTP</option>
                <option value="IV">IV %</option>
                <option value="MTM">Day MTM ₹</option>
              </select>
              <select
                value={alertCond}
                onChange={(e) => setAlertCond(e.target.value as 'ABOVE' | 'BELOW')}
                className="px-2 py-1 text-[11px] font-mono rounded border ox-input"
              >
                <option value="ABOVE">Above</option>
                <option value="BELOW">Below</option>
              </select>
              <input
                type="number"
                step={0.05}
                value={alertThreshold}
                onChange={(e) => setAlertThreshold(e.target.value)}
                placeholder="Threshold"
                required
                className="w-24 px-2 py-1 text-[11px] font-mono rounded border ox-input"
              />
              <input
                type="text"
                value={alertNote}
                onChange={(e) => setAlertNote(e.target.value)}
                placeholder="Note"
                className="w-36 px-2 py-1 text-[11px] rounded border ox-input"
              />
              <button
                type="submit"
                className="px-3 py-1 rounded bg-indigo-600 text-white text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
              >
                <Bell className="w-3 h-3" />
                <span>Add Alert</span>
              </button>
            </form>

            <div className="space-y-1">
              {alerts.map((a) => (
                <div
                  key={a.id}
                  className="px-2.5 py-1.5 rounded border ox-border ox-surface-alt flex items-center justify-between text-[11px] font-mono"
                >
                  <span className="ox-text">
                    <strong>{formatShortSymbol(a.symbol)}</strong> {a.metric} {a.condition}{' '}
                    {a.threshold} {a.note ? `· ${a.note}` : ''}
                  </span>
                  <div className="flex items-center gap-3">
                    <span className={a.active ? 'text-indigo-400' : 'text-emerald-500'}>
                      {a.active ? 'WATCHING' : `FIRED ${formatTimeIst(a.triggeredAt)}`}
                    </span>
                    <button
                      type="button"
                      onClick={async () => {
                        await api.deleteAlert(a.id);
                        onRefreshSnapshot();
                      }}
                      className="ox-muted hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* AUDIT LOG */}
        {activeTab === 'AUDIT' && (
          <div className="flex flex-col h-full">
            <div className="px-3 py-1 border-b ox-border ox-surface-alt flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-1">
                {(['ALL', 'PAPER', 'LIVE', 'SYSTEM'] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    onClick={() => setAuditFilter(f)}
                    className={`px-2 py-0.5 text-[10px] font-mono rounded border cursor-pointer ${
                      auditFilter === f
                        ? 'bg-indigo-600 border-indigo-500 text-white'
                        : 'ox-border ox-surface ox-muted'
                    }`}
                  >
                    {f}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={handleExportAuditCsv}
                className="px-2 py-0.5 text-[10px] rounded border ox-border ox-text hover:border-indigo-500 flex items-center gap-1 cursor-pointer"
              >
                <Download className="w-3 h-3" />
                <span>Export CSV</span>
              </button>
            </div>
            <div className="flex-1 overflow-auto">
              <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
                <tbody>
                  {auditLogs.map((log) => (
                    <tr key={log.id} className="border-b ox-border hover:bg-indigo-500/5">
                      <td className="py-1 px-3 ox-muted whitespace-nowrap">
                        #{log.id} · {formatTimeIst(log.createdAt)}
                      </td>
                      <td
                        className={`py-1 px-2 font-bold whitespace-nowrap ${
                          log.mode === 'LIVE'
                            ? 'text-rose-500'
                            : log.mode === 'PAPER'
                              ? 'text-amber-400'
                              : 'text-indigo-400'
                        }`}
                      >
                        {log.mode}
                      </td>
                      <td className="py-1 px-2 ox-muted whitespace-nowrap">{log.eventType}</td>
                      <td className="py-1 px-3 font-sans ox-text">{log.summary}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
