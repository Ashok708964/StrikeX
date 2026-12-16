import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Link2,
  LogOut,
  RefreshCw,
  Server,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { BrokerCatalogItem, BrokerId, BrokerStatus, UserProfile } from '../../shared/types.ts';
import { api } from '../lib/api.ts';
import { StrikeXLogo } from './StrikeXLogo.tsx';

interface BrokerSelectionPageProps {
  user: UserProfile;
  brokerStatus: BrokerStatus | null;
  onOpenFyersModal: () => void;
  onEnterTerminal: (selectedBrokerName: string) => void;
  onNotify?: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  onSignOut: () => void;
}

const FALLBACK_BROKERS: BrokerCatalogItem[] = [
  {
    id: 'DHAN',
    name: 'Dhan',
    apiLabel: 'DhanHQ API v2',
    authFlow: 'TOKEN_ENV',
    envConfigured: false,
    hasDirectToken: false,
    connected: false,
    healthStatus: 'DISCONNECTED',
    clientId: null,
    clientName: null,
    credentialMasked: null,
    redirectUri: '',
    requiredEnvVars: ['DHAN_CLIENT_ID', 'DHAN_ACCESS_TOKEN'],
    isActive: false,
  },
  {
    id: 'ZERODHA',
    name: 'Zerodha',
    apiLabel: 'Kite Connect v3',
    authFlow: 'OAUTH_DAILY',
    envConfigured: false,
    hasDirectToken: false,
    connected: false,
    healthStatus: 'DISCONNECTED',
    clientId: null,
    clientName: null,
    credentialMasked: null,
    redirectUri: '',
    requiredEnvVars: ['ZERODHA_API_KEY', 'ZERODHA_API_SECRET'],
    isActive: false,
  },
  {
    id: 'UPSTOX',
    name: 'Upstox',
    apiLabel: 'Upstox API v2',
    authFlow: 'OAUTH_DAILY',
    envConfigured: false,
    hasDirectToken: false,
    connected: false,
    healthStatus: 'DISCONNECTED',
    clientId: null,
    clientName: null,
    credentialMasked: null,
    redirectUri: '',
    requiredEnvVars: ['UPSTOX_API_KEY', 'UPSTOX_API_SECRET'],
    isActive: false,
  },
  {
    id: 'ANGELONE',
    name: 'AngelOne',
    apiLabel: 'SmartAPI v1',
    authFlow: 'TOTP_SESSION',
    envConfigured: false,
    hasDirectToken: false,
    connected: false,
    healthStatus: 'DISCONNECTED',
    clientId: null,
    clientName: null,
    credentialMasked: null,
    redirectUri: '',
    requiredEnvVars: [
      'ANGELONE_API_KEY',
      'ANGELONE_CLIENT_CODE',
      'ANGELONE_MPIN',
      'ANGELONE_TOTP_SECRET',
    ],
    isActive: false,
  },
  {
    id: 'FYERS',
    name: 'Fyers',
    apiLabel: 'Fyers API v3',
    authFlow: 'OAUTH_DAILY',
    envConfigured: false,
    hasDirectToken: false,
    connected: false,
    healthStatus: 'DISCONNECTED',
    clientId: null,
    clientName: null,
    credentialMasked: null,
    redirectUri: '',
    requiredEnvVars: ['FYERS_APP_ID', 'FYERS_SECRET_ID'],
    isActive: true,
  },
  {
    id: 'FIVEPAISA',
    name: '5Paisa',
    apiLabel: '5Paisa OpenAPI',
    authFlow: 'OAUTH_DAILY',
    envConfigured: false,
    hasDirectToken: false,
    connected: false,
    healthStatus: 'DISCONNECTED',
    clientId: null,
    clientName: null,
    credentialMasked: null,
    redirectUri: '',
    requiredEnvVars: [
      'FIVEPAISA_APP_NAME',
      'FIVEPAISA_APP_SOURCE',
      'FIVEPAISA_USER_ID',
      'FIVEPAISA_USER_KEY',
      'FIVEPAISA_ENCRYPTION_KEY',
      'FIVEPAISA_CLIENT_CODE',
    ],
    isActive: false,
  },
];

export function BrokerSelectionPage({
  user,
  onEnterTerminal,
  onNotify,
  onSignOut,
}: BrokerSelectionPageProps) {
  const [brokers, setBrokers] = useState<BrokerCatalogItem[]>(FALLBACK_BROKERS);
  const [selectedBrokerId, setSelectedBrokerId] = useState<BrokerId | null>(null);
  const [selectedModeId, setSelectedModeId] = useState<string>('oauth');
  const [busy, setBusy] = useState(false);
  const [autoTokenBusy, setAutoTokenBusy] = useState(false);
  const [autoTokenWaiting, setAutoTokenWaiting] = useState(false);
  const [refreshingSecrets, setRefreshingSecrets] = useState(false);
  const [oauthWaiting, setOauthWaiting] = useState(false);
  const [lastAuthUrl, setLastAuthUrl] = useState<string | null>(null);
  const [lastAuthMeta, setLastAuthMeta] = useState<{
    redirectUri?: string;
    clientIdMasked?: string;
  } | null>(null);
  const [manualCode, setManualCode] = useState('');
  const [fyersPin, setFyersPin] = useState('');
  const [showSetupDetails, setShowSetupDetails] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const popupRef = useRef<Window | null>(null);
  const pollRef = useRef<number | null>(null);
  const autoTokenPollRef = useRef<number | null>(null);

  const selectedBroker = brokers.find((b) => b.id === selectedBrokerId) ?? null;

  const brokersRef = useRef<BrokerCatalogItem[]>(brokers);
  brokersRef.current = brokers;
  const selectedBrokerNameRef = useRef<string | undefined>(selectedBroker?.name);
  selectedBrokerNameRef.current = selectedBroker?.name;
  const onEnterTerminalRef = useRef(onEnterTerminal);
  onEnterTerminalRef.current = onEnterTerminal;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  useEffect(() => {
    if (selectedBroker?.credentialModes && selectedBroker.credentialModes.length > 0) {
      setSelectedModeId(selectedBroker.credentialModes[0].id);
    }
    setFyersPin('');
    setAutoTokenWaiting(Boolean(selectedBroker?.tokenRequestPending && !selectedBroker?.connected));
  }, [selectedBroker?.id]);

  const refreshBrokers = useCallback(async () => {
    try {
      const res = await api.listBrokers();
      if (Array.isArray(res.brokers) && res.brokers.length > 0) {
        setBrokers(res.brokers);
      }
      return res.brokers ?? [];
    } catch {
      return [];
    }
  }, []);

  useEffect(() => {
    void refreshBrokers();
  }, [refreshBrokers]);

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const stopAutoTokenPolling = useCallback(() => {
    if (autoTokenPollRef.current !== null) {
      window.clearInterval(autoTokenPollRef.current);
      autoTokenPollRef.current = null;
    }
  }, []);

  const checkAutoTokenNow = useCallback(
    async (targetId: BrokerId, targetName: string): Promise<boolean> => {
      try {
        const list = await api.listBrokers();
        if (Array.isArray(list.brokers) && list.brokers.length > 0) {
          setBrokers(list.brokers);
        }
        const updated = list.brokers.find((b) => b.id === targetId);
        if (updated?.connected) {
          stopAutoTokenPolling();
          setAutoTokenWaiting(false);
          setSelectedBrokerId(null);
          onNotifyRef.current?.(`${targetName} automated token approved & connected.`, 'success');
          onEnterTerminalRef.current(targetName);
          return true;
        }
      } catch {
        // retry on next tick
      }
      return false;
    },
    [stopAutoTokenPolling],
  );

  const startAutoTokenPolling = useCallback(
    (broker: BrokerCatalogItem) => {
      stopAutoTokenPolling();
      setAutoTokenWaiting(true);
      const startedAt = Date.now();
      let inFlight = false;
      autoTokenPollRef.current = window.setInterval(async () => {
        if (Date.now() - startedAt > 90_000) {
          stopAutoTokenPolling();
          setAutoTokenWaiting(false);
          setError(
            'Approval confirmation did not reach this server within 90s. Ensure your Upstox Developer App Notifier URL matches the URL above (use your Published app URL, not ais-dev preview), or click "Launch Upstox Daily OAuth Login" below.',
          );
          return;
        }
        if (inFlight) return;
        inFlight = true;
        try {
          await checkAutoTokenNow(broker.id, broker.name);
        } finally {
          inFlight = false;
        }
      }, 1200);
    },
    [checkAutoTokenNow, stopAutoTokenPolling],
  );

  useEffect(() => {
    if (!selectedBroker || selectedBroker.connected) {
      stopAutoTokenPolling();
      if (selectedBroker?.connected) setAutoTokenWaiting(false);
      return;
    }
    if (selectedBroker.tokenRequestPending && autoTokenPollRef.current === null) {
      startAutoTokenPolling(selectedBroker);
    }
  }, [selectedBroker?.id, selectedBroker?.connected, selectedBroker?.tokenRequestPending, startAutoTokenPolling, stopAutoTokenPolling]);

  const cancelOAuthWait = useCallback(() => {
    stopPolling();
    stopAutoTokenPolling();
    try {
      popupRef.current?.close();
    } catch {
      // ignore COOP close restriction
    }
    popupRef.current = null;
    setOauthWaiting(false);
    setAutoTokenWaiting(false);
    setLastAuthUrl(null);
    setLastAuthMeta(null);
  }, [stopAutoTokenPolling, stopPolling]);

  useEffect(() => {
    const handleOAuthPayload = (
      data: { type?: string; error?: string; broker?: string } | null | undefined,
    ) => {
      if (!data) return;
      if (data.type === 'BROKER_OAUTH_SUCCESS' || data.type === 'FYERS_OAUTH_SUCCESS') {
        stopPolling();
        stopAutoTokenPolling();
        try {
          popupRef.current?.close();
        } catch {
          // ignore COOP close restriction
        }
        popupRef.current = null;
        setOauthWaiting(false);
        setAutoTokenWaiting(false);
        setLastAuthUrl(null);
        setLastAuthMeta(null);
        setBusy(false);
        setError(null);
        const matchedBroker = data.broker
          ? brokersRef.current.find((b) => b.id === data.broker)?.name
          : undefined;
        const targetName = matchedBroker || selectedBrokerNameRef.current || 'Broker';
        setSelectedBrokerId(null);
        void refreshBrokers();
        onEnterTerminalRef.current(targetName);
      } else if (data.type === 'BROKER_OAUTH_ERROR' || data.type === 'FYERS_OAUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setOauthWaiting(false);
        setBusy(false);
        setError(String(data.error || 'Broker OAuth failed.'));
      }
    };

    const onMessage = (event: MessageEvent) => {
      const allowedOrigins = new Set<string>([window.location.origin]);
      for (const b of brokersRef.current) {
        if (b.redirectUri) {
          try {
            allowedOrigins.add(new URL(b.redirectUri).origin);
          } catch {
            // ignore
          }
        }
      }
      if (!allowedOrigins.has(event.origin)) return;
      handleOAuthPayload(event.data as { type?: string; error?: string; broker?: string });
    };

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel('strikex_oauth_channel');
        channel.onmessage = (event: MessageEvent) => {
          handleOAuthPayload(event.data as { type?: string; error?: string; broker?: string });
        };
      }
    } catch {
      channel = null;
    }

    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      channel?.close();
      stopPolling();
      stopAutoTokenPolling();
    };
  }, [refreshBrokers, stopAutoTokenPolling, stopPolling]);

  const handleSelectAndOpenPaper = async (broker: BrokerCatalogItem) => {
    setBusy(true);
    setError(null);
    try {
      await api.selectBroker(broker.id);
      setSelectedBrokerId(null);
      onEnterTerminal(broker.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to select broker.');
    } finally {
      setBusy(false);
    }
  };

  const handleBackendConnect = async (broker: BrokerCatalogItem) => {
    cancelOAuthWait();
    setBusy(true);
    setError(null);
    try {
      await api.selectBroker(broker.id);
      const res = await api.connectBroker(broker.id, manualCode ? { code: manualCode } : {});
      if (res.brokers) setBrokers(res.brokers);
      setSelectedBrokerId(null);
      setManualCode('');
      onEnterTerminal(broker.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to verify ${broker.name} backend session.`);
    } finally {
      setBusy(false);
    }
  };

  const handleAutoGenerateToken = async (broker: BrokerCatalogItem) => {
    cancelOAuthWait();
    setAutoTokenBusy(true);
    setError(null);
    try {
      await api.selectBroker(broker.id);
      const res = await api.autoGenerateBrokerToken(broker.id, {
        pin: fyersPin.trim() || undefined,
      });
      if (res.brokers) setBrokers(res.brokers);
      if (res.mode === 'PENDING_APPROVAL') {
        onNotify?.(res.message, 'info');
        startAutoTokenPolling(broker);
      } else {
        setFyersPin('');
        setSelectedBrokerId(null);
        onNotify?.(res.message || `${broker.name} token auto-generated.`, 'success');
        onEnterTerminal(broker.name);
      }
    } catch (err) {
      setShowSetupDetails(true);
      setError(
        err instanceof Error ? err.message : `Failed to auto-generate ${broker.name} token.`,
      );
    } finally {
      setAutoTokenBusy(false);
    }
  };

  const handleLaunchOAuth = async (broker: BrokerCatalogItem) => {
    stopPolling();
    setOauthWaiting(true);
    setError(null);
    setLastAuthUrl(null);

    // Open popup synchronously inside user click so browsers never block OTP/PIN login
    const popup = window.open(
      'about:blank',
      `${broker.id.toLowerCase()}_oauth_popup`,
      'width=560,height=740',
    );
    if (popup) {
      popupRef.current = popup;
      try {
        popup.document.write(
          `<!doctype html><html><body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f8fafc;color:#0f172a;"><div style="text-align:center;padding:24px;"><div style="font-weight:700;font-size:16px;margin-bottom:6px;">Opening ${broker.name} Login…</div><div style="font-size:13px;color:#475569;">Please wait while OTP &amp; PIN verification loads.</div></div></body></html>`,
        );
        popup.document.close();
      } catch {
        // ignore cross-window document restrictions
      }
    }

    try {
      // Backend /auth-url automatically sets the active broker so we keep this to a single fast await
      const { url, redirectUri, clientIdMasked } = await api.getBrokerAuthUrl(broker.id);
      setLastAuthUrl(url);
      setLastAuthMeta({ redirectUri, clientIdMasked });
      if (popup) {
        try {
          if (!popup.closed) {
            popup.location.replace(url);
            popup.focus();
          }
        } catch {
          setError(
            `Unable to redirect the ${broker.name} popup. Click "Open ${broker.name} Login in New Tab" below.`,
          );
        }
      } else {
        setError(
          `Your browser blocked the ${broker.name} popup. Click "Open ${broker.name} Login in New Tab" below to continue.`,
        );
      }

      let tickCount = 0;
      let inFlight = false;
      pollRef.current = window.setInterval(async () => {
        tickCount += 1;
        let isClosed = false;
        if (popup) {
          try {
            isClosed = Boolean(popup.closed);
          } catch {
            isClosed = false;
          }
        }

        // Poll backend every ~1.2s even while popup/tab is open (handles COOP severing window.opener)
        if (!inFlight && (isClosed || tickCount % 2 === 0)) {
          inFlight = true;
          let checkedAfterClose = isClosed;
          try {
            const list = await api.listBrokers();
            setBrokers(list.brokers);
            const updated = list.brokers.find((b) => b.id === broker.id);
            if (updated?.connected) {
              stopPolling();
              try {
                popup?.close();
              } catch {
                // ignore
              }
              popupRef.current = null;
              setOauthWaiting(false);
              setLastAuthUrl(null);
              setSelectedBrokerId(null);
              onEnterTerminalRef.current(broker.name);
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
            setOauthWaiting(false);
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
      setOauthWaiting(false);
      setLastAuthUrl(null);
      setShowSetupDetails(true);
      setError(err instanceof Error ? err.message : `Unable to launch ${broker.name} login.`);
    }
  };

  const handleBrokerCardClick = (broker: BrokerCatalogItem) => {
    cancelOAuthWait();
    setError(null);
    setManualCode('');

    if (broker.connected) {
      void handleSelectAndOpenPaper(broker);
      return;
    }

    setSelectedBrokerId(broker.id);

    if (!broker.envConfigured) {
      setShowSetupDetails(true);
      return;
    }

    setShowSetupDetails(false);

    if (broker.id === 'FYERS' && broker.hasRefreshToken && broker.hasPinConfigured) {
      void handleAutoGenerateToken(broker);
      return;
    }

    if (broker.authFlow === 'OAUTH_DAILY') {
      void handleLaunchOAuth(broker);
      return;
    }

    if (broker.id === 'ANGELONE') {
      void handleAutoGenerateToken(broker);
      return;
    }

    if (broker.hasDirectToken || broker.authFlow === 'TOKEN_ENV') {
      void handleBackendConnect(broker);
    }
  };

  return (
    <div className="min-h-screen bg-white text-slate-900 flex flex-col">
      {/* Minimal Clean Header */}
      <header className="w-full px-6 py-4 border-b border-slate-100 flex items-center justify-between">
        <div className="flex items-center">
          <StrikeXLogo size="md" />
        </div>

        <div className="flex items-center gap-3 text-xs">
          <span className="text-slate-500 hidden sm:inline">
            Signed in as <strong className="text-slate-800">{user.displayName}</strong>
          </span>
          <button
            type="button"
            onClick={() => void refreshBrokers()}
            title="Refresh Backend Broker Status"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-slate-200 text-slate-600 hover:text-slate-900 hover:border-slate-300 transition-colors cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={onSignOut}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-200 text-slate-600 hover:text-slate-900 hover:border-slate-300 transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            <span>Sign Out</span>
          </button>
        </div>
      </header>

      {/* Main Centered "Trade with Broker of your choice" Screen */}
      <main className="flex-1 flex flex-col items-center justify-center px-6 py-12">
        <div className="w-full max-w-[920px] mx-auto">
          <h1 className="font-serif text-[32px] sm:text-[42px] leading-[1.2] text-slate-900 text-center mb-12">
            Trade with Broker of your choice
          </h1>

          {/* Exact 6-Broker Grid (3 columns x 2 rows on desktop) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
            {brokers.map((broker) => {
              const isExpired = !broker.connected && broker.healthStatus === 'TOKEN_EXPIRED';
              const isHighlighted = broker.connected || broker.envConfigured || broker.isActive;
              return (
                <div key={broker.id} className="relative group">
                  <button
                    type="button"
                    onClick={() => handleBrokerCardClick(broker)}
                    className={`w-full text-left rounded-2xl px-6 py-6 border transition-all cursor-pointer ${
                      broker.connected
                        ? 'border-emerald-500 bg-emerald-50/40 hover:bg-emerald-50/70'
                        : isExpired
                          ? 'border-amber-400 bg-amber-50/40 hover:bg-amber-50/70'
                          : isHighlighted
                            ? 'border-indigo-500 bg-indigo-50/35 hover:bg-indigo-50/75 shadow-[0_2px_12px_rgba(99,102,241,0.08)]'
                            : 'border-slate-200 bg-white hover:border-indigo-400 hover:bg-slate-50/70'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[20px] font-bold tracking-tight text-slate-900 group-hover:text-indigo-700 transition-colors">
                        {broker.name}
                      </span>
                      {broker.connected ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      ) : isExpired ? (
                        <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-100 text-amber-800 border border-amber-300 shrink-0">
                          Token Expired
                        </span>
                      ) : (
                        <ArrowRight className="w-4 h-4 text-slate-300 group-hover:text-indigo-500 group-hover:translate-x-0.5 transition-all shrink-0" />
                      )}
                    </div>
                    <div className="mt-1.5 text-[14px] text-slate-500 pr-6">
                      {broker.connected
                        ? `Connected · Enter Terminal (${broker.clientId || broker.apiLabel})`
                        : isExpired
                          ? `Session Expired — Click for OTP & PIN`
                          : broker.envConfigured && broker.authFlow === 'OAUTH_DAILY'
                            ? `1-Click OTP & PIN Login · ${broker.apiLabel}`
                            : broker.envConfigured
                              ? `1-Click Auto-Connect · ${broker.apiLabel}`
                              : broker.apiLabel}
                    </div>
                  </button>
                  {(broker.connected || broker.envConfigured) && (
                    <button
                      type="button"
                      title={`Connection settings for ${broker.name}`}
                      onClick={() => {
                        cancelOAuthWait();
                        setError(null);
                        setManualCode('');
                        setSelectedBrokerId(broker.id);
                        setShowSetupDetails(true);
                      }}
                      className="absolute bottom-3.5 right-3.5 p-1.5 rounded-md text-slate-400 hover:text-slate-700 hover:bg-white/80 transition-colors cursor-pointer"
                    >
                      <Settings2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {/* Paper Trading Direct Launch Option */}
          <div className="mt-10 text-center">
            <button
              type="button"
              onClick={() => onEnterTerminal('Paper Mode')}
              className="inline-flex items-center gap-2 text-sm font-medium text-indigo-600 hover:text-indigo-700 transition-colors cursor-pointer"
            >
              <span>Skip broker login &amp; start Paper Trading</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      </main>

      {/* Backend-Driven Broker Connection Modal -> Opens Terminal after Connecting */}
      {selectedBroker && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-lg bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Link2 className="w-4 h-4 text-indigo-600" />
                <h2 className="text-base font-bold text-slate-900">
                  Connect {selectedBroker.name} ({selectedBroker.apiLabel})
                </h2>
              </div>
              <button
                type="button"
                onClick={() => {
                  cancelOAuthWait();
                  setSelectedBrokerId(null);
                }}
                className="text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs max-h-[82vh] overflow-y-auto">
              {/* Backend Env Detection Banner */}
              <div
                className={`p-3 rounded-lg border flex items-start gap-2.5 ${
                  selectedBroker.connected
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : selectedBroker.envConfigured
                      ? 'bg-indigo-50 border-indigo-200 text-indigo-900'
                      : 'bg-slate-50 border-slate-200 text-slate-700'
                }`}
              >
                {selectedBroker.connected ? (
                  <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                ) : (
                  <Server className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">
                      {selectedBroker.connected
                        ? `${selectedBroker.name} Live Session Active`
                        : selectedBroker.envConfigured
                          ? `Backend Credentials Ready (${selectedBroker.credentialMasked})`
                          : 'Place Credentials in Backend Environment (.env / Secrets)'}
                    </span>
                    <button
                      type="button"
                      disabled={refreshingSecrets}
                      onClick={async () => {
                        setRefreshingSecrets(true);
                        await refreshBrokers();
                        setRefreshingSecrets(false);
                        onNotify?.('Re-checked backend environment secrets.', 'info');
                      }}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-current/25 text-[10px] font-semibold hover:opacity-80 cursor-pointer shrink-0"
                    >
                      <RefreshCw className={`w-3 h-3 ${refreshingSecrets ? 'animate-spin' : ''}`} />
                      <span>Re-check</span>
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] opacity-85 leading-relaxed">
                    {selectedBroker.envConfigured
                      ? `Complete ${selectedBroker.name} login in the popup — StrikeX automatically generates your daily token and opens the live terminal.`
                      : 'Secrets stay strictly server-side in AI Studio Settings → Secrets (or local .env) and are never sent to the browser.'}
                  </p>
                </div>
              </div>

              {!selectedBroker.connected && selectedBroker.healthStatus === 'TOKEN_EXPIRED' && (
                <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-900 flex items-start gap-2.5">
                  <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">
                      Daily {selectedBroker.name} Token Expired or Invalidated
                    </div>
                    <p className="mt-0.5 text-[11px] text-amber-800 leading-relaxed">
                      {selectedBroker.id === 'UPSTOX'
                        ? 'Upstox tokens reset at 03:30 IST. Sign in with OTP & PIN in the popup or tap Auto-Generate Token to issue a fresh session.'
                        : selectedBroker.id === 'FYERS'
                          ? 'Fyers tokens reset at 06:00 IST. Use Auto-Renew Daily Token below or sign in via OAuth.'
                          : 'The current token was rejected by the broker API. Generate a fresh session below.'}
                    </p>
                  </div>
                </div>
              )}

              {oauthWaiting && !error && (
                <div className="p-3 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-900 flex items-start gap-2.5">
                  <RefreshCw className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5 animate-spin" />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="font-semibold">
                      Complete {selectedBroker.name} OTP &amp; PIN in the popup window
                    </div>
                    <p className="text-[11px] text-indigo-800 leading-relaxed">
                      Once verified, StrikeX will automatically generate &amp; save your daily token, close the popup, and enter the live terminal.
                    </p>
                    {lastAuthMeta?.redirectUri && (
                      <div className="pt-1 text-[10px] font-mono text-indigo-900/90 space-y-0.5 break-all">
                        <div>
                          <span className="font-sans font-semibold">Redirect URL sent:</span>{' '}
                          {lastAuthMeta.redirectUri}
                        </div>
                        {lastAuthMeta.clientIdMasked && (
                          <div>
                            <span className="font-sans font-semibold">API Key (client_id):</span>{' '}
                            {lastAuthMeta.clientIdMasked}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {error && (
                <div className="p-2.5 rounded-md bg-rose-50 border border-rose-200 text-rose-700 text-[11px] leading-relaxed">
                  {error}
                </div>
              )}

              {/* Fyers 15-day refresh token auto-renewal */}
              {selectedBroker.id === 'FYERS' &&
                selectedBroker.envConfigured &&
                !selectedBroker.connected && (
                  <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-slate-800">
                        Fyers Automatic Daily Renewal
                      </span>
                      <span
                        className={`text-[10px] font-semibold px-2 py-0.5 rounded ${
                          selectedBroker.hasRefreshToken
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-slate-200 text-slate-600'
                        }`}
                      >
                        {selectedBroker.hasRefreshToken ? 'Refresh Token Ready' : '1st OAuth Login Needed'}
                      </span>
                    </div>
                    {selectedBroker.hasRefreshToken ? (
                      <div className="flex items-center gap-2">
                        <input
                          type="password"
                          inputMode="numeric"
                          maxLength={6}
                          value={fyersPin}
                          onChange={(e) => setFyersPin(e.target.value)}
                          placeholder={
                            selectedBroker.hasPinConfigured
                              ? 'PIN saved on server (optional override)'
                              : 'Enter 4-digit Fyers PIN'
                          }
                          className="flex-1 px-2.5 py-1.5 rounded-md border border-slate-300 text-slate-900 font-mono text-[11px] focus:outline-none focus:border-indigo-500"
                        />
                        <button
                          type="button"
                          disabled={autoTokenBusy || (!selectedBroker.hasPinConfigured && !fyersPin.trim())}
                          onClick={() => void handleAutoGenerateToken(selectedBroker)}
                          className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${autoTokenBusy ? 'animate-spin' : ''}`} />
                          <span>{autoTokenBusy ? 'Renewing...' : 'Auto-Renew Daily Token'}</span>
                        </button>
                      </div>
                    ) : (
                      <p className="text-[10px] text-slate-600">
                        Sign in via OAuth once to store your 15-day refresh_token so future daily sessions renew automatically.
                      </p>
                    )}
                  </div>
                )}

              {/* Primary Action Buttons */}
              <div className="space-y-2">
                {selectedBroker.connected ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleSelectAndOpenPaper(selectedBroker)}
                    className="w-full py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold cursor-pointer"
                  >
                    Open Terminal with Live {selectedBroker.name}
                  </button>
                ) : (
                  <>
                    {selectedBroker.envConfigured && selectedBroker.authFlow === 'OAUTH_DAILY' && (
                      <div className="space-y-2">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={busy || oauthWaiting}
                            onClick={() => void handleLaunchOAuth(selectedBroker)}
                            className="flex-1 py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                            <span>
                              {oauthWaiting
                                ? `Waiting for ${selectedBroker.name} OTP & PIN...`
                                : `Open ${selectedBroker.name} OTP & PIN Login`}
                            </span>
                          </button>
                          {oauthWaiting && (
                            <button
                              type="button"
                              onClick={cancelOAuthWait}
                              className="px-3.5 py-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 font-semibold cursor-pointer"
                            >
                              Cancel
                            </button>
                          )}
                        </div>
                        {oauthWaiting && lastAuthUrl && (
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => void handleLaunchOAuth(selectedBroker)}
                              className="flex-1 py-2 px-3 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700 font-semibold text-center inline-flex items-center justify-center gap-1.5 cursor-pointer"
                            >
                              <RefreshCw className="w-3.5 h-3.5" />
                              <span>Re-open Popup</span>
                            </button>
                            <a
                              href={lastAuthUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="flex-1 py-2 px-3 rounded-lg border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold text-center inline-flex items-center justify-center gap-1.5"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                              <span>Open in New Tab</span>
                            </a>
                          </div>
                        )}
                      </div>
                    )}

                    {selectedBroker.envConfigured && selectedBroker.id === 'UPSTOX' && (
                      <div className="space-y-2">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={autoTokenBusy || autoTokenWaiting}
                            onClick={() => void handleAutoGenerateToken(selectedBroker)}
                            className="flex-1 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                          >
                            <RefreshCw
                              className={`w-3.5 h-3.5 ${autoTokenBusy || autoTokenWaiting ? 'animate-spin' : ''}`}
                            />
                            <span>
                              {autoTokenWaiting
                                ? 'Waiting for Upstox App / WhatsApp Approval...'
                                : autoTokenBusy
                                  ? 'Sending Approval Request...'
                                  : 'Auto-Generate Token (App Approval)'}
                            </span>
                          </button>
                          {autoTokenWaiting && (
                            <>
                              <button
                                type="button"
                                onClick={async () => {
                                  const ok = await checkAutoTokenNow(selectedBroker.id, selectedBroker.name);
                                  if (!ok) {
                                    onNotify?.('No approved token received at the webhook yet.', 'info');
                                  }
                                }}
                                className="px-3 py-2.5 rounded-lg border border-indigo-300 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold cursor-pointer"
                              >
                                Check Now
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  stopAutoTokenPolling();
                                  setAutoTokenWaiting(false);
                                }}
                                className="px-3.5 py-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 font-semibold cursor-pointer"
                              >
                                Cancel
                              </button>
                            </>
                          )}
                        </div>
                        {autoTokenWaiting && (
                          <p className="text-[11px] text-indigo-800 bg-indigo-50 border border-indigo-200 rounded px-2.5 py-1.5">
                            Approval request sent to your Upstox app &amp; WhatsApp. Tap <strong>Approve</strong> to enter the terminal automatically.
                          </p>
                        )}
                        {(selectedBroker.notifierUrl?.includes('ais-dev-') ||
                          window.location.hostname.startsWith('ais-dev-')) && (
                          <p className="text-[10px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5 leading-relaxed">
                            Preview URL detected: use <strong>Open Upstox OTP &amp; PIN Login</strong> above in preview, or open your Published app URL for 1-tap App Approval.
                          </p>
                        )}
                      </div>
                    )}

                    {selectedBroker.envConfigured && selectedBroker.id === 'ANGELONE' && (
                      <button
                        type="button"
                        disabled={autoTokenBusy}
                        onClick={() => void handleAutoGenerateToken(selectedBroker)}
                        className="w-full py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${autoTokenBusy ? 'animate-spin' : ''}`} />
                        <span>
                          {autoTokenBusy
                            ? 'Generating AngelOne Session...'
                            : 'Auto-Generate Session (TOTP + MPIN)'}
                        </span>
                      </button>
                    )}

                    {selectedBroker.envConfigured &&
                      (selectedBroker.hasDirectToken || selectedBroker.authFlow === 'TOKEN_ENV') && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleBackendConnect(selectedBroker)}
                          className="w-full py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-semibold cursor-pointer"
                        >
                          {busy
                            ? `Connecting ${selectedBroker.name}...`
                            : `Verify Direct Token & Connect ${selectedBroker.name}`}
                        </button>
                      )}

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        cancelOAuthWait();
                        void handleSelectAndOpenPaper(selectedBroker);
                      }}
                      className="w-full py-2.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-semibold cursor-pointer"
                    >
                      Select {selectedBroker.name} &amp; Open Terminal (Paper Mode until Live Verified)
                    </button>
                  </>
                )}
              </div>

              {/* Collapsible Redirect URL, Webhook & Secret Checklist */}
              <div className="pt-2 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setShowSetupDetails((prev) => !prev)}
                  className="w-full flex items-center justify-between py-1.5 text-[11px] font-semibold text-slate-600 hover:text-slate-900 cursor-pointer"
                >
                  <span>Redirect URL, Webhook &amp; Manual Setup</span>
                  {showSetupDetails ? (
                    <ChevronUp className="w-4 h-4" />
                  ) : (
                    <ChevronDown className="w-4 h-4" />
                  )}
                </button>

                {showSetupDetails && (
                  <div className="mt-3 space-y-4">
                    {/* OAuth Callback URI for daily OAuth brokers */}
                    {selectedBroker.authFlow === 'OAUTH_DAILY' && (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-slate-700">
                            Active OAuth Redirect Callback URL
                          </span>
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                            {selectedBroker.redirectUriSource === 'ENV_OVERRIDE'
                              ? 'Custom Secret Override'
                              : 'Auto (APP_URL)'}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 font-mono text-[11px] bg-slate-50 px-2.5 py-1.5 rounded border border-slate-200">
                          <span className="flex-1 break-all select-all text-indigo-700">
                            {selectedBroker.redirectUri ||
                              `${window.location.origin}/auth/callback/${selectedBroker.id.toLowerCase()}`}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const uri =
                                selectedBroker.redirectUri ||
                                `${window.location.origin}/auth/callback/${selectedBroker.id.toLowerCase()}`;
                              void navigator.clipboard.writeText(uri);
                              onNotify?.('Callback URL copied.', 'info');
                            }}
                            className="text-slate-400 hover:text-slate-700 cursor-pointer"
                          >
                            <Copy className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        {(() => {
                          try {
                            if (selectedBroker.redirectUri) {
                              const cbUrl = new URL(selectedBroker.redirectUri);
                              const isExternalOverride =
                                selectedBroker.redirectUriSource === 'ENV_OVERRIDE' &&
                                !cbUrl.pathname.includes('/auth/callback');
                              if (isExternalOverride) {
                                return (
                                  <p className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5 leading-relaxed">
                                    Custom override points to <code className="font-mono">{cbUrl.origin}</code> (outside StrikeX). After signing in, copy the full redirected popup URL (containing <code className="font-mono">?code=</code> or <code className="font-mono">?auth_code=</code>) into <strong>Verify Code</strong> below — or remove the redirect override secret and set{' '}
                                    <code className="font-mono">{`${new URL(selectedBroker.notifierUrl || window.location.origin).origin}/auth/callback/${selectedBroker.id === 'FYERS' ? '' : selectedBroker.id.toLowerCase()}`.replace(/\/$/, '')}</code> in your broker app for 1-click auto-login.
                                  </p>
                                );
                              }
                              if (cbUrl.origin !== window.location.origin) {
                                return (
                                  <p className="text-[11px] text-indigo-800 bg-indigo-50 border border-indigo-200 rounded px-2.5 py-1.5 leading-relaxed">
                                    Cross-origin 1-click OAuth opener sync is active between{' '}
                                    <code className="font-mono">{window.location.origin}</code> and{' '}
                                    <code className="font-mono">{cbUrl.origin}</code>. If popups are blocked, click{' '}
                                    <strong>Copy Auth Code</strong> in the popup and paste it into <strong>Verify Code</strong> below.
                                  </p>
                                );
                              }
                            }
                          } catch {
                            // ignore malformed override
                          }
                          return null;
                        })()}
                        {selectedBroker.id === 'UPSTOX' && selectedBroker.notifierUrl && (
                          <div className="pt-1.5 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-semibold text-slate-700">
                                Upstox Automated Token Notifier Webhook URL
                              </span>
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                                v3 Auto-Token
                              </span>
                            </div>
                            <div className="flex items-center gap-2 font-mono text-[11px] bg-slate-50 px-2.5 py-1.5 rounded border border-slate-200">
                              <span className="flex-1 break-all select-all text-emerald-700">
                                {selectedBroker.notifierUrl}
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  void navigator.clipboard.writeText(selectedBroker.notifierUrl!);
                                  onNotify?.('Upstox Notifier Webhook URL copied.', 'info');
                                }}
                                className="text-slate-400 hover:text-slate-700 cursor-pointer"
                              >
                                <Copy className="w-3.5 h-3.5" />
                              </button>
                            </div>
                            <p className="text-[10px] text-slate-500 leading-relaxed">
                              Register this Notifier URL once in account.upstox.com/developer/apps to enable 1-tap automated token generation via Upstox app/WhatsApp approval.
                            </p>
                          </div>
                        )}
                        <p className="text-[10px] text-slate-500 leading-relaxed">
                          Cloud Run uses dynamic outbound IPs (not your local IP). If your broker enforces SEBI Static IP whitelisting, self-host locally on your static-IP machine.
                        </p>
                      </div>
                    )}

                    {/* Optional Manual Code Exchange for OAuth Brokers */}
                    {selectedBroker.authFlow === 'OAUTH_DAILY' &&
                      selectedBroker.envConfigured &&
                      !selectedBroker.connected && (
                        <div className="flex gap-2">
                          <input
                            type="text"
                            value={manualCode}
                            onChange={(e) => setManualCode(e.target.value)}
                            placeholder="Optional: paste auth_code or redirected URL"
                            className="flex-1 px-3 py-2 rounded-md border border-slate-300 text-slate-900 font-mono text-[11px] focus:outline-none focus:border-indigo-500"
                          />
                          <button
                            type="button"
                            disabled={busy || !manualCode.trim()}
                            onClick={() => void handleBackendConnect(selectedBroker)}
                            className="px-3 py-2 rounded-md bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white font-semibold cursor-pointer whitespace-nowrap"
                          >
                            Verify Code
                          </button>
                        </div>
                      )}

                    {/* Credential Options Tabs */}
                    {selectedBroker.credentialModes && selectedBroker.credentialModes.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[11px] font-semibold text-slate-700">
                          Credential Setup Options
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {selectedBroker.credentialModes.map((mode) => {
                            const active = selectedModeId === mode.id;
                            return (
                              <button
                                key={mode.id}
                                type="button"
                                onClick={() => setSelectedModeId(mode.id)}
                                className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border transition-colors cursor-pointer ${
                                  active
                                    ? 'bg-indigo-600 text-white border-indigo-600'
                                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                                }`}
                              >
                                {mode.title}
                              </button>
                            );
                          })}
                        </div>
                        {(() => {
                          const activeMode =
                            selectedBroker.credentialModes.find((m) => m.id === selectedModeId) ??
                            selectedBroker.credentialModes[0];
                          return (
                            <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 space-y-1.5">
                              <p className="text-[11px] text-slate-700 leading-relaxed">
                                {activeMode.summary}
                              </p>
                              <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
                                {activeMode.vars.map((v) => {
                                  const chk = selectedBroker.envVarChecks?.find((c) => c.name === v);
                                  return (
                                    <span
                                      key={v}
                                      className={`px-2 py-0.5 rounded border font-semibold ${
                                        chk?.set
                                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                                          : 'bg-amber-50 border-amber-200 text-amber-800'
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

                    {/* Live Backend Environment Variables Checklist */}
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-semibold text-slate-700">
                        Live Backend Secret Status
                      </div>
                      {selectedBroker.envVarChecks && selectedBroker.envVarChecks.length > 0 ? (
                        <div className="space-y-1">
                          {selectedBroker.envVarChecks.map((item) => (
                            <div
                              key={item.name}
                              className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded bg-slate-50 border border-slate-200"
                            >
                              <div className="min-w-0">
                                <div className="font-mono text-[11px] font-semibold text-slate-800">
                                  {item.name}
                                </div>
                                <div className="text-[10px] text-slate-500 truncate">{item.hint}</div>
                              </div>
                              <span
                                className={`px-2 py-0.5 rounded text-[10px] font-semibold shrink-0 ${
                                  item.set
                                    ? 'bg-emerald-100 text-emerald-800'
                                    : item.optional
                                      ? 'bg-slate-200 text-slate-600'
                                      : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                {item.set ? 'Detected' : item.optional ? 'Optional' : 'Missing'}
                              </span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                          {selectedBroker.requiredEnvVars.map((envVar) => (
                            <span
                              key={envVar}
                              className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-800"
                            >
                              {envVar}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
