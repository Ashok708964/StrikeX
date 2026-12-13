import React, { useEffect, useState } from 'react';
import { RefreshCw, Layers } from 'lucide-react';
import type {
  BasketLeg,
  OptionChainResponse,
  OrderSide,
  QuoteTick,
  TradingMode,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatCompactIndian, formatPrice } from '../lib/format.ts';

interface OptionChainPanelProps {
  mode: TradingMode;
  underlying: string;
  onChangeUnderlying: (u: string) => void;
  selectedSymbol: string;
  quotes: Record<string, QuoteTick>;
  onSelectSymbol: (symbol: string) => void;
  onQuickOrder: (params: { symbol: string; side: OrderSide; price: number }) => void;
  onAddBasketLeg: (leg: Omit<BasketLeg, 'id'>) => void;
}

const UNDERLYING_LIST = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'BANKEX'];

export function OptionChainPanel({
  mode,
  underlying,
  onChangeUnderlying,
  selectedSymbol,
  quotes,
  onSelectSymbol,
  onQuickOrder,
  onAddBasketLeg,
}: OptionChainPanelProps) {
  const [chain, setChain] = useState<OptionChainResponse | null>(null);
  const [expiry, setExpiry] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setExpiry('');
    setChain(null);
    setError(null);
  }, [underlying]);

  const loadChain = async (u: string, exp?: string) => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.getOptionChain(u, exp || undefined);
      if (!data || !Array.isArray(data.rows) || data.rows.length === 0) {
        throw new Error('Live Fyers Option Chain returned no strikes.');
      }
      setChain(data);
      const expiries = Array.isArray(data.expiries) ? data.expiries : [];
      if (!exp || !expiries.includes(exp)) {
        setExpiry(data.expiry || expiries[0] || '');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load live option chain');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadChain(underlying, expiry);
  }, [underlying, expiry]);

  useEffect(() => {
    const t = window.setInterval(() => {
      void loadChain(underlying, expiry);
    }, 5000);
    return () => window.clearInterval(t);
  }, [underlying, expiry]);

  const maxOi =
    chain && Array.isArray(chain.rows) && chain.rows.length > 0
      ? Math.max(1, ...chain.rows.flatMap((r) => [r.ce.oi, r.pe.oi]))
      : 1;
  const spotLive = chain ? quotes[chain.spotSymbol]?.ltp ?? chain.spotLtp : 0;

  return (
    <div className="h-full flex flex-col ox-surface min-h-0">
      {/* Option Chain Toolbar */}
      <div className="px-3 py-1.5 border-b ox-border flex flex-wrap items-center justify-between gap-2 ox-surface-alt shrink-0">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-0.5 p-0.5 ox-input border ox-border rounded">
            {UNDERLYING_LIST.map((u) => (
              <button
                key={u}
                type="button"
                onClick={() => {
                  setExpiry('');
                  onChangeUnderlying(u);
                }}
                className={`px-2 py-0.5 text-[10px] font-semibold rounded transition-colors whitespace-nowrap cursor-pointer ${
                  underlying === u
                    ? 'bg-indigo-600 text-white'
                    : 'ox-muted hover:ox-text'
                }`}
              >
                {u}
              </button>
            ))}
          </div>

          {chain && (
            <select
              value={expiry}
              onChange={(e) => setExpiry(e.target.value)}
              aria-label="Select option expiry"
              className="px-2 py-0.5 text-[10px] font-mono ox-input border ox-border rounded focus:outline-none focus:border-indigo-500"
            >
              {chain.expiries.map((ex) => (
                <option key={ex} value={ex}>
                  EXP {ex}
                </option>
              ))}
            </select>
          )}
        </div>

        {chain && (
          <div className="flex items-center gap-3 text-[10px] font-mono tabular-nums ox-muted">
            <span>
              Spot <strong className="ox-text">{formatPrice(spotLive)}</strong>
            </span>
            <span className="opacity-40">·</span>
            <span>
              PCR{' '}
              <strong
                className={
                  chain.pcr >= 1
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-rose-600 dark:text-rose-400'
                }
              >
                {chain.pcr.toFixed(2)}
              </strong>
            </span>
            <span className="opacity-40">·</span>
            <span>
              Max Pain{' '}
              <strong className="text-amber-600 dark:text-amber-300">{chain.maxPain}</strong>
            </span>
            <span className="opacity-40 hidden lg:inline">·</span>
            <span className="hidden lg:inline">
              Lot {chain.lotSize} / Freeze {chain.freezeQty}
            </span>
            <button
              type="button"
              onClick={() => void loadChain(underlying, expiry)}
              title="Refresh Option Chain"
              className="p-1 ox-muted hover:ox-text cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        )}
      </div>

      {/* Dense Option Chain Table */}
      <div className="flex-1 overflow-auto min-h-0">
        {error && !chain ? (
          <div className="p-4 m-3 rounded border border-rose-200 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 text-xs flex items-center justify-between gap-3">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => void loadChain(underlying, expiry)}
              className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white font-semibold shrink-0 cursor-pointer"
            >
              Retry Live Feed
            </button>
          </div>
        ) : !chain ? (
          <div className="p-6 text-center text-xs ox-muted">Loading live Fyers option chain...</div>
        ) : (
          <table className="w-full text-[11px] font-mono tabular-nums border-collapse">
            <thead className="sticky top-0 z-10 ox-surface-alt ox-muted border-b ox-border">
              <tr>
                <th className="py-1.5 px-2 text-right font-medium">Call OI</th>
                <th className="py-1.5 px-1.5 text-right font-medium hidden xl:table-cell">IV%</th>
                <th className="py-1.5 px-1.5 text-right font-medium">Delta</th>
                <th className="py-1.5 px-2 text-right font-medium">Call LTP</th>
                <th className="py-1.5 px-1.5 text-center font-medium">CE Act</th>
                <th className="py-1.5 px-2 text-center font-semibold ox-text ox-surface border-x ox-border">
                  STRIKES
                </th>
                <th className="py-1.5 px-1.5 text-center font-medium">PE Act</th>
                <th className="py-1.5 px-2 text-left font-medium">Put LTP</th>
                <th className="py-1.5 px-1.5 text-left font-medium">Delta</th>
                <th className="py-1.5 px-1.5 text-left font-medium hidden xl:table-cell">IV%</th>
                <th className="py-1.5 px-2 text-left font-medium">Put OI</th>
              </tr>
            </thead>
            <tbody>
              {chain.rows.map((row) => {
                const liveCe = quotes[row.ce.symbol];
                const livePe = quotes[row.pe.symbol];
                const ceLtp = liveCe?.ltp ?? row.ce.ltp;
                const peLtp = livePe?.ltp ?? row.pe.ltp;
                const ceChg = liveCe?.changePct ?? row.ce.changePct;
                const peChg = livePe?.changePct ?? row.pe.changePct;
                const ceItm = row.strike < spotLive;
                const peItm = row.strike > spotLive;
                const ceOiPct = Math.min(100, (row.ce.oi / maxOi) * 100);
                const peOiPct = Math.min(100, (row.pe.oi / maxOi) * 100);
                const ceSelected = selectedSymbol === row.ce.symbol;
                const peSelected = selectedSymbol === row.pe.symbol;

                const ceItmBg = ceItm ? 'bg-amber-50/70 dark:bg-amber-500/5' : '';
                const peItmBg = peItm ? 'bg-amber-50/70 dark:bg-amber-500/5' : '';

                return (
                  <tr
                    key={row.strike}
                    className={`border-b ox-border hover:bg-indigo-500/5 transition-colors ${
                      row.isAtm ? 'bg-indigo-500/10' : ''
                    }`}
                  >
                    {/* Call OI with horizontal bar */}
                    <td className={`py-1 px-2 text-right relative ${ceItmBg}`}>
                      <div
                        className="absolute inset-y-0.5 right-0 bg-emerald-500/20 pointer-events-none"
                        style={{ width: `${ceOiPct}%` }}
                      />
                      <span className="relative ox-text">{formatCompactIndian(row.ce.oi)}</span>
                    </td>
                    <td
                      className={`py-1 px-1.5 text-right ox-muted hidden xl:table-cell ${ceItmBg}`}
                    >
                      {(liveCe?.iv ?? row.ce.iv).toFixed(1)}
                    </td>
                    <td className={`py-1 px-1.5 text-right ox-muted ${ceItmBg}`}>
                      {(liveCe?.delta ?? row.ce.delta).toFixed(2)}
                    </td>
                    <td
                      onClick={() => onSelectSymbol(row.ce.symbol)}
                      className={`py-1 px-2 text-right cursor-pointer ${
                        ceSelected
                          ? 'bg-indigo-600/25 text-indigo-700 dark:text-indigo-200 font-bold'
                          : `${ceItmBg} ox-text`
                      }`}
                    >
                      <div>{formatPrice(ceLtp)}</div>
                      <div
                        className={`text-[9px] ${
                          ceChg >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {ceChg >= 0 ? '+' : ''}
                        {ceChg.toFixed(1)}%
                      </div>
                    </td>
                    <td className={`py-1 px-1 text-center ${ceItmBg}`}>
                      <div className="inline-flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            onQuickOrder({ symbol: row.ce.symbol, side: 'BUY', price: ceLtp })
                          }
                          title={`Buy ${row.ce.symbol} (${mode})`}
                          className="w-5 h-5 rounded bg-emerald-500/20 hover:bg-emerald-600 text-emerald-700 dark:text-emerald-300 hover:text-white text-[10px] font-bold cursor-pointer"
                        >
                          B
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onQuickOrder({ symbol: row.ce.symbol, side: 'SELL', price: ceLtp })
                          }
                          title={`Sell ${row.ce.symbol} (${mode})`}
                          className="w-5 h-5 rounded bg-rose-500/20 hover:bg-rose-600 text-rose-700 dark:text-rose-300 hover:text-white text-[10px] font-bold cursor-pointer"
                        >
                          S
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onAddBasketLeg({
                              symbol: row.ce.symbol,
                              side: 'BUY',
                              qty: chain.lotSize,
                              orderType: 'LIMIT',
                              product: 'INTRADAY',
                              price: ceLtp,
                              triggerPrice: 0,
                            })
                          }
                          title="Add CE leg to Strategy Basket"
                          className="w-5 h-5 rounded ox-input border ox-border hover:bg-indigo-600 ox-muted hover:text-white flex items-center justify-center cursor-pointer"
                        >
                          <Layers className="w-2.5 h-2.5" />
                        </button>
                      </div>
                    </td>

                    {/* Center Strike */}
                    <td
                      className={`py-1 px-2 text-center font-bold border-x ox-border ${
                        row.isAtm
                          ? 'bg-indigo-600 text-white'
                          : 'ox-surface-alt ox-text'
                      }`}
                    >
                      {row.strike}
                    </td>

                    {/* Put Actions */}
                    <td className={`py-1 px-1 text-center ${peItmBg}`}>
                      <div className="inline-flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() =>
                            onQuickOrder({ symbol: row.pe.symbol, side: 'BUY', price: peLtp })
                          }
                          title={`Buy ${row.pe.symbol} (${mode})`}
                          className="w-5 h-5 rounded bg-emerald-500/20 hover:bg-emerald-600 text-emerald-700 dark:text-emerald-300 hover:text-white text-[10px] font-bold cursor-pointer"
                        >
                          B
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onQuickOrder({ symbol: row.pe.symbol, side: 'SELL', price: peLtp })
                          }
                          title={`Sell ${row.pe.symbol} (${mode})`}
                          className="w-5 h-5 rounded bg-rose-500/20 hover:bg-rose-600 text-rose-700 dark:text-rose-300 hover:text-white text-[10px] font-bold cursor-pointer"
                        >
                          S
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onAddBasketLeg({
                              symbol: row.pe.symbol,
                              side: 'SELL',
                              qty: chain.lotSize,
                              orderType: 'LIMIT',
                              product: 'INTRADAY',
                              price: peLtp,
                              triggerPrice: 0,
                            })
                          }
                          title="Add PE leg to Strategy Basket"
                          className="w-5 h-5 rounded ox-input border ox-border hover:bg-indigo-600 ox-muted hover:text-white flex items-center justify-center cursor-pointer"
                        >
                          <Layers className="w-2.5 h-2.5" />
                        </button>
                      </div>
                    </td>
                    <td
                      onClick={() => onSelectSymbol(row.pe.symbol)}
                      className={`py-1 px-2 text-left cursor-pointer ${
                        peSelected
                          ? 'bg-indigo-600/25 text-indigo-700 dark:text-indigo-200 font-bold'
                          : `${peItmBg} ox-text`
                      }`}
                    >
                      <div>{formatPrice(peLtp)}</div>
                      <div
                        className={`text-[9px] ${
                          peChg >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {peChg >= 0 ? '+' : ''}
                        {peChg.toFixed(1)}%
                      </div>
                    </td>
                    <td className={`py-1 px-1.5 text-left ox-muted ${peItmBg}`}>
                      {(livePe?.delta ?? row.pe.delta).toFixed(2)}
                    </td>
                    <td
                      className={`py-1 px-1.5 text-left ox-muted hidden xl:table-cell ${peItmBg}`}
                    >
                      {(livePe?.iv ?? row.pe.iv).toFixed(1)}
                    </td>
                    <td className={`py-1 px-2 text-left relative ${peItmBg}`}>
                      <div
                        className="absolute inset-y-0.5 left-0 bg-rose-500/20 pointer-events-none"
                        style={{ width: `${peOiPct}%` }}
                      />
                      <span className="relative ox-text">{formatCompactIndian(row.pe.oi)}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
