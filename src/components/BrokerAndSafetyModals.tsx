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
  const [fyersPin, setFyersPin] = useState('');
  const [selectedModeId, setSelectedModeId] = useState<string>('oauth');
  const [busy, setBusy] = useState(false);
  const [autoTokenBusy, setAutoTokenBusy] = useState(false);
  const [autoTokenWaiting, setAutoTokenWaiting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [lastAuthUrl, setLastAuthUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const autoTokenPollRef = useRef<number | null>(null);

  const onStatusUpdatedRef = useRef(onStatusUpdated);
  onStatusUpdatedRef.current = onStatusUpdated;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const brokerNameRef = useRef(brokerStatus.brokerName);
  brokerNameRef.current = brokerStatus.brokerName;
  const redirectUriRef = useRef(brokerStatus.redirectUri);
  redirectUriRef.current = brokerStatus.redirectUri;

  useEffect(() => {
    if (brokerStatus.credentialModes && brokerStatus.credentialModes.length > 0) {
      setSelectedModeId(brokerStatus.credentialModes[0].id);
    }
    setFyersPin('');
    setAutoTokenWaiting(Boolean(brokerStatus.tokenRequestPending && !brokerStatus.connected));
  }, [brokerStatus.broker]);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const stopAutoTokenPolling = () => {
    if (autoTokenPollRef.current !== null) {
      window.clearInterval(autoTokenPollRef.current);
      autoTokenPollRef.current = null;
    }
  };

  const checkAutoTokenNow = async (
    targetBroker: BrokerStatus['broker'],
    targetName: string,
  ): Promise<boolean> => {
    try {
      const list = await api.listBrokers();
      const updated = list.brokers.find((b) => b.id === targetBroker);
      if (updated?.connected) {
        stopAutoTokenPolling();
        setAutoTokenWaiting(false);
        setError(null);
        onStatusUpdatedRef.current();
        onNotifyRef.current(`${targetName} automated token approved & connected.`, 'success');
        return true;
      }
    } catch {
      // retry on next interval
    }
    return false;
  };

  const startAutoTokenPolling = (targetBroker: BrokerStatus['broker'], targetName: string) => {
    stopAutoTokenPolling();
    setAutoTokenWaiting(true);
    const startedAt = Date.now();
    let inFlight = false;
    autoTokenPollRef.current = window.setInterval(async () => {
      if (Date.now() - startedAt > 90_000) {
        stopAutoTokenPolling();
        setAutoTokenWaiting(false);
        setError(
          'Approval confirmation did not reach this server within 90s. Ensure your Upstox Developer App Notifier URL matches the URL above (use your Published app URL, not ais-dev preview), or click "Login via Upstox OAuth".',
        );
        return;
      }
      if (inFlight) return;
      inFlight = true;
      try {
        await checkAutoTokenNow(targetBroker, targetName);
      } finally {
        inFlight = false;
      }
    }, 1200);
  };

  useEffect(() => {
    if (!open || brokerStatus.connected) {
      stopAutoTokenPolling();
      if (brokerStatus.connected) setAutoTokenWaiting(false);
      return;
    }
    if (brokerStatus.tokenRequestPending && autoTokenPollRef.current === null) {
      startAutoTokenPolling(brokerStatus.broker, brokerStatus.brokerName);
    }
  }, [open, brokerStatus.connected, brokerStatus.tokenRequestPending, brokerStatus.broker, brokerStatus.brokerName]);

  useEffect(() => {
    const handleOAuthPayload = (data: { type?: string; error?: string } | null | undefined) => {
      if (!data) return;
      if (data.type === 'BROKER_OAUTH_SUCCESS' || data.type === 'FYERS_OAUTH_SUCCESS') {
        stopPolling();
        stopAutoTokenPolling();
        try {
          popupRef.current?.close();
        } catch {
          // ignore
        }
        popupRef.current = null;
        setConnecting(false);
        setAutoTokenWaiting(false);
        setError(null);
        onStatusUpdatedRef.current();
        onNotifyRef.current(
          `${brokerNameRef.current} daily session verified & live state reconciled.`,
          'success',
        );
      } else if (data.type === 'BROKER_OAUTH_ERROR' || data.type === 'FYERS_OAUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setError(String(data.error || `${brokerNameRef.current} OAuth failed`));
      }
    };

    const handleMessage = (event: MessageEvent) => {
      let redirectOrigin: string | null = null;
      try {
        if (redirectUriRef.current) {
          redirectOrigin = new URL(redirectUriRef.current).origin;
        }
      } catch {
        redirectOrigin = null;
      }
      if (event.origin !== window.location.origin && (!redirectOrigin || event.origin !== redirectOrigin)) {
        return;
      }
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
      stopAutoTokenPolling();
    };
  }, []);

  if (!open) return null;

  const callbackUrl = brokerStatus.redirectUri || `${window.location.origin}/auth/callback`;

  const handleLaunchOAuth = async () => {
    stopPolling();
    setError(null);
    setLastAuthUrl(null);
    setConnecting(true);

    // Open synchronously inside click gesture so browsers allow the OTP+PIN login popup
    const popup = window.open(
      'about:blank',
      `${brokerStatus.broker.toLowerCase()}_oauth_popup`,
      'width=560,height=740',
    );
    if (popup) {
      popupRef.current = popup;
      try {
        popup.document.write(
          `<!doctype html><html><body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#0b1019;color:#f1f5f9;"><div style="text-align:center;padding:24px;"><div style="font-weight:700;font-size:16px;margin-bottom:6px;">Opening ${brokerStatus.brokerName} Login…</div><div style="font-size:13px;color:#94a3b8;">Please wait while OTP &amp; PIN verification loads.</div></div></body></html>`,
        );
        popup.document.close();
      } catch {
        // ignore cross-window document restrictions
      }
    }

    try {
      const { url } = await api.getBrokerAuthUrl(brokerStatus.broker);
      setLastAuthUrl(url);
      if (popup) {
        try {
          if (!popup.closed) {
            popup.location.replace(url);
            popup.focus();
          }
        } catch {
          setError(
            `Unable to redirect the ${brokerStatus.brokerName} popup. Click "Open ${brokerStatus.brokerName} Login in New Tab" below.`,
          );
        }
      } else {
        setError(
          `Popups were blocked by your browser. Click "Open ${brokerStatus.brokerName} Login in New Tab" below.`,
        );
      }
      let tickCount = 0;
      let inFlight = false;
      pollTimerRef.current = window.setInterval(async () => {
        tickCount += 1;
        let isClosed = false;
        if (popup) {
          try {
            isClosed = Boolean(popup.closed);
          } catch {
            isClosed = false;
          }
        }

        if (!inFlight && (isClosed || tickCount % 2 === 0)) {
          inFlight = true;
          let checkedAfterClose = isClosed;
          try {
            const list = await api.listBrokers();
            const updated = list.brokers.find((b) => b.id === brokerStatus.broker);
            if (updated?.connected || list.activeStatus.connected) {
              stopPolling();
              try {
                popup?.close();
              } catch {
                // ignore
              }
              popupRef.current = null;
              setConnecting(false);
              setLastAuthUrl(null);
              onStatusUpdatedRef.current();
              onNotifyRef.current(`${brokerNameRef.current} session connected.`, 'success');
              return;
            }
          } catch {
            checkedAfterClose = false;
          } finally {
            inFlight = false;
          }
          if (popup && checkedAfterClose) {
            stopPolling();
            popupRef.current = null;
            setConnecting(false);
          }
        }
      }, 600);
    } catch (err) {
      try {
        popup?.close();
      } catch {
        // ignore
      }
      popupRef.current = null;
      setConnecting(false);
      setLastAuthUrl(null);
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
    setLastAuthUrl(null);
  };

  const handleBackendConnect = async () => {
    cancelOAuthWait();
    stopAutoTokenPolling();
    setAutoTokenWaiting(false);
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

  const handleAutoGenerateToken = async () => {
    cancelOAuthWait();
    setError(null);
    setAutoTokenBusy(true);
    try {
      const res = await api.autoGenerateBrokerToken(brokerStatus.broker, {
        pin: fyersPin.trim() || undefined,
      });
      if (res.mode === 'PENDING_APPROVAL') {
        onNotify(res.message, 'info');
        startAutoTokenPolling(brokerStatus.broker, brokerStatus.brokerName);
      } else {
        stopAutoTokenPolling();
        setAutoTokenWaiting(false);
        setFyersPin('');
        onStatusUpdated();
        onNotify(res.message || `${brokerStatus.brokerName} token auto-generated.`, 'success');
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : `Failed to auto-generate ${brokerStatus.brokerName} token.`,
      );
    } finally {
      setAutoTokenBusy(false);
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
                {brokerStatus.tokenExpiresAt
                  ? formatTimeIst(brokerStatus.tokenExpiresAt)
                  : brokerStatus.broker === 'UPSTOX'
                    ? '03:30 IST'
                    : '06:00 IST'}
              </div>
            </div>
          </div>

          {!brokerStatus.connected && brokerStatus.healthStatus === 'TOKEN_EXPIRED' && (
            <div className="p-3 rounded bg-amber-950/60 border border-amber-700/60 text-amber-200 flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="font-semibold text-amber-100">
                  Daily {brokerStatus.brokerName} Token Expired or Invalidated
                </div>
                <p className="text-[11px] leading-relaxed text-amber-200/90">
                  {brokerStatus.broker === 'UPSTOX'
                    ? 'Upstox daily tokens expire at 03:30 IST or are invalidated on password/session reset. Use Auto-Generate Token (App Approval) or OAuth Login below to issue a fresh session.'
                    : brokerStatus.broker === 'FYERS'
                      ? 'Fyers daily tokens reset at 06:00 IST. Use Auto-Renew Token below (if your 15-day refresh token is active) or sign in via OAuth.'
                      : 'The current token was rejected by the broker API. Generate a fresh session below.'}
                </p>
              </div>
            </div>
          )}

          {/* Backend Environment Variables & Credential Options */}
          <div className="p-3 rounded bg-[#111827] border border-[#1F2A3C] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-slate-200">
                1. Backend Credential Options &amp; Secret Status (Server-Side Only)
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    onStatusUpdated();
                    onNotify('Re-checked backend environment secrets.', 'info');
                  }}
                  className="px-2 py-0.5 rounded text-[10px] font-semibold bg-[#090D14] border border-[#24324A] text-slate-300 hover:text-white inline-flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" />
                  <span>Re-check</span>
                </button>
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
            </div>

            {brokerStatus.credentialModes && brokerStatus.credentialModes.length > 0 && (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-1.5">
                  {brokerStatus.credentialModes.map((mode) => {
                    const active = selectedModeId === mode.id;
                    return (
                      <button
                        key={mode.id}
                        type="button"
                        onClick={() => setSelectedModeId(mode.id)}
                        className={`px-2.5 py-1 rounded text-[10px] font-semibold border cursor-pointer ${
                          active
                            ? 'bg-blue-600 text-white border-blue-500'
                            : 'bg-[#090D14] text-slate-300 border-[#24324A] hover:border-slate-500'
                        }`}
                      >
                        {mode.title}
                      </button>
                    );
                  })}
                </div>
                {(() => {
                  const activeMode =
                    brokerStatus.credentialModes.find((m) => m.id === selectedModeId) ??
                    brokerStatus.credentialModes[0];
                  return (
                    <div className="p-2 rounded bg-[#090D14] border border-[#1F2A3C] space-y-1.5">
                      <p className="text-[10px] text-slate-300 leading-relaxed">{activeMode.summary}</p>
                      <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
                        {activeMode.vars.map((v) => {
                          const chk = brokerStatus.envVarChecks?.find((c) => c.name === v);
                          return (
                            <span
                              key={v}
                              className={`px-1.5 py-0.5 rounded border ${
                                chk?.set
                                  ? 'bg-emerald-950/70 border-emerald-700/60 text-emerald-300'
                                  : 'bg-amber-950/70 border-amber-700/60 text-amber-300'
                              }`}
                            >
                              {chk?.set ? '✓' : '✗'} {v}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
              </div>
            )}

            {brokerStatus.envVarChecks && brokerStatus.envVarChecks.length > 0 ? (
              <div className="space-y-1">
                {brokerStatus.envVarChecks.map((item) => (
                  <div
                    key={item.name}
                    className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-[#090D14] border border-[#1F2A3C]"
                  >
                    <div className="min-w-0">
                      <span className="font-mono text-[11px] text-blue-300">{item.name}</span>
                      <span className="ml-2 text-[10px] text-slate-400">{item.hint}</span>
                    </div>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0 ${
                        item.set
                          ? 'bg-emerald-950 text-emerald-300 border border-emerald-700/50'
                          : item.optional
                            ? 'bg-slate-800 text-slate-400 border border-slate-700'
                            : 'bg-amber-950 text-amber-300 border border-amber-700/50'
                      }`}
                    >
                      {item.set ? 'Detected' : item.optional ? 'Optional' : 'Missing'}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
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
            )}

            <p className="text-[10px] text-slate-400 leading-relaxed">
              Manage these variables in AI Studio Settings &rarr; Secrets (then re-publish) or in your local backend .env file. Secrets stay strictly server-side.
            </p>
          </div>

          {/* OAuth Redirect URI Notice for OAuth Brokers */}
          {brokerStatus.authFlow === 'OAUTH_DAILY' && (
            <div className="p-3 rounded bg-[#111827] border border-[#1F2A3C] space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[11px] font-semibold text-slate-200">
                  2. Active Redirect Callback URL for {brokerStatus.brokerName} Developer Portal
                </div>
                <span className="px-1.5 py-0.5 rounded font-mono text-[10px] bg-[#090D14] border border-[#24324A] text-slate-300">
                  {brokerStatus.redirectUriSource === 'ENV_OVERRIDE'
                    ? 'Custom Secret Override'
                    : 'Auto (APP_URL)'}
                </span>
              </div>
              <div className="flex items-center gap-2 font-mono text-[11px] bg-[#090D14] px-2.5 py-1.5 rounded border border-[#1F2A3C]">
                <span className="flex-1 break-all select-all text-blue-300">{callbackUrl}</span>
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
              {(() => {
                try {
                  if (callbackUrl) {
                    const cbUrl = new URL(callbackUrl);
                    const isExternalOverride =
                      brokerStatus.redirectUriSource === 'ENV_OVERRIDE' &&
                      !cbUrl.pathname.includes('/auth/callback');
                    if (isExternalOverride) {
                      return (
                        <p className="text-[10px] text-amber-200 bg-amber-950/60 border border-amber-700/60 rounded px-2.5 py-1.5 leading-relaxed">
                          Custom override points to <code className="font-mono">{cbUrl.origin}</code> (outside StrikeX). After signing in, copy the full redirected popup URL (containing <code className="font-mono">?code=</code> or <code className="font-mono">?auth_code=</code>) into <strong>Exchange Code</strong> below — or remove the redirect override secret so StrikeX auto-completes login.
                        </p>
                      );
                    }
                    if (cbUrl.origin !== window.location.origin) {
                      return (
                        <p className="text-[10px] text-blue-200 bg-blue-950/50 border border-blue-700/50 rounded px-2.5 py-1.5 leading-relaxed">
                          Cross-origin 1-click OAuth opener sync is active between{' '}
                          <code className="font-mono">{window.location.origin}</code> and{' '}
                          <code className="font-mono">{cbUrl.origin}</code>. If popups are blocked, click{' '}
                          <strong>Copy Auth Code</strong> in the popup and paste it into <strong>Exchange Code</strong> below.
                        </p>
                      );
                    }
                  }
                } catch {
                  // ignore
                }
                return null;
              })()}
              {brokerStatus.broker === 'UPSTOX' && brokerStatus.notifierUrl && (
                <div className="pt-2 space-y-1 border-t border-[#1F2A3C]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-slate-200">
                      Upstox Automated Token Notifier Webhook URL
                    </span>
                    <span className="px-1.5 py-0.5 rounded font-mono text-[10px] bg-emerald-950/70 border border-emerald-700/50 text-emerald-300">
                      v3 Auto-Token
                    </span>
                  </div>
                  <div className="flex items-center gap-2 font-mono text-[11px] bg-[#090D14] px-2.5 py-1.5 rounded border border-[#1F2A3C]">
                    <span className="flex-1 break-all select-all text-emerald-300">
                      {brokerStatus.notifierUrl}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(brokerStatus.notifierUrl!);
                        onNotify('Upstox Notifier Webhook URL copied.', 'info');
                      }}
                      className="text-slate-300 hover:text-white cursor-pointer"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <p className="text-[10px] text-slate-400 leading-relaxed">
                    Set this once as your Notifier URL in account.upstox.com/developer/apps to enable 1-tap automated token generation via Upstox app/WhatsApp approval.
                  </p>
                </div>
              )}
              <p className="text-[10px] text-slate-400 leading-relaxed">
                Cloud Run uses dynamic outbound IPs (not your local IP). If your broker enforces SEBI Static IP whitelisting, self-host locally on your static-IP machine.
              </p>
            </div>
          )}

          {/* Authenticate / Connect Session */}
          <div className="pt-3 border-t border-[#1F2A3C] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-slate-200">
                {brokerStatus.authFlow === 'OAUTH_DAILY'
                  ? `3. Authenticate & Auto-Renew ${brokerStatus.brokerName} Session`
                  : `2. Authenticate & Verify ${brokerStatus.brokerName} Session`}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {brokerStatus.broker === 'UPSTOX' && brokerStatus.hasAppCredentials && (
                  <>
                    <button
                      type="button"
                      disabled={autoTokenBusy || autoTokenWaiting}
                      onClick={handleAutoGenerateToken}
                      className="px-3.5 py-1.5 text-xs font-semibold rounded bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white flex items-center gap-1.5 cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${autoTokenWaiting || autoTokenBusy ? 'animate-spin' : ''}`} />
                      <span>
                        {autoTokenWaiting
                          ? 'Waiting for Upstox Approval...'
                          : autoTokenBusy
                            ? 'Requesting...'
                            : 'Auto-Generate Token (App Approval)'}
                      </span>
                    </button>
                    {autoTokenWaiting && (
                      <>
                        <button
                          type="button"
                          onClick={async () => {
                            const ok = await checkAutoTokenNow(
                              brokerStatus.broker,
                              brokerStatus.brokerName,
                            );
                            if (!ok) {
                              onNotify('No approved token received at the webhook yet.', 'info');
                            }
                          }}
                          className="px-2.5 py-1.5 text-xs font-semibold rounded border border-indigo-500/60 bg-indigo-950/60 text-indigo-200 hover:bg-indigo-900/60 cursor-pointer"
                        >
                          Check Now
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            stopAutoTokenPolling();
                            setAutoTokenWaiting(false);
                          }}
                          className="px-2.5 py-1.5 text-xs font-semibold rounded border border-[#2B3A55] text-slate-300 hover:text-white cursor-pointer"
                        >
                          Cancel Wait
                        </button>
                      </>
                    )}
                  </>
                )}
                {brokerStatus.broker === 'ANGELONE' && brokerStatus.hasAppCredentials && (
                  <button
                    type="button"
                    disabled={autoTokenBusy}
                    onClick={handleAutoGenerateToken}
                    className="px-3.5 py-1.5 text-xs font-semibold rounded bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white flex items-center gap-1.5 cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${autoTokenBusy ? 'animate-spin' : ''}`} />
                    <span>
                      {autoTokenBusy ? 'Generating Session...' : 'Auto-Generate Session (TOTP + MPIN)'}
                    </span>
                  </button>
                )}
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
                  {busy ? 'Verifying...' : 'Verify Direct Token / Connect'}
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

            {(brokerStatus.broker === 'UPSTOX' &&
              (brokerStatus.notifierUrl?.includes('ais-dev-') ||
                window.location.hostname.startsWith('ais-dev-'))) && (
              <div className="p-2.5 rounded bg-amber-950/50 border border-amber-700/50 text-amber-200 text-[11px] leading-relaxed">
                You are on an AI Studio private preview URL, which blocks incoming webhooks from Upstox. Use{' '}
                <strong>Login via Upstox OAuth</strong> above inside preview, or open your Published app URL for 1-tap App Approval.
              </div>
            )}

            {autoTokenWaiting && brokerStatus.broker === 'UPSTOX' && (
              <div className="p-2.5 rounded bg-indigo-950/60 border border-indigo-700/60 text-indigo-200 flex items-center gap-2">
                <RefreshCw className="w-3.5 h-3.5 text-indigo-400 animate-spin shrink-0" />
                <span>
                  Approval request sent to your Upstox app &amp; WhatsApp — tap <strong>Approve</strong> to connect automatically.
                </span>
              </div>
            )}

            {brokerStatus.broker === 'FYERS' && brokerStatus.hasAppCredentials && !brokerStatus.connected && (
              <div className="p-2.5 rounded bg-[#090D14] border border-[#1F2A3C] space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-slate-200">
                    Fyers Automatic Daily Renewal (15-Day Refresh Token)
                  </span>
                  <div className="flex items-center gap-1.5 text-[10px]">
                    <span
                      className={`px-1.5 py-0.5 rounded border ${
                        brokerStatus.hasRefreshToken
                          ? 'bg-emerald-950/70 border-emerald-700/60 text-emerald-300'
                          : 'bg-slate-800 border-slate-700 text-slate-400'
                      }`}
                    >
                      {brokerStatus.hasRefreshToken ? 'Refresh Token Ready' : '1st OAuth Login Needed'}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded border ${
                        brokerStatus.hasPinConfigured
                          ? 'bg-emerald-950/70 border-emerald-700/60 text-emerald-300'
                          : 'bg-slate-800 border-slate-700 text-slate-400'
                      }`}
                    >
                      {brokerStatus.hasPinConfigured ? 'PIN Saved' : 'PIN Not Saved'}
                    </span>
                  </div>
                </div>
                {brokerStatus.hasRefreshToken ? (
                  <div className="flex items-center gap-2">
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={6}
                      value={fyersPin}
                      onChange={(e) => setFyersPin(e.target.value)}
                      placeholder={
                        brokerStatus.hasPinConfigured
                          ? 'PIN saved on server (enter only to override)'
                          : '4-digit Fyers PIN (if not in Secrets)'
                      }
                      className="flex-1 px-2.5 py-1.5 font-mono text-xs bg-[#0E141F] border border-[#1F2A3C] rounded text-slate-100"
                    />
                    <button
                      type="button"
                      disabled={autoTokenBusy || (!brokerStatus.hasPinConfigured && !fyersPin.trim())}
                      onClick={handleAutoGenerateToken}
                      className="px-3 py-1.5 text-xs font-semibold rounded bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${autoTokenBusy ? 'animate-spin' : ''}`} />
                      <span>{autoTokenBusy ? 'Renewing...' : 'Auto-Renew Token'}</span>
                    </button>
                  </div>
                ) : (
                  <p className="text-[10px] text-slate-400">
                    Complete OAuth Login once to capture your 15-day refresh_token. Future sessions auto-renew automatically (set FYERS_PIN in Secrets or enter below once unlocked).
                  </p>
                )}
              </div>
            )}

            {connecting && lastAuthUrl && (
              <a
                href={lastAuthUrl}
                target="_blank"
                rel="noreferrer"
                className="w-full py-2 px-3 rounded bg-blue-950/70 border border-blue-700 text-blue-200 hover:bg-blue-900/70 font-semibold text-center inline-flex items-center justify-center gap-1.5"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Open {brokerStatus.brokerName} Login in New Tab</span>
              </a>
            )}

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
