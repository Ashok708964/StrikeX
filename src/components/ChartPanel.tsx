import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlignJustify,
  BarChart2,
  Camera,
  ChevronDown,
  Crosshair,
  Eye,
  EyeOff,
  LayoutGrid,
  Lock,
  Magnet,
  Minus,
  Pencil,
  PlusCircle,
  Redo2,
  Ruler,
  Search,
  Settings,
  Sliders,
  TrendingUp,
  Type,
  Undo2,
  Unlock,
  ZoomIn,
} from 'lucide-react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  HistogramSeries,
  LineSeries,
  LineStyle,
  PriceScaleMode,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from 'lightweight-charts';
import type {
  BracketGroup,
  CandleBar,
  Instrument,
  OrderRecord,
  OrderSide,
  PositionRecord,
  ProductType,
  QuoteTick,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatPrice, formatShortSymbol } from '../lib/format.ts';

export const CHART_INDICES: Array<{ label: string; underlying: string; symbol: string }> = [
  { label: 'NIFTY 50', underlying: 'NIFTY', symbol: 'NSE:NIFTY50-INDEX' },
  { label: 'BANKNIFTY', underlying: 'BANKNIFTY', symbol: 'NSE:NIFTYBANK-INDEX' },
  { label: 'FINNIFTY', underlying: 'FINNIFTY', symbol: 'NSE:FINNIFTY-INDEX' },
  { label: 'MIDCPNIFTY', underlying: 'MIDCPNIFTY', symbol: 'NSE:MIDCPNIFTY-INDEX' },
  { label: 'SENSEX', underlying: 'SENSEX', symbol: 'BSE:SENSEX-INDEX' },
  { label: 'BANKEX', underlying: 'BANKEX', symbol: 'BSE:BANKEX-INDEX' },
  { label: 'INDIA VIX', underlying: 'INDIAVIX', symbol: 'NSE:INDIAVIX-INDEX' },
];

interface ChartPanelProps {
  symbol: string;
  instrument: Instrument | null;
  theme: 'dark' | 'light';
  timeframe: '1m' | '3m' | '5m' | '15m' | '1D';
  onChangeTimeframe: (tf: '1m' | '3m' | '5m' | '15m' | '1D') => void;
  quote: QuoteTick | undefined;
  position?: PositionRecord;
  openOrders?: OrderRecord[];
  activeBrackets?: BracketGroup[];
  isIndexChart?: boolean;
  variant?: 'compact' | 'tradingview';
  onChangeIndex?: (underlying: string, indexSymbol: string) => void;
  onSelectSymbol?: (symbol: string) => void;
  onLoadInLadder?: () => void;
  onQuickChartOrder?: (params: { side: OrderSide; qty: number; product: ProductType }) => void;
}

const TIMEFRAMES: Array<'1m' | '3m' | '5m' | '15m' | '1D'> = ['1m', '3m', '5m', '15m', '1D'];

function getBucketSec(tf: '1m' | '3m' | '5m' | '15m' | '1D'): number {
  switch (tf) {
    case '1m':
      return 60;
    case '3m':
      return 180;
    case '5m':
      return 300;
    case '15m':
      return 900;
    case '1D':
      return 86400;
  }
}

function formatIstClock(): string {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date());
  } catch {
    return new Date().toTimeString().slice(0, 8);
  }
}

export function ChartPanel({
  symbol,
  instrument,
  theme,
  timeframe,
  onChangeTimeframe,
  quote,
  position,
  openOrders = [],
  activeBrackets = [],
  isIndexChart = false,
  variant = 'compact',
  onChangeIndex,
  onSelectSymbol,
  onLoadInLadder,
  onQuickChartOrder,
}: ChartPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const vwapSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const customLinesRef = useRef<IPriceLine[]>([]);
  const lastBarRef = useRef<CandleBar | null>(null);

  const [feedSource, setFeedSource] = useState<'FYERS_LIVE' | 'UPSTOX_LIVE' | 'PAPER_SIMULATED'>('FYERS_LIVE');
  const [showVwap, setShowVwap] = useState(variant === 'compact');
  const [showOverlays, setShowOverlays] = useState(true);
  const [loading, setLoading] = useState(false);
  const [chartError, setChartError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [tfMenuOpen, setTfMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Instrument[]>([]);

  // TradingView chrome state
  const [activeTool, setActiveTool] = useState<'cursor' | 'hline' | 'trend' | 'measure'>('cursor');
  const [magnetOn, setMagnetOn] = useState(false);
  const [lockedDrawings, setLockedDrawings] = useState(false);
  const [scaleMode, setScaleMode] = useState<'normal' | 'percent' | 'log'>('normal');
  const [autoScale, setAutoScale] = useState(true);
  const [istTime, setIstTime] = useState(() => formatIstClock());
  const [quickLots, setQuickLots] = useState(1);
  const [quickProduct, setQuickProduct] = useState<ProductType>('MARGIN');

  const lotSize = instrument?.lotSize ?? 75;
  const quickQty = quickLots * lotSize;

  useEffect(() => {
    if (variant !== 'tradingview') return;
    const t = window.setInterval(() => setIstTime(formatIstClock()), 1000);
    return () => window.clearInterval(t);
  }, [variant]);

  const handleSymbolSearch = (val: string) => {
    setSearchQuery(val);
    if (!val.trim()) {
      setSearchResults([]);
      return;
    }
    api
      .searchInstruments(val)
      .then((res) => setSearchResults(res.instruments.slice(0, 10)))
      .catch(() => setSearchResults([]));
  };

  // Initialize TradingView Lightweight Chart once
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const isDark = theme === 'dark';
    const isTv = variant === 'tradingview';
    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: isDark ? '#0B1019' : '#FFFFFF' },
        textColor: isDark ? '#94A3B8' : '#334155',
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 10,
      },
      grid: {
        vertLines: { color: isDark ? '#162032' : '#F3F4F6' },
        horzLines: { color: isDark ? '#162032' : '#F3F4F6' },
      },
      crosshair: {
        vertLine: {
          color: isDark ? '#334155' : '#94A3B8',
          labelBackgroundColor: isDark ? '#1E293B' : '#334155',
        },
        horzLine: {
          color: isDark ? '#334155' : '#94A3B8',
          labelBackgroundColor: isDark ? '#1E293B' : '#334155',
        },
      },
      rightPriceScale: {
        borderColor: isDark ? '#1E293B' : '#E5E7EB',
        scaleMargins: { top: isTv ? 0.14 : 0.08, bottom: isTv ? 0.14 : 0.22 },
      },
      timeScale: {
        borderColor: isDark ? '#1E293B' : '#E5E7EB',
        timeVisible: true,
        secondsVisible: false,
      },
      width: el.clientWidth,
      height: el.clientHeight,
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: isTv ? '#089981' : '#16A34A',
      downColor: isTv ? '#F23645' : '#EF4444',
      borderVisible: false,
      wickUpColor: isTv ? '#089981' : '#16A34A',
      wickDownColor: isTv ? '#F23645' : '#EF4444',
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume',
    });
    chart.priceScale('volume').applyOptions({
      scaleMargins: { top: 0.85, bottom: 0 },
    });

    const vwapSeries = chart.addSeries(LineSeries, {
      color: '#4F46E5',
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
    });

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;
    vwapSeriesRef.current = vwapSeries;

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 0 && height > 0) {
          chart.applyOptions({ width, height });
        }
      }
    });
    resizeObserver.observe(el);

    return () => {
      resizeObserver.disconnect();
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      vwapSeriesRef.current = null;
      priceLinesRef.current = [];
      customLinesRef.current = [];
    };
  }, [variant]);

  // Update chart palette dynamically when Dark/Light theme toggles
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const isDark = theme === 'dark';
    chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: isDark ? '#0B1019' : '#FFFFFF' },
        textColor: isDark ? '#94A3B8' : '#334155',
      },
      grid: {
        vertLines: { color: isDark ? '#162032' : '#F3F4F6' },
        horzLines: { color: isDark ? '#162032' : '#F3F4F6' },
      },
      rightPriceScale: { borderColor: isDark ? '#1E293B' : '#E5E7EB' },
      timeScale: { borderColor: isDark ? '#1E293B' : '#E5E7EB' },
    });
  }, [theme]);

  // Sync %, log, auto scale modes on right price scale
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.priceScale('right').applyOptions({
      mode:
        scaleMode === 'percent'
          ? PriceScaleMode.Percentage
          : scaleMode === 'log'
            ? PriceScaleMode.Logarithmic
            : PriceScaleMode.Normal,
      autoScale,
    });
  }, [scaleMode, autoScale]);

  // Load live Fyers candles on symbol/timeframe change
  useEffect(() => {
    let active = true;
    setLoading(true);
    setChartError(null);
    api
      .getCandles(symbol, timeframe)
      .then((res) => {
        if (
          !active ||
          !candleSeriesRef.current ||
          !volumeSeriesRef.current ||
          !vwapSeriesRef.current
        ) {
          return;
        }
        const bars = Array.isArray(res?.candles) ? res.candles : [];
        if (bars.length === 0) {
          throw new Error(`No live Fyers candles returned for ${formatShortSymbol(symbol)}.`);
        }
        setFeedSource(res.feedSource);
        setChartError(null);
        lastBarRef.current = bars[bars.length - 1] ?? null;

        candleSeriesRef.current.setData(
          bars.map((b) => ({
            time: b.time as UTCTimestamp,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
          })),
        );
        volumeSeriesRef.current.setData(
          variant === 'tradingview'
            ? []
            : bars.map((b) => ({
                time: b.time as UTCTimestamp,
                value: b.volume,
                color: b.close >= b.open ? 'rgba(22, 163, 74, 0.35)' : 'rgba(239, 68, 68, 0.35)',
              })),
        );
        vwapSeriesRef.current.setData(
          showVwap
            ? bars
                .filter((b) => b.vwap !== undefined)
                .map((b) => ({ time: b.time as UTCTimestamp, value: b.vwap! }))
            : [],
        );
        chartRef.current?.timeScale().fitContent();
      })
      .catch((err) => {
        if (!active) return;
        lastBarRef.current = null;
        candleSeriesRef.current?.setData([]);
        volumeSeriesRef.current?.setData([]);
        vwapSeriesRef.current?.setData([]);
        setChartError(
          err instanceof Error ? err.message : 'Unable to load live Fyers chart history.',
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [symbol, timeframe, showVwap, variant, reloadNonce]);

  // Live tick candle updates
  useEffect(() => {
    if (!quote || !candleSeriesRef.current || !lastBarRef.current) return;
    const bucket = getBucketSec(timeframe);
    const curBucket = Math.floor(quote.timestamp / (bucket * 1000)) * bucket;
    const prev = lastBarRef.current;

    let nextBar: CandleBar;
    if (curBucket <= prev.time) {
      nextBar = {
        ...prev,
        high: Math.max(prev.high, quote.ltp),
        low: Math.min(prev.low, quote.ltp),
        close: quote.ltp,
      };
    } else {
      nextBar = {
        time: curBucket,
        open: prev.close,
        high: Math.max(prev.close, quote.ltp),
        low: Math.min(prev.close, quote.ltp),
        close: quote.ltp,
        volume: 0,
        vwap: quote.vwap,
      };
    }

    lastBarRef.current = nextBar;
    candleSeriesRef.current.update({
      time: nextBar.time as UTCTimestamp,
      open: nextBar.open,
      high: nextBar.high,
      low: nextBar.low,
      close: nextBar.close,
    });

    if (showVwap && vwapSeriesRef.current && quote.vwap > 0) {
      vwapSeriesRef.current.update({
        time: nextBar.time as UTCTimestamp,
        value: quote.vwap,
      });
    }
  }, [quote?.ltp, quote?.timestamp, timeframe, showVwap]);

  // Plot open Position, Working Orders, and Bracket Target/SL lines on chart
  useEffect(() => {
    const series = candleSeriesRef.current;
    if (!series) return;

    for (const line of priceLinesRef.current) {
      series.removePriceLine(line);
    }
    priceLinesRef.current = [];
    if (!showOverlays) return;

    if (position && position.symbol === symbol && position.netQty !== 0) {
      priceLinesRef.current.push(
        series.createPriceLine({
          price: position.avgPrice,
          color: position.netQty > 0 ? '#089981' : '#F23645',
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: `POS ${position.netQty > 0 ? '+' : ''}${position.netQty}`,
        }),
      );
    }

    for (const ord of openOrders) {
      if (ord.symbol !== symbol) continue;
      if (ord.status !== 'OPEN' && ord.status !== 'PARTIALLY_FILLED') continue;
      const p = ord.price || ord.triggerPrice;
      if (!p) continue;
      priceLinesRef.current.push(
        series.createPriceLine({
          price: p,
          color:
            ord.bracketRole === 'TARGET'
              ? '#089981'
              : ord.bracketRole === 'STOPLOSS'
                ? '#F23645'
                : '#F59E0B',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: `${ord.bracketRole || ord.orderType} ${ord.side} ${ord.qty - ord.filledQty}`,
        }),
      );
    }

    for (const brk of activeBrackets) {
      if (brk.symbol !== symbol || (brk.status !== 'ARMED' && brk.status !== 'ACTIVE')) continue;
      if (!brk.targetOrderId) {
        priceLinesRef.current.push(
          series.createPriceLine({
            price: brk.targetPrice,
            color: '#089981',
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: 'OCO TGT',
          }),
        );
      }
      if (!brk.slOrderId) {
        priceLinesRef.current.push(
          series.createPriceLine({
            price: brk.stopLossPrice,
            color: '#F23645',
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: 'OCO SL',
          }),
        );
      }
    }
  }, [symbol, position, openOrders, activeBrackets, showOverlays]);

  const handleAddHorizontalLevel = () => {
    if (!candleSeriesRef.current || !quote?.ltp || lockedDrawings) return;
    const line = candleSeriesRef.current.createPriceLine({
      price: quote.ltp,
      color: '#2563EB',
      lineWidth: 1,
      lineStyle: LineStyle.Solid,
      axisLabelVisible: true,
      title: `LVL ${quote.ltp.toFixed(2)}`,
    });
    customLinesRef.current.push(line);
  };

  const handleClearLastDrawing = () => {
    const series = candleSeriesRef.current;
    const last = customLinesRef.current.pop();
    if (series && last) {
      series.removePriceLine(last);
    }
  };

  const tfShort = timeframe === '1D' ? 'D' : timeframe.replace('m', '');
  const displayTitle = instrument ? instrument.displayName : formatShortSymbol(symbol);
  const isUp = (quote?.change ?? 0) >= 0;

  // =========================================================================
  // TRADINGVIEW-STYLE OPTIONX SCALPER CHART VARIANT
  // =========================================================================
  if (variant === 'tradingview') {
    return (
      <div className="h-full flex flex-col ox-surface min-h-0 relative select-none">
        {/* Top TradingView Toolbar */}
        <div className="h-8 px-2 border-b ox-border ox-surface flex items-center justify-between gap-1 shrink-0 text-[11px]">
          <div className="flex items-center gap-1 min-w-0">
            {/* Compare / Switch Index or Symbol (+) */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setSearchOpen((v) => !v);
                  setTfMenuOpen(false);
                  setSearchQuery('');
                  setSearchResults([]);
                }}
                title="Switch Index or Search Symbol"
                className="p-1 rounded ox-muted hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <PlusCircle className="w-3.5 h-3.5" />
              </button>
              {searchOpen && (
                <div className="absolute left-0 top-7 w-60 rounded-md border ox-border ox-surface shadow-xl z-50 p-2 space-y-1.5">
                  <div className="text-[10px] font-semibold ox-muted">Switch Index / Symbol</div>
                  <input
                    type="text"
                    autoFocus
                    value={searchQuery}
                    onChange={(e) => handleSymbolSearch(e.target.value)}
                    placeholder="Search NIFTY, BANKNIFTY, SENSEX..."
                    className="w-full px-2 py-1 text-[11px] rounded border ox-input focus:outline-none focus:border-indigo-500"
                  />
                  {!searchQuery.trim() && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {CHART_INDICES.map((idx) => (
                        <button
                          key={idx.symbol}
                          type="button"
                          onClick={() => {
                            if (onChangeIndex) onChangeIndex(idx.underlying, idx.symbol);
                            else onSelectSymbol?.(idx.symbol);
                            setSearchOpen(false);
                          }}
                          className={`px-2 py-0.5 rounded border text-[10px] font-semibold cursor-pointer ${
                            symbol === idx.symbol
                              ? 'bg-indigo-600 border-indigo-600 text-white'
                              : 'ox-border ox-surface-alt ox-text hover:border-indigo-500'
                          }`}
                        >
                          {idx.label}
                        </button>
                      ))}
                    </div>
                  )}
                  {searchResults.length > 0 && (
                    <div className="max-h-44 overflow-y-auto divide-y divide-slate-200/50 dark:divide-slate-800">
                      {searchResults.map((inst) => (
                        <button
                          key={inst.symbol}
                          type="button"
                          onClick={() => {
                            if (inst.instrumentType === 'INDEX' && onChangeIndex) {
                              const found = CHART_INDICES.find((i) => i.symbol === inst.symbol);
                              if (found) onChangeIndex(found.underlying, found.symbol);
                              else onSelectSymbol?.(inst.symbol);
                            } else {
                              onSelectSymbol?.(inst.symbol);
                            }
                            setSearchOpen(false);
                          }}
                          className="w-full px-1.5 py-1 text-left hover:bg-indigo-500/10 cursor-pointer"
                        >
                          <div className="text-[11px] font-semibold ox-text truncate">
                            {inst.displayName}
                          </div>
                          <div className="text-[9px] font-mono ox-muted">
                            {inst.exchange}:{inst.segment}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Timeframe Selector (1m ⌄) */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setTfMenuOpen((v) => !v);
                  setSearchOpen(false);
                }}
                className="px-1.5 py-0.5 rounded font-semibold ox-text hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-0.5 cursor-pointer"
              >
                <span>{timeframe}</span>
                <ChevronDown className="w-3 h-3 ox-muted" />
              </button>
              {tfMenuOpen && (
                <div className="absolute left-0 top-7 w-20 rounded border ox-border ox-surface shadow-lg z-50 py-1">
                  {TIMEFRAMES.map((tf) => (
                    <button
                      key={tf}
                      type="button"
                      onClick={() => {
                        onChangeTimeframe(tf);
                        setTfMenuOpen(false);
                      }}
                      className={`w-full px-2.5 py-1 text-left text-[11px] font-mono cursor-pointer ${
                        timeframe === tf
                          ? 'bg-indigo-600 text-white font-semibold'
                          : 'ox-text hover:bg-indigo-500/10'
                      }`}
                    >
                      {tf}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <span className="h-3.5 w-px bg-slate-200 dark:bg-slate-700 mx-0.5" />

            {/* Candles Icon */}
            <button
              type="button"
              onClick={() => chartRef.current?.timeScale().fitContent()}
              title="Fit Candles"
              className="p-1 rounded ox-muted hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <BarChart2 className="w-3.5 h-3.5" />
            </button>

            {/* fx Indicators (VWAP toggle) */}
            <button
              type="button"
              onClick={() => setShowVwap((v) => !v)}
              title="Toggle VWAP Indicator"
              className={`px-1.5 py-0.5 rounded font-serif italic text-xs font-semibold cursor-pointer ${
                showVwap
                  ? 'bg-indigo-50 text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-300'
                  : 'ox-muted hover:text-indigo-600'
              }`}
            >
              fx
            </button>

            {/* Grid / Fit */}
            <button
              type="button"
              onClick={() => chartRef.current?.timeScale().fitContent()}
              title="Reset Chart View"
              className="p-1 rounded ox-muted hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer hidden sm:inline-flex"
            >
              <LayoutGrid className="w-3.5 h-3.5" />
            </button>

            {/* Index Quick Selector on Spot Chart */}
            {isIndexChart && onChangeIndex && (
              <>
                <span className="h-3.5 w-px bg-slate-200 dark:bg-slate-700 mx-0.5" />
                <select
                  aria-label="Switch index"
                  value={
                    CHART_INDICES.some((i) => i.symbol === symbol)
                      ? symbol
                      : 'NSE:NIFTY50-INDEX'
                  }
                  onChange={(e) => {
                    const found = CHART_INDICES.find((i) => i.symbol === e.target.value);
                    if (found) onChangeIndex(found.underlying, found.symbol);
                  }}
                  className="px-1.5 py-0.5 text-[10px] font-semibold rounded border ox-input focus:outline-none focus:border-indigo-500 cursor-pointer"
                >
                  {CHART_INDICES.map((idx) => (
                    <option key={idx.symbol} value={idx.symbol}>
                      {idx.label}
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>

          {/* Right Toolbar: Spot has Undo/Redo/Save/Settings; Option CE/PE Charts have OptionX Ladder + Eye + Qty + NRML */}
          {isIndexChart ? (
            <div className="flex items-center gap-1 shrink-0 ox-muted">
              <button
                type="button"
                onClick={handleClearLastDrawing}
                title="Undo last horizontal level"
                className="p-1 rounded hover:text-indigo-600 cursor-pointer hidden xl:inline-flex"
              >
                <Undo2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={handleAddHorizontalLevel}
                title="Add horizontal level at LTP"
                className="p-1 rounded hover:text-indigo-600 cursor-pointer hidden xl:inline-flex"
              >
                <Redo2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => chartRef.current?.timeScale().fitContent()}
                title="Fit chart layout"
                className="px-1.5 py-0.5 text-[11px] font-medium ox-text hover:bg-slate-100 dark:hover:bg-slate-800 rounded hidden xl:inline-flex items-center gap-0.5 cursor-pointer"
              >
                <span>Save</span>
                <ChevronDown className="w-3 h-3 ox-muted" />
              </button>
              <button
                type="button"
                onClick={() => setShowOverlays((v) => !v)}
                title="Toggle Chart Overlays"
                className="p-1 rounded hover:text-indigo-600 cursor-pointer"
              >
                <Settings className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => chartRef.current?.timeScale().fitContent()}
                title="Snap to latest"
                className="p-1 rounded hover:text-indigo-600 cursor-pointer hidden sm:inline-flex"
              >
                <Camera className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1 shrink-0">
              {/* Load into Price Ladder button */}
              {onLoadInLadder && (
                <button
                  type="button"
                  onClick={onLoadInLadder}
                  title="Load this option strike into the Price Ladder"
                  className="p-1 rounded border ox-border ox-surface-alt ox-muted hover:text-indigo-600 hover:border-indigo-400 cursor-pointer"
                >
                  <AlignJustify className="w-3.5 h-3.5" />
                </button>
              )}

              {/* Order/Position overlay visibility eye */}
              <button
                type="button"
                onClick={() => setShowOverlays((v) => !v)}
                title="Show / hide position and order lines"
                className={`p-1 rounded border cursor-pointer ${
                  showOverlays
                    ? 'border-amber-300 bg-amber-50 text-amber-600 dark:bg-amber-500/15 dark:border-amber-500/40 dark:text-amber-400'
                    : 'ox-border ox-muted'
                }`}
              >
                {showOverlays ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
              </button>

              {/* Quick Qty selector pill matching "Qty: 65 qty" */}
              <button
                type="button"
                onClick={() => setQuickLots((prev) => (prev >= 10 ? 1 : prev + 1))}
                title="Click to cycle lots for chart quick order"
                className="px-1.5 py-0.5 rounded border ox-border ox-surface-alt text-[10px] font-mono ox-text hover:border-indigo-500 cursor-pointer whitespace-nowrap"
              >
                Qty: {quickQty} qty
              </button>

              {/* NRML / MIS toggle matching "<> NRML" */}
              <button
                type="button"
                onClick={() =>
                  setQuickProduct((p) => (p === 'MARGIN' ? 'INTRADAY' : 'MARGIN'))
                }
                title="Toggle NRML / MIS product for chart orders"
                className="px-1.5 py-0.5 rounded border ox-border ox-surface-alt text-[10px] font-semibold ox-muted hover:text-indigo-600 cursor-pointer whitespace-nowrap"
              >
                &lt;&gt; {quickProduct === 'MARGIN' ? 'NRML' : 'MIS'}
              </button>

              {/* Quick Buy / Sell micro buttons when handler provided */}
              {onQuickChartOrder && (
                <div className="hidden xl:flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() =>
                      onQuickChartOrder({ side: 'BUY', qty: quickQty, product: quickProduct })
                    }
                    title={`Quick BUY ${quickQty} ${displayTitle} MKT`}
                    className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-600 hover:text-white text-[10px] font-bold cursor-pointer"
                  >
                    B
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onQuickChartOrder({ side: 'SELL', qty: quickQty, product: quickProduct })
                    }
                    title={`Quick SELL ${quickQty} ${displayTitle} MKT`}
                    className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 hover:bg-rose-600 hover:text-white text-[10px] font-bold cursor-pointer"
                  >
                    S
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Body: Left TradingView Vertical Drawing Rail + Main Candle Canvas */}
        <div className="flex-1 flex min-h-0">
          {/* Left Drawing Toolbar */}
          <div className="w-8 shrink-0 border-r ox-border ox-surface flex flex-col items-center py-1.5 gap-2 text-slate-500 dark:text-slate-400 overflow-y-auto">
            <button
              type="button"
              onClick={() => setActiveTool('cursor')}
              title="Crosshair"
              className={`p-1 rounded cursor-pointer ${
                activeTool === 'cursor'
                  ? 'text-blue-600 bg-blue-50 dark:bg-blue-500/15'
                  : 'hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Crosshair className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTool('trend');
                handleAddHorizontalLevel();
              }}
              title="Mark horizontal level at current LTP"
              className={`p-1 rounded cursor-pointer ${
                activeTool === 'trend'
                  ? 'text-blue-600 bg-blue-50 dark:bg-blue-500/15'
                  : 'hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <TrendingUp className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTool('hline');
                handleAddHorizontalLevel();
              }}
              title="Add horizontal price line"
              className={`p-1 rounded cursor-pointer ${
                activeTool === 'hline'
                  ? 'text-blue-600 bg-blue-50 dark:bg-blue-500/15'
                  : 'hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Sliders className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setShowVwap((v) => !v)}
              title="Toggle VWAP line"
              className={`p-1 rounded cursor-pointer ${
                showVwap
                  ? 'text-indigo-600 bg-indigo-50 dark:bg-indigo-500/15'
                  : 'hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Activity className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleAddHorizontalLevel}
              title="Annotate price level"
              className="p-1 rounded hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              <Pencil className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setActiveTool('measure')}
              title="Text / Measure"
              className="p-1 rounded hover:text-slate-900 dark:hover:text-white cursor-pointer hidden md:inline-flex"
            >
              <Type className="w-3.5 h-3.5" />
            </button>
            <div className="w-4 h-px bg-slate-200 dark:bg-slate-700 my-0.5" />
            <button
              type="button"
              onClick={() => chartRef.current?.timeScale().fitContent()}
              title="Fit visible range"
              className="p-1 rounded hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              <Ruler className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                const ts = chartRef.current?.timeScale();
                if (ts) {
                  const range = ts.getVisibleLogicalRange();
                  if (range) {
                    const span = (range.to - range.from) * 0.7;
                    ts.setVisibleLogicalRange({ from: range.to - span, to: range.to });
                  }
                }
              }}
              title="Zoom In"
              className="p-1 rounded hover:text-slate-900 dark:hover:text-white cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setMagnetOn((v) => !v)}
              title="Magnet Mode"
              className={`p-1 rounded cursor-pointer hidden lg:inline-flex ${
                magnetOn
                  ? 'text-blue-600 bg-blue-50 dark:bg-blue-500/15'
                  : 'hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Magnet className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setLockedDrawings((v) => !v)}
              title={lockedDrawings ? 'Unlock drawings' : 'Lock drawings'}
              className={`p-1 rounded cursor-pointer hidden lg:inline-flex ${
                lockedDrawings
                  ? 'text-amber-600 bg-amber-50'
                  : 'hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {lockedDrawings ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
            </button>
            <button
              type="button"
              onClick={handleClearLastDrawing}
              title="Remove last horizontal level"
              className="p-1 rounded hover:text-rose-600 cursor-pointer hidden lg:inline-flex"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Chart Canvas + Top-Left TradingView OHLC Legend */}
          <div className="flex-1 relative min-h-0">
            <div ref={containerRef} className="absolute inset-0" />

            {/* Top-Left TradingView OHLC Overlay */}
            <div className="absolute top-1.5 left-2 z-10 pointer-events-none select-none max-w-[92%]">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold ox-text leading-tight truncate">
                <span>
                  {displayTitle} · {tfShort}
                </span>
                <span className="text-[9px] font-mono text-emerald-600 dark:text-emerald-400">
                  {chartError ? '● Offline' : feedSource === 'FYERS_LIVE' ? '● Live' : '● Live'}
                </span>
              </div>
              {quote && (
                <div className="flex flex-wrap items-center gap-x-2 text-[10px] font-mono tabular-nums mt-0.5">
                  <span>
                    <span className="ox-muted">O</span>
                    <span className={isUp ? 'text-[#089981]' : 'text-[#F23645]'}>
                      {formatPrice(quote.open)}
                    </span>
                  </span>
                  <span>
                    <span className="ox-muted">H</span>
                    <span className={isUp ? 'text-[#089981]' : 'text-[#F23645]'}>
                      {formatPrice(quote.high)}
                    </span>
                  </span>
                  <span>
                    <span className="ox-muted">L</span>
                    <span className={isUp ? 'text-[#089981]' : 'text-[#F23645]'}>
                      {formatPrice(quote.low)}
                    </span>
                  </span>
                  <span>
                    <span className="ox-muted">C</span>
                    <span className={isUp ? 'text-[#089981]' : 'text-[#F23645]'}>
                      {formatPrice(quote.ltp)}
                    </span>
                  </span>
                  <span className={isUp ? 'text-[#089981]' : 'text-[#F23645]'}>
                    {quote.change >= 0 ? '+' : ''}
                    {quote.change.toFixed(2)} ({quote.changePct.toFixed(2)}%)
                  </span>
                </div>
              )}
            </div>

            {chartError && !loading && (
              <div className="absolute inset-0 z-20 flex items-center justify-center p-4 bg-white/85 dark:bg-slate-950/85">
                <div className="max-w-xs text-center space-y-2 p-3 rounded border border-rose-200 dark:border-rose-900/60 bg-rose-50/80 dark:bg-rose-950/40">
                  <div className="text-[11px] font-medium text-rose-700 dark:text-rose-300">
                    {chartError}
                  </div>
                  <button
                    type="button"
                    onClick={() => setReloadNonce((n) => n + 1)}
                    className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white text-[10px] font-semibold cursor-pointer"
                  >
                    Retry Live Chart
                  </button>
                </div>
              </div>
            )}

            {loading && (
              <div className="absolute top-1.5 right-14 z-10 text-[9px] font-mono ox-muted ox-surface px-1.5 py-0.5 rounded border ox-border">
                Loading...
              </div>
            )}
          </div>
        </div>

        {/* Bottom TradingView Status Footer: Date Range | HH:MM:SS (UTC+5:30) | % log auto */}
        <div className="h-6 px-2.5 border-t ox-border ox-surface flex items-center justify-between text-[10px] ox-muted shrink-0">
          <button
            type="button"
            onClick={() => chartRef.current?.timeScale().fitContent()}
            className="flex items-center gap-0.5 hover:text-indigo-600 font-medium cursor-pointer"
          >
            <span>Date Range</span>
            <ChevronDown className="w-3 h-3" />
          </button>

          <div className="flex items-center gap-2 font-mono tabular-nums">
            <span className="ox-text">{istTime} (UTC+5:30)</span>
            <span className="h-3 w-px bg-slate-200 dark:bg-slate-700" />
            <button
              type="button"
              onClick={() => setScaleMode((m) => (m === 'percent' ? 'normal' : 'percent'))}
              className={`cursor-pointer ${
                scaleMode === 'percent' ? 'text-blue-600 font-bold' : 'hover:text-blue-600'
              }`}
            >
              %
            </button>
            <button
              type="button"
              onClick={() => setScaleMode((m) => (m === 'log' ? 'normal' : 'log'))}
              className={`cursor-pointer ${
                scaleMode === 'log' ? 'text-blue-600 font-bold' : 'hover:text-blue-600'
              }`}
            >
              log
            </button>
            <button
              type="button"
              onClick={() => {
                setAutoScale((v) => !v);
                chartRef.current?.timeScale().fitContent();
              }}
              className={`cursor-pointer ${
                autoScale ? 'text-blue-600 font-bold' : 'hover:text-blue-600'
              }`}
            >
              auto
            </button>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // COMPACT FULL-DESK CHART VARIANT
  // =========================================================================
  return (
    <div className="h-full flex flex-col ox-surface min-h-0 relative">
      {/* Compact OptionX Chart Header with Index Switcher & Symbol Search */}
      <div className="px-2 py-1 border-b ox-border ox-surface-alt flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          {isIndexChart && onChangeIndex ? (
            <select
              aria-label="Select chart index"
              value={
                CHART_INDICES.some((idx) => idx.symbol === symbol)
                  ? symbol
                  : 'NSE:NIFTY50-INDEX'
              }
              onChange={(e) => {
                const chosen = CHART_INDICES.find((idx) => idx.symbol === e.target.value);
                if (chosen) onChangeIndex(chosen.underlying, chosen.symbol);
              }}
              className="px-1.5 py-0.5 text-[11px] font-bold rounded border ox-input focus:outline-none focus:border-indigo-500 cursor-pointer"
            >
              {CHART_INDICES.map((idx) => (
                <option key={idx.symbol} value={idx.symbol}>
                  {idx.label}
                </option>
              ))}
            </select>
          ) : (
            <span className="text-[11px] font-bold ox-text truncate">{displayTitle}</span>
          )}

          {onSelectSymbol && (
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setSearchOpen((v) => !v);
                  setSearchQuery('');
                  setSearchResults([]);
                }}
                title="Change chart symbol or index"
                className="p-0.5 rounded ox-muted hover:text-indigo-500 cursor-pointer"
              >
                <Search className="w-3 h-3" />
              </button>
              {searchOpen && (
                <div className="absolute left-0 top-6 w-56 rounded border ox-border ox-surface shadow-xl z-40 p-1.5 space-y-1">
                  <input
                    type="text"
                    autoFocus
                    value={searchQuery}
                    onChange={(e) => handleSymbolSearch(e.target.value)}
                    placeholder="Search index, strike, stock..."
                    className="w-full px-2 py-1 text-[11px] rounded border ox-input focus:outline-none focus:border-indigo-500"
                  />
                  {!searchQuery.trim() && (
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {CHART_INDICES.map((idx) => (
                        <button
                          key={idx.symbol}
                          type="button"
                          onClick={() => {
                            if (onChangeIndex) {
                              onChangeIndex(idx.underlying, idx.symbol);
                            } else {
                              onSelectSymbol(idx.symbol);
                            }
                            setSearchOpen(false);
                          }}
                          className="px-1.5 py-0.5 rounded border ox-border ox-surface-alt hover:border-indigo-500 text-[10px] font-semibold ox-text cursor-pointer"
                        >
                          {idx.label}
                        </button>
                      ))}
                    </div>
                  )}
                  {searchResults.length > 0 && (
                    <div className="max-h-44 overflow-y-auto divide-y divide-slate-200/40 dark:divide-slate-800">
                      {searchResults.map((inst) => (
                        <button
                          key={inst.symbol}
                          type="button"
                          onClick={() => {
                            if (inst.instrumentType === 'INDEX' && onChangeIndex) {
                              const found = CHART_INDICES.find((i) => i.symbol === inst.symbol);
                              if (found) onChangeIndex(found.underlying, found.symbol);
                              else onSelectSymbol(inst.symbol);
                            } else {
                              onSelectSymbol(inst.symbol);
                            }
                            setSearchOpen(false);
                          }}
                          className="w-full px-1.5 py-1 text-left hover:bg-indigo-500/10 cursor-pointer"
                        >
                          <div className="text-[11px] font-semibold ox-text truncate">
                            {inst.displayName}
                          </div>
                          <div className="text-[9px] font-mono ox-muted">
                            {inst.exchange}:{inst.segment}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <span className="text-[11px] font-mono tabular-nums font-bold ox-text whitespace-nowrap">
            {quote ? formatPrice(quote.ltp) : '—'}
          </span>
          {quote && (
            <span
              className={`text-[10px] font-mono tabular-nums whitespace-nowrap ${
                quote.change >= 0 ? 'text-emerald-500' : 'text-rose-500'
              }`}
            >
              {quote.change >= 0 ? '+' : ''}
              {quote.changePct.toFixed(2)}%
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {TIMEFRAMES.map((tf) => (
            <button
              key={tf}
              type="button"
              onClick={() => onChangeTimeframe(tf)}
              className={`px-1.5 py-0.5 text-[9px] font-mono rounded cursor-pointer ${
                timeframe === tf
                  ? 'bg-indigo-600 text-white font-semibold'
                  : 'ox-muted hover:text-indigo-400'
              }`}
            >
              {tf}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setShowVwap((v) => !v)}
            className={`px-1.5 py-0.5 text-[9px] font-mono rounded border cursor-pointer ${
              showVwap
                ? 'border-indigo-500/60 bg-indigo-500/15 text-indigo-400'
                : 'ox-border ox-muted'
            }`}
          >
            VWAP
          </button>
          <span className="text-[9px] font-mono text-emerald-600 dark:text-emerald-400 hidden xl:inline pl-1">
            {chartError ? 'Offline' : feedSource === 'FYERS_LIVE' ? 'Live' : 'Live'}
          </span>
        </div>
      </div>

      {/* Chart Canvas */}
      <div className="flex-1 relative min-h-0">
        <div ref={containerRef} className="absolute inset-0" />
        {chartError && !loading && (
          <div className="absolute inset-0 z-20 flex items-center justify-center p-4 bg-white/85 dark:bg-slate-950/85">
            <div className="max-w-xs text-center space-y-2 p-3 rounded border border-rose-200 dark:border-rose-900/60 bg-rose-50/80 dark:bg-rose-950/40">
              <div className="text-[11px] font-medium text-rose-700 dark:text-rose-300">
                {chartError}
              </div>
              <button
                type="button"
                onClick={() => setReloadNonce((n) => n + 1)}
                className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-700 text-white text-[10px] font-semibold cursor-pointer"
              >
                Retry Live Chart
              </button>
            </div>
          </div>
        )}
        {loading && (
          <div className="absolute top-1.5 right-2 text-[9px] font-mono ox-muted ox-surface px-1.5 py-0.5 rounded border ox-border">
            Loading...
          </div>
        )}
      </div>
    </div>
  );
}
