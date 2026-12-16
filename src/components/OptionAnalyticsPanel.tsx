import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { OptionChainResponse, QuoteTick } from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatPrice } from '../lib/format.ts';

interface OptionAnalyticsPanelProps {
  underlying: string;
  expiry?: string;
  spotQuote?: QuoteTick;
  ceSymbol: string;
  peSymbol: string;
  quotes: Record<string, QuoteTick>;
  brokerConnected?: boolean;
  reloadTrigger?: number;
  onSelectSymbol: (symbol: string) => void;
}

type AnalyticsSubTab = 'OVERVIEW' | 'OI' | 'GREEKS';

function formatOiCompact(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 1e7) return `${(val / 1e7).toFixed(2)}Cr`;
  if (abs >= 1e5) return `${(val / 1e5).toFixed(1)}L`;
  if (abs >= 1e3) return `${(val / 1e3).toFixed(1)}K`;
  return String(Math.round(val));
}

export function OptionAnalyticsPanel({
  underlying,
  expiry,
  spotQuote,
  ceSymbol,
  peSymbol,
  quotes,
  brokerConnected = false,
  reloadTrigger = 0,
  onSelectSymbol,
}: OptionAnalyticsPanelProps) {
  const [subTab, setSubTab] = useState<AnalyticsSubTab>('OVERVIEW');
  const [selectedExpiry, setSelectedExpiry] = useState<string>(expiry || '');
  const [chain, setChain] = useState<OptionChainResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef<number>(0);

  const normalizedUnderlying = underlying && underlying !== 'INDIAVIX' ? underlying : 'NIFTY';

  useEffect(() => {
    setSelectedExpiry('');
    setChain(null);
    setError(null);
  }, [normalizedUnderlying]);

  useEffect(() => {
    if (expiry) {
      setSelectedExpiry(expiry);
    }
  }, [expiry]);

  const fetchChain = async (u: string, exp?: string) => {
    const reqId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.getOptionChain(u, exp || undefined);
      if (reqId !== requestIdRef.current) return;
      if (!res || !Array.isArray(res.rows) || res.rows.length === 0) {
        throw new Error('Live Option Chain returned no strikes.');
      }
      setChain(res);
      const expiries = Array.isArray(res.expiries) ? res.expiries : [];
      if (!exp || !expiries.includes(exp)) {
        setSelectedExpiry(res.expiry || expiries[0] || '');
      }
    } catch (err) {
      if (reqId !== requestIdRef.current) return;
      setError(err instanceof Error ? err.message : 'Unable to load live option analytics');
    } finally {
      if (reqId === requestIdRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void fetchChain(normalizedUnderlying, selectedExpiry || undefined);
    const id = window.setInterval(() => {
      void fetchChain(normalizedUnderlying, selectedExpiry || undefined);
    }, 10_000);
    return () => window.clearInterval(id);
  }, [normalizedUnderlying, selectedExpiry, brokerConnected, reloadTrigger]);

  const metrics = useMemo(() => {
    const rows = Array.isArray(chain?.rows) ? chain.rows : [];
    if (!chain || rows.length === 0) return null;

    const spotLtp = spotQuote?.ltp ?? chain.spotLtp ?? 0;
    const atmIdx = Math.max(
      0,
      rows.findIndex((r) => r.isAtm),
    );
    const atmRow = rows[atmIdx] ?? rows[Math.floor(rows.length / 2)];
    if (!atmRow) return null;

    let totalCeOi = 0;
    let totalPeOi = 0;
    let totalCeOiChg = 0;
    let totalPeOiChg = 0;
    let maxCeOiRow = chain.rows[0];
    let maxPeOiRow = chain.rows[0];

    for (const row of chain.rows) {
      totalCeOi += row.ce.oi;
      totalPeOi += row.pe.oi;
      totalCeOiChg += row.ce.oiChange;
      totalPeOiChg += row.pe.oiChange;
      if (row.ce.oi > maxCeOiRow.ce.oi) maxCeOiRow = row;
      if (row.pe.oi > maxPeOiRow.pe.oi) maxPeOiRow = row;
    }

    const pcr = totalCeOi > 0 ? totalPeOi / totalCeOi : chain.pcr;
    const ceAtmLtp = quotes[atmRow.ce.symbol]?.ltp ?? atmRow.ce.ltp;
    const peAtmLtp = quotes[atmRow.pe.symbol]?.ltp ?? atmRow.pe.ltp;
    const straddle = ceAtmLtp + peAtmLtp;
    const expectedMovePct = spotLtp > 0 ? (straddle / spotLtp) * 100 : 0;
    const atmIv = (atmRow.ce.iv + atmRow.pe.iv) / 2;
    const ivSkew = atmRow.pe.iv - atmRow.ce.iv;
    const maxPainDiff = chain.maxPain - spotLtp;

    const windowStart = Math.max(0, atmIdx - 5);
    const windowEnd = Math.min(chain.rows.length, atmIdx + 6);
    const nearAtmRows = chain.rows.slice(windowStart, windowEnd);
    const maxNearOi = Math.max(
      1,
      ...nearAtmRows.map((r) => Math.max(r.ce.oi, r.pe.oi)),
    );

    const activeCeRow =
      chain.rows.find((r) => r.ce.symbol === ceSymbol) ?? atmRow;
    const activePeRow =
      chain.rows.find((r) => r.pe.symbol === peSymbol) ?? atmRow;

    return {
      spotLtp,
      atmRow,
      totalCeOi,
      totalPeOi,
      totalCeOiChg,
      totalPeOiChg,
      maxCeOiRow,
      maxPeOiRow,
      pcr,
      straddle,
      expectedMovePct,
      atmIv,
      ivSkew,
      maxPainDiff,
      nearAtmRows,
      maxNearOi,
      activeCeRow,
      activePeRow,
    };
  }, [chain, spotQuote?.ltp, quotes, ceSymbol, peSymbol]);

  // Mini IV Smile SVG path for Greeks & IV tab
  const ivSmileSvg = useMemo(() => {
    if (!metrics || metrics.nearAtmRows.length < 2) return null;
    const rows = metrics.nearAtmRows;
    const w = 240;
    const h = 74;
    const padX = 12;
    const padY = 10;
    const allIv = rows.flatMap((r) => [r.ce.iv, r.pe.iv]);
    const minIv = Math.min(...allIv) - 0.5;
    const maxIv = Math.max(...allIv) + 0.5;
    const span = Math.max(1, maxIv - minIv);
    const xAt = (i: number) =>
      padX + (i / Math.max(1, rows.length - 1)) * (w - padX * 2);
    const yAt = (v: number) =>
      h - padY - ((v - minIv) / span) * (h - padY * 2);

    const cePath = rows
      .map((r, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(r.ce.iv).toFixed(1)}`)
      .join(' ');
    const pePath = rows
      .map((r, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yAt(r.pe.iv).toFixed(1)}`)
      .join(' ');

    return { w, h, cePath, pePath, firstStrike: rows[0].strike, lastStrike: rows[rows.length - 1].strike };
  }, [metrics]);

  const pcrLabel =
    !metrics
      ? 'Neutral'
      : metrics.pcr >= 1.15
        ? 'Bullish'
        : metrics.pcr <= 0.82
          ? 'Bearish'
          : 'Neutral';

  const ceSharePct =
    metrics && metrics.totalCeOi + metrics.totalPeOi > 0
      ? (metrics.totalCeOi / (metrics.totalCeOi + metrics.totalPeOi)) * 100
      : 50;

  return (
    <section className="h-full flex flex-col bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 select-none min-h-0">
      {/* Compact Header Strip */}
      <div className="px-2.5 py-1.5 border-b border-slate-200 dark:border-slate-800 bg-[#EEF3FF] dark:bg-indigo-950/30 flex items-center justify-between gap-2 shrink-0">
        <div className="min-w-0">
          <div className="text-[11px] font-bold text-slate-800 dark:text-slate-100 truncate">
            {normalizedUnderlying} Option Analytics
          </div>
          <div className="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
            Spot {metrics ? formatPrice(metrics.spotLtp) : '—'}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {chain && Array.isArray(chain.expiries) && chain.expiries.length > 0 && (
            <select
              value={selectedExpiry || chain.expiry}
              onChange={(e) => setSelectedExpiry(e.target.value)}
              className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] font-mono text-slate-700 dark:text-slate-200 focus:outline-none cursor-pointer"
            >
              {chain.expiries.map((ex) => (
                <option key={ex} value={ex}>
                  {ex}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={() => void fetchChain(normalizedUnderlying, selectedExpiry || undefined)}
            title="Refresh Option Analytics"
            className="p-1 rounded hover:bg-white/70 dark:hover:bg-slate-800 text-slate-500 hover:text-indigo-600 cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Sub-Tabs */}
      <div className="px-2 py-1.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/60 grid grid-cols-3 gap-1 shrink-0">
        {(
          [
            ['OVERVIEW', 'Overview'],
            ['OI', 'OI Buildup'],
            ['GREEKS', 'Greeks & IV'],
          ] as Array<[AnalyticsSubTab, string]>
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setSubTab(id)}
            className={`py-1 rounded text-[10px] font-semibold transition-colors whitespace-nowrap cursor-pointer ${
              subTab === id
                ? 'bg-white dark:bg-slate-800 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-700 shadow-[0_1px_1px_rgba(15,23,42,0.04)]'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto min-h-0 p-2.5 space-y-3 text-[11px]">
        {error && !metrics ? (
          <div className="p-3 rounded border border-rose-200 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 text-xs space-y-2">
            <div>{error}</div>
            <button
              type="button"
              onClick={() => void fetchChain(normalizedUnderlying, selectedExpiry || undefined)}
              className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold cursor-pointer"
            >
              Retry Live Feed
            </button>
          </div>
        ) : !metrics ? (
          <div className="space-y-2 py-4">
            <div className="h-12 rounded bg-slate-100 dark:bg-slate-800 animate-pulse" />
            <div className="h-12 rounded bg-slate-100 dark:bg-slate-800 animate-pulse" />
            <div className="h-24 rounded bg-slate-100 dark:bg-slate-800 animate-pulse" />
          </div>
        ) : subTab === 'OVERVIEW' ? (
          <>
            {/* 2x2 Key Option Metrics */}
            <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
              <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                <div className="text-[10px] font-sans text-slate-500 dark:text-slate-400">
                  PCR (OI)
                </div>
                <div className="mt-0.5 flex items-baseline justify-between gap-1">
                  <strong
                    className={`text-sm font-bold ${
                      metrics.pcr >= 1.05
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : metrics.pcr <= 0.85
                          ? 'text-rose-600 dark:text-rose-400'
                          : 'text-slate-800 dark:text-slate-100'
                    }`}
                  >
                    {metrics.pcr.toFixed(2)}
                  </strong>
                  <span className="text-[9px] font-sans font-medium text-slate-500">
                    {pcrLabel}
                  </span>
                </div>
              </div>

              <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                <div className="text-[10px] font-sans text-slate-500 dark:text-slate-400">
                  Max Pain
                </div>
                <div className="mt-0.5 flex items-baseline justify-between gap-1">
                  <strong className="text-sm font-bold text-slate-800 dark:text-slate-100">
                    {chain?.maxPain}
                  </strong>
                  <span
                    className={`text-[9px] ${
                      metrics.maxPainDiff >= 0 ? 'text-emerald-600' : 'text-rose-600'
                    }`}
                  >
                    {metrics.maxPainDiff >= 0 ? '+' : ''}
                    {metrics.maxPainDiff.toFixed(0)}
                  </span>
                </div>
              </div>

              <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                <div className="text-[10px] font-sans text-slate-500 dark:text-slate-400">
                  ATM Straddle
                </div>
                <div className="mt-0.5 flex items-baseline justify-between gap-1">
                  <strong className="text-sm font-bold text-indigo-700 dark:text-indigo-300">
                    ₹{metrics.straddle.toFixed(1)}
                  </strong>
                  <span className="text-[9px] text-slate-500">
                    ±{metrics.expectedMovePct.toFixed(2)}%
                  </span>
                </div>
              </div>

              <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40">
                <div className="text-[10px] font-sans text-slate-500 dark:text-slate-400">
                  ATM IV / Skew
                </div>
                <div className="mt-0.5 flex items-baseline justify-between gap-1">
                  <strong className="text-sm font-bold text-slate-800 dark:text-slate-100">
                    {metrics.atmIv.toFixed(1)}%
                  </strong>
                  <span
                    className={`text-[9px] ${
                      metrics.ivSkew >= 0 ? 'text-rose-600' : 'text-emerald-600'
                    }`}
                  >
                    {metrics.ivSkew >= 0 ? '+' : ''}
                    {metrics.ivSkew.toFixed(1)}
                  </span>
                </div>
              </div>
            </div>

            {/* Call OI vs Put OI Balance Bar */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10px] font-mono tabular-nums">
                <span className="text-rose-600 dark:text-rose-400 font-semibold">
                  CE OI {formatOiCompact(metrics.totalCeOi)}
                </span>
                <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                  PE OI {formatOiCompact(metrics.totalPeOi)}
                </span>
              </div>
              <div className="h-2 rounded-full overflow-hidden flex bg-slate-100 dark:bg-slate-800">
                <div
                  className="bg-rose-400 dark:bg-rose-500 h-full"
                  style={{ width: `${ceSharePct.toFixed(1)}%` }}
                />
                <div
                  className="bg-emerald-500 h-full flex-1"
                />
              </div>
              <div className="flex items-center justify-between text-[9px] font-mono tabular-nums text-slate-500">
                <span>
                  ΔCE {metrics.totalCeOiChg >= 0 ? '+' : ''}
                  {formatOiCompact(metrics.totalCeOiChg)}
                </span>
                <span>
                  ΔPE {metrics.totalPeOiChg >= 0 ? '+' : ''}
                  {formatOiCompact(metrics.totalPeOiChg)}
                </span>
              </div>
            </div>

            {/* Key OI Support & Resistance Levels */}
            <div className="border-t border-slate-200 dark:border-slate-800 pt-2 space-y-1.5">
              <div className="text-[10px] font-semibold text-slate-500 dark:text-slate-400">
                Key OI Levels (Click to load in Ladder)
              </div>
              <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
                <button
                  type="button"
                  onClick={() => onSelectSymbol(metrics.maxCeOiRow.ce.symbol)}
                  className="p-2 rounded border border-rose-200/80 dark:border-rose-900/50 bg-rose-50/50 dark:bg-rose-950/20 text-left hover:border-rose-400 transition-colors cursor-pointer"
                >
                  <div className="text-[9px] font-sans text-rose-600 dark:text-rose-400 font-semibold">
                    Resistance (Max CE OI)
                  </div>
                  <div className="text-xs font-bold text-slate-800 dark:text-slate-100 mt-0.5">
                    {metrics.maxCeOiRow.strike} CE
                  </div>
                  <div className="text-[9px] text-slate-500">
                    OI {formatOiCompact(metrics.maxCeOiRow.ce.oi)} · ₹{metrics.maxCeOiRow.ce.ltp.toFixed(1)}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => onSelectSymbol(metrics.maxPeOiRow.pe.symbol)}
                  className="p-2 rounded border border-emerald-200/80 dark:border-emerald-900/50 bg-emerald-50/50 dark:bg-emerald-950/20 text-left hover:border-emerald-400 transition-colors cursor-pointer"
                >
                  <div className="text-[9px] font-sans text-emerald-600 dark:text-emerald-400 font-semibold">
                    Support (Max PE OI)
                  </div>
                  <div className="text-xs font-bold text-slate-800 dark:text-slate-100 mt-0.5">
                    {metrics.maxPeOiRow.strike} PE
                  </div>
                  <div className="text-[9px] text-slate-500">
                    OI {formatOiCompact(metrics.maxPeOiRow.pe.oi)} · ₹{metrics.maxPeOiRow.pe.ltp.toFixed(1)}
                  </div>
                </button>
              </div>
            </div>

            {/* Active CE vs PE Live Greeks Matrix */}
            <div className="border-t border-slate-200 dark:border-slate-800 pt-2">
              <div className="text-[10px] font-semibold text-slate-500 dark:text-slate-400 mb-1.5">
                Active Strikes Greeks
              </div>
              <table className="w-full text-[10px] font-mono tabular-nums border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                    <th className="py-1 text-left font-medium">Greek</th>
                    <th className="py-1 text-right font-semibold text-emerald-600 dark:text-emerald-400">
                      {metrics.activeCeRow.strike} CE
                    </th>
                    <th className="py-1 text-right font-semibold text-rose-600 dark:text-rose-400">
                      {metrics.activePeRow.strike} PE
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  <tr>
                    <td className="py-1 font-sans text-slate-500">LTP</td>
                    <td className="py-1 text-right font-semibold">
                      {(quotes[metrics.activeCeRow.ce.symbol]?.ltp ?? metrics.activeCeRow.ce.ltp).toFixed(2)}
                    </td>
                    <td className="py-1 text-right font-semibold">
                      {(quotes[metrics.activePeRow.pe.symbol]?.ltp ?? metrics.activePeRow.pe.ltp).toFixed(2)}
                    </td>
                  </tr>
                  <tr>
                    <td className="py-1 font-sans text-slate-500">IV %</td>
                    <td className="py-1 text-right">{metrics.activeCeRow.ce.iv.toFixed(1)}%</td>
                    <td className="py-1 text-right">{metrics.activePeRow.pe.iv.toFixed(1)}%</td>
                  </tr>
                  <tr>
                    <td className="py-1 font-sans text-slate-500">Delta (Δ)</td>
                    <td className="py-1 text-right text-emerald-600 dark:text-emerald-400">
                      +{metrics.activeCeRow.ce.delta.toFixed(2)}
                    </td>
                    <td className="py-1 text-right text-rose-600 dark:text-rose-400">
                      {metrics.activePeRow.pe.delta.toFixed(2)}
                    </td>
                  </tr>
                  <tr>
                    <td className="py-1 font-sans text-slate-500">Theta (Θ)</td>
                    <td className="py-1 text-right">{metrics.activeCeRow.ce.theta.toFixed(2)}</td>
                    <td className="py-1 text-right">{metrics.activePeRow.pe.theta.toFixed(2)}</td>
                  </tr>
                  <tr>
                    <td className="py-1 font-sans text-slate-500">Gamma (Γ)</td>
                    <td className="py-1 text-right">{metrics.activeCeRow.ce.gamma.toFixed(4)}</td>
                    <td className="py-1 text-right">{metrics.activePeRow.pe.gamma.toFixed(4)}</td>
                  </tr>
                  <tr>
                    <td className="py-1 font-sans text-slate-500">Vega (ν)</td>
                    <td className="py-1 text-right">{metrics.activeCeRow.ce.vega.toFixed(2)}</td>
                    <td className="py-1 text-right">{metrics.activePeRow.pe.vega.toFixed(2)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </>
        ) : subTab === 'OI' ? (
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[10px] text-slate-500 pb-1 border-b border-slate-200 dark:border-slate-800">
              <span className="text-rose-600 dark:text-rose-400 font-semibold">Call OI</span>
              <span className="font-semibold">Strike</span>
              <span className="text-emerald-600 dark:text-emerald-400 font-semibold">Put OI</span>
            </div>
            <div className="space-y-1 font-mono tabular-nums text-[10px]">
              {metrics.nearAtmRows.map((row) => {
                const cePct = Math.max(4, (row.ce.oi / metrics.maxNearOi) * 100);
                const pePct = Math.max(4, (row.pe.oi / metrics.maxNearOi) * 100);
                return (
                  <div
                    key={row.strike}
                    className={`grid grid-cols-[1fr_54px_1fr] items-center gap-1 py-1 px-1 rounded ${
                      row.isAtm
                        ? 'bg-[#FBE2A4]/60 dark:bg-amber-500/15 font-bold'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onSelectSymbol(row.ce.symbol)}
                      title={`Load ${row.strike} CE in Full Depth Ladder`}
                      className="flex flex-col items-end gap-0.5 cursor-pointer group"
                    >
                      <span className="text-[9px] text-slate-600 dark:text-slate-300 group-hover:text-rose-600">
                        {formatOiCompact(row.ce.oi)}
                      </span>
                      <div className="w-full h-1.5 bg-slate-100 dark:bg-slate-800 rounded-l overflow-hidden flex justify-end">
                        <div
                          className="h-full bg-rose-400 dark:bg-rose-500 rounded-l"
                          style={{ width: `${cePct.toFixed(0)}%` }}
                        />
                      </div>
                    </button>

                    <div className="text-center text-[10px] text-slate-800 dark:text-slate-100">
                      {row.strike}
                    </div>

                    <button
                      type="button"
                      onClick={() => onSelectSymbol(row.pe.symbol)}
                      title={`Load ${row.strike} PE in Full Depth Ladder`}
                      className="flex flex-col items-start gap-0.5 cursor-pointer group"
                    >
                      <span className="text-[9px] text-slate-600 dark:text-slate-300 group-hover:text-emerald-600">
                        {formatOiCompact(row.pe.oi)}
                      </span>
                      <div className="w-full h-1.5 bg-slate-100 dark:bg-slate-800 rounded-r overflow-hidden">
                        <div
                          className="h-full bg-emerald-500 rounded-r"
                          style={{ width: `${pePct.toFixed(0)}%` }}
                        />
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {/* Compact IV Smile SVG */}
            {ivSmileSvg && (
              <div className="p-2 rounded border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-900/40">
                <div className="flex items-center justify-between text-[10px] mb-1">
                  <span className="font-semibold text-slate-600 dark:text-slate-300">
                    IV Skew Curve
                  </span>
                  <div className="flex items-center gap-2 text-[9px]">
                    <span className="text-emerald-600 font-semibold">CE IV</span>
                    <span className="text-rose-600 font-semibold">PE IV</span>
                  </div>
                </div>
                <svg
                  viewBox={`0 0 ${ivSmileSvg.w} ${ivSmileSvg.h}`}
                  className="w-full h-[74px]"
                >
                  <path
                    d={ivSmileSvg.cePath}
                    fill="none"
                    stroke="#089981"
                    strokeWidth="1.75"
                  />
                  <path
                    d={ivSmileSvg.pePath}
                    fill="none"
                    stroke="#F23645"
                    strokeWidth="1.75"
                  />
                </svg>
                <div className="flex justify-between text-[9px] font-mono text-slate-400">
                  <span>{ivSmileSvg.firstStrike}</span>
                  <span>ATM {metrics.atmRow.strike}</span>
                  <span>{ivSmileSvg.lastStrike}</span>
                </div>
              </div>
            )}

            {/* Strike-by-strike IV & Delta Table */}
            <table className="w-full text-[10px] font-mono tabular-nums border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500">
                  <th className="py-1 text-left font-medium">CE IV</th>
                  <th className="py-1 text-right font-medium">Δ</th>
                  <th className="py-1 text-center font-semibold">Strike</th>
                  <th className="py-1 text-left font-medium">Δ</th>
                  <th className="py-1 text-right font-medium">PE IV</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
                {metrics.nearAtmRows.map((r) => (
                  <tr
                    key={r.strike}
                    className={
                      r.isAtm
                        ? 'bg-[#FBE2A4]/60 dark:bg-amber-500/15 font-bold'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/50'
                    }
                  >
                    <td className="py-1 text-left">
                      <button
                        type="button"
                        onClick={() => onSelectSymbol(r.ce.symbol)}
                        className="hover:text-indigo-600 cursor-pointer"
                      >
                        {r.ce.iv.toFixed(1)}
                      </button>
                    </td>
                    <td className="py-1 text-right text-emerald-600 dark:text-emerald-400">
                      {r.ce.delta.toFixed(2)}
                    </td>
                    <td className="py-1 text-center text-slate-800 dark:text-slate-100">
                      {r.strike}
                    </td>
                    <td className="py-1 text-left text-rose-600 dark:text-rose-400">
                      {r.pe.delta.toFixed(2)}
                    </td>
                    <td className="py-1 text-right">
                      <button
                        type="button"
                        onClick={() => onSelectSymbol(r.pe.symbol)}
                        className="hover:text-indigo-600 cursor-pointer"
                      >
                        {r.pe.iv.toFixed(1)}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
