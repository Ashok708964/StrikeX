import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type {
  BasketLeg,
  Instrument,
  OrderSide,
  OrderType,
  ProductType,
  QuoteTick,
  TerminalSnapshot,
  TradingMode,
  UserProfile,
  WorkspaceTab,
} from '../shared/types.ts';
import { AuthGate } from './components/AuthGate.tsx';
import { BottomBlotter, type BlotterTab } from './components/BottomBlotter.tsx';
import {
  BrokerConnectionModal,
  KillSwitchModal,
  LiveOrderReviewModal,
  LiveUnlockModal,
  SafetyAndPaperModal,
  type PendingLiveReview,
} from './components/BrokerAndSafetyModals.tsx';
import { BrokerSelectionPage } from './components/BrokerSelectionPage.tsx';
import { ChartPanel } from './components/ChartPanel.tsx';
import { IvChartsWidget } from './components/IvChartsWidget.tsx';
import { LeftExecutionPane } from './components/LeftExecutionPane.tsx';
import { PriceLadderPanel } from './components/PriceLadderPanel.tsx';
import { ScalperModeWorkspace } from './components/ScalperModeWorkspace.tsx';
import { StrategyBuilderWidget } from './components/StrategyBuilderWidget.tsx';
import { TopTerminalBar, type VisibleWidgets } from './components/TopTerminalBar.tsx';
import { api, setAuthToken, TerminalStreamClient } from './lib/api.ts';
import { formatShortSymbol } from './lib/format.ts';

interface ToastItem {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'error';
}

function getSpotSymbolForUnderlying(underlying: string): string {
  switch (underlying.toUpperCase()) {
    case 'BANKNIFTY':
      return 'NSE:NIFTYBANK-INDEX';
    case 'FINNIFTY':
      return 'NSE:FINNIFTY-INDEX';
    case 'MIDCPNIFTY':
      return 'NSE:MIDCPNIFTY-INDEX';
    case 'SENSEX':
      return 'BSE:SENSEX-INDEX';
    case 'BANKEX':
      return 'BSE:BANKEX-INDEX';
    case 'INDIAVIX':
      return 'NSE:INDIAVIX-INDEX';
    case 'NIFTY':
    default:
      return 'NSE:NIFTY50-INDEX';
  }
}

export default function App() {
  const [view, setView] = useState<'auth' | 'broker-select' | 'terminal'>('auth');
  const [deskMode, setDeskMode] = useState<'STANDARD' | 'SCALPER'>('STANDARD');
  const [user, setUser] = useState<UserProfile | null>(null);
  const [mode, setMode] = useState<TradingMode>('PAPER');
  const [theme, setTheme] = useState<'dark' | 'light'>('light');
  const [snapshot, setSnapshot] = useState<TerminalSnapshot | null>(null);
  const [quotes, setQuotes] = useState<Record<string, QuoteTick>>({});
  const [instrumentMap, setInstrumentMap] = useState<Record<string, Instrument>>({});
  const [activeWorkspaceId, setActiveWorkspaceId] = useState<string>('ws-scalper');
  const [blotterTab, setBlotterTab] = useState<BlotterTab>('POSITIONS');
  const [spotTimeframe, setSpotTimeframe] = useState<'1m' | '3m' | '5m' | '15m' | '1D'>('5m');
  const [visibleWidgets, setVisibleWidgets] = useState<VisibleWidgets>({
    watchlist: true,
    ivCharts: true,
    ladder: true,
    charts: true,
    strategy: true,
    blotter: true,
  });
  const [wsState, setWsState] = useState<'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED'>(
    'DISCONNECTED',
  );

  // Strategy / Basket state
  const [basketLegs, setBasketLegs] = useState<BasketLeg[]>([]);

  // Modal states
  const [brokerModalOpen, setBrokerModalOpen] = useState(false);
  const [liveUnlockOpen, setLiveUnlockOpen] = useState(false);
  const [safetyModalOpen, setSafetyModalOpen] = useState(false);
  const [killModalOpen, setKillModalOpen] = useState(false);
  const [pendingLiveReview, setPendingLiveReview] = useState<PendingLiveReview | null>(null);
  const [liveSubmitting, setLiveSubmitting] = useState(false);

  // Notifications
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const streamRef = useRef<TerminalStreamClient | null>(null);

  // Sync Tailwind dark class on <html>
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  const notify = useCallback((message: string, tone: 'info' | 'success' | 'error' = 'info') => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  const loadSnapshot = useCallback(
    async (targetMode: TradingMode = mode) => {
      try {
        const snap = await api.getSnapshot(targetMode);
        setSnapshot(snap);
        if (
          snap.workspaces.length > 0 &&
          !snap.workspaces.some((w) => w.id === activeWorkspaceId)
        ) {
          setActiveWorkspaceId(snap.workspaces[0].id);
        }
      } catch (err) {
        notify(err instanceof Error ? err.message : 'Failed to load terminal snapshot.', 'error');
      }
    },
    [mode, activeWorkspaceId, notify],
  );

  // Load initial instrument catalog and snapshot once authenticated
  useEffect(() => {
    if (!user) return;
    void loadSnapshot(mode);
    api
      .searchInstruments('')
      .then((res) => {
        const m: Record<string, Instrument> = {};
        for (const i of res.instruments) m[i.symbol] = i;
        setInstrumentMap((prev) => ({ ...prev, ...m }));
      })
      .catch(() => {});
  }, [user, mode]);

  const activeWorkspace: WorkspaceTab | null = useMemo(() => {
    if (!snapshot || snapshot.workspaces.length === 0) return null;
    return (
      snapshot.workspaces.find((w) => w.id === activeWorkspaceId) ?? snapshot.workspaces[0]
    );
  }, [snapshot, activeWorkspaceId]);

  const selectedSymbol = activeWorkspace?.symbol ?? 'NSE:NIFTY50-INDEX';
  const selectedUnderlying = activeWorkspace?.underlying ?? 'NIFTY';
  const selectedTimeframe = activeWorkspace?.timeframe ?? '5m';
  const spotSymbol = getSpotSymbolForUnderlying(selectedUnderlying);

  // Derive paired CE & PE option contracts for the same strike/expiry (used in Scalper Mode dual charts)
  const { ceSymbol, peSymbol } = useMemo(() => {
    if (selectedSymbol.endsWith('CE')) {
      return { ceSymbol: selectedSymbol, peSymbol: `${selectedSymbol.slice(0, -2)}PE` };
    }
    if (selectedSymbol.endsWith('PE')) {
      return { ceSymbol: `${selectedSymbol.slice(0, -2)}CE`, peSymbol: selectedSymbol };
    }
    const matchingCe = Object.values(instrumentMap).find(
      (i) => i.underlying === selectedUnderlying && i.optionType === 'CE',
    );
    if (matchingCe) {
      return {
        ceSymbol: matchingCe.symbol,
        peSymbol: `${matchingCe.symbol.slice(0, -2)}PE`,
      };
    }
    return {
      ceSymbol: spotSymbol,
      peSymbol: spotSymbol,
    };
  }, [selectedSymbol, selectedUnderlying, spotSymbol, instrumentMap]);

  // Auto-upgrade legacy fake 26DEC symbols or index-only scalper workspaces to the real live Fyers ATM CE contract
  const autoResolvedKeyRef = useRef<string>('');
  useEffect(() => {
    if (!user || !snapshot || !activeWorkspace) return;
    if (!snapshot.brokerStatus.connected) return;
    const isLegacyFake = /26DEC|02JAN|03JAN|09JAN|10JAN|30JAN|31JAN|27FEB/i.test(selectedSymbol);
    const needsLiveOption =
      isLegacyFake ||
      (activeWorkspace.layout === 'SCALPER' &&
        selectedSymbol.endsWith('-INDEX') &&
        selectedUnderlying !== 'INDIAVIX');
    if (!needsLiveOption) return;

    const u = selectedUnderlying === 'INDIAVIX' ? 'NIFTY' : selectedUnderlying;
    const key = `${activeWorkspace.id}:${u}:${selectedSymbol}`;
    if (autoResolvedKeyRef.current === key) return;
    autoResolvedKeyRef.current = key;

    let cancelled = false;
    api
      .getOptionChain(u)
      .then((chain) => {
        if (cancelled || !Array.isArray(chain?.rows) || chain.rows.length === 0) return;
        const atm = chain.rows.find((r) => r.isAtm) ?? chain.rows[Math.floor(chain.rows.length / 2)];
        if (!atm?.ce?.symbol) return;

        // Hydrate instrument map with live Fyers option contracts immediately
        setInstrumentMap((prev) => {
          const next = { ...prev };
          for (const row of chain.rows) {
            if (row.ce.symbol) {
              next[row.ce.symbol] = {
                symbol: row.ce.symbol,
                displayName: `${chain.underlying} ${chain.expiry} ${row.strike} CE`,
                underlying: chain.underlying,
                exchange: row.ce.symbol.startsWith('BSE:') ? 'BSE' : 'NSE',
                segment: 'FO',
                instrumentType: 'CE',
                lotSize: chain.lotSize,
                tickSize: 0.05,
                freezeQty: chain.freezeQty,
                expiry: chain.expiry,
                strike: row.strike,
                optionType: 'CE',
                basePrice: row.ce.ltp || 0.05,
              };
            }
            if (row.pe.symbol) {
              next[row.pe.symbol] = {
                symbol: row.pe.symbol,
                displayName: `${chain.underlying} ${chain.expiry} ${row.strike} PE`,
                underlying: chain.underlying,
                exchange: row.pe.symbol.startsWith('BSE:') ? 'BSE' : 'NSE',
                segment: 'FO',
                instrumentType: 'PE',
                lotSize: chain.lotSize,
                tickSize: 0.05,
                freezeQty: chain.freezeQty,
                expiry: chain.expiry,
                strike: row.strike,
                optionType: 'PE',
                basePrice: row.pe.ltp || 0.05,
              };
            }
          }
          return next;
        });

        setSnapshot((prev) => {
          if (!prev) return prev;
          const updatedTabs = prev.workspaces.map((tab) =>
            tab.id === activeWorkspace.id ? { ...tab, symbol: atm.ce.symbol, underlying: u } : tab,
          );
          const cleanedWatchlist = prev.watchlist.filter(
            (s) => !/26DEC|02JAN|03JAN|09JAN|10JAN|30JAN|31JAN|27FEB/i.test(s),
          );
          const nextWatchlist = cleanedWatchlist.includes(atm.ce.symbol)
            ? cleanedWatchlist
            : [atm.ce.symbol, atm.pe.symbol, ...cleanedWatchlist].filter(Boolean);
          void api.saveWorkspace({ workspaces: updatedTabs, watchlist: nextWatchlist });
          return { ...prev, workspaces: updatedTabs, watchlist: nextWatchlist };
        });
      })
      .catch(() => {
        autoResolvedKeyRef.current = '';
      });

    return () => {
      cancelled = true;
    };
  }, [user, snapshot?.brokerStatus.connected, activeWorkspace?.id, activeWorkspace?.layout, selectedSymbol, selectedUnderlying]);

  useEffect(() => {
    if (!user) return;
    const missing = [selectedSymbol, spotSymbol, ceSymbol, peSymbol].filter(
      (s) => s && !instrumentMap[s],
    );
    if (missing.length === 0) return;
    for (const sym of missing) {
      api
        .searchInstruments(formatShortSymbol(sym))
        .then((res) => {
          const m: Record<string, Instrument> = {};
          for (const i of res.instruments) m[i.symbol] = i;
          setInstrumentMap((prev) => ({ ...prev, ...m }));
        })
        .catch(() => {});
    }
  }, [user, selectedSymbol, spotSymbol, ceSymbol, peSymbol, instrumentMap]);

  // Connect WebSocket stream once authenticated
  useEffect(() => {
    if (!user) return;
    const stream = new TerminalStreamClient({
      onTicks: (ticks) => {
        setQuotes((prev) => {
          const next = { ...prev };
          for (const t of ticks) next[t.symbol] = t;
          return next;
        });
      },
      onEvent: (event) => {
        if (event.type === 'ORDER_FILL') {
          const p = event.payload as {
            symbol: string;
            side: string;
            fillQty: number;
            execPrice: number;
            mode: string;
          };
          notify(
            `${p.mode} Fill: ${p.side} ${p.fillQty} ${formatShortSymbol(p.symbol)} @ ₹${p.execPrice.toFixed(2)}`,
            'success',
          );
          void loadSnapshot();
        } else if (event.type === 'ALERT_TRIGGERED') {
          const a = event.payload as {
            symbol: string;
            metric: string;
            condition: string;
            threshold: number;
            currentValue: number;
          };
          notify(
            `ALERT: ${formatShortSymbol(a.symbol)} ${a.metric} ${a.condition} ${a.threshold} (now ${a.currentValue.toFixed(2)})`,
            'info',
          );
          void loadSnapshot();
        } else if (event.type === 'KILL_SWITCH') {
          notify('Emergency Kill Switch activated — orders blocked & cancelled.', 'error');
          void loadSnapshot();
        } else if (event.type === 'STATE_SYNC' || event.type === 'WS_RECONNECTED') {
          void loadSnapshot();
        }
      },
      onConnectionChange: setWsState,
    });
    streamRef.current = stream;
    stream.connect();
    return () => {
      stream.disconnect();
      streamRef.current = null;
    };
  }, [user]);

  // Keep WS symbol subscriptions synced with watchlist, all major indices, spot chart, CE/PE pair, positions, and active contract
  useEffect(() => {
    if (!streamRef.current || !snapshot) return;
    const subs = new Set<string>([
      'NSE:NIFTY50-INDEX',
      'NSE:NIFTYBANK-INDEX',
      'NSE:FINNIFTY-INDEX',
      'NSE:MIDCPNIFTY-INDEX',
      'BSE:SENSEX-INDEX',
      'BSE:BANKEX-INDEX',
      'NSE:INDIAVIX-INDEX',
      spotSymbol,
      selectedSymbol,
      ceSymbol,
      peSymbol,
      ...snapshot.watchlist,
      ...snapshot.positions.map((p) => p.symbol),
      ...snapshot.orders.slice(0, 20).map((o) => o.symbol),
    ]);
    streamRef.current.updateSubscriptions(Array.from(subs), selectedSymbol);
  }, [snapshot?.watchlist, snapshot?.positions.length, selectedSymbol, spotSymbol, ceSymbol, peSymbol]);

  // Periodically refresh MTM snapshot smoothly while open positions exist
  useEffect(() => {
    if (!user || !snapshot) return;
    if (!snapshot.positions.some((p) => p.netQty !== 0)) return;
    const t = window.setInterval(() => {
      void loadSnapshot(mode);
    }, 2500);
    return () => window.clearInterval(t);
  }, [user, mode, snapshot?.positions.length, loadSnapshot]);

  // Workspace mutation helper
  const updateActiveWorkspace = useCallback(
    (patch: Partial<WorkspaceTab>) => {
      if (!snapshot || !activeWorkspace) return;
      const updatedTabs = snapshot.workspaces.map((tab) =>
        tab.id === activeWorkspace.id ? { ...tab, ...patch } : tab,
      );
      setSnapshot({ ...snapshot, workspaces: updatedTabs });
      void api.saveWorkspace({ workspaces: updatedTabs });
    },
    [snapshot, activeWorkspace],
  );

  const handleSelectSymbol = useCallback(
    (symbol: string) => {
      const sym = symbol.toUpperCase();
      let underlyingPatch: string | undefined;
      if (sym.includes('NIFTYBANK') || sym.includes('BANKNIFTY')) {
        underlyingPatch = 'BANKNIFTY';
      } else if (sym.includes('INDIAVIX')) {
        underlyingPatch = 'INDIAVIX';
      } else {
        for (const u of ['FINNIFTY', 'MIDCPNIFTY', 'SENSEX', 'BANKEX', 'NIFTY']) {
          if (sym.includes(u)) {
            underlyingPatch = u;
            break;
          }
        }
      }
      updateActiveWorkspace({
        symbol: sym,
        ...(underlyingPatch ? { underlying: underlyingPatch } : {}),
      });
    },
    [updateActiveWorkspace],
  );

  const handleChangeIndex = useCallback(
    (underlying: string, _indexSymbol: string) => {
      const u = underlying.toUpperCase();
      updateActiveWorkspace({ underlying: u });
      if (u === 'INDIAVIX') return;
      api
        .getOptionChain(u)
        .then((chain) => {
          const atm = chain.rows.find((r) => r.isAtm) ?? chain.rows[0];
          if (atm) {
            updateActiveWorkspace({ underlying: u, symbol: atm.ce.symbol });
          }
        })
        .catch(() => {});
    },
    [updateActiveWorkspace],
  );

  const handleAddWorkspace = () => {
    if (!snapshot) return;
    const newTab: WorkspaceTab = {
      id: `ws-${Date.now()}`,
      name: `Workspace ${snapshot.workspaces.length + 1}`,
      layout: 'SCALPER',
      symbol: selectedSymbol,
      underlying: selectedUnderlying,
      timeframe: '5m',
    };
    const nextTabs = [...snapshot.workspaces, newTab];
    setSnapshot({ ...snapshot, workspaces: nextTabs });
    setActiveWorkspaceId(newTab.id);
    void api.saveWorkspace({ workspaces: nextTabs });
  };

  const handleCloseWorkspace = (id: string) => {
    if (!snapshot || snapshot.workspaces.length <= 1) return;
    const nextTabs = snapshot.workspaces.filter((w) => w.id !== id);
    setSnapshot({ ...snapshot, workspaces: nextTabs });
    if (activeWorkspaceId === id) setActiveWorkspaceId(nextTabs[0].id);
    void api.saveWorkspace({ workspaces: nextTabs });
  };

  const handleAddWatchlist = (symbol: string) => {
    if (!snapshot || snapshot.watchlist.includes(symbol)) return;
    const nextList = [symbol, ...snapshot.watchlist];
    setSnapshot({ ...snapshot, watchlist: nextList });
    void api.saveWorkspace({ watchlist: nextList });
  };

  const handleRemoveWatchlist = (symbol: string) => {
    if (!snapshot) return;
    const nextList = snapshot.watchlist.filter((s) => s !== symbol);
    setSnapshot({ ...snapshot, watchlist: nextList });
    void api.saveWorkspace({ watchlist: nextList });
  };

  const handleSwitchMode = (target: TradingMode) => {
    const activeBrokerName = snapshot?.brokerStatus.brokerName || 'Broker';
    if (target === mode) return;
    if (target === 'PAPER') {
      setMode('PAPER');
      notify(`Switched to PAPER mode (live ${activeBrokerName} prices).`, 'info');
      return;
    }
    if (!snapshot?.brokerStatus.connected || !snapshot.safetyLimits.liveModeUnlockedAt) {
      setLiveUnlockOpen(true);
      return;
    }
    setMode('LIVE');
    void api
      .reconcileFyers()
      .then((res) => setSnapshot(res.snapshot))
      .catch(() => void loadSnapshot('LIVE'));
    notify(
      `LIVE ${activeBrokerName} real-money mode active. All submissions require explicit confirmation.`,
      'error',
    );
  };

  const handleToggleWidget = (key: keyof VisibleWidgets) => {
    setVisibleWidgets((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  // Unified Order Submission Pipeline (routes LIVE orders through mandatory review modal)
  const submitOrReviewOrder = async (params: {
    symbol: string;
    side: OrderSide;
    orderType: OrderType;
    product: ProductType;
    qty: number;
    price: number;
    triggerPrice: number;
    source: 'MANUAL' | 'LADDER' | 'BASKET' | 'BRACKET' | 'ALGO';
    bracket?: { enabled: boolean; targetPoints: number; slPoints: number; trailingPoints: number };
  }) => {
    if (mode === 'LIVE') {
      try {
        const preview = await api.previewOrder({
          mode: 'LIVE',
          symbol: params.symbol,
          side: params.side,
          orderType: params.orderType,
          product: params.product,
          qty: params.qty,
          price: params.price,
          triggerPrice: params.triggerPrice,
        });
        if (!preview.valid) {
          notify(preview.errors[0] || 'Order blocked by pre-trade risk validation.', 'error');
          return;
        }
        setPendingLiveReview({
          kind: 'SINGLE',
          single: { ...params, preview },
        });
      } catch (err) {
        notify(err instanceof Error ? err.message : 'Preview failed.', 'error');
      }
      return;
    }

    // PAPER execution
    try {
      const res = await api.submitOrder({
        mode: 'PAPER',
        ...params,
      });
      setSnapshot(res.snapshot);
      if (res.warnings && res.warnings.length > 0) {
        notify(res.warnings[0], 'info');
      }
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Paper order rejected.', 'error');
    }
  };

  const handleExecuteBasketLegs = async (legs: BasketLeg[]) => {
    if (legs.length === 0) return;
    if (mode === 'LIVE') {
      setPendingLiveReview({ kind: 'BASKET', basket: { legs } });
      return;
    }
    try {
      const res = await api.executeBasket({ mode: 'PAPER', legs });
      setSnapshot(res.snapshot);
      setBasketLegs([]);
      notify(
        `Paper Strategy executed: ${res.results.filter((r) => r.ok).length}/${res.results.length} legs routed.`,
        res.ok ? 'success' : 'error',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Strategy execution failed.', 'error');
    }
  };

  const handleConfirmLiveOrder = async () => {
    if (!pendingLiveReview) return;
    setLiveSubmitting(true);
    try {
      if (pendingLiveReview.kind === 'SINGLE' && pendingLiveReview.single) {
        const s = pendingLiveReview.single;
        const res = await api.submitOrder({
          mode: 'LIVE',
          symbol: s.symbol,
          side: s.side,
          orderType: s.orderType,
          product: s.product,
          qty: s.qty,
          price: s.price,
          triggerPrice: s.triggerPrice,
          source: s.source,
          confirmLive: true,
          bracket: s.bracket,
        });
        setSnapshot(res.snapshot);
        notify(
          `LIVE ${snapshot?.brokerStatus.brokerName || 'Broker'} order submitted for ${formatShortSymbol(s.symbol)}.`,
          'success',
        );
      } else if (pendingLiveReview.kind === 'BASKET' && pendingLiveReview.basket) {
        const res = await api.executeBasket({
          mode: 'LIVE',
          legs: pendingLiveReview.basket.legs,
          confirmLive: true,
        });
        setSnapshot(res.snapshot);
        setBasketLegs([]);
        notify(
          `LIVE Strategy Basket routed: ${res.results.filter((r) => r.ok).length}/${res.results.length} legs succeeded.`,
          res.ok ? 'success' : 'error',
        );
      }
      setPendingLiveReview(null);
    } catch (err) {
      notify(
        err instanceof Error
          ? err.message
          : `LIVE ${snapshot?.brokerStatus.brokerName || 'Broker'} submission failed.`,
        'error',
      );
    } finally {
      setLiveSubmitting(false);
    }
  };

  const handleFlattenPosition = async (
    symbol: string,
    product: ProductType,
    fraction = 1,
  ) => {
    const pos = snapshot?.positions.find((p) => p.symbol === symbol && p.product === product);
    if (!pos || pos.netQty === 0) return;
    const inst = instrumentMap[symbol];
    const lotSize = Math.max(1, inst?.lotSize ?? 1);
    const absQty = Math.abs(pos.netQty);
    const rawExit = Math.round(absQty * Math.max(0.1, Math.min(1, fraction)));
    const validExitQty = Math.min(
      absQty,
      Math.max(lotSize, Math.floor(rawExit / lotSize) * lotSize),
    );
    const exitSide: OrderSide = pos.netQty > 0 ? 'SELL' : 'BUY';
    await submitOrReviewOrder({
      symbol,
      side: exitSide,
      orderType: 'MARKET',
      product,
      qty: validExitQty,
      price: 0,
      triggerPrice: 0,
      source: 'MANUAL',
    });
  };

  const handleExitAllPositions = async (reason?: string) => {
    if (!snapshot) return;
    const openPos = snapshot.positions.filter((p) => p.netQty !== 0);
    if (openPos.length === 0) {
      notify('No open positions to exit.', 'info');
      return;
    }

    const legs: BasketLeg[] = openPos.map((p, idx) => ({
      id: `exit-${idx}-${p.symbol}`,
      symbol: p.symbol,
      side: p.netQty > 0 ? 'SELL' : 'BUY',
      qty: Math.abs(p.netQty),
      orderType: 'MARKET',
      product: p.product,
      price: 0,
      triggerPrice: 0,
    }));

    if (mode === 'LIVE') {
      if (reason) notify(`${reason} — Confirm LIVE square-off below.`, 'error');
      setPendingLiveReview({ kind: 'BASKET', basket: { legs } });
      return;
    }

    try {
      const res = await api.executeBasket({ mode: 'PAPER', legs });
      setSnapshot(res.snapshot);
      notify(
        reason
          ? `${reason}: Flattened ${openPos.length} paper position(s).`
          : `Flattened ${openPos.length} paper position(s).`,
        'success',
      );
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Exit All failed.', 'error');
    }
  };

  const handleCancelOrdersBySide = async (sym: string, side?: OrderSide) => {
    if (!snapshot) return;
    const working = snapshot.orders.filter(
      (o) =>
        o.symbol === sym &&
        (o.status === 'OPEN' || o.status === 'PARTIALLY_FILLED') &&
        (!side || o.side === side),
    );
    if (working.length === 0) {
      notify(`No open ${side ? side + ' ' : ''}orders on ${formatShortSymbol(sym)}.`, 'info');
      return;
    }
    for (const o of working) {
      await api.cancelOrder(o.id).catch(() => {});
    }
    await loadSnapshot();
    notify(
      `Cancelled ${working.length} ${side ? side + ' ' : ''}order(s) on ${formatShortSymbol(sym)}.`,
      'info',
    );
  };

  if (!user || view === 'auth') {
    return (
      <AuthGate
        onAuthenticated={(u) => {
          setUser(u);
          setMode('PAPER');
          setView('broker-select');
        }}
      />
    );
  }

  if (view === 'broker-select') {
    return (
      <>
        <BrokerSelectionPage
          user={user}
          brokerStatus={snapshot?.brokerStatus ?? null}
          onOpenFyersModal={() => setBrokerModalOpen(true)}
          onNotify={notify}
          onEnterTerminal={(brokerName) => {
            void loadSnapshot(mode);
            notify(`${brokerName} selected — StrikeX Terminal ready.`, 'success');
            setView('terminal');
          }}
          onSignOut={async () => {
            await api.logout().catch(() => {});
            setAuthToken(null);
            setUser(null);
            setSnapshot(null);
            setView('auth');
          }}
        />
        {snapshot && (
          <BrokerConnectionModal
            open={brokerModalOpen}
            brokerStatus={snapshot.brokerStatus}
            onClose={() => setBrokerModalOpen(false)}
            onStatusUpdated={async () => {
              try {
                const updatedSnap = await api.getSnapshot(mode);
                setSnapshot(updatedSnap);
                if (updatedSnap.brokerStatus.connected) {
                  setBrokerModalOpen(false);
                  setView('terminal');
                }
              } catch {
                await loadSnapshot();
              }
            }}
            onNotify={notify}
          />
        )}
        <div className="fixed bottom-4 right-4 z-50 space-y-2 max-w-sm pointer-events-none">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`pointer-events-auto px-3 py-2 rounded border text-xs flex items-center justify-between gap-3 shadow-lg ${
                t.tone === 'error'
                  ? 'bg-rose-950/95 border-rose-700 text-rose-100'
                  : t.tone === 'success'
                    ? 'bg-emerald-950/95 border-emerald-700 text-emerald-100'
                    : 'bg-slate-900/95 border-slate-700 text-slate-100'
              }`}
            >
              <span>{t.message}</span>
              <button
                type="button"
                onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      </>
    );
  }

  if (!snapshot) {
    return (
      <div className="h-screen ox-bg ox-text flex items-center justify-center text-sm font-mono">
        Initializing StrikeX Terminal...
      </div>
    );
  }

  const selectedInstrument = instrumentMap[selectedSymbol] ?? null;
  const spotInstrument = instrumentMap[spotSymbol] ?? null;
  const activePosition = snapshot.positions.find(
    (p) => p.symbol === selectedSymbol && p.netQty !== 0,
  );
  const isKillActive =
    mode === 'LIVE' ? snapshot.safetyLimits.killSwitchLive : snapshot.safetyLimits.killSwitchPaper;

  const totalDayMtm =
    mode === 'PAPER'
      ? snapshot.paperAccount.realizedPnl + snapshot.paperAccount.unrealizedPnl
      : snapshot.positions.reduce((acc, p) => acc + p.dayMtm, 0);
  const availableFunds =
    mode === 'PAPER'
      ? snapshot.paperAccount.availableCash
      : (snapshot.brokerStatus.liveFunds?.availableBalance ?? 0);
  const openPositionsCount = snapshot.positions.filter((p) => p.netQty !== 0).length;

  const showLeftCol = visibleWidgets.watchlist || visibleWidgets.ivCharts;
  const upperVisibleCount =
    (showLeftCol ? 1 : 0) +
    (visibleWidgets.ladder ? 1 : 0) +
    (visibleWidgets.charts ? 1 : 0) +
    (visibleWidgets.strategy ? 1 : 0);

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col ox-bg ox-text select-none">
      {/* OptionX Top Navigation & Market Bar */}
      <TopTerminalBar
        user={user}
        mode={mode}
        deskMode={deskMode}
        theme={theme}
        totalDayMtm={totalDayMtm}
        availableFunds={availableFunds}
        openPositionsCount={openPositionsCount}
        quotes={quotes}
        workspaces={snapshot.workspaces}
        activeWorkspaceId={activeWorkspace?.id ?? ''}
        visibleWidgets={visibleWidgets}
        brokerStatus={snapshot.brokerStatus}
        safetyLimits={snapshot.safetyLimits}
        wsState={wsState}
        onChangeDeskMode={(next) => {
          setDeskMode(next);
          notify(
            next === 'SCALPER'
              ? 'Switched to Scalper - Option Buying workspace.'
              : 'Switched to Full Desk workspace.',
            'info',
          );
        }}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
        onSelectWorkspace={(id) => setActiveWorkspaceId(id)}
        onAddWorkspace={handleAddWorkspace}
        onCloseWorkspace={handleCloseWorkspace}
        onToggleWidget={handleToggleWidget}
        onSelectSymbol={handleSelectSymbol}
        onOpenPositionsTab={() => {
          if (deskMode === 'SCALPER') {
            document.getElementById('table-order-components')?.scrollIntoView({ behavior: 'smooth' });
          } else {
            setVisibleWidgets((prev) => ({ ...prev, blotter: true }));
            setBlotterTab('POSITIONS');
          }
        }}
        onSwitchMode={handleSwitchMode}
        onOpenBrokerModal={() => setBrokerModalOpen(true)}
        onOpenSafetyModal={() => setSafetyModalOpen(true)}
        onOpenKillSwitch={() => setKillModalOpen(true)}
        onBackHome={() => setView('broker-select')}
        onSignOut={async () => {
          await api.logout().catch(() => {});
          setAuthToken(null);
          setUser(null);
          setSnapshot(null);
          setView('auth');
        }}
      />

      {/* Main Workspace: Scalper - Option Buying OR Full Modular Desk */}
      {deskMode === 'SCALPER' ? (
        <ScalperModeWorkspace
          mode={mode}
          theme={theme}
          snapshot={snapshot}
          quotes={quotes}
          instrumentMap={instrumentMap}
          selectedSymbol={selectedSymbol}
          spotSymbol={spotSymbol}
          ceSymbol={ceSymbol}
          peSymbol={peSymbol}
          onSelectSymbol={handleSelectSymbol}
          onChangeIndex={handleChangeIndex}
          onPlaceOrder={(params) => void submitOrReviewOrder(params)}
          onCancelOrder={async (id) => {
            try {
              await api.cancelOrder(id);
              await loadSnapshot();
              notify('Order cancelled.', 'info');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Cancel failed.', 'error');
            }
          }}
          onCancelOrdersBySide={(sym, side) => void handleCancelOrdersBySide(sym, side)}
          onModifyOrder={async (id, price, triggerPrice, qty) => {
            try {
              await api.modifyOrder(id, { price, triggerPrice, qty });
              await loadSnapshot();
              notify('Order modified.', 'success');
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Modify failed.', 'error');
            }
          }}
          onFlattenPosition={(sym, prod, fraction) =>
            void handleFlattenPosition(sym, prod, fraction)
          }
          onExitAllPositions={(reason) => void handleExitAllPositions(reason)}
          onReconcileLive={async () => {
            try {
              const res = await api.reconcileFyers();
              setSnapshot(res.snapshot);
              notify(
                `Reconciled live state (${res.reconciledOrders} orders, ${res.reconciledPositions} positions).`,
                'success',
              );
            } catch (err) {
              notify(err instanceof Error ? err.message : 'Reconciliation failed.', 'error');
            }
          }}
          onSwitchToFullDesk={() => setDeskMode('STANDARD')}
          onNotify={notify}
        />
      ) : (
      <main className="flex-1 flex flex-col min-h-0 overflow-hidden p-1.5 gap-1.5">
        {/* UPPER 4-COLUMN WORKSPACE */}
        {upperVisibleCount > 0 && (
          <div
            className={`${
              visibleWidgets.blotter ? 'flex-[67]' : 'flex-1'
            } min-h-0 flex gap-1.5 overflow-x-auto overflow-y-hidden`}
          >
            {/* COLUMN 1: My Watchlist (top) + IV Charts (bottom) */}
            {showLeftCol && (
              <div className="flex flex-col gap-1.5 min-h-0 min-w-[235px] flex-[1.05]">
                {visibleWidgets.watchlist && (
                  <div
                    className={`${
                      visibleWidgets.ivCharts ? 'flex-[56]' : 'flex-1'
                    } min-h-0 rounded-md overflow-hidden border ox-border shadow-xs`}
                  >
                    <LeftExecutionPane
                      mode={mode}
                      watchlist={snapshot.watchlist}
                      selectedSymbol={selectedSymbol}
                      quotes={quotes}
                      onSelectSymbol={handleSelectSymbol}
                      onAddWatchlist={handleAddWatchlist}
                      onRemoveWatchlist={handleRemoveWatchlist}
                      onQuickTrade={({ symbol, side, price }) => {
                        handleSelectSymbol(symbol);
                        const inst = instrumentMap[symbol];
                        void submitOrReviewOrder({
                          symbol,
                          side,
                          orderType: 'LIMIT',
                          product: 'INTRADAY',
                          qty: inst?.lotSize ?? 75,
                          price,
                          triggerPrice: 0,
                          source: 'MANUAL',
                        });
                      }}
                      onOpenOptionChain={() => {
                        setVisibleWidgets((prev) => ({ ...prev, blotter: true }));
                        setBlotterTab('CHAIN');
                      }}
                    />
                  </div>
                )}

                {visibleWidgets.ivCharts && (
                  <div
                    className={`${
                      visibleWidgets.watchlist ? 'flex-[44]' : 'flex-1'
                    } min-h-0 rounded-md overflow-hidden border ox-border shadow-xs`}
                  >
                    <IvChartsWidget
                      underlying={selectedUnderlying}
                      onChangeUnderlying={(u) => updateActiveWorkspace({ underlying: u })}
                      onOpenOptionChain={() => {
                        setVisibleWidgets((prev) => ({ ...prev, blotter: true }));
                        setBlotterTab('CHAIN');
                      }}
                    />
                  </div>
                )}
              </div>
            )}

            {/* COLUMN 2: OptionX Dual-Rail Price Ladder Widget */}
            {visibleWidgets.ladder && (
              <div className="min-h-0 min-w-[335px] flex-[1.45] rounded-md overflow-hidden border ox-border shadow-xs">
                <PriceLadderPanel
                  mode={mode}
                  instrument={selectedInstrument}
                  quote={quotes[selectedSymbol]}
                  openOrders={snapshot.orders}
                  position={activePosition}
                  onSelectSymbol={handleSelectSymbol}
                  onPlaceLadderOrder={(params) =>
                    void submitOrReviewOrder({
                      ...params,
                      source: 'LADDER',
                    })
                  }
                  onCancelOrder={async (id) => {
                    try {
                      await api.cancelOrder(id);
                      await loadSnapshot();
                      notify('Working ladder order cancelled.', 'info');
                    } catch (err) {
                      notify(err instanceof Error ? err.message : 'Cancel failed.', 'error');
                    }
                  }}
                  onCancelOrdersBySide={(sym, side) => void handleCancelOrdersBySide(sym, side)}
                  onFlattenSymbol={(sym, prod, fraction) =>
                    void handleFlattenPosition(sym, prod, fraction)
                  }
                />
              </div>
            )}

            {/* COLUMN 3: Dual Synchronized Charts (Spot Index Top + Active Option Bottom) */}
            {visibleWidgets.charts && (
              <div className="flex flex-col gap-1.5 min-h-0 min-w-[290px] flex-[1.35]">
                <div className="flex-1 min-h-0 rounded-md overflow-hidden border ox-border shadow-xs">
                  <ChartPanel
                    symbol={spotSymbol}
                    instrument={spotInstrument}
                    theme={theme}
                    timeframe={spotTimeframe}
                    onChangeTimeframe={setSpotTimeframe}
                    quote={quotes[spotSymbol]}
                    isIndexChart
                    onChangeIndex={handleChangeIndex}
                    onSelectSymbol={handleSelectSymbol}
                  />
                </div>
                <div className="flex-1 min-h-0 rounded-md overflow-hidden border ox-border shadow-xs">
                  <ChartPanel
                    symbol={selectedSymbol}
                    instrument={selectedInstrument}
                    theme={theme}
                    timeframe={selectedTimeframe}
                    onChangeTimeframe={(tf) => updateActiveWorkspace({ timeframe: tf })}
                    quote={quotes[selectedSymbol]}
                    position={activePosition}
                    openOrders={snapshot.orders}
                    activeBrackets={snapshot.brackets}
                    onChangeIndex={handleChangeIndex}
                    onSelectSymbol={handleSelectSymbol}
                  />
                </div>
              </div>
            )}

            {/* COLUMN 4: OptionX Strategy Builder + Live Payoff Chart / P&L Table / Greeks */}
            {visibleWidgets.strategy && (
              <div className="min-h-0 min-w-[300px] flex-[1.35] rounded-md overflow-hidden border ox-border shadow-xs">
                <StrategyBuilderWidget
                  mode={mode}
                  underlying={selectedUnderlying}
                  quotes={quotes}
                  basketLegs={basketLegs}
                  onOpenOptionChain={() => {
                    setVisibleWidgets((prev) => ({ ...prev, blotter: true }));
                    setBlotterTab('CHAIN');
                  }}
                  onSelectSymbol={handleSelectSymbol}
                  onExecuteBasketLegs={(legs) => void handleExecuteBasketLegs(legs)}
                />
              </div>
            )}
          </div>
        )}

        {/* LOWER DOCKED PANEL: OptionX MANAGE POSITIONS & Blotter */}
        {visibleWidgets.blotter && (
          <div
            className={`${
              upperVisibleCount > 0 ? 'flex-[33]' : 'flex-1'
            } min-h-[190px] rounded-md overflow-hidden border ox-border shadow-xs`}
          >
            <BottomBlotter
              mode={mode}
              activeTab={blotterTab}
              onChangeTab={setBlotterTab}
              selectedSymbol={selectedSymbol}
              selectedUnderlying={selectedUnderlying}
              selectedInstrument={selectedInstrument}
              quotes={quotes}
              paperAccount={snapshot.paperAccount}
              brokerStatus={snapshot.brokerStatus}
              positions={snapshot.positions}
              orders={snapshot.orders}
              brackets={snapshot.brackets}
              trades={snapshot.trades}
              alerts={snapshot.alerts}
              algoRules={snapshot.algoRules}
              onChangeUnderlying={(u) => updateActiveWorkspace({ underlying: u })}
              onSelectSymbol={handleSelectSymbol}
              onQuickOptionOrder={({ symbol, side, price }) => {
                handleSelectSymbol(symbol);
                const inst = instrumentMap[symbol];
                void submitOrReviewOrder({
                  symbol,
                  side,
                  orderType: 'LIMIT',
                  product: 'INTRADAY',
                  qty: inst?.lotSize ?? 75,
                  price,
                  triggerPrice: 0,
                  source: 'MANUAL',
                });
              }}
              onAddBasketLeg={(leg) => {
                setBasketLegs((prev) => [
                  ...prev,
                  { ...leg, id: `leg-${Date.now()}-${Math.random()}` },
                ]);
                setVisibleWidgets((prev) => ({ ...prev, strategy: true }));
                notify(`Added ${leg.side} ${formatShortSymbol(leg.symbol)} to Strategy Builder.`, 'info');
              }}
              onFlattenPosition={(sym, prod) => void handleFlattenPosition(sym, prod, 1)}
              onExitAllPositions={(reason) => void handleExitAllPositions(reason)}
              onCancelOrder={async (id) => {
                try {
                  await api.cancelOrder(id);
                  await loadSnapshot();
                  notify('Order cancelled.', 'info');
                } catch (err) {
                  notify(err instanceof Error ? err.message : 'Cancel failed.', 'error');
                }
              }}
              onModifyOrder={async (id, price, triggerPrice, qty) => {
                try {
                  await api.modifyOrder(id, { price, triggerPrice, qty });
                  await loadSnapshot();
                  notify('Order modified.', 'success');
                } catch (err) {
                  notify(err instanceof Error ? err.message : 'Modify failed.', 'error');
                }
              }}
              onDisarmBracket={async (id) => {
                await api.disarmBracket(id);
                await loadSnapshot();
                notify('Bracket / OCO group disarmed.', 'info');
              }}
              onReconcileLive={async () => {
                try {
                  const res = await api.reconcileFyers();
                  setSnapshot(res.snapshot);
                  notify(
                    `Reconciled Fyers live state (${res.reconciledOrders} orders, ${res.reconciledPositions} positions).`,
                    'success',
                  );
                } catch (err) {
                  notify(err instanceof Error ? err.message : 'Reconciliation failed.', 'error');
                }
              }}
              onRefreshSnapshot={() => void loadSnapshot()}
              onNotify={notify}
            />
          </div>
        )}
      </main>
      )}

      {/* Modals: Broker, Live Unlock, Live Review, Kill Switch, Safety/Paper Settings */}
      <BrokerConnectionModal
        open={brokerModalOpen}
        brokerStatus={snapshot.brokerStatus}
        onClose={() => setBrokerModalOpen(false)}
        onStatusUpdated={() => void loadSnapshot()}
        onNotify={notify}
      />

      <LiveUnlockModal
        open={liveUnlockOpen}
        brokerStatus={snapshot.brokerStatus}
        onClose={() => setLiveUnlockOpen(false)}
        onOpenBrokerModal={() => setBrokerModalOpen(true)}
        onRefreshStatus={() => void loadSnapshot(mode)}
        onUnlocked={async () => {
          setLiveUnlockOpen(false);
          setMode('LIVE');
          try {
            const res = await api.reconcileFyers();
            setSnapshot(res.snapshot);
          } catch {
            await loadSnapshot('LIVE');
          }
          notify(`LIVE ${snapshot.brokerStatus.brokerName} real-money trading unlocked for this session.`, 'error');
        }}
      />

      <LiveOrderReviewModal
        pending={pendingLiveReview}
        safetyLimits={snapshot.safetyLimits}
        brokerStatus={snapshot.brokerStatus}
        submitting={liveSubmitting}
        onCancel={() => setPendingLiveReview(null)}
        onConfirm={() => void handleConfirmLiveOrder()}
      />

      <KillSwitchModal
        open={killModalOpen}
        mode={mode}
        isKillActive={isKillActive}
        onClose={() => setKillModalOpen(false)}
        onTrigger={async (squareOffPositions) => {
          try {
            const res = await api.triggerKillSwitch({ mode, squareOffPositions });
            setSnapshot(res.snapshot);
            setKillModalOpen(false);
            notify(
              `${mode} Kill Switch active: ${res.cancelledOrders} orders cancelled, ${res.squaredOffPositions} positions flattened.`,
              'error',
            );
          } catch (err) {
            notify(err instanceof Error ? err.message : 'Kill switch failed.', 'error');
          }
        }}
        onReset={async () => {
          const res = await api.resetKillSwitch(mode);
          setSnapshot(res.snapshot);
          setKillModalOpen(false);
          notify(`${mode} Kill Switch cleared.`, 'success');
        }}
      />

      <SafetyAndPaperModal
        open={safetyModalOpen}
        safetyLimits={snapshot.safetyLimits}
        paperAccount={snapshot.paperAccount}
        onClose={() => setSafetyModalOpen(false)}
        onSaved={() => void loadSnapshot()}
        onNotify={notify}
      />

      {/* Toast Stack */}
      <div className="fixed bottom-4 right-4 z-50 space-y-2 max-w-sm pointer-events-none">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`pointer-events-auto px-3 py-2 rounded border text-xs flex items-center justify-between gap-3 shadow-lg ${
              t.tone === 'error'
                ? 'bg-rose-950/95 border-rose-700 text-rose-100'
                : t.tone === 'success'
                  ? 'bg-emerald-950/95 border-emerald-700 text-emerald-100'
                  : 'bg-slate-900/95 border-slate-700 text-slate-100'
            }`}
          >
            <span>{t.message}</span>
            <button
              type="button"
              onClick={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
              className="text-slate-400 hover:text-white cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
