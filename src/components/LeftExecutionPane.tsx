import React, { useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  ExternalLink,
  ListOrdered,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import type {
  Instrument,
  OrderSide,
  QuoteTick,
  TradingMode,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatPrice, formatShortSymbol } from '../lib/format.ts';

interface WatchlistWidgetProps {
  mode: TradingMode;
  watchlist: string[];
  selectedSymbol: string;
  quotes: Record<string, QuoteTick>;
  onSelectSymbol: (symbol: string) => void;
  onAddWatchlist: (symbol: string) => void;
  onRemoveWatchlist: (symbol: string) => void;
  onQuickTrade: (params: { symbol: string; side: OrderSide; price: number }) => void;
  onOpenOptionChain: () => void;
}

export function LeftExecutionPane({
  mode,
  watchlist,
  selectedSymbol,
  quotes,
  onSelectSymbol,
  onAddWatchlist,
  onRemoveWatchlist,
  onQuickTrade,
  onOpenOptionChain,
}: WatchlistWidgetProps) {
  const [activeSlot, setActiveSlot] = useState<number>(1);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Instrument[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!searchQuery.trim()) {
      setSearchResults([]);
      return;
    }
    setSearching(true);
    const t = window.setTimeout(() => {
      api
        .searchInstruments(searchQuery)
        .then((res) => setSearchResults(res.instruments))
        .catch(() => setSearchResults([]))
        .finally(() => setSearching(false));
    }, 160);
    return () => window.clearTimeout(t);
  }, [searchQuery]);

  // Filter watchlist cleanly by OptionX numbered tabs (1=All, 2=NIFTY, 3=BANKNIFTY/SENSEX, 4=Equity)
  const filteredSymbols = useMemo(() => {
    if (activeSlot === 1) return watchlist;
    if (activeSlot === 2) return watchlist.filter((s) => s.includes('NIFTY') && !s.includes('BANK'));
    if (activeSlot === 3) return watchlist.filter((s) => s.includes('BANK') || s.includes('SENSEX'));
    return watchlist.filter((s) => s.endsWith('-EQ') || s.endsWith('-A') || s.endsWith('FUT'));
  }, [watchlist, activeSlot]);

  // Group symbols OptionX-style (NIFTY 50, BANKNIFTY, BSE SENSEX, EQUITIES)
  const grouped = useMemo(() => {
    const groups: Record<string, string[]> = {};
    for (const sym of filteredSymbols) {
      let grp = 'EQUITIES & FUTURES';
      if (sym.includes('NIFTY') && !sym.includes('BANK')) grp = 'NIFTY 50';
      else if (sym.includes('BANKNIFTY') || sym.includes('NIFTYBANK')) grp = 'BANK NIFTY';
      else if (sym.includes('SENSEX') || sym.includes('BANKEX')) grp = 'BSE F&O';
      if (!groups[grp]) groups[grp] = [];
      groups[grp].push(sym);
    }
    return Object.entries(groups);
  }, [filteredSymbols]);

  return (
    <div className="h-full flex flex-col ox-surface min-h-0">
      {/* OptionX My Watchlist Header */}
      <div className="px-2.5 py-1.5 border-b ox-border ox-surface-alt flex items-center justify-between gap-2 shrink-0">
        <span className="text-[11px] font-bold ox-text">My Watchlist</span>
        <button
          type="button"
          onClick={onOpenOptionChain}
          className="text-[10px] font-medium text-indigo-400 hover:text-indigo-300 flex items-center gap-1 cursor-pointer"
        >
          <ExternalLink className="w-2.5 h-2.5" />
          <span>Option Chain</span>
        </button>
      </div>

      {/* Numbered Tabs (1 2 3 4) + Symbol Master Search */}
      <div className="px-2 py-1.5 border-b ox-border space-y-1.5 shrink-0">
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1">
            {[
              [1, '1'],
              [2, '2'],
              [3, '3'],
              [4, '4'],
            ].map(([slot, label]) => (
              <button
                key={slot}
                type="button"
                onClick={() => setActiveSlot(Number(slot))}
                title={
                  slot === 1
                    ? 'All Watchlist'
                    : slot === 2
                      ? 'NIFTY Options'
                      : slot === 3
                        ? 'BANKNIFTY & SENSEX'
                        : 'Equities & Futures'
                }
                className={`w-6 h-5 text-[10px] font-mono font-semibold rounded border cursor-pointer ${
                  activeSlot === slot
                    ? 'bg-indigo-600 border-indigo-500 text-white'
                    : 'ox-border ox-surface-alt ox-muted hover:text-indigo-400'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="relative flex-1">
            <Search className="w-3 h-3 ox-muted absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Add NSE/BSE symbol..."
              className="w-full pl-6 pr-2 py-0.5 text-[10px] rounded border ox-input focus:outline-none focus:border-indigo-500"
            />

            {searchQuery.trim() && (
              <div className="absolute left-0 right-0 top-6 z-40 max-h-56 overflow-y-auto rounded border ox-border ox-surface shadow-xl">
                {searching ? (
                  <div className="p-2 text-[10px] ox-muted">Searching symbol master...</div>
                ) : searchResults.length === 0 ? (
                  <div className="p-2 text-[10px] ox-muted">No matching contracts.</div>
                ) : (
                  searchResults.map((inst) => (
                    <div
                      key={inst.symbol}
                      className="px-2 py-1.5 border-b ox-border hover:bg-indigo-500/10 flex items-center justify-between gap-1 text-[10px]"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onSelectSymbol(inst.symbol);
                          setSearchQuery('');
                        }}
                        className="flex-1 text-left min-w-0 cursor-pointer"
                      >
                        <div className="font-semibold ox-text truncate">{inst.displayName}</div>
                        <div className="text-[9px] font-mono ox-muted">
                          {inst.exchange}:{inst.segment} · Lot {inst.lotSize}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onAddWatchlist(inst.symbol);
                          setSearchQuery('');
                        }}
                        className="p-1 rounded bg-indigo-600/20 text-indigo-400 hover:bg-indigo-600 hover:text-white cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Grouped Watchlist Rows with OptionX Hover B / S / Ladder / Chart / Delete Overlay */}
      <div className="flex-1 overflow-y-auto min-h-0">
        {grouped.map(([groupName, syms]) => (
          <div key={groupName}>
            <div className="px-2.5 py-1 text-[9px] font-bold tracking-wider ox-muted ox-surface-alt border-b ox-border">
              {groupName}
            </div>
            {syms.map((sym) => {
              const q = quotes[sym];
              const active = sym === selectedSymbol;
              const isPos = (q?.change ?? 0) >= 0;
              const isIndex = sym.endsWith('-INDEX');
              return (
                <div
                  key={sym}
                  className={`group relative px-2.5 py-1.5 border-b ox-border flex items-center justify-between gap-1.5 transition-colors ${
                    active ? 'bg-indigo-500/15' : 'hover:bg-indigo-500/10'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectSymbol(sym)}
                    className="flex-1 text-left min-w-0 cursor-pointer"
                  >
                    <div className="text-[11px] font-semibold ox-text truncate">
                      {formatShortSymbol(sym)}
                    </div>
                  </button>

                  {/* Default Metrics (hidden on hover when quick actions appear) */}
                  <div className="flex items-center gap-2 font-mono tabular-nums text-[10px] shrink-0 group-hover:opacity-0 transition-opacity">
                    {q && (
                      <span className="ox-muted hidden xl:inline">
                        {q.change >= 0 ? '+' : ''}
                        {q.change.toFixed(1)}
                      </span>
                    )}
                    {q && (
                      <span className={isPos ? 'text-emerald-500' : 'text-rose-500'}>
                        {q.changePct >= 0 ? '+' : ''}
                        {q.changePct.toFixed(2)}%
                      </span>
                    )}
                    <span
                      className={`font-bold min-w-[54px] text-right ${
                        isPos ? 'text-emerald-500' : 'text-rose-500'
                      }`}
                    >
                      {q ? formatPrice(q.ltp) : '—'}
                    </span>
                  </div>

                  {/* OptionX Hover Action Overlay: [B] [S] [Ladder] [Chart] [Delete] */}
                  <div className="hidden group-hover:flex items-center gap-1 absolute right-2 top-1/2 -translate-y-1/2 ox-surface px-1 py-0.5 rounded shadow">
                    {!isIndex && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            onQuickTrade({
                              symbol: sym,
                              side: 'BUY',
                              price: q?.ask || q?.ltp || 0,
                            })
                          }
                          title={`Quick Buy (${mode})`}
                          className="w-5 h-5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] font-bold cursor-pointer"
                        >
                          B
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onQuickTrade({
                              symbol: sym,
                              side: 'SELL',
                              price: q?.bid || q?.ltp || 0,
                            })
                          }
                          title={`Quick Sell (${mode})`}
                          className="w-5 h-5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-bold cursor-pointer"
                        >
                          S
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => onSelectSymbol(sym)}
                      title="Open in Price Ladder"
                      className="w-5 h-5 rounded border ox-border ox-surface-alt ox-text hover:border-indigo-500 flex items-center justify-center cursor-pointer"
                    >
                      <ListOrdered className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onSelectSymbol(sym)}
                      title="Open Chart"
                      className="w-5 h-5 rounded border ox-border ox-surface-alt ox-text hover:border-indigo-500 flex items-center justify-center cursor-pointer"
                    >
                      <BarChart3 className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onRemoveWatchlist(sym)}
                      title="Remove from Watchlist"
                      className="w-5 h-5 rounded border ox-border ox-surface-alt ox-muted hover:text-rose-400 flex items-center justify-center cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
