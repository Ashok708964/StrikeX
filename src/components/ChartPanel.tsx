import React, { useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlignJustify,
  BarChart2,
  Calendar,
  Check,
  ChevronDown,
  Crosshair,
  Eye,
  EyeOff,
  Lock,
  Magnet,
  Minus,
  Pencil,
  PlusCircle,
  Ruler,
  Search,
  Settings,
  Sliders,
  TrendingUp,
  Type,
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

export interface ChartIndexOption {
  label: string;
  underlying: string;
  symbol: string;
  exchange: 'NSE' | 'BSE' | 'MCX';
}

export const CHART_INDICES: ChartIndexOption[] = [
  { label: 'NIFTY', underlying: 'NIFTY', symbol: 'NSE:NIFTY50-INDEX', exchange: 'NSE' },
  { label: 'BANKNIFTY', underlying: 'BANKNIFTY', symbol: 'NSE:NIFTYBANK-INDEX', exchange: 'NSE' },
  { label: 'SENSEX', underlying: 'SENSEX', symbol: 'BSE:SENSEX-INDEX', exchange: 'BSE' },
  { label: 'BANKEX', underlying: 'BANKEX', symbol: 'BSE:BANKEX-INDEX', exchange: 'BSE' },
  { label: 'FINNIFTY', underlying: 'FINNIFTY', symbol: 'NSE:FINNIFTY-INDEX', exchange: 'NSE' },
  { label: 'MIDCAPNIFTY', underlying: 'MIDCPNIFTY', symbol: 'NSE:MIDCPNIFTY-INDEX', exchange: 'NSE' },
  { label: 'CRUDE OIL', underlying: 'CRUDEOIL', symbol: 'MCX:CRUDEOIL26DECFUT', exchange: 'MCX' },
  { label: 'NATURAL GAS', underlying: 'NATURALGAS', symbol: 'MCX:NATURALGAS26DECFUT', exchange: 'MCX' },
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
  indexOptions?: ChartIndexOption[];
  expiries?: string[];
  selectedExpiry?: string;
  onChangeIndex?: (underlying: string, indexSymbol: string) => void;
  onChangeExpiry?: (expiry: string) => void;
  onSelectSymbol?: (symbol: string) => void;
  onLoadInLadder?: () => void;
  isInLadder?: boolean;
  optionSide?: 'CE' | 'PE';
  hideTopToolbar?: boolean;
  hideDrawingRail?: boolean;
  hideBottomBar?: boolean;
  externalShowVwap?: boolean;
  externalShowOverlays?: boolean;
  reloadTrigger?: number;
  brokerConnected?: boolean;
  defaultProduct?: ProductType;
  defaultLots?: number;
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

function getIstDayKey(epochSec: number): string {
  return new Date((epochSec + 19800) * 1000).toISOString().slice(0, 10);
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
  indexOptions,
  expiries = [],
  selectedExpiry = '',
  onChangeIndex,
  onChangeExpiry,
  onSelectSymbol,
  onLoadInLadder,
  isInLadder = false,
  optionSide,
  hideTopToolbar = false,
  hideDrawingRail = false,
  hideBottomBar = false,
  externalShowVwap,
  externalShowOverlays,
  reloadTrigger,
  brokerConnected,
  defaultProduct,
  defaultLots,
  onQuickChartOrder,
}: ChartPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const vwapSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const customLinesRef = useRef<IPriceLine[]>([]);
  const lastBarRef = useRef<CandleBar | null>(null);
  const quoteRef = useRef<QuoteTick | undefined>(quote);
  quoteRef.current = quote;

  const [feedSource, setFeedSource] = useState<'FYERS_LIVE' | 'UPSTOX_LIVE' | 'PAPER_SIMULATED'>('FYERS_LIVE');
  const [showVwap, setShowVwap] = useState(variant === 'compact');
  const [showOverlays, setShowOverlays] = useState(true);
  const [loading, setLoading] = useState(false);
  const [chartError, setChartError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [searchOpen, setSearchOpen] = useState(false);
  const [indexMenuOpen, setIndexMenuOpen] = useState(false);
  const [expiryMenuOpen, setExpiryMenuOpen] = useState(false);
  const [tfMenuOpen, setTfMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Instrument[]>([]);

  const activeIndices = indexOptions && indexOptions.length > 0 ? indexOptions : CHART_INDICES;
  const activeIndexOption =
    activeIndices.find((idx) => idx.symbol === symbol) ??
    activeIndices.find((idx) => symbol.toUpperCase().includes(idx.underlying.toUpperCase())) ??
    activeIndices[0];
  const activeExpiryLabel = selectedExpiry || expiries[0] || 'Expiry';

  // Close open toolbar dropdowns when clicking outside
  useEffect(() => {
    if (!indexMenuOpen && !expiryMenuOpen && !tfMenuOpen && !searchOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (toolbarRef.current && !toolbarRef.current.contains(e.target as Node)) {
        setIndexMenuOpen(false);
        setExpiryMenuOpen(false);
        setTfMenuOpen(false);
        setSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [indexMenuOpen, expiryMenuOpen, tfMenuOpen, searchOpen]);

  // TradingView chrome state
  const [activeTool, setActiveTool] = useState<'cursor' | 'hline' | 'trend' | 'measure'>('cursor');
  const [magnetOn, setMagnetOn] = useState(false);
  const [lockedDrawings, setLockedDrawings] = useState(false);
  const [scaleMode, setScaleMode] = useState<'normal' | 'percent' | 'log'>('normal');
  const [autoScale, setAutoScale] = useState(true);
  const [istTime, setIstTime] = useState(() => formatIstClock());
  const [quickLots, setQuickLots] = useState(Math.max(1, defaultLots ?? 1));
  const [quickProduct, setQuickProduct] = useState<ProductType>(defaultProduct ?? 'MARGIN');

  useEffect(() => {
    if (defaultLots && defaultLots >= 1) setQuickLots(defaultLots);
  }, [defaultLots]);

  useEffect(() => {
    if (defaultProduct) setQuickProduct(defaultProduct);
  }, [defaultProduct]);

  const lotSize = instrument?.lotSize ?? 75;
  const quickQty = quickLots * lotSize;

  useEffect(() => {
    if (typeof externalShowVwap === 'boolean') setShowVwap(externalShowVwap);
  }, [externalShowVwap]);

  useEffect(() => {
    if (typeof externalShowOverlays === 'boolean') setShowOverlays(externalShowOverlays);
  }, [externalShowOverlays]);

  useEffect(() => {
    if (typeof reloadTrigger === 'number' && reloadTrigger > 0) {
      setReloadNonce((n) => n + 1);
    }
  }, [reloadTrigger]);

  const prevBrokerConnectedRef = useRef<boolean | undefined>(brokerConnected);
  useEffect(() => {
    if (brokerConnected && !prevBrokerConnectedRef.current) {
      setReloadNonce((n) => n + 1);
    }
    prevBrokerConnectedRef.current = brokerConnected;
  }, [brokerConnected]);

  useEffect(() => {
    const t = window.setInterval(() => {
      setNowTick(Date.now());
      if (variant === 'tradingview') {
        setIstTime(formatIstClock());
      }
    }, 1000);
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

  // Load live candles on symbol/timeframe change and keep intraday bars synced periodically
  useEffect(() => {
    let active = true;
    const applyBars = (rawBars: CandleBar[], source: 'FYERS_LIVE' | 'UPSTOX_LIVE' | 'PAPER_SIMULATED', fitViewport: boolean) => {
      if (!active || !candleSeriesRef.current || !volumeSeriesRef.current || !vwapSeriesRef.current) {
        return;
      }
      const bars = rawBars.map((b) => ({ ...b }));
      const curQuote = quoteRef.current;
      if (curQuote && curQuote.ltp > 0 && bars.length > 0) {
        const last = bars[bars.length - 1];
        if (timeframe === '1D') {
          const quoteSec = Math.floor(curQuote.timestamp / 1000);
          if (getIstDayKey(last.time) === getIstDayKey(quoteSec)) {
            last.high = Math.max(last.high, curQuote.ltp);
            last.low = Math.min(last.low, curQuote.ltp);
            last.close = curQuote.ltp;
          }
        } else {
          const bucket = getBucketSec(timeframe);
          const curBucket = Math.floor(curQuote.timestamp / (bucket * 1000)) * bucket;
          if (curBucket <= last.time) {
            last.high = Math.max(last.high, curQuote.ltp);
            last.low = Math.min(last.low, curQuote.ltp);
            last.close = curQuote.ltp;
          } else if (curQuote.timestamp - last.time * 1000 < 4 * 60 * 60 * 1000) {
            bars.push({
              time: curBucket,
              open: last.close,
              high: Math.max(last.close, curQuote.ltp),
              low: Math.min(last.close, curQuote.ltp),
              close: curQuote.ltp,
              volume: 0,
              vwap: curQuote.vwap > 0 ? curQuote.vwap : last.vwap,
            });
          }
        }
      }

      setFeedSource(source);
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
      if (fitViewport) {
        chartRef.current?.timeScale().fitContent();
      }
    };

    setLoading(true);
    setChartError(null);
    api
      .getCandles(symbol, timeframe)
      .then((res) => {
        const bars = Array.isArray(res?.candles) ? res.candles : [];
        if (bars.length === 0) {
          throw new Error(`No live candles returned for ${formatShortSymbol(symbol)}.`);
        }
        applyBars(bars, res.feedSource, true);
      })
      .catch((err) => {
        if (!active) return;
        lastBarRef.current = null;
        candleSeriesRef.current?.setData([]);
        volumeSeriesRef.current?.setData([]);
        vwapSeriesRef.current?.setData([]);
        setChartError(
          err instanceof Error ? err.message : 'Unable to load live chart history.',
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    // Silently refresh exchange intraday OHLCV/VWAP every 45s while connected
    const resyncTimer =
      timeframe !== '1D' && brokerConnected !== false
        ? window.setInterval(() => {
            api
              .getCandles(symbol, timeframe)
              .then((res) => {
                if (active && Array.isArray(res?.candles) && res.candles.length > 0) {
                  applyBars(res.candles, res.feedSource, false);
                }
              })
              .catch(() => {});
          }, 45_000)
        : null;

    return () => {
      active = false;
      if (resyncTimer !== null) window.clearInterval(resyncTimer);
    };
  }, [symbol, timeframe, showVwap, variant, reloadNonce, brokerConnected]);

  // Live tick candle updates
  useEffect(() => {
    if (!quote || !(quote.ltp > 0) || !candleSeriesRef.current || !lastBarRef.current) return;
    const prev = lastBarRef.current;

    let nextBar: CandleBar;
    if (timeframe === '1D') {
      const quoteSec = Math.floor(quote.timestamp / 1000);
      if (getIstDayKey(quoteSec) === getIstDayKey(prev.time) || quoteSec <= prev.time) {
        nextBar = {
          ...prev,
          high: Math.max(prev.high, quote.ltp),
          low: Math.min(prev.low, quote.ltp),
          close: quote.ltp,
        };
      } else {
        const curBucket = Math.floor(quote.timestamp / (86400 * 1000)) * 86400;
        nextBar = {
          time: curBucket > prev.time ? curBucket : prev.time + 86400,
          open: prev.close,
          high: Math.max(prev.close, quote.ltp),
          low: Math.min(prev.close, quote.ltp),
          close: quote.ltp,
          volume: 0,
          vwap: quote.vwap,
        };
      }
    } else {
      const bucket = getBucketSec(timeframe);
      const curBucket = Math.floor(quote.timestamp / (bucket * 1000)) * bucket;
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
  const isQuoteLive = Boolean(quote && quote.ltp > 0 && nowTick - quote.timestamp < 15_000);
  const statusLabel = chartError || brokerConnected === false
    ? '● Offline'
    : isQuoteLive
      ? '● Live'
      : '● Syncing';
  const statusClass = chartError || brokerConnected === false
    ? 'text-rose-500'
    : isQuoteLive
      ? 'text-emerald-500'
      : 'text-amber-400';

  // =========================================================================
  // TRADINGVIEW-STYLE OPTIONX SCALPER CHART VARIANT
  // =========================================================================
  if (variant === 'tradingview') {
    return (
      <div
        className={`h-full flex flex-col min-h-0 relative select-none ${
          theme === 'dark' ? 'bg-[#0B1019] text-slate-200' : 'ox-surface'
        }`}
      >
        {/* Top TradingView Toolbar (flex-wrap prevents any overlap on narrow scalper columns) */}
        {!hideTopToolbar && (
        <div
          ref={toolbarRef}
          className="min-h-8 px-1.5 py-1 border-b ox-border ox-surface flex flex-wrap items-center justify-between gap-1 shrink-0 text-[11px]"
        >
          <div className="flex items-center gap-1 shrink-0">
            {isIndexChart ? (
              <>
                {/* One-click Index Dropdown Menu (ONLY the 8 allowed indices/commodities, no manual search) */}
                <div className="relative">
                  <button
                    type="button"
                    aria-label="Select Index"
                    onClick={() => {
                      setIndexMenuOpen((v) => !v);
                      setExpiryMenuOpen(false);
                      setTfMenuOpen(false);
                    }}
                    className="px-1.5 py-0.5 rounded border border-indigo-200 dark:border-indigo-700/70 bg-indigo-50/70 dark:bg-indigo-950/50 text-indigo-800 dark:text-indigo-200 font-bold text-[10px] hover:border-indigo-500 flex items-center gap-0.5 cursor-pointer whitespace-nowrap"
                  >
                    <span>{activeIndexOption.label}</span>
                    <ChevronDown className="w-3 h-3 opacity-75 shrink-0" />
                  </button>
                  {indexMenuOpen && (
                    <div className="absolute left-0 top-7 w-48 rounded-md border ox-border ox-surface shadow-xl z-50 py-1">
                      <div className="px-2.5 py-1 text-[9px] font-semibold uppercase tracking-wider ox-muted border-b ox-border">
                        Select Index / Commodity
                      </div>
                      {activeIndices.map((idx) => {
                        const isSelected = idx.underlying === activeIndexOption.underlying;
                        return (
                          <button
                            key={idx.underlying}
                            type="button"
                            onClick={() => {
                              if (onChangeIndex) onChangeIndex(idx.underlying, idx.symbol);
                              else onSelectSymbol?.(idx.symbol);
                              setIndexMenuOpen(false);
                            }}
                            className={`w-full px-2.5 py-1.5 text-left text-[11px] flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                              isSelected
                                ? 'bg-indigo-600 text-white font-semibold'
                                : 'ox-text hover:bg-indigo-500/10'
                            }`}
                          >
                            <span className="flex items-center gap-1.5 truncate">
                              {isSelected ? (
                                <Check className="w-3 h-3 shrink-0" />
                              ) : (
                                <span className="w-3 h-3 shrink-0" />
                              )}
                              <span className="truncate">{idx.label}</span>
                            </span>
                            <span
                              className={`text-[9px] font-mono px-1 py-0.2 rounded shrink-0 ${
                                isSelected
                                  ? 'bg-white/20 text-white'
                                  : idx.exchange === 'MCX'
                                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
                                    : idx.exchange === 'BSE'
                                      ? 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300'
                                      : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                              }`}
                            >
                              {idx.exchange}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* One-click Expiry Date Selector */}
                <div className="relative">
                  <button
                    type="button"
                    aria-label="Select Expiry Date"
                    onClick={() => {
                      setExpiryMenuOpen((v) => !v);
                      setIndexMenuOpen(false);
                      setTfMenuOpen(false);
                    }}
                    title="Select Option Expiry Date"
                    className="px-1.5 py-0.5 rounded border ox-border ox-surface-alt ox-text font-mono text-[10px] font-semibold hover:border-indigo-500 flex items-center gap-0.5 cursor-pointer whitespace-nowrap"
                  >
                    <Calendar className="w-3 h-3 text-indigo-500 shrink-0" />
                    <span>{activeExpiryLabel}</span>
                    <ChevronDown className="w-3 h-3 ox-muted shrink-0" />
                  </button>
                  {expiryMenuOpen && (
                    <div className="absolute left-0 top-7 w-40 rounded-md border ox-border ox-surface shadow-xl z-50 py-1 max-h-56 overflow-y-auto">
                      <div className="px-2.5 py-1 text-[9px] font-semibold uppercase tracking-wider ox-muted border-b ox-border">
                        Expiry Date
                      </div>
                      {expiries.length === 0 ? (
                        <div className="px-2.5 py-2 text-[10px] ox-muted">Loading expiries...</div>
                      ) : (
                        expiries.map((exp) => {
                          const isSelected = exp === activeExpiryLabel;
                          return (
                            <button
                              key={exp}
                              type="button"
                              onClick={() => {
                                onChangeExpiry?.(exp);
                                setExpiryMenuOpen(false);
                              }}
                              className={`w-full px-2.5 py-1.5 text-left text-[10px] font-mono flex items-center justify-between cursor-pointer transition-colors ${
                                isSelected
                                  ? 'bg-indigo-600 text-white font-semibold'
                                  : 'ox-text hover:bg-indigo-500/10'
                              }`}
                            >
                              <span>{exp}</span>
                              {isSelected && <Check className="w-3 h-3 shrink-0" />}
                            </button>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : (
              /* Compare / Search Symbol (+) for non-index option charts */
              <div className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setSearchOpen((v) => !v);
                    setTfMenuOpen(false);
                    setSearchQuery('');
                    setSearchResults([]);
                  }}
                  title="Search Option Contract"
                  className="p-0.5 rounded ox-muted hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <PlusCircle className="w-3.5 h-3.5" />
                </button>
                {searchOpen && (
                  <div className="absolute left-0 top-7 w-60 rounded-md border ox-border ox-surface shadow-xl z-50 p-2 space-y-1.5">
                    <div className="text-[10px] font-semibold ox-muted">Switch Contract</div>
                    <input
                      type="text"
                      autoFocus
                      value={searchQuery}
                      onChange={(e) => handleSymbolSearch(e.target.value)}
                      placeholder="Search option strike..."
                      className="w-full px-2 py-1 text-[11px] rounded border ox-input focus:outline-none focus:border-indigo-500"
                    />
                    {searchResults.length > 0 && (
                      <div className="max-h-44 overflow-y-auto divide-y divide-slate-200/50 dark:divide-slate-800">
                        {searchResults.map((inst) => (
                          <button
                            key={inst.symbol}
                            type="button"
                            onClick={() => {
                              onSelectSymbol?.(inst.symbol);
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

            {/* Timeframe Selector (1m ⌄) */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setTfMenuOpen((v) => !v);
                  setSearchOpen(false);
                  setIndexMenuOpen(false);
                  setExpiryMenuOpen(false);
                }}
                className="px-1 py-0.5 rounded font-semibold ox-text hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-0.5 cursor-pointer whitespace-nowrap"
              >
                <span>{timeframe}</span>
                <ChevronDown className="w-3 h-3 ox-muted shrink-0" />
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

            {/* fx Indicators (VWAP toggle) */}
            <button
              type="button"
              onClick={() => setShowVwap((v) => !v)}
              title="Toggle VWAP Indicator"
              className={`px-1 py-0.5 rounded font-serif italic text-[11px] font-semibold cursor-pointer ${
                showVwap
                  ? 'bg-indigo-50 text-indigo-600 dark:bg-indigo-500/20 dark:text-indigo-300'
                  : 'ox-muted hover:text-indigo-600'
              }`}
            >
              fx
            </button>
          </div>

          {/* Right Toolbar: Compact non-overlapping actions */}
          {isIndexChart ? (
            <div className="flex items-center gap-0.5 shrink-0 ox-muted">
              <button
                type="button"
                onClick={() => chartRef.current?.timeScale().fitContent()}
                title="Fit Candles"
                className="p-1 rounded hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <BarChart2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setShowOverlays((v) => !v)}
                title="Toggle Chart Overlays"
                className="p-1 rounded hover:text-indigo-600 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Settings className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1 shrink-0">
              {/* Load into Price Ladder button (symmetric for Call & Put strike charts) */}
              {onLoadInLadder && (
                <button
                  type="button"
                  onClick={onLoadInLadder}
                  title={
                    optionSide === 'CE'
                      ? isInLadder
                        ? 'Call option is active in Price Ladder — click to refresh'
                        : 'Click to load Call option in Price Ladder'
                      : optionSide === 'PE'
                        ? isInLadder
                          ? 'Put option is active in Price Ladder — click to refresh'
                          : 'Click to load Put option in Price Ladder'
                        : isInLadder
                          ? 'Active in Price Ladder — click to refresh'
                          : 'Click to load option in Price Ladder'
                  }
                  className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold flex items-center gap-1 cursor-pointer whitespace-nowrap transition-colors ${
                    isInLadder
                      ? optionSide === 'PE'
                        ? 'border-rose-300 bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:border-rose-500/40 dark:text-rose-300'
                        : 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:border-emerald-500/40 dark:text-emerald-300'
                      : 'ox-border ox-surface-alt ox-text hover:text-indigo-600 hover:border-indigo-400 hover:bg-indigo-50/60 dark:hover:bg-indigo-500/10'
                  }`}
                >
                  <AlignJustify className="w-3 h-3 shrink-0" />
                  <span>{isInLadder ? 'In Ladder' : 'Ladder'}</span>
                </button>
              )}

              {/* Order/Position overlay visibility eye */}
              <button
                type="button"
                onClick={() => setShowOverlays((v) => !v)}
                title="Show / hide position and order lines"
                className={`p-0.5 rounded border cursor-pointer ${
                  showOverlays
                    ? 'border-amber-300 bg-amber-50 text-amber-600 dark:bg-amber-500/15 dark:border-amber-500/40 dark:text-amber-400'
                    : 'ox-border ox-muted'
                }`}
              >
                {showOverlays ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
              </button>

              {/* Quick Qty selector */}
              <button
                type="button"
                onClick={() => setQuickLots((prev) => (prev >= 10 ? 1 : prev + 1))}
                title="Click to cycle lots for chart quick order"
                className="px-1.5 py-0.5 rounded border ox-border ox-surface-alt text-[10px] font-mono ox-text hover:border-indigo-500 cursor-pointer whitespace-nowrap"
              >
                Qty: {quickQty}
              </button>

              {/* NRML / MIS toggle */}
              <button
                type="button"
                onClick={() =>
                  setQuickProduct((p) => (p === 'MARGIN' ? 'INTRADAY' : 'MARGIN'))
                }
                title="Toggle NRML / MIS product for chart orders"
                className="px-1.5 py-0.5 rounded border ox-border ox-surface-alt text-[10px] font-semibold ox-muted hover:text-indigo-600 cursor-pointer whitespace-nowrap"
              >
                {quickProduct === 'MARGIN' ? 'NRML' : 'MIS'}
              </button>

              {/* Quick Buy / Sell micro buttons */}
              {onQuickChartOrder && (
                <div className="flex items-center gap-0.5">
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
        )}

        {/* Body: Left TradingView Vertical Drawing Rail + Main Candle Canvas */}
        <div className="flex-1 flex min-h-0">
          {/* Left Drawing Toolbar */}
          {!hideDrawingRail && (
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
          )}

          {/* Chart Canvas + Top-Left TradingView OHLC Legend */}
          <div className="flex-1 relative min-h-0">
            <div ref={containerRef} className="absolute inset-0" />

            {/* Top-Left TradingView OHLC Overlay */}
            <div className="absolute top-1.5 left-2 z-10 pointer-events-none select-none max-w-[92%]">
              <div
                className={`flex items-center gap-1.5 text-[11px] font-semibold leading-tight truncate ${
                  theme === 'dark' ? 'text-slate-100' : 'ox-text'
                }`}
              >
                <span>
                  {displayTitle} · {tfShort}
                </span>
                <span className={`text-[9px] font-mono ${statusClass}`}>
                  {statusLabel}
                </span>
              </div>
              {quote && (
                <div className="flex flex-wrap items-center gap-x-2 text-[10px] font-mono tabular-nums mt-0.5">
                  <span>
                    <span className={theme === 'dark' ? 'text-slate-400' : 'ox-muted'}>O</span>
                    <span className={isUp ? 'text-[#089981]' : 'text-[#F23645]'}>
                      {formatPrice(quote.open)}
                    </span>
                  </span>
                  <span>
                    <span className={theme === 'dark' ? 'text-slate-400' : 'ox-muted'}>H</span>
                    <span className={isUp ? 'text-[#089981]' : 'text-[#F23645]'}>
                      {formatPrice(quote.high)}
                    </span>
                  </span>
                  <span>
                    <span className={theme === 'dark' ? 'text-slate-400' : 'ox-muted'}>L</span>
                    <span className={isUp ? 'text-[#089981]' : 'text-[#F23645]'}>
                      {formatPrice(quote.low)}
                    </span>
                  </span>
                  <span>
                    <span className={theme === 'dark' ? 'text-slate-400' : 'ox-muted'}>C</span>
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
        {!hideBottomBar && (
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
        )}
      </div>
    );
  }

  // =========================================================================
  // COMPACT FULL-DESK CHART VARIANT
  // =========================================================================
  return (
    <div className="h-full flex flex-col ox-surface min-h-0 relative">
      {/* Compact OptionX Chart Header with One-Click Index & Expiry Selector */}
      <div
        ref={toolbarRef}
        className="px-2 py-1 border-b ox-border ox-surface-alt flex items-center justify-between gap-2 shrink-0"
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {isIndexChart && onChangeIndex ? (
            <>
              <div className="relative">
                <button
                  type="button"
                  aria-label="Select chart index"
                  onClick={() => {
                    setIndexMenuOpen((v) => !v);
                    setExpiryMenuOpen(false);
                  }}
                  className="px-2 py-0.5 text-[11px] font-bold rounded border border-indigo-200 dark:border-indigo-700/70 bg-indigo-50/70 dark:bg-indigo-950/50 text-indigo-800 dark:text-indigo-200 hover:border-indigo-500 flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  <span>{activeIndexOption.label}</span>
                  <ChevronDown className="w-3 h-3 opacity-75" />
                </button>
                {indexMenuOpen && (
                  <div className="absolute left-0 top-7 w-48 rounded-md border ox-border ox-surface shadow-xl z-50 py-1">
                    <div className="px-2.5 py-1 text-[9px] font-semibold uppercase tracking-wider ox-muted border-b ox-border">
                      Select Index / Commodity
                    </div>
                    {activeIndices.map((idx) => {
                      const isSelected = idx.underlying === activeIndexOption.underlying;
                      return (
                        <button
                          key={idx.underlying}
                          type="button"
                          onClick={() => {
                            onChangeIndex(idx.underlying, idx.symbol);
                            setIndexMenuOpen(false);
                          }}
                          className={`w-full px-2.5 py-1.5 text-left text-[11px] flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                            isSelected
                              ? 'bg-indigo-600 text-white font-semibold'
                              : 'ox-text hover:bg-indigo-500/10'
                          }`}
                        >
                          <span className="flex items-center gap-1.5 truncate">
                            {isSelected ? (
                              <Check className="w-3 h-3 shrink-0" />
                            ) : (
                              <span className="w-3 h-3 shrink-0" />
                            )}
                            <span className="truncate">{idx.label}</span>
                          </span>
                          <span
                            className={`text-[9px] font-mono px-1 rounded shrink-0 ${
                              isSelected
                                ? 'bg-white/20 text-white'
                                : idx.exchange === 'MCX'
                                  ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
                                  : idx.exchange === 'BSE'
                                    ? 'bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300'
                                    : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                            }`}
                          >
                            {idx.exchange}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="relative">
                <button
                  type="button"
                  aria-label="Select expiry date"
                  onClick={() => {
                    setExpiryMenuOpen((v) => !v);
                    setIndexMenuOpen(false);
                  }}
                  className="px-1.5 py-0.5 text-[10px] font-mono font-semibold rounded border ox-border ox-surface ox-text hover:border-indigo-500 flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  <Calendar className="w-3 h-3 text-indigo-500 shrink-0" />
                  <span>{activeExpiryLabel}</span>
                  <ChevronDown className="w-3 h-3 ox-muted shrink-0" />
                </button>
                {expiryMenuOpen && (
                  <div className="absolute left-0 top-7 w-40 rounded-md border ox-border ox-surface shadow-xl z-50 py-1 max-h-56 overflow-y-auto">
                    <div className="px-2.5 py-1 text-[9px] font-semibold uppercase tracking-wider ox-muted border-b ox-border">
                      Expiry Date
                    </div>
                    {expiries.length === 0 ? (
                      <div className="px-2.5 py-2 text-[10px] ox-muted">Loading expiries...</div>
                    ) : (
                      expiries.map((exp) => {
                        const isSelected = exp === activeExpiryLabel;
                        return (
                          <button
                            key={exp}
                            type="button"
                            onClick={() => {
                              onChangeExpiry?.(exp);
                              setExpiryMenuOpen(false);
                            }}
                            className={`w-full px-2.5 py-1.5 text-left text-[10px] font-mono flex items-center justify-between cursor-pointer transition-colors ${
                              isSelected
                                ? 'bg-indigo-600 text-white font-semibold'
                                : 'ox-text hover:bg-indigo-500/10'
                            }`}
                          >
                            <span>{exp}</span>
                            {isSelected && <Check className="w-3 h-3 shrink-0" />}
                          </button>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              <span className="text-[11px] font-bold ox-text truncate">{displayTitle}</span>
              {onSelectSymbol && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => {
                      setSearchOpen((v) => !v);
                      setSearchQuery('');
                      setSearchResults([]);
                    }}
                    title="Change option contract"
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
                        placeholder="Search strike, option..."
                        className="w-full px-2 py-1 text-[11px] rounded border ox-input focus:outline-none focus:border-indigo-500"
                      />
                      {searchResults.length > 0 && (
                        <div className="max-h-44 overflow-y-auto divide-y divide-slate-200/40 dark:divide-slate-800">
                          {searchResults.map((inst) => (
                            <button
                              key={inst.symbol}
                              type="button"
                              onClick={() => {
                                onSelectSymbol(inst.symbol);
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
            </>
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
          <span className={`text-[9px] font-mono hidden xl:inline pl-1 ${statusClass}`}>
            {chartError || brokerConnected === false
              ? 'Offline'
              : isQuoteLive
                ? `Live · ${feedSource === 'UPSTOX_LIVE' ? 'Upstox' : 'Fyers'}`
                : 'Syncing'}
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
