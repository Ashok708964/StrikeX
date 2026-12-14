import React, { useEffect, useRef, useState } from 'react';
import {
  AlertOctagon,
  CheckCircle2,
  Copy,
  ExternalLink,
  Link2,
  Lock,
  RefreshCw,
  ShieldAlert,
  X,
} from 'lucide-react';
import type {
  BasketLeg,
  BrokerStatus,
  OrderPreviewResult,
  OrderSide,
  OrderType,
  PaperAccount,
  ProductType,
  SafetyLimits,
  TradingMode,
} from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { formatInr, formatPrice, formatShortSymbol, formatTimeIst } from '../lib/format.ts';

// ---------------------------------------------------------------------------
// 1. FYERS BROKER CONNECTION, OAUTH POPUP & HEALTH MODAL
// ---------------------------------------------------------------------------
interface BrokerModalProps {
  open: boolean;
  brokerStatus: BrokerStatus;
  onClose: () => void;
  onStatusUpdated: () => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'success') => void;
}

export function BrokerConnectionModal({
  open,
  brokerStatus,
  onClose,
  onStatusUpdated,
  onNotify,
}: BrokerModalProps) {
  const [manualAuthCode, setManualAuthCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    const handleOAuthPayload = (data: { type?: string; error?: string } | null | undefined) => {
      if (!data) return;
      if (data.type === 'BROKER_OAUTH_SUCCESS' || data.type === 'FYERS_OAUTH_SUCCESS') {
        stopPolling();
        try {
          popupRef.current?.close();
        } catch {
          // ignore
        }
        popupRef.current = null;
        setConnecting(false);
        setError(null);
        onStatusUpdated();
        onNotify(`${brokerStatus.brokerName} daily session verified & live state reconciled.`, 'success');
      } else if (data.type === 'BROKER_OAUTH_ERROR' || data.type === 'FYERS_OAUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setError(String(data.error || `${brokerStatus.brokerName} OAuth failed`));
      }
    };

    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      handleOAuthPayload(event.data as { type?: string; error?: string });
    };

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel('strikex_oauth_channel');
        channel.onmessage = (event: MessageEvent) => {
          handleOAuthPayload(event.data as { type?: string; error?: string });
        };
      }
    } catch {
      channel = null;
    }

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      channel?.close();
      stopPolling();
    };
  }, [brokerStatus.brokerName, onStatusUpdated, onNotify]);

  if (!open) return null;

  const callbackUrl = brokerStatus.redirectUri || `${window.location.origin}/auth/callback`;

  const handleLaunchOAuth = async () => {
    setError(null);
    setConnecting(true);
    try {
      const { url } = await api.getBrokerAuthUrl(brokerStatus.broker);
      const popup = window.open(url, `${brokerStatus.broker.toLowerCase()}_oauth_popup`, 'width=600,height=720');
      if (!popup) {
        setConnecting(false);
        setError('Popups are blocked by your browser. Allow popups for this site and retry.');
        return;
      }
      popupRef.current = popup;
      stopPolling();
      let tickCount = 0;
      let inFlight = false;
      pollTimerRef.current = window.setInterval(async () => {
        tickCount += 1;
        let isClosed = false;
        try {
          isClosed = Boolean(popup.closed);
        } catch {
          isClosed = false;
        }

        if (!inFlight && (isClosed || tickCount % 2 === 0)) {
          inFlight = true;
          try {
            const list = await api.listBrokers();
            const updated = list.brokers.find((b) => b.id === brokerStatus.broker);
            if (updated?.connected || list.activeStatus.connected) {
              stopPolling();
              try {
                popup.close();
              } catch {
                // ignore
              }
              popupRef.current = null;
              setConnecting(false);
              onStatusUpdated();
              onNotify(`${brokerStatus.brokerName} session connected.`, 'success');
              return;
            }
          } catch {
            // ignore
          } finally {
            inFlight = false;
          }
        }

        if (isClosed) {
          stopPolling();
          popupRef.current = null;
          setConnecting(false);
        }
      }, 600);
    } catch (err) {
      setConnecting(false);
      setError(err instanceof Error ? err.message : `Failed to build ${brokerStatus.brokerName} auth URL.`);
    }
  };

  const cancelOAuthWait = () => {
    stopPolling();
    try {
      popupRef.current?.close();
    } catch {
      // ignore
    }
    popupRef.current = null;
    setConnecting(false);
  };

  const handleBackendConnect = async () => {
    cancelOAuthWait();
    setError(null);
    setBusy(true);
    try {
      await api.connectBroker(
        brokerStatus.broker,
        manualAuthCode.trim() ? { code: manualAuthCode.trim() } : {},
      );
      setManualAuthCode('');
      onStatusUpdated();
      onNotify(`${brokerStatus.brokerName} backend session verified & reconciled.`, 'success');
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to connect ${brokerStatus.brokerName}.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-[#0E141F] border border-[#24324A] rounded-lg overflow-hidden max-h-[92vh] flex flex-col">
        <div className="px-5 py-3.5 border-b border-[#1F2A3C] flex items-center justify-between bg-[#0B1019]">
          <div className="flex items-center gap-2">
            <Link2 className="w-4 h-4 text-blue-400" />
            <h2 className="text-sm font-bold text-slate-100">
              {brokerStatus.brokerName} Broker Connection (NSE &amp; BSE)
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-5 text-xs">
          {/* Live Health & Rate-Limit Status Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 p-3 rounded bg-[#090D14] border border-[#1F2A3C] font-mono tabular-nums">
            <div>
              <div className="text-[10px] text-slate-400">Session</div>
              <div
                className={`font-bold mt-0.5 ${
                  brokerStatus.connected ? 'text-emerald-400' : 'text-amber-300'
                }`}
              >
                {brokerStatus.healthStatus}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">Client / Key</div>
              <div className="text-slate-100 mt-0.5 truncate">
                {brokerStatus.clientId || brokerStatus.appIdMasked || 'Env Not Set'}
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">Rate Limit Left</div>
              <div className="text-slate-200 mt-0.5">
                {brokerStatus.rateLimitRemainingSec}/s · {brokerStatus.rateLimitRemainingMin}/m
              </div>
            </div>
            <div>
              <div className="text-[10px] text-slate-400">Daily Expiry (IST)</div>
              <div className="text-slate-200 mt-0.5">
                {brokerStatus.tokenExpiresAt ? formatTimeIst(brokerStatus.tokenExpiresAt) : '06:00 IST'}
              </div>
            </div>
          </div>

          {/* Backend Environment Variables Section */}
          <div className="p-3 rounded bg-[#111827] border border-[#1F2A3C] space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-slate-200">
                1. Backend Environment Variables (Server-Side Only)
              </div>
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                  brokerStatus.hasAppCredentials
                    ? 'bg-emerald-950 text-emerald-300 border border-emerald-700/60'
                    : 'bg-amber-950 text-amber-300 border border-amber-700/60'
                }`}
              >
                {brokerStatus.hasAppCredentials ? 'Detected on Backend' : 'Not Configured Yet'}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
              {brokerStatus.requiredEnvVars.map((envVar) => (
                <span
                  key={envVar}
                  className="px-2 py-0.5 rounded bg-[#090D14] border border-[#1F2A3C] text-blue-300"
                >
                  {envVar}
                </span>
              ))}
            </div>
            <p className="text-[10px] text-slate-400 leading-relaxed">
              Place these credentials in your backend environment (.env / Secrets) and restart the server. Secrets stay strictly server-side and are never sent to the browser.
            </p>
          </div>

          {/* OAuth Redirect URI Notice for OAuth Brokers */}
          {brokerStatus.authFlow === 'OAUTH_DAILY' && (
            <div className="p-3 rounded bg-[#111827] border border-[#1F2A3C] space-y-1.5">
              <div className="text-[11px] font-semibold text-slate-200">
                2. Redirect Callback URL for {brokerStatus.brokerName} Developer Portal
              </div>
              <div className="flex items-center gap-2 font-mono text-[11px] bg-[#090D14] px-2.5 py-1.5 rounded border border-[#1F2A3C]">
                <span className="flex-1 truncate text-blue-300">{callbackUrl}</span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(callbackUrl);
                    onNotify('Redirect URL copied.', 'info');
                  }}
                  className="text-slate-300 hover:text-white cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>
              </div>
              <p className="text-[10px] text-slate-400 leading-relaxed">
                Ensure your {brokerStatus.brokerName} Developer Portal Redirect URL matches this exact URL (published URLs differ from preview URLs).
              </p>
            </div>
          )}

          {/* Authenticate / Connect Session */}
          <div className="pt-3 border-t border-[#1F2A3C] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-slate-200">
                {brokerStatus.authFlow === 'OAUTH_DAILY'
                  ? `3. Authenticate Daily ${brokerStatus.brokerName} Session`
                  : `2. Verify Backend ${brokerStatus.brokerName} Session`}
              </div>
              <div className="flex items-center gap-2">
                {brokerStatus.authFlow === 'OAUTH_DAILY' && (
                  <>
                    <button
                      type="button"
                      disabled={connecting || !brokerStatus.hasAppCredentials}
                      onClick={handleLaunchOAuth}
                      className="px-3.5 py-1.5 text-xs font-semibold rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white flex items-center gap-1.5 cursor-pointer"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>
                        {connecting
                          ? `Waiting for ${brokerStatus.brokerName}...`
                          : `Login via ${brokerStatus.brokerName} OAuth`}
                      </span>
                    </button>
                    {connecting && (
                      <button
                        type="button"
                        onClick={cancelOAuthWait}
                        className="px-2.5 py-1.5 text-xs font-semibold rounded border border-[#2B3A55] text-slate-300 hover:text-white cursor-pointer"
                      >
                        Cancel
                      </button>
                    )}
                  </>
                )}
                <button
                  type="button"
                  disabled={busy || !brokerStatus.hasAppCredentials}
                  onClick={handleBackendConnect}
                  className="px-3.5 py-1.5 text-xs font-semibold rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white cursor-pointer"
                >
                  {busy ? 'Verifying...' : 'Verify Backend Token / Login'}
                </button>
                {brokerStatus.connected && (
                  <button
                    type="button"
                    onClick={async () => {
                      await api.disconnectBroker(brokerStatus.broker);
                      onStatusUpdated();
                      onNotify(`${brokerStatus.brokerName} session disconnected and LIVE mode locked.`, 'info');
                    }}
                    className="px-3 py-1.5 text-xs font-semibold rounded border border-rose-700 text-rose-300 hover:bg-rose-950/60 cursor-pointer"
                  >
                    Disconnect
                  </button>
                )}
              </div>
            </div>

            {brokerStatus.authFlow === 'OAUTH_DAILY' && (
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={manualAuthCode}
                  onChange={(e) => setManualAuthCode(e.target.value)}
                  placeholder={`Or paste ${brokerStatus.brokerName} auth_code / full redirected callback URL...`}
                  className="flex-1 px-2.5 py-1.5 font-mono text-xs bg-[#090D14] border border-[#1F2A3C] rounded text-slate-100"
                />
                <button
                  type="button"
                  disabled={busy || !manualAuthCode.trim()}
                  onClick={handleBackendConnect}
                  className="px-3 py-1.5 text-xs font-semibold rounded bg-[#182234] border border-[#2B3A55] text-slate-200 hover:bg-blue-600 hover:text-white disabled:opacity-40 cursor-pointer whitespace-nowrap"
                >
                  Exchange Code
                </button>
              </div>
            )}
          </div>

          {/* Operations: Health Check, Reconcile, Symbol Master Sync */}
          <div className="pt-3 border-t border-[#1F2A3C] flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!brokerStatus.connected || busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await api.checkBrokerHealth(brokerStatus.broker);
                    onStatusUpdated();
                    onNotify(`${brokerStatus.brokerName} health & funds refreshed.`, 'success');
                  } catch (e) {
                    setError(e instanceof Error ? e.message : 'Health check failed.');
                  } finally {
                    setBusy(false);
                  }
                }}
                className="px-3 py-1.5 text-xs rounded border border-[#1F2A3C] bg-[#111827] text-slate-200 hover:border-blue-500 disabled:opacity-40 cursor-pointer"
              >
                Health &amp; Funds Check
              </button>
              <button
                type="button"
                disabled={!brokerStatus.connected || busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const r = await api.reconcileBroker(brokerStatus.broker);
                    onStatusUpdated();
                    onNotify(
                      `Reconciled ${r.reconciledOrders} orders, ${r.reconciledPositions} positions, ${r.reconciledTrades} trades.`,
                      'success',
                    );
                  } catch (e) {
                    setError(e instanceof Error ? e.message : 'Reconciliation failed.');
                  } finally {
                    setBusy(false);
                  }
                }}
                className="px-3 py-1.5 text-xs rounded border border-[#1F2A3C] bg-[#111827] text-slate-200 hover:border-blue-500 disabled:opacity-40 flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                <span>Reconcile Live State</span>
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const r = await api.syncSymbolMaster();
                    onNotify(`Symbol master ready (${r.total} NSE/BSE contracts).`, 'success');
                  } finally {
                    setBusy(false);
                  }
                }}
                className="px-3 py-1.5 text-xs rounded border border-[#1F2A3C] bg-[#111827] text-slate-200 hover:border-blue-500 cursor-pointer"
              >
                Sync NSE/BSE Symbol Master
              </button>
            </div>
          </div>

          {error && (
            <div className="p-2.5 rounded bg-rose-950/60 border border-rose-700 text-rose-200">
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. LIVE MODE EXPLICIT UNLOCK MODAL
// ---------------------------------------------------------------------------
interface LiveUnlockModalProps {
  open: boolean;
  brokerStatus: BrokerStatus;
  onClose: () => void;
  onUnlocked: () => void;
  onOpenBrokerModal: () => void;
  onRefreshStatus?: () => void;
}

export function LiveUnlockModal({
  open,
  brokerStatus,
  onClose,
  onUnlocked,
  onOpenBrokerModal,
  onRefreshStatus,
}: LiveUnlockModalProps) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const refreshRef = useRef(onRefreshStatus);
  refreshRef.current = onRefreshStatus;

  useEffect(() => {
    if (open) {
      setError(null);
      refreshRef.current?.();
    }
  }, [open]);

  if (!open) return null;

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!brokerStatus.connected) {
      setError(`${brokerStatus.brokerName} is not connected yet. Connect your broker session first.`);
      return;
    }
    if (!acknowledged) {
      setError('Please check the confirmation box above to enable LIVE trading.');
      return;
    }
    setBusy(true);
    try {
      await api.unlockLiveMode('ENABLE LIVE');
      setAcknowledged(false);
      onUnlocked();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to unlock live mode.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-[#0E141F] border border-rose-700 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 bg-rose-950/80 border-b border-rose-800 flex items-center justify-between">
          <div className="flex items-center gap-2 text-rose-100">
            <ShieldAlert className="w-4 h-4 text-rose-400" />
            <h2 className="text-sm font-bold">
              Unlock LIVE {brokerStatus.brokerName} Real-Money Trading
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-rose-200 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleUnlock} className="p-5 space-y-4 text-xs">
          {!brokerStatus.connected ? (
            <div className="p-3 rounded bg-amber-950/50 border border-amber-700 text-amber-200 space-y-2.5">
              <p>
                {brokerStatus.brokerName} is currently disconnected. Connect and verify your daily{' '}
                {brokerStatus.brokerName} session before enabling LIVE mode.
              </p>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenBrokerModal();
                }}
                className="px-3 py-1.5 rounded bg-blue-600 hover:bg-blue-500 text-white font-semibold cursor-pointer"
              >
                Open {brokerStatus.brokerName} Connection Setup
              </button>
            </div>
          ) : (
            <>
              <div className="p-3 rounded bg-[#090D14] border border-[#1F2A3C] font-mono text-[11px] text-slate-300 flex items-center justify-between gap-2">
                <span>
                  Connected Account:{' '}
                  <strong className="text-emerald-400">
                    {brokerStatus.clientId || brokerStatus.brokerName}
                  </strong>
                  {brokerStatus.clientName ? ` (${brokerStatus.clientName})` : ''}
                </span>
                <span className="text-emerald-400 font-semibold">VERIFIED</span>
              </div>

              <label className="flex items-start gap-2.5 p-3 rounded bg-rose-950/30 border border-rose-800/60 text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={acknowledged}
                  onChange={(e) => {
                    setAcknowledged(e.target.checked);
                    if (e.target.checked) setError(null);
                  }}
                  className="mt-0.5 w-4 h-4 accent-rose-500 shrink-0"
                />
                <span className="leading-relaxed">
                  I confirm that LIVE mode routes real-money NSE/BSE orders through{' '}
                  <strong>{brokerStatus.brokerName}</strong>, with per-order review and session
                  risk/kill-switch guards active.
                </span>
              </label>

              {error && (
                <div
                  role="alert"
                  className="px-3 py-2 rounded bg-rose-950/70 border border-rose-700 text-rose-200"
                >
                  {error}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 rounded border border-[#1F2A3C] text-slate-300 hover:text-white cursor-pointer"
                >
                  Stay in Paper Mode
                </button>
                <button
                  type="submit"
                  disabled={busy}
                  className="px-4 py-2 rounded bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-white font-bold cursor-pointer"
                >
                  {busy ? 'Unlocking...' : 'Enable LIVE Trading'}
                </button>
              </div>
            </>
          )}
        </form>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. LIVE ORDER / BASKET MANDATORY REVIEW & CONFIRM MODAL
// ---------------------------------------------------------------------------
export interface PendingLiveReview {
  kind: 'SINGLE' | 'BASKET';
  single?: {
    symbol: string;
    side: OrderSide;
    orderType: OrderType;
    product: ProductType;
    qty: number;
    price: number;
    triggerPrice: number;
    source: 'MANUAL' | 'LADDER' | 'BASKET' | 'BRACKET' | 'ALGO';
    bracket?: { enabled: boolean; targetPoints: number; slPoints: number; trailingPoints: number };
    preview: OrderPreviewResult;
  };
  basket?: {
    legs: BasketLeg[];
  };
}

interface LiveOrderReviewModalProps {
  pending: PendingLiveReview | null;
  safetyLimits: SafetyLimits;
  brokerStatus: BrokerStatus;
  submitting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function LiveOrderReviewModal({
  pending,
  safetyLimits,
  brokerStatus,
  submitting,
  onCancel,
  onConfirm,
}: LiveOrderReviewModalProps) {
  if (!pending) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-[#0E141F] border-2 border-rose-600 rounded-lg overflow-hidden">
        <div className="px-5 py-3 bg-rose-950/90 border-b border-rose-700 flex items-center justify-between">
          <div className="flex items-center gap-2 text-rose-100">
            <Lock className="w-4 h-4 text-rose-300" />
            <h2 className="text-sm font-bold">
              LIVE {brokerStatus.brokerName} Order Review — Real Money
            </h2>
          </div>
          <button type="button" onClick={onCancel} className="text-rose-200 hover:text-white cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          {pending.kind === 'SINGLE' && pending.single && (
            <>
              <div className="grid grid-cols-2 gap-3 p-3 rounded bg-[#090D14] border border-[#1F2A3C] font-mono tabular-nums">
                <div>
                  <span className="text-[10px] text-slate-400 block">Exchange · Symbol</span>
                  <strong className="text-slate-100">
                    {pending.single.preview.instrument?.exchange} ·{' '}
                    {formatShortSymbol(pending.single.symbol)}
                  </strong>
                </div>
                <div>
                  <span className="text-[10px] text-slate-400 block">Action · Product</span>
                  <strong
                    className={
                      pending.single.side === 'BUY' ? 'text-emerald-400' : 'text-rose-400'
                    }
                  >
                    {pending.single.side} · {pending.single.product} · {pending.single.orderType}
                  </strong>
                </div>
                <div>
                  <span className="text-[10px] text-slate-400 block">Quantity &amp; Slices</span>
                  <strong className="text-slate-100">
                    {pending.single.qty} qty ({pending.single.preview.slices.length} slice(s))
                  </strong>
                </div>
                <div>
                  <span className="text-[10px] text-slate-400 block">Price / Trigger</span>
                  <strong className="text-slate-100">
                    {pending.single.orderType === 'MARKET'
                      ? `MKT (~₹${formatPrice(pending.single.preview.estimatedPrice)})`
                      : `₹${formatPrice(pending.single.price || pending.single.triggerPrice)}`}
                  </strong>
                </div>
                <div>
                  <span className="text-[10px] text-slate-400 block">Est. Notional / Margin</span>
                  <strong className="text-slate-100">
                    {formatInr(pending.single.preview.estimatedValue, 0)} /{' '}
                    {formatInr(pending.single.preview.estimatedMargin, 0)}
                  </strong>
                </div>
                <div>
                  <span className="text-[10px] text-slate-400 block">
                    {brokerStatus.brokerName} Client · Session
                  </span>
                  <strong className="text-slate-200">
                    {brokerStatus.clientId || brokerStatus.broker} · {safetyLimits.sessionOrderCountLive}/
                    {safetyLimits.maxOrdersPerSession}
                  </strong>
                </div>
              </div>

              {pending.single.bracket?.enabled && (
                <div className="p-2.5 rounded bg-blue-950/40 border border-blue-800/60 text-blue-200 font-mono text-[11px]">
                  OCO Bracket Attached: Target +{pending.single.bracket.targetPoints} pts · SL -
                  {pending.single.bracket.slPoints} pts (Regular LIMIT + SL-M exit orders)
                </div>
              )}

              <div className="text-[10px] font-mono text-slate-400">
                Idempotent Tag(s):{' '}
                {pending.single.preview.slices.map((s) => s.orderTag).join(', ')}
              </div>
            </>
          )}

          {pending.kind === 'BASKET' && pending.basket && (
            <div className="space-y-2">
              <div className="text-slate-200 font-semibold">
                Confirm LIVE execution of {pending.basket.legs.length} basket leg(s) on{' '}
                {brokerStatus.brokerName}:
              </div>
              <div className="max-h-48 overflow-y-auto space-y-1 font-mono text-[11px]">
                {pending.basket.legs.map((l) => (
                  <div
                    key={l.id}
                    className="px-2.5 py-1.5 rounded bg-[#090D14] border border-[#1F2A3C] flex justify-between"
                  >
                    <span>
                      <strong className={l.side === 'BUY' ? 'text-emerald-400' : 'text-rose-400'}>
                        {l.side}
                      </strong>{' '}
                      {formatShortSymbol(l.symbol)}
                    </span>
                    <span>
                      {l.qty} · {l.orderType} · {l.product} @ ₹{l.price.toFixed(2)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <p className="text-[11px] text-slate-400 leading-relaxed">
            If the broker returns an ambiguous network response, StrikeX will reconcile your{' '}
            {brokerStatus.brokerName} orderbook using the idempotent order tag rather than blindly retrying.
          </p>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onCancel}
              className="px-4 py-2 rounded border border-[#1F2A3C] text-slate-200 hover:bg-[#182234] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={onConfirm}
              className="px-4 py-2 rounded bg-rose-600 hover:bg-rose-500 disabled:opacity-40 text-white font-bold flex items-center gap-1.5 cursor-pointer"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>
                {submitting ? `Routing to ${brokerStatus.brokerName}...` : 'Confirm & Route LIVE Order'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. KILL SWITCH EMERGENCY MODAL
// ---------------------------------------------------------------------------
interface KillSwitchModalProps {
  open: boolean;
  mode: TradingMode;
  isKillActive: boolean;
  onClose: () => void;
  onTrigger: (squareOffPositions: boolean) => void;
  onReset: () => void;
}

export function KillSwitchModal({
  open,
  mode,
  isKillActive,
  onClose,
  onTrigger,
  onReset,
}: KillSwitchModalProps) {
  const [squareOff, setSquareOff] = useState(true);
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-[#0E141F] border border-rose-600 rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 bg-rose-950/90 border-b border-rose-700 flex items-center justify-between">
          <div className="flex items-center gap-2 text-rose-100">
            <AlertOctagon className="w-4 h-4 text-rose-400" />
            <h2 className="text-sm font-bold">{mode} Emergency Kill Switch</h2>
          </div>
          <button type="button" onClick={onClose} className="text-rose-200 hover:text-white cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          {isKillActive ? (
            <>
              <p className="text-rose-200 leading-relaxed">
                Kill Switch is currently <strong>ACTIVE</strong> for {mode} mode. All new order submissions are blocked.
              </p>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 rounded border border-[#1F2A3C] text-slate-300 cursor-pointer"
                >
                  Keep Locked
                </button>
                <button
                  type="button"
                  onClick={onReset}
                  className="px-4 py-2 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-semibold cursor-pointer"
                >
                  Clear Kill Switch &amp; Resume
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="text-slate-300 leading-relaxed">
                Activating the Kill Switch for <strong>{mode}</strong> mode immediately blocks all new orders, cancels all pending/open orders, disarms all OCO brackets, and logs an immutable audit event.
              </p>
              <label className="flex items-center gap-2 p-2.5 rounded bg-[#090D14] border border-[#1F2A3C] text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={squareOff}
                  onChange={(e) => setSquareOff(e.target.checked)}
                  className="accent-rose-600"
                />
                <span>Also square off all open {mode} positions at MARKET</span>
              </label>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 rounded border border-[#1F2A3C] text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => onTrigger(squareOff)}
                  className="px-4 py-2 rounded bg-rose-600 hover:bg-rose-500 text-white font-bold cursor-pointer"
                >
                  ACTIVATE {mode} KILL SWITCH
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. RISK LIMITS & PAPER ACCOUNT SETTINGS MODAL
// ---------------------------------------------------------------------------
interface SafetyAndPaperModalProps {
  open: boolean;
  safetyLimits: SafetyLimits;
  paperAccount: PaperAccount;
  onClose: () => void;
  onSaved: () => void;
  onNotify: (msg: string, tone?: 'info' | 'error' | 'success') => void;
}

export function SafetyAndPaperModal({
  open,
  safetyLimits,
  paperAccount,
  onClose,
  onSaved,
  onNotify,
}: SafetyAndPaperModalProps) {
  const [maxOrders, setMaxOrders] = useState(safetyLimits.maxOrdersPerSession);
  const [maxValue, setMaxValue] = useState(safetyLimits.maxOrderValue);
  const [maxLoss, setMaxLoss] = useState(safetyLimits.maxDailyLoss);
  const [slippageBps, setSlippageBps] = useState(paperAccount.slippageBps);
  const [partialFills, setPartialFills] = useState(paperAccount.enablePartialFills);
  const [resetCapital, setResetCapital] = useState(paperAccount.startingCapital);

  useEffect(() => {
    setMaxOrders(safetyLimits.maxOrdersPerSession);
    setMaxValue(safetyLimits.maxOrderValue);
    setMaxLoss(safetyLimits.maxDailyLoss);
    setSlippageBps(paperAccount.slippageBps);
    setPartialFills(paperAccount.enablePartialFills);
    setResetCapital(paperAccount.startingCapital);
  }, [safetyLimits, paperAccount, open]);

  if (!open) return null;

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await api.updateSafetyLimits({
        maxOrdersPerSession: maxOrders,
        maxOrderValue: maxValue,
        maxDailyLoss: maxLoss,
      });
      await api.updatePaperSettings({
        slippageBps,
        enablePartialFills: partialFills,
      });
      onSaved();
      onNotify('Risk controls and paper trading settings saved.', 'success');
      onClose();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to save settings.', 'error');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
      <div className="w-full max-w-lg bg-[#0E141F] border border-[#24324A] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 bg-[#0B1019] border-b border-[#1F2A3C] flex items-center justify-between">
          <h2 className="text-sm font-bold text-slate-100">
            Session Risk Limits &amp; Paper Account Controls
          </h2>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="p-5 space-y-4 text-xs">
          <div className="space-y-2.5">
            <div className="text-[11px] font-semibold text-slate-200">
              Pre-Trade Risk &amp; Session Limits (Paper &amp; Live)
            </div>
            <div className="grid grid-cols-3 gap-2.5 font-mono">
              <label className="block">
                <span className="text-[10px] font-sans text-slate-400 block mb-1">Max Orders/Session</span>
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={maxOrders}
                  onChange={(e) => setMaxOrders(Number(e.target.value))}
                  className="w-full px-2 py-1.5 bg-[#090D14] border border-[#1F2A3C] rounded text-slate-100"
                />
              </label>
              <label className="block">
                <span className="text-[10px] font-sans text-slate-400 block mb-1">Max Order Value ₹</span>
                <input
                  type="number"
                  min={10000}
                  step={50000}
                  value={maxValue}
                  onChange={(e) => setMaxValue(Number(e.target.value))}
                  className="w-full px-2 py-1.5 bg-[#090D14] border border-[#1F2A3C] rounded text-slate-100"
                />
              </label>
              <label className="block">
                <span className="text-[10px] font-sans text-slate-400 block mb-1">Auto-Kill Loss ₹</span>
                <input
                  type="number"
                  min={1000}
                  step={5000}
                  value={maxLoss}
                  onChange={(e) => setMaxLoss(Number(e.target.value))}
                  className="w-full px-2 py-1.5 bg-[#090D14] border border-[#1F2A3C] rounded text-slate-100"
                />
              </label>
            </div>
          </div>

          <div className="pt-3 border-t border-[#1F2A3C] space-y-2.5">
            <div className="text-[11px] font-semibold text-slate-200">
              Paper Order Execution Settings (Live Fyers Feed)
            </div>
            <div className="grid grid-cols-2 gap-3 items-center">
              <label className="block font-mono">
                <span className="text-[10px] font-sans text-slate-400 block mb-1">
                  Simulated Market Slippage (bps)
                </span>
                <input
                  type="number"
                  min={0}
                  max={50}
                  step={0.5}
                  value={slippageBps}
                  onChange={(e) => setSlippageBps(Number(e.target.value))}
                  className="w-full px-2 py-1.5 bg-[#090D14] border border-[#1F2A3C] rounded text-slate-100"
                />
              </label>
              <label className="flex items-center gap-2 text-slate-200 mt-4 cursor-pointer">
                <input
                  type="checkbox"
                  checked={partialFills}
                  onChange={(e) => setPartialFills(e.target.checked)}
                  className="accent-blue-500"
                />
                <span>Simulate partial fills on large orders</span>
              </label>
            </div>
          </div>

          <div className="pt-3 border-t border-[#1F2A3C] flex items-end justify-between gap-3">
            <label className="flex-1 font-mono">
              <span className="text-[10px] font-sans text-slate-400 block mb-1">
                Reset Persistent Paper Account Capital (₹)
              </span>
              <input
                type="number"
                min={50000}
                step={100000}
                value={resetCapital}
                onChange={(e) => setResetCapital(Number(e.target.value))}
                className="w-full px-2 py-1.5 bg-[#090D14] border border-[#1F2A3C] rounded text-slate-100"
              />
            </label>
            <button
              type="button"
              onClick={async () => {
                await api.resetPaperAccount(resetCapital);
                onSaved();
                onNotify(`Paper account reset to ${formatInr(resetCapital, 0)}.`, 'info');
                onClose();
              }}
              className="px-3 py-1.5 rounded border border-amber-700/70 bg-amber-950/40 text-amber-200 hover:bg-amber-900/60 font-semibold cursor-pointer whitespace-nowrap"
            >
              Reset Paper Ledger
            </button>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded border border-[#1F2A3C] text-slate-300 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-4 py-2 rounded bg-blue-600 hover:bg-blue-500 text-white font-semibold cursor-pointer"
            >
              Save Controls
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
