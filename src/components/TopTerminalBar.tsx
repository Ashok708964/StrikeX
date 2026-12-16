import React, { useState } from 'react';
import {
  AlertOctagon,
  Briefcase,
  ChevronDown,
  Columns3,
  Eye,
  EyeOff,
  LayoutGrid,
  Link2,
  LogOut,
  Maximize,
  Moon,
  Plus,
  Search,
  SlidersHorizontal,
  Sliders,
  Sun,
  Wallet,
  X,
  Zap,
} from 'lucide-react';
import type {
  BrokerStatus,
  Instrument,
  QuoteTick,
  SafetyLimits,
  TradingMode,
  UserProfile,
  WorkspaceTab,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatInr, formatPrice, formatSignedInr } from '../lib/format.ts';
import { StrikeXLogo } from './StrikeXLogo.tsx';

export interface VisibleWidgets {
  watchlist: boolean;
  ivCharts: boolean;
  ladder: boolean;
  charts: boolean;
  strategy: boolean;
  blotter: boolean;
}

interface TopTerminalBarProps {
  user: UserProfile;
  mode: TradingMode;
  deskMode: 'STANDARD' | 'SCALPER';
  theme: 'dark' | 'light';
  totalDayMtm: number;
  availableFunds: number;
  openPositionsCount: number;
  quotes: Record<string, QuoteTick>;
  workspaces: WorkspaceTab[];
  activeWorkspaceId: string;
  visibleWidgets: VisibleWidgets;
  brokerStatus: BrokerStatus;
  liveFeedConnected?: boolean;
  liveFeedProvider?: 'FYERS' | 'UPSTOX' | null;
  safetyLimits: SafetyLimits;
  wsState: 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED';
  lastLiveTickAt?: number;
  feedError?: string | null;
  onChangeDeskMode: (nextMode: 'STANDARD' | 'SCALPER') => void;
  onToggleTheme: () => void;
  onSelectWorkspace: (id: string) => void;
  onAddWorkspace: () => void;
  onCloseWorkspace: (id: string) => void;
  onToggleWidget: (key: keyof VisibleWidgets) => void;
  onSelectSymbol: (symbol: string) => void;
  onOpenPositionsTab: () => void;
  onSwitchMode: (targetMode: TradingMode) => void;
  onOpenBrokerModal: () => void;
  onOpenSafetyModal: () => void;
  onOpenKillSwitch: () => void;
  onOpenOrderPresets?: () => void;
  scalperPresetsActive?: boolean;
  onEnterScalperProMode?: () => void;
  onBackHome?: () => void;
  onSignOut: () => void;
}

export function TopTerminalBar({
  user,
  mode,
  deskMode,
  theme,
  totalDayMtm,
  availableFunds,
  openPositionsCount,
  quotes,
  workspaces,
  activeWorkspaceId,
  visibleWidgets,
  brokerStatus,
  liveFeedConnected,
  liveFeedProvider = null,
  safetyLimits,
  wsState,
  lastLiveTickAt = 0,
  feedError = null,
  onChangeDeskMode,
  onToggleTheme,
  onSelectWorkspace,
  onAddWorkspace,
  onCloseWorkspace,
  onToggleWidget,
  onSelectSymbol,
  onOpenPositionsTab,
  onSwitchMode,
  onOpenBrokerModal,
  onOpenSafetyModal,
  onOpenKillSwitch,
  onOpenOrderPresets,
  scalperPresetsActive = false,
  onEnterScalperProMode,
  onBackHome,
  onSignOut,
}: TopTerminalBarProps) {
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [widgetMenuOpen, setWidgetMenuOpen] = useState(false);
  const [fullscreenMenuOpen, setFullscreenMenuOpen] = useState(false);
  const [quickSearch, setQuickSearch] = useState('');
  const [results, setResults] = useState<Instrument[]>([]);
  const [showFunds, setShowFunds] = useState(false);

  const isKillActive = mode === 'LIVE' ? safetyLimits.killSwitchLive : safetyLimits.killSwitchPaper;
  const niftyQ = quotes['NSE:NIFTY50-INDEX'];
  const sensexQ = quotes['BSE:SENSEX-INDEX'];

  const handleToggleFullscreen = () => {
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().catch(() => {});
    } else {
      void document.exitFullscreen?.().catch(() => {});
    }
  };

  const handleSearchChange = (val: string) => {
    setQuickSearch(val);
    if (!val.trim()) {
      setResults([]);
      return;
    }
    api
      .searchInstruments(val)
      .then((r) => setResults(r.instruments.slice(0, 12)))
      .catch(() => setResults([]));
  };

  return (
    <div className="shrink-0 select-none relative z-30">
      {/* Row 1: Topmost Bar — [Paper/Live Mode] — [StrikeX Logo] — [Live ClientId · FEED · WS · Orders] */}
      {(() => {
        const feedConnected = liveFeedConnected ?? brokerStatus.connected;
        const isFeedRecent = lastLiveTickAt > 0 && Date.now() - lastLiveTickAt < 12_000;
        const feedLabel = !feedConnected
          ? 'OFFLINE'
          : feedError
            ? 'DEGRADED'
            : isFeedRecent
              ? 'LIVE'
              : 'SYNCING';
        const feedColorClass =
          feedLabel === 'LIVE'
            ? 'text-emerald-300'
            : feedLabel === 'OFFLINE' || feedLabel === 'DEGRADED'
              ? 'text-rose-300'
              : 'text-amber-300';
        const brokerUpper = brokerStatus.brokerName.toUpperCase();
        const feedProviderUpper = (liveFeedProvider ?? brokerStatus.brokerName).toUpperCase();
        return (
          <div
            className={`h-8 px-3 grid grid-cols-[1fr_auto_1fr] items-center gap-3 text-[10px] font-mono border-b ${
              mode === 'LIVE'
                ? 'bg-rose-700 border-rose-500 text-white'
                : 'bg-indigo-950/95 border-indigo-800/70 text-indigo-200'
            }`}
          >
            {/* Left: Mode Banner */}
            <div className="flex items-center gap-2 min-w-0">
              <strong className="tracking-wide whitespace-nowrap truncate">
                {mode === 'LIVE'
                  ? `LIVE ${brokerUpper} EXECUTION`
                  : feedConnected
                    ? `PAPER TRADE MODE — LIVE ${feedProviderUpper} FEED`
                    : `PAPER TRADE MODE — ${brokerUpper} DISCONNECTED`}
              </strong>
            </div>

            {/* Center: StrikeX Brand Logo (between Paper Trade Mode and Live/WS status) */}
            <button
              type="button"
              onClick={onBackHome}
              title="Switch Broker"
              className="flex items-center justify-center shrink-0 hover:opacity-90 transition-opacity cursor-pointer"
            >
              <StrikeXLogo size="xs" onDark />
            </button>

            {/* Right: [Live · ClientId] [FEED] [WS] [Orders] */}
            <div className="flex items-center justify-end gap-3 shrink-0">
              <button
                type="button"
                onClick={onOpenBrokerModal}
                title={feedError || `Manage ${brokerStatus.brokerName} broker connection`}
                className={`px-2 py-0.5 rounded border text-[10px] font-sans font-semibold flex items-center gap-1 whitespace-nowrap cursor-pointer transition-colors ${
                  brokerStatus.connected
                    ? 'border-emerald-400/50 bg-emerald-500/20 text-emerald-200 hover:bg-emerald-500/30'
                    : 'border-white/25 bg-white/10 text-white/90 hover:bg-white/20'
                }`}
              >
                <Link2 className="w-3 h-3 shrink-0" />
                <span>
                  {brokerStatus.connected
                    ? `Live · ${brokerStatus.clientId || brokerStatus.brokerName}`
                    : `Connect ${brokerStatus.brokerName}`}
                </span>
              </button>

              <button
                type="button"
                onClick={onOpenBrokerModal}
                title={feedError || (lastLiveTickAt ? `Last live tick at ${new Date(lastLiveTickAt).toLocaleTimeString()}` : 'Waiting for live market ticks')}
                className="hidden sm:inline whitespace-nowrap cursor-pointer hover:underline"
              >
                FEED: <strong className={feedColorClass}>{feedLabel}</strong>
              </button>

              <span className="hidden md:inline whitespace-nowrap">
                WS:{' '}
                <strong className={wsState === 'CONNECTED' ? 'text-emerald-300' : 'text-amber-300'}>
                  {wsState}
                </strong>
              </span>
              <span className="hidden lg:inline whitespace-nowrap">
                Orders:{' '}
                {mode === 'LIVE'
                  ? safetyLimits.sessionOrderCountLive
                  : safetyLimits.sessionOrderCountPaper}
                /{safetyLimits.maxOrdersPerSession}
              </span>
            </div>
          </div>
        );
      })()}

      {feedError && (liveFeedConnected ?? brokerStatus.connected) && (
        <div className="px-3 py-1 bg-rose-950/90 border-b border-rose-500/40 text-rose-100 text-[11px] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="px-1.5 py-0.5 rounded bg-rose-600/80 text-white font-mono text-[9px] font-bold shrink-0">
              LIVE FEED ERROR
            </span>
            <span className="truncate font-medium">{feedError}</span>
          </div>
          <button
            type="button"
            onClick={onOpenBrokerModal}
            className="px-2 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-[10px] font-semibold shrink-0 cursor-pointer"
          >
            Check Connection
          </button>
        </div>
      )}

      {/* Row 2: Main Terminal Action Header (Clean spacing, zero overlap) */}
      <header className="h-11 px-2.5 ox-surface border-b ox-border flex items-center justify-between gap-3">
        {/* Left: [Workspace] [Scalper Mode] [+ Widget] [Positions] [Search] */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Workspace Selector Button */}
          <div className="relative">
            <button
              type="button"
              onClick={() => {
                setWorkspaceMenuOpen((v) => !v);
                setWidgetMenuOpen(false);
              }}
              className="px-2.5 py-1.5 rounded bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <LayoutGrid className="w-3.5 h-3.5" />
              <span>Workspace</span>
            </button>

            {workspaceMenuOpen && (
              <div className="absolute left-0 top-9 w-60 rounded border ox-border ox-surface shadow-xl p-1.5 space-y-1 z-40">
                <div className="px-2 py-1 text-[10px] font-semibold ox-muted">
                  Workspace Mode
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onChangeDeskMode('SCALPER');
                    setWorkspaceMenuOpen(false);
                  }}
                  className={`w-full flex items-center justify-between px-2 py-1.5 rounded text-xs cursor-pointer ${
                    deskMode === 'SCALPER'
                      ? 'bg-indigo-600/20 text-indigo-500 font-semibold'
                      : 'ox-text hover:bg-indigo-500/10'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <Zap className="w-3.5 h-3.5 text-amber-500" />
                    <span>Scalper - Option Buying</span>
                  </span>
                  {deskMode === 'SCALPER' && <span className="text-[10px]">Active</span>}
                </button>
                {onEnterScalperProMode && (
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspaceMenuOpen(false);
                      onEnterScalperProMode();
                    }}
                    className="w-full flex items-center justify-between px-2 py-1.5 rounded text-xs ox-text hover:bg-purple-500/15 hover:text-purple-500 cursor-pointer"
                  >
                    <span className="flex items-center gap-1.5 font-semibold">
                      <Columns3 className="w-3.5 h-3.5 text-purple-500" />
                      <span>Pro Mode (3-Chart Terminal)</span>
                    </span>
                    <span className="text-[9px] font-mono px-1 rounded bg-purple-500/20 text-purple-500">
                      PRO
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    onChangeDeskMode('STANDARD');
                    setWorkspaceMenuOpen(false);
                  }}
                  className={`w-full flex items-center justify-between px-2 py-1.5 rounded text-xs cursor-pointer ${
                    deskMode === 'STANDARD'
                      ? 'bg-indigo-600/20 text-indigo-500 font-semibold'
                      : 'ox-text hover:bg-indigo-500/10'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <LayoutGrid className="w-3.5 h-3.5 text-indigo-500" />
                    <span>Full Desk (All Widgets)</span>
                  </span>
                  {deskMode === 'STANDARD' && <span className="text-[10px]">Active</span>}
                </button>

                <div className="border-t ox-border my-1" />

                <div className="px-2 py-1 text-[10px] font-semibold ox-muted flex items-center justify-between">
                  <span>Saved Tabs</span>
                  <button
                    type="button"
                    onClick={() => {
                      onAddWorkspace();
                      setWorkspaceMenuOpen(false);
                    }}
                    className="text-indigo-400 hover:text-indigo-300 flex items-center gap-0.5 cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    <span>New</span>
                  </button>
                </div>
                {workspaces.map((tab) => (
                  <div
                    key={tab.id}
                    className={`flex items-center justify-between px-2 py-1.5 rounded text-xs ${
                      tab.id === activeWorkspaceId
                        ? 'bg-indigo-600/20 text-indigo-400 font-semibold'
                        : 'ox-text hover:bg-indigo-500/10'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        onSelectWorkspace(tab.id);
                        setWorkspaceMenuOpen(false);
                      }}
                      className="flex-1 text-left cursor-pointer truncate"
                    >
                      {tab.name}
                    </button>
                    {workspaces.length > 1 && (
                      <button
                        type="button"
                        onClick={() => onCloseWorkspace(tab.id)}
                        className="ox-muted hover:text-rose-400 cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Direct One-Click Scalper - Option Buying Mode Switcher */}
          <button
            type="button"
            onClick={() => onChangeDeskMode(deskMode === 'SCALPER' ? 'STANDARD' : 'SCALPER')}
            title={
              deskMode === 'SCALPER'
                ? 'Active: Scalper - Option Buying (click to return to Full Desk)'
                : 'Open Scalper - Option Buying Workspace (Price Ladder + Spot + CE/PE Charts)'
            }
            className={`px-2.5 py-1.5 rounded text-[11px] font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer border transition-colors ${
              deskMode === 'SCALPER'
                ? 'bg-emerald-600 border-emerald-500 text-white hover:bg-emerald-500'
                : 'bg-amber-500/10 border-amber-500/40 text-amber-600 dark:text-amber-400 hover:bg-amber-500 hover:text-white'
            }`}
          >
            <Zap className="w-3.5 h-3.5 shrink-0" />
            <span>Scalper Mode</span>
          </button>

          {/* + Widget Menu Button (in Full Desk mode) */}
          {deskMode === 'STANDARD' && (
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setWidgetMenuOpen((v) => !v);
                  setWorkspaceMenuOpen(false);
                }}
                className="px-2.5 py-1.5 rounded bg-indigo-500/15 border border-indigo-500/40 text-indigo-500 dark:text-indigo-400 hover:bg-indigo-600 hover:text-white text-[11px] font-semibold flex items-center gap-1 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Widget</span>
              </button>

              {widgetMenuOpen && (
                <div className="absolute left-0 top-9 w-52 rounded border ox-border ox-surface shadow-xl p-2 space-y-1.5 text-xs z-40">
                  <div className="text-[10px] font-semibold ox-muted px-1">Toggle Terminal Widgets</div>
                  {(
                    [
                      ['watchlist', 'My Watchlist'],
                      ['ivCharts', 'IV Charts (Vol Curve)'],
                      ['ladder', 'Price Ladder (DOM)'],
                      ['charts', 'Dual Synced Charts'],
                      ['strategy', 'Strategy Builder & Payoff'],
                      ['blotter', 'Manage Positions Blotter'],
                    ] as Array<[keyof VisibleWidgets, string]>
                  ).map(([k, label]) => (
                    <label
                      key={k}
                      className="flex items-center justify-between px-1.5 py-1 rounded hover:bg-indigo-500/10 cursor-pointer ox-text"
                    >
                      <span>{label}</span>
                      <input
                        type="checkbox"
                        checked={visibleWidgets[k]}
                        onChange={() => onToggleWidget(k)}
                        className="accent-indigo-500"
                      />
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Positions Shortcut with Live Count */}
          <button
            type="button"
            onClick={onOpenPositionsTab}
            className="hidden md:flex px-2.5 py-1.5 rounded border ox-border ox-surface-alt ox-text hover:border-indigo-500 text-[11px] font-medium items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <Briefcase className="w-3.5 h-3.5 text-indigo-500" />
            <span>Positions ({openPositionsCount})</span>
          </button>

          {/* Global Instrument Search */}
          <div className="relative hidden xl:block w-40 2xl:w-48">
            <Search className="w-3.5 h-3.5 ox-muted absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={quickSearch}
              onChange={(e) => handleSearchChange(e.target.value)}
              placeholder="Search symbol..."
              className="w-full pl-7 pr-2 py-1 text-[11px] rounded border ox-input focus:outline-none focus:border-indigo-500"
            />
            {results.length > 0 && (
              <div className="absolute left-0 right-0 top-8 rounded border ox-border ox-surface shadow-xl max-h-60 overflow-y-auto z-40">
                {results.map((inst) => (
                  <button
                    key={inst.symbol}
                    type="button"
                    onClick={() => {
                      onSelectSymbol(inst.symbol);
                      setQuickSearch('');
                      setResults([]);
                    }}
                    className="w-full px-2.5 py-1.5 text-left border-b ox-border hover:bg-indigo-500/15 cursor-pointer"
                  >
                    <div className="text-[11px] font-semibold ox-text truncate">
                      {inst.displayName}
                    </div>
                    <div className="text-[9px] font-mono ox-muted">
                      {inst.exchange}:{inst.segment} · Lot {inst.lotSize}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Center: NIFTY 50 & SENSEX + Prominent Live P&L */}
        <div className="flex items-center gap-3 min-w-0">
          {/* Index Tickers */}
          <div className="hidden lg:flex items-center gap-3 text-[11px] font-mono tabular-nums">
            {niftyQ && (
              <div className="leading-tight whitespace-nowrap">
                <div className="flex items-center gap-1">
                  <span className="text-[10px] font-sans font-semibold ox-muted">NIFTY 50</span>
                  <span className={niftyQ.change >= 0 ? 'text-emerald-500' : 'text-rose-500'}>
                    {niftyQ.change >= 0 ? '+' : ''}
                    {niftyQ.change.toFixed(1)}
                  </span>
                </div>
                <div className="font-bold ox-text">
                  {formatPrice(niftyQ.ltp)}{' '}
                  <span
                    className={`text-[10px] font-normal ${
                      niftyQ.change >= 0 ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    ({niftyQ.changePct.toFixed(2)}%)
                  </span>
                </div>
              </div>
            )}
            {sensexQ && (
              <div className="hidden 2xl:block leading-tight whitespace-nowrap pl-3 border-l ox-border">
                <div className="flex items-center gap-1">
                  <span className="text-[10px] font-sans font-semibold ox-muted">SENSEX</span>
                  <span className={sensexQ.change >= 0 ? 'text-emerald-500' : 'text-rose-500'}>
                    {sensexQ.change >= 0 ? '+' : ''}
                    {sensexQ.change.toFixed(1)}
                  </span>
                </div>
                <div className="font-bold ox-text">
                  {formatPrice(sensexQ.ltp)}{' '}
                  <span
                    className={`text-[10px] font-normal ${
                      sensexQ.change >= 0 ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    ({sensexQ.changePct.toFixed(2)}%)
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Prominent Total Day P&L */}
          <div className="px-2.5 py-1 rounded ox-surface-alt border ox-border font-mono tabular-nums whitespace-nowrap shrink-0">
            <span className="text-[10px] ox-muted mr-1.5">P&amp;L</span>
            <strong
              className={`text-xs font-bold ${
                totalDayMtm >= 0 ? 'text-emerald-500' : 'text-rose-500'
              }`}
            >
              {formatSignedInr(totalDayMtm)}
            </strong>
          </div>
        </div>

        {/* Right: Order Presets (Scalper Mode) · Paper Trade Toggle Switch · Margin · Kill Switch · Theme · Risk · User */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Scalper Mode Order Presets Button — placed directly between P&L and Paper Trade */}
          {deskMode === 'SCALPER' && onOpenOrderPresets && (
            <button
              type="button"
              onClick={onOpenOrderPresets}
              title="Configure Scalper Mode Order Presets (Product Type, SL/Target, Trailing SL, Default Lots)"
              className={`px-2.5 py-1 rounded border text-[11px] font-semibold flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors ${
                scalperPresetsActive
                  ? 'border-blue-500/70 bg-blue-500/15 text-blue-600 dark:text-blue-300 hover:bg-blue-600 hover:text-white'
                  : 'ox-border ox-surface-alt ox-text hover:border-indigo-500 hover:text-indigo-600 dark:hover:text-indigo-400'
              }`}
            >
              <Sliders className="w-3.5 h-3.5 shrink-0" />
              <span>Order Preset</span>
              {scalperPresetsActive && (
                <span className="w-1.5 h-1.5 rounded-full bg-blue-500 shrink-0" />
              )}
            </button>
          )}

          {/* Paper Trade / LIVE Mode Toggle Switch */}
          <button
            type="button"
            onClick={() => onSwitchMode(mode === 'PAPER' ? 'LIVE' : 'PAPER')}
            title={`Switch between Paper Trade (Live Fyers Data) and Live ${brokerStatus.brokerName} Execution`}
            className="flex items-center gap-1.5 px-2 py-1 rounded border ox-border ox-surface-alt cursor-pointer"
          >
            <span
              className={`w-7 h-4 rounded-full p-0.5 transition-colors flex items-center ${
                mode === 'PAPER' ? 'bg-indigo-600 justify-end' : 'bg-rose-600 justify-start'
              }`}
            >
              <span className="w-3 h-3 rounded-full bg-white shadow" />
            </span>
            <span className="text-[11px] font-semibold ox-text whitespace-nowrap">
              {mode === 'PAPER' ? 'Paper Trade' : 'LIVE Mode'}
            </span>
          </button>

          {/* Margin / Wallet Privacy Toggle (OptionX #header-margin-badge) */}
          <button
            type="button"
            onClick={() => setShowFunds((v) => !v)}
            title="Show or hide available trading margin"
            className="hidden 2xl:flex items-center gap-1.5 px-2 py-1 rounded border ox-border ox-surface-alt text-[11px] font-mono tabular-nums ox-text hover:border-indigo-500 cursor-pointer whitespace-nowrap"
          >
            <Wallet className="w-3.5 h-3.5 text-indigo-500" />
            <span>{showFunds ? formatInr(availableFunds, 0) : '••••••'}</span>
            {showFunds ? (
              <EyeOff className="w-3 h-3 ox-muted" />
            ) : (
              <Eye className="w-3 h-3 ox-muted" />
            )}
          </button>

          {/* Kill Switch */}
          <button
            type="button"
            onClick={onOpenKillSwitch}
            className={`px-2 py-1 rounded text-[11px] font-bold flex items-center gap-1 whitespace-nowrap cursor-pointer border ${
              isKillActive
                ? 'bg-rose-600 border-rose-400 text-white'
                : 'bg-rose-500/15 border-rose-500/50 text-rose-500 hover:bg-rose-600 hover:text-white'
            }`}
          >
            <AlertOctagon className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{isKillActive ? 'KILL ON' : 'Kill'}</span>
          </button>

          {/* Theme Toggle (Dark / Light OptionX Look) */}
          <button
            type="button"
            onClick={onToggleTheme}
            title={`Switch to ${theme === 'dark' ? 'Light' : 'Dark'} Theme`}
            className="p-1.5 rounded border ox-border ox-surface-alt ox-muted hover:text-indigo-500 cursor-pointer"
          >
            {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>

          {/* Risk & Paper Settings */}
          <button
            type="button"
            onClick={onOpenSafetyModal}
            title="Session Risk Limits & Paper Settings"
            className="p-1.5 rounded border ox-border ox-surface-alt ox-muted hover:text-indigo-500 cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
          </button>

          {/* Direct 1-Click Pro 3-Chart Scalper Mode Button (right next to Toggle Fullscreen) */}
          {onEnterScalperProMode && (
            <button
              type="button"
              onClick={onEnterScalperProMode}
              title="Open Pro 3-Chart Scalper Terminal (Spot + Call + Put dark fullscreen mode)"
              className="px-2 py-1 rounded border border-purple-500/60 bg-purple-600/15 text-purple-600 dark:text-purple-300 hover:bg-purple-600 hover:text-white text-[11px] font-semibold flex items-center gap-1 whitespace-nowrap cursor-pointer transition-colors"
            >
              <Columns3 className="w-3.5 h-3.5 shrink-0" />
              <span>Pro Mode</span>
            </button>
          )}

          {/* Fullscreen Toggle (includes dropdown for Pro 3-Chart Terminal Mode + Browser Fullscreen) */}
          <div className="relative inline-flex">
            <button
              type="button"
              onClick={() => {
                if (onEnterScalperProMode) {
                  setFullscreenMenuOpen((v) => !v);
                  setWorkspaceMenuOpen(false);
                  setWidgetMenuOpen(false);
                } else {
                  handleToggleFullscreen();
                }
              }}
              title="Toggle Fullscreen / Pro 3-Chart Scalper Mode"
              className={`px-1.5 py-1.5 rounded border flex items-center gap-0.5 cursor-pointer transition-colors ${
                fullscreenMenuOpen
                  ? 'border-purple-500 bg-purple-500/15 text-purple-600 dark:text-purple-300'
                  : 'ox-border ox-surface-alt ox-muted hover:text-indigo-500'
              }`}
            >
              <Maximize className="w-3.5 h-3.5" />
              {onEnterScalperProMode && <ChevronDown className="w-2.5 h-2.5 opacity-80" />}
            </button>

            {fullscreenMenuOpen && onEnterScalperProMode && (
              <div className="absolute right-0 top-9 w-64 rounded-md border ox-border ox-surface shadow-2xl p-1.5 space-y-1 z-50">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider ox-muted">
                  Fullscreen &amp; Pro Scalper Mode
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setFullscreenMenuOpen(false);
                    onEnterScalperProMode();
                  }}
                  className="w-full flex items-start gap-2.5 px-2.5 py-2 rounded text-left hover:bg-purple-500/15 transition-colors cursor-pointer group"
                >
                  <Columns3 className="w-4 h-4 text-purple-500 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="text-xs font-bold ox-text group-hover:text-purple-500 flex items-center gap-1.5">
                      <span>Pro 3-Chart Terminal</span>
                      <span className="px-1 py-0.2 rounded bg-purple-500/20 text-purple-600 dark:text-purple-300 text-[9px] font-mono">
                        PRO
                      </span>
                    </div>
                    <div className="text-[10px] ox-muted leading-snug mt-0.5">
                      Full-screen Spot + Call + Put 3-chart dark layout with ITM/ATM/OTM &amp; quick Buy/Sell pads
                    </div>
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFullscreenMenuOpen(false);
                    handleToggleFullscreen();
                  }}
                  className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded text-left text-xs ox-text hover:bg-indigo-500/10 cursor-pointer"
                >
                  <Maximize className="w-3.5 h-3.5 ox-muted shrink-0" />
                  <span>Browser Fullscreen</span>
                </button>
              </div>
            )}
          </div>

          {/* Sign Out */}
          <button
            type="button"
            onClick={onSignOut}
            title={`${user.displayName} (${user.email}) — Sign Out`}
            className="p-1.5 rounded border ox-border ox-surface-alt ox-muted hover:text-rose-500 cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
      </header>
    </div>
  );
}
