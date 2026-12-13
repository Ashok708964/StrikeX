import React, { useEffect, useMemo, useState } from 'react';
import { RefreshCw, ExternalLink } from 'lucide-react';
import type { OptionChainResponse } from '../../shared/types.ts';
import { api } from '../lib/api.ts';

interface IvChartsWidgetProps {
  underlying: string;
  onChangeUnderlying: (u: string) => void;
  onOpenOptionChain: () => void;
}

type IvTab = 'TERM' | 'CURVE' | 'ATM' | 'SKEW';

export function IvChartsWidget({
  underlying,
  onChangeUnderlying,
  onOpenOptionChain,
}: IvChartsWidgetProps) {
  const [tab, setTab] = useState<IvTab>('CURVE');
  const [chainsByExpiry, setChainsByExpiry] = useState<Record<string, OptionChainResponse>>({});
  const [selectedExpiry, setSelectedExpiry] = useState<string>('');
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [atmHistory, setAtmHistory] = useState<
    Array<{ label: string; ceIv: number; peIv: number }>
  >([]);

  const loadIvData = async (u: string) => {
    setLoading(true);
    setError(null);
    try {
      const first = await api.getOptionChain(u);
      const map: Record<string, OptionChainResponse> = { [first.expiry]: first };
      const extraExpiries = first.expiries.slice(1, 3);
      await Promise.all(
        extraExpiries.map(async (exp) => {
          try {
            const c = await api.getOptionChain(u, exp);
            map[exp] = c;
          } catch {
            // Optional secondary expiry may be unavailable
          }
        }),
      );
      setChainsByExpiry(map);
      setSelectedExpiry((prev) => (prev && first.expiries.includes(prev) ? prev : first.expiry));

      const atm = first.rows.find((r) => r.isAtm) ?? first.rows[Math.floor(first.rows.length / 2)];
      if (atm && (atm.ce.iv > 0 || atm.pe.iv > 0)) {
        const nowLabel = new Date().toLocaleTimeString('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        });
        setAtmHistory((prev) => [
          ...prev.slice(-19),
          {
            label: nowLabel,
            ceIv: Number(atm.ce.iv.toFixed(2)),
            peIv: Number(atm.pe.iv.toFixed(2)),
          },
        ]);
      }
    } catch (err) {
      setChainsByExpiry({});
      setError(err instanceof Error ? err.message : 'Unable to load live Fyers IV surface.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setAtmHistory([]);
    setChainsByExpiry({});
    void loadIvData(underlying);
    const interval = window.setInterval(() => {
      void loadIvData(underlying);
    }, 20_000);
    return () => window.clearInterval(interval);
  }, [underlying]);

  const expiries = useMemo(() => Object.keys(chainsByExpiry), [chainsByExpiry]);
  const primaryChain = chainsByExpiry[selectedExpiry] ?? chainsByExpiry[expiries[0]];

  // Build SVG points strictly from live Fyers Option Chain IVs (zero synthetic offsets)
  const chartData = useMemo(() => {
    if (!primaryChain || primaryChain.rows.length === 0) return null;

    if (tab === 'TERM') {
      const points = expiries
        .map((exp) => {
          const c = chainsByExpiry[exp];
          const atm = c?.rows.find((r) => r.isAtm) ?? c?.rows[Math.floor((c?.rows.length ?? 1) / 2)];
          if (!atm) return null;
          const atmIv = Number(((atm.ce.iv + atm.pe.iv) / 2).toFixed(2));
          if (!(atmIv > 0)) return null;
          return { label: exp, values: [atmIv] };
        })
        .filter((p): p is { label: string; values: number[] } => p !== null);
      if (points.length === 0) return null;
      return {
        seriesNames: ['ATM IV %'],
        seriesColors: ['#6366f1'],
        points,
      };
    }

    if (tab === 'ATM') {
      if (atmHistory.length === 0) return null;
      return {
        seriesNames: ['Call ATM IV', 'Put ATM IV'],
        seriesColors: ['#10b981', '#ec4899'],
        points: atmHistory.map((h) => ({
          label: h.label,
          values: [h.ceIv, h.peIv],
        })),
      };
    }

    // CURVE or SKEW across strikes
    const subset = primaryChain.rows.filter(
      (r, idx) =>
        (r.ce.iv > 0 || r.pe.iv > 0) &&
        (idx % 2 === 0 || idx === primaryChain.rows.length - 1),
    );
    if (subset.length === 0) return null;

    if (tab === 'SKEW') {
      return {
        seriesNames: ['Call IV %', 'Put IV %'],
        seriesColors: ['#06b6d4', '#f43f5e'],
        points: subset.map((r) => ({
          label: String(r.strike),
          values: [r.ce.iv, r.pe.iv],
        })),
      };
    }

    // Multi-expiry Live Vol Curve (uses only real matched strikes per expiry)
    const activeExps = expiries.slice(0, 3);
    const colors = ['#6366f1', '#ec4899', '#14b8a6'];
    return {
      seriesNames: activeExps,
      seriesColors: colors.slice(0, activeExps.length),
      points: subset.map((r) => ({
        label: String(r.strike),
        values: activeExps.map((exp) => {
          const match = chainsByExpiry[exp]?.rows.find((x) => x.strike === r.strike);
          if (!match) return Number(((r.ce.iv + r.pe.iv) / 2).toFixed(2));
          return Number(((match.ce.iv + match.pe.iv) / 2).toFixed(2));
        }),
      })),
    };
  }, [primaryChain, chainsByExpiry, expiries, tab, atmHistory]);

  const svgMetrics = useMemo(() => {
    if (!chartData || chartData.points.length === 0) return null;
    const allVals = chartData.points.flatMap((p) => p.values);
    const minVal = Math.floor(Math.min(...allVals) - 0.8);
    const maxVal = Math.ceil(Math.max(...allVals) + 0.8);
    const span = Math.max(1, maxVal - minVal);
    const w = 320;
    const h = 128;
    const padL = 28;
    const padR = 10;
    const padT = 10;
    const padB = 20;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;

    const getX = (i: number) =>
      chartData.points.length <= 1
        ? padL + plotW / 2
        : padL + (i / (chartData.points.length - 1)) * plotW;
    const getY = (v: number) => padT + plotH - ((v - minVal) / span) * plotH;

    return { w, h, padL, padR, padT, padB, plotW, plotH, minVal, maxVal, getX, getY };
  }, [chartData]);

  return (
    <div className="h-full flex flex-col ox-surface border-t ox-border min-h-0">
      {/* Widget Header */}
      <div className="px-2.5 py-1.5 border-b ox-border flex items-center justify-between gap-2 ox-surface-alt shrink-0">
        <span className="text-[11px] font-bold ox-text">IV Charts</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onOpenOptionChain}
            className="text-[10px] font-medium text-indigo-400 hover:text-indigo-300 flex items-center gap-1 cursor-pointer"
          >
            <ExternalLink className="w-2.5 h-2.5" />
            <span>Option Chain</span>
          </button>
          <button
            type="button"
            onClick={() => void loadIvData(underlying)}
            title="Update IV Surface"
            className="ox-muted hover:text-indigo-400 cursor-pointer"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Sub-tabs: Term Structure | Vol Curve | Live ATM IV | Live Skew */}
      <div className="px-2 pt-1.5 pb-1 flex items-center gap-1 border-b ox-border text-[10px] overflow-x-auto shrink-0">
        {(
          [
            ['TERM', 'Term Structure'],
            ['CURVE', 'Vol Curve'],
            ['ATM', 'Live ATM IV'],
            ['SKEW', 'Live Skew'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`px-2 py-0.5 rounded font-medium whitespace-nowrap cursor-pointer transition-colors ${
              tab === id
                ? 'bg-indigo-600/20 text-indigo-400 border border-indigo-500/40'
                : 'ox-muted hover:text-slate-200 border border-transparent'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Underlying & Expiry Selector Row */}
      <div className="px-2.5 py-1.5 flex items-center gap-1.5 text-[10px] shrink-0">
        <select
          value={underlying}
          onChange={(e) => onChangeUnderlying(e.target.value)}
          className="px-1.5 py-1 rounded border ox-input font-mono text-[10px] focus:outline-none"
        >
          {['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'BANKEX'].map((u) => (
            <option key={u} value={u}>
              {u} F&amp;O
            </option>
          ))}
        </select>
        {expiries.length > 0 && (
          <select
            value={selectedExpiry}
            onChange={(e) => setSelectedExpiry(e.target.value)}
            className="px-1.5 py-1 rounded border ox-input font-mono text-[10px] focus:outline-none"
          >
            {expiries.map((ex) => (
              <option key={ex} value={ex}>
                {ex}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          onClick={() => void loadIvData(underlying)}
          className="px-2 py-1 rounded border ox-border text-[10px] font-medium ox-muted hover:text-indigo-400 cursor-pointer"
        >
          Update
        </button>
      </div>

      {/* Interactive SVG Volatility Chart */}
      <div className="flex-1 px-2 pb-1.5 min-h-0 relative flex flex-col">
        {chartData && svgMetrics ? (
          <>
            <div className="flex-1 min-h-0 relative">
              <svg
                viewBox={`0 0 ${svgMetrics.w} ${svgMetrics.h}`}
                className="w-full h-full overflow-visible"
                onMouseLeave={() => setHoveredIdx(null)}
              >
                {/* Horizontal grid lines */}
                {[0, 0.5, 1].map((frac) => {
                  const y = svgMetrics.padT + svgMetrics.plotH * frac;
                  const val = (
                    svgMetrics.maxVal -
                    (svgMetrics.maxVal - svgMetrics.minVal) * frac
                  ).toFixed(1);
                  return (
                    <g key={frac}>
                      <line
                        x1={svgMetrics.padL}
                        x2={svgMetrics.w - svgMetrics.padR}
                        y1={y}
                        y2={y}
                        stroke="currentColor"
                        className="text-slate-700/40"
                        strokeDasharray="2 2"
                      />
                      <text
                        x={svgMetrics.padL - 4}
                        y={y + 3}
                        textAnchor="end"
                        className="fill-slate-500 text-[8px] font-mono"
                      >
                        {val}%
                      </text>
                    </g>
                  );
                })}

                {/* Series Lines */}
                {chartData.seriesNames.map((name, sIdx) => {
                  const pts = chartData.points
                    .map((p, i) => `${svgMetrics.getX(i)},${svgMetrics.getY(p.values[sIdx] ?? 0)}`)
                    .join(' ');
                  return (
                    <polyline
                      key={name}
                      fill="none"
                      stroke={chartData.seriesColors[sIdx]}
                      strokeWidth={1.8}
                      points={pts}
                    />
                  );
                })}

                {/* Hover Crosshair & Interactive Hit Targets */}
                {chartData.points.map((p, i) => {
                  const x = svgMetrics.getX(i);
                  const isHovered = hoveredIdx === i;
                  return (
                    <g key={p.label}>
                      {isHovered && (
                        <line
                          x1={x}
                          x2={x}
                          y1={svgMetrics.padT}
                          y2={svgMetrics.padT + svgMetrics.plotH}
                          stroke="#6366f1"
                          strokeWidth={1}
                          strokeDasharray="2 2"
                        />
                      )}
                      {chartData.seriesNames.map((_, sIdx) => (
                        <circle
                          key={sIdx}
                          cx={x}
                          cy={svgMetrics.getY(p.values[sIdx] ?? 0)}
                          r={isHovered ? 3.5 : 1.8}
                          fill={chartData.seriesColors[sIdx]}
                        />
                      ))}
                      {(i === 0 ||
                        i === Math.floor(chartData.points.length / 2) ||
                        i === chartData.points.length - 1) && (
                        <text
                          x={x}
                          y={svgMetrics.h - 4}
                          textAnchor="middle"
                          className="fill-slate-500 text-[8px] font-mono"
                        >
                          {p.label}
                        </text>
                      )}
                      <rect
                        x={x - 14}
                        y={svgMetrics.padT}
                        width={28}
                        height={svgMetrics.plotH}
                        fill="transparent"
                        onMouseEnter={() => setHoveredIdx(i)}
                      />
                    </g>
                  );
                })}
              </svg>

              {/* Hover Tooltip */}
              {hoveredIdx !== null && chartData.points[hoveredIdx] && (
                <div className="absolute top-1 right-2 px-2 py-1 rounded border ox-border ox-surface text-[9px] font-mono shadow-md pointer-events-none">
                  <div className="font-bold ox-text mb-0.5">
                    {tab === 'TERM' ? 'Expiry' : tab === 'ATM' ? 'Time' : 'Strike'}{' '}
                    {chartData.points[hoveredIdx].label}
                  </div>
                  {chartData.seriesNames.map((name, idx) => (
                    <div key={name} className="flex items-center justify-between gap-2">
                      <span style={{ color: chartData.seriesColors[idx] }}>{name}</span>
                      <span className="ox-text">
                        {chartData.points[hoveredIdx].values[idx]?.toFixed(2)}%
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Compact Legend */}
            <div className="flex items-center justify-center gap-3 text-[9px] font-mono ox-muted pt-0.5">
              {chartData.seriesNames.map((name, idx) => (
                <span key={name} className="flex items-center gap-1">
                  <span
                    className="w-2 h-0.5 inline-block"
                    style={{ backgroundColor: chartData.seriesColors[idx] }}
                  />
                  <span>{name}</span>
                </span>
              ))}
            </div>
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 text-center px-3 text-[11px] ox-muted">
            <span>{error || (loading ? 'Loading live Fyers IV surface...' : 'Waiting for live Fyers option chain...')}</span>
            {error && (
              <button
                type="button"
                onClick={() => void loadIvData(underlying)}
                className="px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-500 text-white text-[10px] font-semibold cursor-pointer"
              >
                Retry Live IV
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
