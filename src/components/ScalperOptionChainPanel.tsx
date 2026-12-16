import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type {
  OptionChainResponse,
  OrderSide,
  ProductType,
  QuoteTick,
  TradingMode,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatPrice } from '../lib/format.ts';

interface ScalperOptionChainPanelProps {
  mode: TradingMode;
  underlying: string;
  isVixSelected?: boolean;
  spotQuote?: QuoteTick;
  selectedSymbol: string;
  ceSymbol: string;
  peSymbol: string;
  selectedExpiry?: string;
  brokerConnected?: boolean;
  reloadTrigger?: number;
  onChangeExpiry?: (expiry: string) => void;
  defaultProduct?: ProductType;
  defaultLots?: number;
  quotes: Record<string, QuoteTick>;
  onSelectSymbol: (symbol: string) => void;
  onQuickOrder: (params: {
    symbol: string;
    side: OrderSide;
    qty: number;
    product: ProductType;
  }) => void;
}

type ChainMetricCol = 'OI' | 'DELTA';

function formatOiShort(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 1e7) return `${(val / 1e7).toFixed(1)}Cr`;
  if (abs >= 1e5) return `${(val / 1e5).toFixed(1)}L`;
  if (abs >= 1e3) return `${(val / 1e3).toFixed(0)}K`;
  return String(Math.round(val));
}

export function ScalperOptionChainPanel({
  mode,
  underlying,
  isVixSelected = false,
  spotQuote,
  selectedSymbol,
  ceSymbol,
  peSymbol,
  selectedExpiry,
  brokerConnected = false,
  reloadTrigger = 0,
  onChangeExpiry,
  defaultProduct = 'MARGIN',
  defaultLots = 1,
  quotes,
  onSelectSymbol,
  onQuickOrder,
}: ScalperOptionChainPanelProps) {
  const presetLots = Math.max(1, defaultLots);
  const [chain, setChain] = useState<OptionChainResponse | null>(null);
  const [expiry, setExpiry] = useState<string>(selectedExpiry || '');
  const [metricCol, setMetricCol] = useState<ChainMetricCol>('OI');
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const atmRowRef = useRef<HTMLTableRowElement | null>(null);
  const lastCenteredKeyRef = useRef<string>('');
  const requestIdRef = useRef<number>(0);

  const effectiveUnderlying =
    underlying && underlying !== 'INDIAVIX' ? underlying : 'NIFTY';

  // Reset expiry immediately whenever Column 2's index changes so the new index's nearest expiry loads cleanly
  useEffect(() => {
    setExpiry('');
    setChain(null);
    setError(null);
    lastCenteredKeyRef.current = '';
  }, [effectiveUnderlying]);

  // Sync expiry whenever Chart 1's Expiry Date selector changes externally
  useEffect(() => {
    if (selectedExpiry && selectedExpiry !== expiry) {
      lastCenteredKeyRef.current = '';
      setExpiry(selectedExpiry);
    }
  }, [selectedExpiry]);

  const loadChain = async (u: string, exp?: string) => {
    const reqId = ++requestIdRef.current;
    setLoading(true);
    setError(null);
    try {
      const data = await api.getOptionChain(u, exp || undefined);
      if (reqId !== requestIdRef.current) return;
      if (!data || !Array.isArray(data.rows) || data.rows.length === 0) {
        throw new Error('Live Option Chain returned no strikes.');
      }
      setChain(data);
      const expiries = Array.isArray(data.expiries) ? data.expiries : [];
      if (!exp || !expiries.includes(exp)) {
        setExpiry(data.expiry || expiries[0] || '');
      }
    } catch (err) {
      if (reqId !== requestIdRef.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load live option chain');
    } finally {
      if (reqId === requestIdRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    void loadChain(effectiveUnderlying, expiry || undefined);
    const timer = window.setInterval(() => {
      void loadChain(effectiveUnderlying, expiry || undefined);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [effectiveUnderlying, expiry, brokerConnected, reloadTrigger]);

  // Auto-scroll ATM strike to center whenever underlying or expiry loads
  useEffect(() => {
    if (!chain || !Array.isArray(chain.rows) || chain.rows.length === 0) return;
    const key = `${chain.underlying}:${chain.expiry}`;
    if (lastCenteredKeyRef.current === key) return;
    if (atmRowRef.current) {
      atmRowRef.current.scrollIntoView({ block: 'center', behavior: 'auto' });
      lastCenteredKeyRef.current = key;
    }
  }, [chain]);

  const maxOi = useMemo(() => {
    const rows = Array.isArray(chain?.rows) ? chain.rows : [];
    if (rows.length === 0) return 1;
    return Math.max(1, ...rows.flatMap((r) => [r.ce.oi, r.pe.oi]));
  }, [chain]);

  const spotLtp = spotQuote?.ltp ?? chain?.spotLtp ?? 0;

  return (
    <section className="h-full flex flex-col bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-100 select-none min-h-0">
      {/* Header Strip synced to Column 2 Index */}
      <div className="px-2.5 py-1.5 border-b border-slate-200 dark:border-slate-800 bg-[#EEF3FF] dark:bg-indigo-950/30 flex items-center justify-between gap-1.5 shrink-0">
        <div className="min-w-0">
          <div className="text-[11px] font-bold text-slate-800 dark:text-slate-100 truncate">
            {effectiveUnderlying} Option Chain
          </div>
          <div className="text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 truncate">
            Spot {spotLtp > 0 ? formatPrice(spotLtp) : '—'}
            {chain ? ` · PCR ${chain.pcr.toFixed(2)}` : ''}
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {chain && Array.isArray(chain.expiries) && chain.expiries.length > 0 && (
            <select
              value={expiry || chain.expiry}
              onChange={(e) => {
                const nextExp = e.target.value;
                lastCenteredKeyRef.current = '';
                setExpiry(nextExp);
                onChangeExpiry?.(nextExp);
              }}
              aria-label="Option Chain Expiry"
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
            onClick={() => void loadChain(effectiveUnderlying, expiry || undefined)}
            title="Refresh Option Chain"
            className="p-1 rounded hover:bg-white/70 dark:hover:bg-slate-800 text-slate-500 hover:text-indigo-600 cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Sub-toolbar: Column metric switch + auto-sync info */}
      <div className="px-2 py-1 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/60 flex items-center justify-between gap-2 shrink-0">
        <span className="text-[10px] text-slate-500 dark:text-slate-400 truncate">
          {isVixSelected ? 'VIX has no options · Showing NIFTY' : 'Synced to Index Chart'}
        </span>
        <div className="flex items-center gap-0.5 p-0.5 rounded bg-slate-200/70 dark:bg-slate-800 shrink-0">
          {(
            [
              ['OI', 'OI'],
              ['DELTA', 'Δ / IV'],
            ] as Array<[ChainMetricCol, string]>
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setMetricCol(id)}
              className={`px-1.5 py-0.5 rounded text-[9px] font-semibold cursor-pointer transition-colors ${
                metricCol === id
                  ? 'bg-white dark:bg-slate-700 text-indigo-700 dark:text-indigo-300 shadow-[0_1px_1px_rgba(15,23,42,0.06)]'
                  : 'text-slate-500 dark:text-slate-400 hover:text-slate-800'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Option Chain Table */}
      <div className="flex-1 overflow-y-auto min-h-0">
        {error && !chain ? (
          <div className="p-3 m-2 rounded border border-rose-200 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 text-xs space-y-2">
            <div>{error}</div>
            <button
              type="button"
              onClick={() => void loadChain(effectiveUnderlying, expiry || undefined)}
              className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-semibold cursor-pointer"
            >
              Retry Live Feed
            </button>
          </div>
        ) : !chain ? (
          <div className="p-2.5 space-y-1.5">
            {Array.from({ length: 12 }).map((_, i) => (
              <div
                key={i}
                className="h-6 rounded bg-slate-100 dark:bg-slate-800 animate-pulse"
              />
            ))}
          </div>
        ) : (
          <table className="w-full text-[10px] font-mono tabular-nums border-collapse">
            <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400">
              <tr>
                <th className="py-1.5 px-1.5 text-right font-medium">
                  {metricCol === 'OI' ? 'CE OI' : 'CE Δ'}
                </th>
                <th className="py-1.5 px-1.5 text-right font-semibold text-emerald-700 dark:text-emerald-400">
                  CE LTP
                </th>
                <th className="py-1.5 px-1 text-center font-bold text-slate-700 dark:text-slate-200">
                  Strike
                </th>
                <th className="py-1.5 px-1.5 text-left font-semibold text-rose-700 dark:text-rose-400">
                  PE LTP
                </th>
                <th className="py-1.5 px-1.5 text-left font-medium">
                  {metricCol === 'OI' ? 'PE OI' : 'PE Δ'}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
              {chain.rows.map((row) => {
                const ceLive = quotes[row.ce.symbol];
                const peLive = quotes[row.pe.symbol];
                const ceLtp = ceLive?.ltp ?? row.ce.ltp;
                const peLtp = peLive?.ltp ?? row.pe.ltp;
                const ceOiPct = Math.min(100, Math.round((row.ce.oi / maxOi) * 100));
                const peOiPct = Math.min(100, Math.round((row.pe.oi / maxOi) * 100));

                const isCeItm = spotLtp > 0 && row.strike < spotLtp;
                const isPeItm = spotLtp > 0 && row.strike > spotLtp;
                const isCeSelected =
                  selectedSymbol === row.ce.symbol || ceSymbol === row.ce.symbol;
                const isPeSelected =
                  selectedSymbol === row.pe.symbol || peSymbol === row.pe.symbol;

                return (
                  <tr
                    key={row.strike}
                    ref={row.isAtm ? atmRowRef : undefined}
                    className={`transition-colors ${
                      row.isAtm
                        ? 'bg-[#FBE2A4]/45 dark:bg-amber-500/15'
                        : 'hover:bg-slate-50/90 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    {/* CE OI / Delta */}
                    <td
                      className={`relative py-1 px-1.5 text-right overflow-hidden ${
                        isCeItm && !row.isAtm ? 'bg-[#FFFDF2] dark:bg-amber-500/5' : ''
                      }`}
                    >
                      {metricCol === 'OI' && (
                        <span
                          className="absolute inset-y-0.5 right-0 bg-rose-300/30 dark:bg-rose-500/20 pointer-events-none"
                          style={{ width: `${ceOiPct}%` }}
                        />
                      )}
                      <span className="relative z-10 text-slate-600 dark:text-slate-300">
                        {metricCol === 'OI'
                          ? formatOiShort(row.ce.oi)
                          : row.ce.delta.toFixed(2)}
                      </span>
                    </td>

                    {/* CE LTP (Click loads CE in Ladder & Charts, hover shows B/S) */}
                    <td
                      className={`py-1 px-1 text-right group ${
                        isCeSelected
                          ? 'bg-indigo-100/80 dark:bg-indigo-900/40'
                          : isCeItm && !row.isAtm
                            ? 'bg-[#FFFDF2] dark:bg-amber-500/5'
                            : ''
                      }`}
                    >
                      <div className="flex items-center justify-end gap-1">
                        <div className="hidden group-hover:flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() =>
                              onQuickOrder({
                                symbol: row.ce.symbol,
                                side: 'BUY',
                                qty: chain.lotSize * presetLots,
                                product: defaultProduct,
                              })
                            }
                            title={`Buy ${presetLots} lot(s) ${row.strike} CE (${mode})`}
                            className="px-1 py-0.2 rounded bg-emerald-600 text-white text-[8px] font-sans font-bold cursor-pointer"
                          >
                            B
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              onQuickOrder({
                                symbol: row.ce.symbol,
                                side: 'SELL',
                                qty: chain.lotSize * presetLots,
                                product: defaultProduct,
                              })
                            }
                            title={`Sell ${presetLots} lot(s) ${row.strike} CE (${mode})`}
                            className="px-1 py-0.2 rounded bg-rose-600 text-white text-[8px] font-sans font-bold cursor-pointer"
                          >
                            S
                          </button>
                        </div>
                        <button
                          type="button"
                          onClick={() => onSelectSymbol(row.ce.symbol)}
                          title={`Load ${row.strike} CE in Full Depth & Charts`}
                          className="font-semibold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer"
                        >
                          {ceLtp.toFixed(1)}
                        </button>
                      </div>
                    </td>

                    {/* Strike Center */}
                    <td
                      className={`py-1 px-1 text-center border-x border-slate-200/80 dark:border-slate-800 ${
                        row.isAtm
                          ? 'bg-[#FBE2A4] text-slate-900 font-bold'
                          : 'bg-slate-50/80 dark:bg-slate-900/80 text-slate-800 dark:text-slate-100 font-semibold'
                      }`}
                    >
                      {row.strike}
                    </td>

                    {/* PE LTP (Click loads PE in Ladder & Charts, hover shows B/S) */}
                    <td
                      className={`py-1 px-1 text-left group ${
                        isPeSelected
                          ? 'bg-indigo-100/80 dark:bg-indigo-900/40'
                          : isPeItm && !row.isAtm
                            ? 'bg-[#FFFDF2] dark:bg-amber-500/5'
                            : ''
                      }`}
                    >
                      <div className="flex items-center justify-start gap-1">
                        <button
                          type="button"
                          onClick={() => onSelectSymbol(row.pe.symbol)}
                          title={`Load ${row.strike} PE in Full Depth & Charts`}
                          className="font-semibold text-rose-700 dark:text-rose-400 hover:underline cursor-pointer"
                        >
                          {peLtp.toFixed(1)}
                        </button>
                        <div className="hidden group-hover:flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() =>
                              onQuickOrder({
                                symbol: row.pe.symbol,
                                side: 'BUY',
                                qty: chain.lotSize * presetLots,
                                product: defaultProduct,
                              })
                            }
                            title={`Buy ${presetLots} lot(s) ${row.strike} PE (${mode})`}
                            className="px-1 py-0.2 rounded bg-emerald-600 text-white text-[8px] font-sans font-bold cursor-pointer"
                          >
                            B
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              onQuickOrder({
                                symbol: row.pe.symbol,
                                side: 'SELL',
                                qty: chain.lotSize * presetLots,
                                product: defaultProduct,
                              })
                            }
                            title={`Sell ${presetLots} lot(s) ${row.strike} PE (${mode})`}
                            className="px-1 py-0.2 rounded bg-rose-600 text-white text-[8px] font-sans font-bold cursor-pointer"
                          >
                            S
                          </button>
                        </div>
                      </div>
                    </td>

                    {/* PE OI / Delta */}
                    <td
                      className={`relative py-1 px-1.5 text-left overflow-hidden ${
                        isPeItm && !row.isAtm ? 'bg-[#FFFDF2] dark:bg-amber-500/5' : ''
                      }`}
                    >
                      {metricCol === 'OI' && (
                        <span
                          className="absolute inset-y-0.5 left-0 bg-emerald-300/35 dark:bg-emerald-500/20 pointer-events-none"
                          style={{ width: `${peOiPct}%` }}
                        />
                      )}
                      <span className="relative z-10 text-slate-600 dark:text-slate-300">
                        {metricCol === 'OI'
                          ? formatOiShort(row.pe.oi)
                          : row.pe.delta.toFixed(2)}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Quiet Footer Metadata */}
      {chain && (
        <div className="px-2.5 py-1 border-t border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-900/70 flex items-center justify-between text-[10px] font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
          <span>
            Lot {chain.lotSize} · Max Pain {chain.maxPain}
          </span>
          <span>{chain.rows.length} strikes</span>
        </div>
      )}
    </section>
  );
}
