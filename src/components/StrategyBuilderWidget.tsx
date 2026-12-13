import React, { useEffect, useMemo, useState } from 'react';
import {
  ExternalLink,
  Layers,
  LineChart,
  Play,
  Plus,
  Trash2,
} from 'lucide-react';
import type {
  BasketLeg,
  OptionChainResponse,
  OrderSide,
  QuoteTick,
  TradingMode,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatInr, formatPrice, formatSignedInr } from '../lib/format.ts';

export interface StrategyLegItem {
  id: string;
  enabled: boolean;
  side: OrderSide;
  ratio: number;
  underlying: string;
  optionType: 'CE' | 'PE';
  expiry: string;
  strike: number;
  symbol: string;
  premium: number;
  lotSize: number;
  iv: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
}

interface StrategyBuilderWidgetProps {
  mode: TradingMode;
  underlying: string;
  quotes: Record<string, QuoteTick>;
  basketLegs: BasketLeg[];
  onOpenOptionChain: () => void;
  onSelectSymbol: (symbol: string) => void;
  onExecuteBasketLegs: (legs: BasketLeg[]) => void;
}

function normalCdf(x: number): number {
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.sqrt(2);
  const t = 1 / (1 + p * ax);
  const y = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

function bsPrice(spot: number, strike: number, tYears: number, ivPct: number, type: 'CE' | 'PE'): number {
  const t = Math.max(tYears, 1 / 3650);
  const vol = Math.max(0.05, ivPct / 100);
  const r = 0.065;
  const sqrtT = Math.sqrt(t);
  const d1 = (Math.log(spot / strike) + (r + 0.5 * vol * vol) * t) / (vol * sqrtT);
  const d2 = d1 - vol * sqrtT;
  if (type === 'CE') {
    return Math.max(0, spot * normalCdf(d1) - strike * Math.exp(-r * t) * normalCdf(d2));
  }
  return Math.max(0, strike * Math.exp(-r * t) * normalCdf(-d2) - spot * normalCdf(-d1));
}

export function StrategyBuilderWidget({
  mode,
  underlying,
  quotes,
  basketLegs,
  onOpenOptionChain,
  onSelectSymbol,
  onExecuteBasketLegs,
}: StrategyBuilderWidgetProps) {
  const [chain, setChain] = useState<OptionChainResponse | null>(null);
  const [chainError, setChainError] = useState<string | null>(null);
  const [legs, setLegs] = useState<StrategyLegItem[]>([]);
  const [multiplier, setMultiplier] = useState(1);
  const [payoffTab, setPayoffTab] = useState<'PAYOFF' | 'TABLE' | 'GREEKS'>('PAYOFF');
  const [targetSpotOffset, setTargetSpotOffset] = useState(0);
  const [daysLeft, setDaysLeft] = useState(3);

  const fetchLiveChain = (u: string) => {
    setChainError(null);
    api
      .getOptionChain(u)
      .then((res) => {
        setChain(res);
        setTargetSpotOffset(0);
        // Initialize default Iron Fly when empty
        setLegs((prev) => {
          if (prev.length > 0 && prev[0].underlying === res.underlying) return prev;
          const atmIdx = res.rows.findIndex((r) => r.isAtm);
          const atm = res.rows[atmIdx >= 0 ? atmIdx : Math.floor(res.rows.length / 2)];
          const otmCall = res.rows[Math.min(res.rows.length - 1, (atmIdx >= 0 ? atmIdx : 5) + 2)];
          const otmPut = res.rows[Math.max(0, (atmIdx >= 0 ? atmIdx : 5) - 2)];
          if (!atm || !otmCall || !otmPut) return prev;
          return [
            {
              id: 'leg-1',
              enabled: true,
              side: 'SELL',
              ratio: 1,
              underlying: res.underlying,
              optionType: 'CE',
              expiry: res.expiry,
              strike: atm.strike,
              symbol: atm.ce.symbol,
              premium: atm.ce.ltp,
              lotSize: res.lotSize,
              iv: atm.ce.iv,
              delta: atm.ce.delta,
              gamma: atm.ce.gamma,
              theta: atm.ce.theta,
              vega: atm.ce.vega,
            },
            {
              id: 'leg-2',
              enabled: true,
              side: 'SELL',
              ratio: 1,
              underlying: res.underlying,
              optionType: 'PE',
              expiry: res.expiry,
              strike: atm.strike,
              symbol: atm.pe.symbol,
              premium: atm.pe.ltp,
              lotSize: res.lotSize,
              iv: atm.pe.iv,
              delta: atm.pe.delta,
              gamma: atm.pe.gamma,
              theta: atm.pe.theta,
              vega: atm.pe.vega,
            },
            {
              id: 'leg-3',
              enabled: true,
              side: 'BUY',
              ratio: 1,
              underlying: res.underlying,
              optionType: 'CE',
              expiry: res.expiry,
              strike: otmCall.strike,
              symbol: otmCall.ce.symbol,
              premium: otmCall.ce.ltp,
              lotSize: res.lotSize,
              iv: otmCall.ce.iv,
              delta: otmCall.ce.delta,
              gamma: otmCall.ce.gamma,
              theta: otmCall.ce.theta,
              vega: otmCall.ce.vega,
            },
            {
              id: 'leg-4',
              enabled: true,
              side: 'BUY',
              ratio: 1,
              underlying: res.underlying,
              optionType: 'PE',
              expiry: res.expiry,
              strike: otmPut.strike,
              symbol: otmPut.pe.symbol,
              premium: otmPut.pe.ltp,
              lotSize: res.lotSize,
              iv: otmPut.pe.iv,
              delta: otmPut.pe.delta,
              gamma: otmPut.pe.gamma,
              theta: otmPut.pe.theta,
              vega: otmPut.pe.vega,
            },
          ];
        });
      })
      .catch((err) => {
        setChain(null);
        setChainError(err instanceof Error ? err.message : 'Unable to load live Fyers option chain.');
      });
  };

  useEffect(() => {
    fetchLiveChain(underlying);
  }, [underlying]);

  // Sync any externally added basket legs from Option Chain into strategy builder
  useEffect(() => {
    if (!chain || basketLegs.length === 0) return;
    const latest = basketLegs[basketLegs.length - 1];
    setLegs((prev) => {
      if (prev.some((l) => l.symbol === latest.symbol && l.side === latest.side)) return prev;
      const matchRow = chain.rows.find(
        (r) => r.ce.symbol === latest.symbol || r.pe.symbol === latest.symbol,
      );
      if (!matchRow) return prev;
      const optType: 'CE' | 'PE' = matchRow.ce.symbol === latest.symbol ? 'CE' : 'PE';
      const data = optType === 'CE' ? matchRow.ce : matchRow.pe;
      return [
        ...prev,
        {
          id: latest.id,
          enabled: true,
          side: latest.side,
          ratio: Math.max(1, Math.round(latest.qty / chain.lotSize)),
          underlying: chain.underlying,
          optionType: optType,
          expiry: chain.expiry,
          strike: matchRow.strike,
          symbol: latest.symbol,
          premium: data.ltp,
          lotSize: chain.lotSize,
          iv: data.iv,
          delta: data.delta,
          gamma: data.gamma,
          theta: data.theta,
          vega: data.vega,
        },
      ];
    });
  }, [basketLegs, chain]);

  const spotLive = chain ? quotes[chain.spotSymbol]?.ltp ?? chain.spotLtp : 0;
  const strikeList = useMemo(() => chain?.rows.map((r) => r.strike) ?? [], [chain]);

  const applyPreset = (preset: string) => {
    if (!chain || chain.rows.length < 5) return;
    const atmIdx = Math.max(2, chain.rows.findIndex((r) => r.isAtm));
    const atm = chain.rows[atmIdx];
    const up1 = chain.rows[Math.min(chain.rows.length - 1, atmIdx + 2)];
    const dn1 = chain.rows[Math.max(0, atmIdx - 2)];
    const up2 = chain.rows[Math.min(chain.rows.length - 1, atmIdx + 4)];
    const dn2 = chain.rows[Math.max(0, atmIdx - 4)];

    const mk = (
      row: (typeof chain.rows)[number],
      optType: 'CE' | 'PE',
      side: OrderSide,
    ): StrategyLegItem => {
      const d = optType === 'CE' ? row.ce : row.pe;
      return {
        id: `pre-${Date.now()}-${Math.random()}`,
        enabled: true,
        side,
        ratio: 1,
        underlying: chain.underlying,
        optionType: optType,
        expiry: chain.expiry,
        strike: row.strike,
        symbol: d.symbol,
        premium: quotes[d.symbol]?.ltp ?? d.ltp,
        lotSize: chain.lotSize,
        iv: d.iv,
        delta: d.delta,
        gamma: d.gamma,
        theta: d.theta,
        vega: d.vega,
      };
    };

    if (preset === 'SHORT_STRADDLE') {
      setLegs([mk(atm, 'CE', 'SELL'), mk(atm, 'PE', 'SELL')]);
    } else if (preset === 'SHORT_STRANGLE') {
      setLegs([mk(up1, 'CE', 'SELL'), mk(dn1, 'PE', 'SELL')]);
    } else if (preset === 'IRON_CONDOR') {
      setLegs([
        mk(up1, 'CE', 'SELL'),
        mk(dn1, 'PE', 'SELL'),
        mk(up2, 'CE', 'BUY'),
        mk(dn2, 'PE', 'BUY'),
      ]);
    } else if (preset === 'BULL_CALL_SPREAD') {
      setLegs([mk(atm, 'CE', 'BUY'), mk(up1, 'CE', 'SELL')]);
    } else if (preset === 'BEAR_PUT_SPREAD') {
      setLegs([mk(atm, 'PE', 'BUY'), mk(dn1, 'PE', 'SELL')]);
    } else if (preset === 'LONG_STRADDLE') {
      setLegs([mk(atm, 'CE', 'BUY'), mk(atm, 'PE', 'BUY')]);
    }
  };

  const updateLegStrikeOrType = (id: string, nextStrike: number, nextType: 'CE' | 'PE') => {
    if (!chain) return;
    const row = chain.rows.find((r) => r.strike === nextStrike);
    if (!row) return;
    const d = nextType === 'CE' ? row.ce : row.pe;
    setLegs((prev) =>
      prev.map((l) =>
        l.id === id
          ? {
              ...l,
              strike: nextStrike,
              optionType: nextType,
              symbol: d.symbol,
              premium: quotes[d.symbol]?.ltp ?? d.ltp,
              iv: d.iv,
              delta: d.delta,
              gamma: d.gamma,
              theta: d.theta,
              vega: d.vega,
            }
          : l,
      ),
    );
  };

  const activeLegs = useMemo(
    () =>
      legs
        .filter((l) => l.enabled)
        .map((l) => ({
          ...l,
          livePremium: quotes[l.symbol]?.ltp ?? l.premium,
        })),
    [legs, quotes],
  );

  // Payoff calculation across spot range (±4.5%)
  const payoffAnalysis = useMemo(() => {
    if (activeLegs.length === 0 || !spotLive) return null;
    const minSpot = spotLive * 0.955;
    const maxSpot = spotLive * 1.045;
    const steps = 44;
    const points: Array<{ spot: number; expiryPnl: number; t0Pnl: number }> = [];

    const evalAt = (s: number, tYears: number) => {
      let pnl = 0;
      for (const leg of activeLegs) {
        const qty = leg.ratio * leg.lotSize * multiplier;
        const val =
          tYears <= 0
            ? leg.optionType === 'CE'
              ? Math.max(0, s - leg.strike)
              : Math.max(0, leg.strike - s)
            : bsPrice(s, leg.strike, tYears, leg.iv || 14.5, leg.optionType);
        const legPnl =
          leg.side === 'BUY' ? (val - leg.livePremium) * qty : (leg.livePremium - val) * qty;
        pnl += legPnl;
      }
      return Number(pnl.toFixed(0));
    };

    for (let i = 0; i <= steps; i++) {
      const s = minSpot + ((maxSpot - minSpot) * i) / steps;
      points.push({
        spot: Number(s.toFixed(0)),
        expiryPnl: evalAt(s, 0),
        t0Pnl: evalAt(s, Math.max(0.2, daysLeft) / 365),
      });
    }

    const expVals = points.map((p) => p.expiryPnl);
    const maxProfit = Math.max(...expVals);
    const maxLoss = Math.min(...expVals);
    const hasShort = activeLegs.some((l) => l.side === 'SELL');
    const netPremium = activeLegs.reduce(
      (sum, l) => sum + (l.side === 'SELL' ? l.livePremium : -l.livePremium) * l.ratio,
      0,
    );

    // Find breakevens
    const breakevens: number[] = [];
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const cur = points[i];
      if ((prev.expiryPnl <= 0 && cur.expiryPnl > 0) || (prev.expiryPnl >= 0 && cur.expiryPnl < 0)) {
        const frac = Math.abs(prev.expiryPnl) / Math.max(1, Math.abs(cur.expiryPnl - prev.expiryPnl));
        breakevens.push(Math.round(prev.spot + (cur.spot - prev.spot) * frac));
      }
    }

    // POP approximation from fraction of profitable points weighted around spot
    const profCount = points.filter((p) => p.expiryPnl > 0).length;
    const pop = Math.round((profCount / points.length) * 100);

    // Margin estimate
    const fundsNeeded = activeLegs.reduce((sum, l) => {
      const qty = l.ratio * l.lotSize * multiplier;
      if (l.side === 'BUY') return sum + l.livePremium * qty;
      return sum + spotLive * qty * (hasShort && activeLegs.some((x) => x.side === 'BUY') ? 0.045 : 0.13);
    }, 0);

    // Net Greeks
    const netGreeks = activeLegs.reduce(
      (acc, l) => {
        const sign = l.side === 'BUY' ? 1 : -1;
        const mult = l.ratio * multiplier;
        acc.delta += l.delta * sign * mult;
        acc.gamma += l.gamma * sign * mult;
        acc.theta += l.theta * sign * mult * l.lotSize;
        acc.vega += l.vega * sign * mult * l.lotSize;
        return acc;
      },
      { delta: 0, gamma: 0, theta: 0, vega: 0 },
    );

    const targetSpot = Math.round(spotLive + targetSpotOffset);
    const targetPnl = evalAt(targetSpot, Math.max(0.2, daysLeft) / 365);

    return {
      points,
      minSpot,
      maxSpot,
      maxProfit,
      maxLoss,
      breakevens,
      pop,
      fundsNeeded,
      netPremium,
      netGreeks,
      targetSpot,
      targetPnl,
    };
  }, [activeLegs, spotLive, multiplier, daysLeft, targetSpotOffset]);

  const handleExecuteStrategy = () => {
    if (activeLegs.length === 0) return;
    const basketPayload: BasketLeg[] = activeLegs.map((l) => ({
      id: l.id,
      symbol: l.symbol,
      side: l.side,
      qty: l.ratio * l.lotSize * multiplier,
      orderType: 'LIMIT',
      product: 'INTRADAY',
      price: l.livePremium,
      triggerPrice: 0,
    }));
    onExecuteBasketLegs(basketPayload);
  };

  return (
    <div className="h-full flex flex-col ox-surface border-l ox-border min-h-0">
      {/* Top Header */}
      <div className="px-2.5 py-1.5 border-b ox-border ox-surface-alt flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[11px] font-bold ox-text whitespace-nowrap">Strategy Builder</span>
          <span className="text-[10px] font-mono text-emerald-400 truncate">
            {underlying} {spotLive > 0 ? formatPrice(spotLive) : '—'}
          </span>
        </div>
        <button
          type="button"
          onClick={onOpenOptionChain}
          className="text-[10px] font-medium text-indigo-400 hover:text-indigo-300 flex items-center gap-1 whitespace-nowrap cursor-pointer"
        >
          <ExternalLink className="w-2.5 h-2.5" />
          <span>Option Chain</span>
        </button>
      </div>

      {/* Strategy Preset Controls */}
      <div className="px-2.5 py-1.5 border-b ox-border flex items-center gap-1.5 text-[10px] shrink-0">
        <select
          defaultValue=""
          onChange={(e) => {
            if (e.target.value) applyPreset(e.target.value);
            e.target.value = '';
          }}
          className="flex-1 px-2 py-1 rounded border ox-input text-[10px] focus:outline-none"
        >
          <option value="">Select Strategy Preset...</option>
          <option value="IRON_CONDOR">Iron Condor (Defined Risk)</option>
          <option value="SHORT_STRADDLE">Short ATM Straddle</option>
          <option value="SHORT_STRANGLE">Short Strangle</option>
          <option value="BULL_CALL_SPREAD">Bull Call Spread</option>
          <option value="BEAR_PUT_SPREAD">Bear Put Spread</option>
          <option value="LONG_STRADDLE">Long Straddle</option>
        </select>

        <button
          type="button"
          onClick={() => {
            if (!chain || chain.rows.length === 0) return;
            const atm = chain.rows.find((r) => r.isAtm) ?? chain.rows[0];
            setLegs((prev) => [
              ...prev,
              {
                id: `leg-${Date.now()}`,
                enabled: true,
                side: 'BUY',
                ratio: 1,
                underlying: chain.underlying,
                optionType: 'CE',
                expiry: chain.expiry,
                strike: atm.strike,
                symbol: atm.ce.symbol,
                premium: quotes[atm.ce.symbol]?.ltp ?? atm.ce.ltp,
                lotSize: chain.lotSize,
                iv: atm.ce.iv,
                delta: atm.ce.delta,
                gamma: atm.ce.gamma,
                theta: atm.ce.theta,
                vega: atm.ce.vega,
              },
            ]);
          }}
          className="px-2 py-1 rounded border ox-border ox-text hover:border-indigo-500 flex items-center gap-1 whitespace-nowrap cursor-pointer"
        >
          <Plus className="w-3 h-3" />
          <span>Add Leg</span>
        </button>
      </div>

      {/* Strategy Legs List */}
      <div className="flex-[44] overflow-y-auto min-h-0 border-b ox-border">
        <div className="grid grid-cols-12 px-2 py-1 text-[9px] font-mono ox-muted border-b ox-border ox-surface-alt">
          <span className="col-span-2">B/S</span>
          <span className="col-span-2">Lots</span>
          <span className="col-span-2">Type</span>
          <span className="col-span-4">Strike</span>
          <span className="col-span-2 text-right">LTP</span>
        </div>

        {legs.length === 0 ? (
          <div className="p-4 text-center text-[11px] ox-muted space-y-2">
            <div>
              {chainError
                ? chainError
                : chain
                  ? 'Choose a strategy preset or click Add Leg.'
                  : 'Waiting for live Fyers option chain...'}
            </div>
            {chainError && (
              <button
                type="button"
                onClick={() => fetchLiveChain(underlying)}
                className="px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white text-[10px] font-semibold cursor-pointer"
              >
                Retry Live Chain
              </button>
            )}
          </div>
        ) : (
          legs.map((leg) => {
            const livePrem = quotes[leg.symbol]?.ltp ?? leg.premium;
            const strikeIdx = strikeList.indexOf(leg.strike);
            return (
              <div
                key={leg.id}
                className="grid grid-cols-12 items-center gap-1 px-2 py-1 border-b ox-border text-[10px] font-mono"
              >
                <div className="col-span-2 flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={leg.enabled}
                    onChange={(e) =>
                      setLegs((prev) =>
                        prev.map((x) => (x.id === leg.id ? { ...x, enabled: e.target.checked } : x)),
                      )
                    }
                    className="accent-indigo-500"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setLegs((prev) =>
                        prev.map((x) =>
                          x.id === leg.id ? { ...x, side: x.side === 'BUY' ? 'SELL' : 'BUY' } : x,
                        ),
                      )
                    }
                    className={`w-5 h-5 rounded font-bold text-[10px] text-white cursor-pointer ${
                      leg.side === 'BUY' ? 'bg-emerald-600' : 'bg-rose-600'
                    }`}
                  >
                    {leg.side === 'BUY' ? 'B' : 'S'}
                  </button>
                </div>

                <div className="col-span-2">
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={leg.ratio}
                    onChange={(e) =>
                      setLegs((prev) =>
                        prev.map((x) =>
                          x.id === leg.id ? { ...x, ratio: Math.max(1, Number(e.target.value)) } : x,
                        ),
                      )
                    }
                    className="w-10 px-1 py-0.5 rounded border ox-input text-center text-[10px]"
                  />
                </div>

                <div className="col-span-2">
                  <select
                    value={leg.optionType}
                    onChange={(e) =>
                      updateLegStrikeOrType(leg.id, leg.strike, e.target.value as 'CE' | 'PE')
                    }
                    className="px-1 py-0.5 rounded border ox-input text-[10px]"
                  >
                    <option value="CE">CE</option>
                    <option value="PE">PE</option>
                  </select>
                </div>

                <div className="col-span-4 flex items-center gap-0.5">
                  <button
                    type="button"
                    disabled={strikeIdx <= 0}
                    onClick={() =>
                      strikeIdx > 0 &&
                      updateLegStrikeOrType(leg.id, strikeList[strikeIdx - 1], leg.optionType)
                    }
                    className="px-1 rounded border ox-border ox-muted hover:text-indigo-400 disabled:opacity-30 cursor-pointer"
                  >
                    -
                  </button>
                  <button
                    type="button"
                    onClick={() => onSelectSymbol(leg.symbol)}
                    className="flex-1 text-center ox-text hover:text-indigo-400 font-semibold cursor-pointer"
                  >
                    {leg.strike}
                  </button>
                  <button
                    type="button"
                    disabled={strikeIdx < 0 || strikeIdx >= strikeList.length - 1}
                    onClick={() =>
                      strikeIdx >= 0 &&
                      strikeIdx < strikeList.length - 1 &&
                      updateLegStrikeOrType(leg.id, strikeList[strikeIdx + 1], leg.optionType)
                    }
                    className="px-1 rounded border ox-border ox-muted hover:text-indigo-400 disabled:opacity-30 cursor-pointer"
                  >
                    +
                  </button>
                </div>

                <div className="col-span-2 flex items-center justify-end gap-1">
                  <span className="ox-text">{livePrem.toFixed(1)}</span>
                  <button
                    type="button"
                    onClick={() => setLegs((prev) => prev.filter((x) => x.id !== leg.id))}
                    className="ox-muted hover:text-rose-400 cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Multiplier, Net Premium & Execute Strategy Action Strip */}
      <div className="px-2.5 py-1.5 border-b ox-border ox-surface-alt flex items-center justify-between gap-2 text-[10px] shrink-0">
        <div className="flex items-center gap-2 font-mono">
          <label className="flex items-center gap-1 ox-muted">
            Mult
            <select
              value={multiplier}
              onChange={(e) => setMultiplier(Number(e.target.value))}
              className="px-1 py-0.5 rounded border ox-input text-[10px]"
            >
              {[1, 2, 3, 5, 10].map((m) => (
                <option key={m} value={m}>
                  {m}x
                </option>
              ))}
            </select>
          </label>
          {payoffAnalysis && (
            <span className="ox-text">
              Net{' '}
              <strong className={payoffAnalysis.netPremium >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                {payoffAnalysis.netPremium >= 0 ? '+' : ''}
                {payoffAnalysis.netPremium.toFixed(1)}
              </strong>
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {activeLegs[0] && (
            <button
              type="button"
              onClick={() => onSelectSymbol(activeLegs[0].symbol)}
              title="Load first leg to Chart & Ladder"
              className="px-2 py-1 rounded border ox-border ox-muted hover:text-indigo-400 flex items-center gap-1 cursor-pointer"
            >
              <LineChart className="w-3 h-3" />
              <span>Ladder</span>
            </button>
          )}
          <button
            type="button"
            disabled={activeLegs.length === 0}
            onClick={handleExecuteStrategy}
            className={`px-2.5 py-1 rounded text-[10px] font-bold text-white flex items-center gap-1 disabled:opacity-40 cursor-pointer ${
              mode === 'LIVE' ? 'bg-rose-600 hover:bg-rose-500' : 'bg-indigo-600 hover:bg-indigo-500'
            }`}
          >
            <Play className="w-2.5 h-2.5" />
            <span>{mode === 'LIVE' ? 'Review LIVE' : `Execute (${activeLegs.length})`}</span>
          </button>
        </div>
      </div>

      {/* Bottom Half: Payoff Chart | P&L Table | Greeks */}
      <div className="flex-[56] flex flex-col min-h-0">
        <div className="px-2.5 pt-1 flex items-center justify-between border-b ox-border text-[10px] shrink-0">
          <div className="flex items-center gap-2">
            {(
              [
                ['PAYOFF', 'Payoff Chart'],
                ['TABLE', 'P&L Table'],
                ['GREEKS', 'Greeks'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setPayoffTab(id)}
                className={`py-1.5 font-semibold border-b-2 transition-colors cursor-pointer ${
                  payoffTab === id
                    ? 'border-indigo-500 text-indigo-400'
                    : 'border-transparent ox-muted hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          {payoffAnalysis && (
            <span className="font-mono text-[10px] ox-muted">
              POP <strong className="ox-text">{payoffAnalysis.pop}%</strong>
            </span>
          )}
        </div>

        {payoffAnalysis && (
          <>
            {/* Key Metrics Bar matching OptionX */}
            <div className="grid grid-cols-4 gap-1 px-2.5 py-1.5 border-b ox-border font-mono tabular-nums text-[10px] shrink-0">
              <div>
                <div className="text-[9px] ox-muted">Max Profit</div>
                <div className="font-bold text-emerald-400">
                  {formatInr(payoffAnalysis.maxProfit, 0)}
                </div>
              </div>
              <div>
                <div className="text-[9px] ox-muted">Max Loss</div>
                <div className="font-bold text-rose-400">
                  {formatInr(payoffAnalysis.maxLoss, 0)}
                </div>
              </div>
              <div>
                <div className="text-[9px] ox-muted">Breakeven</div>
                <div className="font-semibold ox-text truncate">
                  {payoffAnalysis.breakevens.length > 0
                    ? payoffAnalysis.breakevens.join(' / ')
                    : '—'}
                </div>
              </div>
              <div className="text-right">
                <div className="text-[9px] ox-muted">Funds Needed</div>
                <div className="font-semibold ox-text">
                  {formatInr(payoffAnalysis.fundsNeeded, 0)}
                </div>
              </div>
            </div>

            {payoffTab === 'PAYOFF' && (
              <div className="flex-1 flex flex-col p-2 min-h-0">
                <div className="flex-1 min-h-0">
                  {(() => {
                    const w = 320;
                    const h = 118;
                    const padL = 8;
                    const padR = 8;
                    const padT = 8;
                    const padB = 18;
                    const plotW = w - padL - padR;
                    const plotH = h - padT - padB;
                    const allPnl = payoffAnalysis.points.flatMap((p) => [p.expiryPnl, p.t0Pnl, 0]);
                    const minY = Math.min(...allPnl);
                    const maxY = Math.max(...allPnl);
                    const spanY = Math.max(100, maxY - minY);
                    const getX = (s: number) =>
                      padL +
                      ((s - payoffAnalysis.minSpot) /
                        Math.max(1, payoffAnalysis.maxSpot - payoffAnalysis.minSpot)) *
                        plotW;
                    const getY = (v: number) => padT + plotH - ((v - minY) / spanY) * plotH;
                    const zeroY = getY(0);

                    const expPath = payoffAnalysis.points
                      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${getX(p.spot)} ${getY(p.expiryPnl)}`)
                      .join(' ');
                    const t0Path = payoffAnalysis.points
                      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${getX(p.spot)} ${getY(p.t0Pnl)}`)
                      .join(' ');

                    const spotX = getX(spotLive);
                    const targetX = getX(payoffAnalysis.targetSpot);
                    const targetY = getY(payoffAnalysis.targetPnl);

                    return (
                      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-full">
                        <defs>
                          <clipPath id="clip-profit">
                            <rect x={padL} y={padT} width={plotW} height={Math.max(0, zeroY - padT)} />
                          </clipPath>
                          <clipPath id="clip-loss">
                            <rect
                              x={padL}
                              y={zeroY}
                              width={plotW}
                              height={Math.max(0, padT + plotH - zeroY)}
                            />
                          </clipPath>
                        </defs>

                        {/* Zero Line */}
                        <line
                          x1={padL}
                          x2={w - padR}
                          y1={zeroY}
                          y2={zeroY}
                          stroke="#64748b"
                          strokeWidth={1}
                        />

                        {/* Green Profit Area & Red Loss Area */}
                        <path
                          d={`${expPath} L ${w - padR} ${zeroY} L ${padL} ${zeroY} Z`}
                          fill="rgba(16, 185, 129, 0.22)"
                          clipPath="url(#clip-profit)"
                        />
                        <path
                          d={`${expPath} L ${w - padR} ${zeroY} L ${padL} ${zeroY} Z`}
                          fill="rgba(239, 68, 68, 0.22)"
                          clipPath="url(#clip-loss)"
                        />

                        {/* Expiry Payoff Line */}
                        <path d={expPath} fill="none" stroke="#10b981" strokeWidth={1.6} />

                        {/* T+0 Live Target Date Curve */}
                        <path
                          d={t0Path}
                          fill="none"
                          stroke="#3b82f6"
                          strokeWidth={1.5}
                          strokeDasharray="3 2"
                        />

                        {/* Current Spot Marker */}
                        <line
                          x1={spotX}
                          x2={spotX}
                          y1={padT}
                          y2={padT + plotH}
                          stroke="#94a3b8"
                          strokeDasharray="2 2"
                          strokeWidth={1}
                        />

                        {/* Interactive Target Spot Pin */}
                        <circle cx={targetX} cy={targetY} r={3.5} fill="#6366f1" />

                        {/* Axis Labels */}
                        <text x={padL} y={h - 3} className="fill-slate-500 text-[8px] font-mono">
                          {payoffAnalysis.minSpot.toFixed(0)}
                        </text>
                        <text
                          x={spotX}
                          y={h - 3}
                          textAnchor="middle"
                          className="fill-indigo-400 text-[8px] font-mono font-bold"
                        >
                          Spot {spotLive.toFixed(0)}
                        </text>
                        <text
                          x={w - padR}
                          y={h - 3}
                          textAnchor="end"
                          className="fill-slate-500 text-[8px] font-mono"
                        >
                          {payoffAnalysis.maxSpot.toFixed(0)}
                        </text>
                      </svg>
                    );
                  })()}
                </div>

                {/* Target Spot & Target Date Sliders */}
                <div className="pt-1 border-t ox-border space-y-1 text-[10px] font-mono shrink-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="ox-muted">
                      {underlying} Target: <strong className="ox-text">{payoffAnalysis.targetSpot}</strong>
                    </span>
                    <span
                      className={`font-bold ${
                        payoffAnalysis.targetPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      Est {formatSignedInr(payoffAnalysis.targetPnl, 0)}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 items-center">
                    <input
                      type="range"
                      min={-Math.round(spotLive * 0.035)}
                      max={Math.round(spotLive * 0.035)}
                      step={25}
                      value={targetSpotOffset}
                      onChange={(e) => setTargetSpotOffset(Number(e.target.value))}
                      className="w-full accent-indigo-500"
                    />
                    <label className="flex items-center gap-1.5 ox-muted">
                      <span>DTE {daysLeft}d</span>
                      <input
                        type="range"
                        min={0}
                        max={14}
                        value={daysLeft}
                        onChange={(e) => setDaysLeft(Number(e.target.value))}
                        className="flex-1 accent-indigo-500"
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}

            {payoffTab === 'TABLE' && (
              <div className="flex-1 overflow-y-auto px-2 py-1 font-mono text-[10px] tabular-nums">
                <table className="w-full border-collapse">
                  <thead className="ox-muted border-b ox-border">
                    <tr>
                      <th className="py-1 text-left">Target Spot</th>
                      <th className="py-1 text-right">T+{daysLeft}d P&amp;L</th>
                      <th className="py-1 text-right">Expiry P&amp;L</th>
                    </tr>
                  </thead>
                  <tbody>
                    {payoffAnalysis.points
                      .filter((_, i) => i % 4 === 0)
                      .map((p) => (
                        <tr key={p.spot} className="border-b ox-border">
                          <td className="py-1 ox-text">{p.spot}</td>
                          <td
                            className={`py-1 text-right ${
                              p.t0Pnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {formatSignedInr(p.t0Pnl, 0)}
                          </td>
                          <td
                            className={`py-1 text-right font-semibold ${
                              p.expiryPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
                            }`}
                          >
                            {formatSignedInr(p.expiryPnl, 0)}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}

            {payoffTab === 'GREEKS' && (
              <div className="flex-1 p-3 grid grid-cols-2 gap-2 font-mono text-[11px] content-start">
                <div className="p-2 rounded border ox-border ox-surface-alt">
                  <div className="text-[9px] ox-muted">Net Delta (Δ)</div>
                  <div className="font-bold ox-text mt-0.5">
                    {payoffAnalysis.netGreeks.delta.toFixed(3)}
                  </div>
                </div>
                <div className="p-2 rounded border ox-border ox-surface-alt">
                  <div className="text-[9px] ox-muted">Net Gamma (Γ)</div>
                  <div className="font-bold ox-text mt-0.5">
                    {payoffAnalysis.netGreeks.gamma.toFixed(5)}
                  </div>
                </div>
                <div className="p-2 rounded border ox-border ox-surface-alt">
                  <div className="text-[9px] ox-muted">Daily Theta (Θ ₹)</div>
                  <div
                    className={`font-bold mt-0.5 ${
                      payoffAnalysis.netGreeks.theta >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {formatSignedInr(payoffAnalysis.netGreeks.theta, 0)}
                  </div>
                </div>
                <div className="p-2 rounded border ox-border ox-surface-alt">
                  <div className="text-[9px] ox-muted">Net Vega (ν ₹)</div>
                  <div className="font-bold text-indigo-400 mt-0.5">
                    {formatSignedInr(payoffAnalysis.netGreeks.vega, 0)}
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
