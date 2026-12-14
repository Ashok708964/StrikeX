import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Copy,
  ExternalLink,
  Link2,
  LogOut,
  RefreshCw,
  Server,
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
  const [busy, setBusy] = useState(false);
  const [oauthWaiting, setOauthWaiting] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const popupRef = useRef<Window | null>(null);
  const pollRef = useRef<number | null>(null);

  const selectedBroker = brokers.find((b) => b.id === selectedBrokerId) ?? null;

  const refreshBrokers = useCallback(async () => {
    try {
      const res = await api.listBrokers();
      if (Array.isArray(res.brokers) && res.brokers.length > 0) {
        setBrokers(res.brokers);
      }
    } catch {
      // keep fallback list
    }
  }, []);

  useEffect(() => {
    void refreshBrokers();
  }, [refreshBrokers]);

  const stopPolling = () => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  const cancelOAuthWait = useCallback(() => {
    stopPolling();
    try {
      popupRef.current?.close();
    } catch {
      // ignore COOP close restriction
    }
    popupRef.current = null;
    setOauthWaiting(false);
  }, []);

  useEffect(() => {
    const handleOAuthPayload = (data: { type?: string; error?: string } | null | undefined) => {
      if (!data) return;
      if (data.type === 'BROKER_OAUTH_SUCCESS' || data.type === 'FYERS_OAUTH_SUCCESS') {
        stopPolling();
        try {
          popupRef.current?.close();
        } catch {
          // ignore COOP close restriction
        }
        popupRef.current = null;
        setOauthWaiting(false);
        setBusy(false);
        setError(null);
        const targetName = selectedBroker?.name || 'Broker';
        setSelectedBrokerId(null);
        void refreshBrokers();
        onEnterTerminal(targetName);
      } else if (data.type === 'BROKER_OAUTH_ERROR' || data.type === 'FYERS_OAUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setOauthWaiting(false);
        setBusy(false);
        setError(String(data.error || 'Broker OAuth failed.'));
      }
    };

    const onMessage = (event: MessageEvent) => {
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

    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      channel?.close();
      stopPolling();
    };
  }, [onEnterTerminal, refreshBrokers, selectedBroker?.name]);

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

  const handleLaunchOAuth = async (broker: BrokerCatalogItem) => {
    setOauthWaiting(true);
    setError(null);
    try {
      await api.selectBroker(broker.id);
      const { url } = await api.getBrokerAuthUrl(broker.id);
      const popup = window.open(url, `${broker.id.toLowerCase()}_oauth_popup`, 'width=600,height=720');
      if (!popup) {
        setOauthWaiting(false);
        setError('Popups are blocked by your browser. Allow popups and retry.');
        return;
      }
      popupRef.current = popup;
      stopPolling();
      let tickCount = 0;
      let inFlight = false;
      pollRef.current = window.setInterval(async () => {
        tickCount += 1;
        let isClosed = false;
        try {
          isClosed = Boolean(popup.closed);
        } catch {
          isClosed = false;
        }

        // Poll backend every ~1.2s even while popup is open (handles COOP severing window.opener)
        if (!inFlight && (isClosed || tickCount % 2 === 0)) {
          inFlight = true;
          try {
            const list = await api.listBrokers();
            setBrokers(list.brokers);
            const updated = list.brokers.find((b) => b.id === broker.id);
            if (updated?.connected) {
              stopPolling();
              try {
                popup.close();
              } catch {
                // ignore
              }
              popupRef.current = null;
              setOauthWaiting(false);
              setSelectedBrokerId(null);
              onEnterTerminal(broker.name);
              return;
            }
          } catch {
            // retry on next tick
          } finally {
            inFlight = false;
          }
        }

        if (isClosed) {
          stopPolling();
          popupRef.current = null;
          setOauthWaiting(false);
        }
      }, 600);
    } catch (err) {
      setOauthWaiting(false);
      setError(err instanceof Error ? err.message : `Unable to launch ${broker.name} login.`);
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
              const isHighlighted = broker.connected || broker.envConfigured || broker.isActive;
              return (
                <button
                  key={broker.id}
                  type="button"
                  onClick={() => {
                    setSelectedBrokerId(broker.id);
                    setError(null);
                    setManualCode('');
                  }}
                  className={`group text-left rounded-2xl px-6 py-6 border transition-all cursor-pointer ${
                    broker.connected
                      ? 'border-emerald-500 bg-emerald-50/40 hover:bg-emerald-50/70'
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
                    ) : (
                      <ArrowRight className="w-4 h-4 text-slate-300 group-hover:text-indigo-500 group-hover:translate-x-0.5 transition-all shrink-0" />
                    )}
                  </div>
                  <div className="mt-1.5 text-[14px] text-slate-500">
                    {broker.connected
                      ? `Connected · ${broker.clientId || broker.apiLabel}`
                      : broker.envConfigured
                        ? `Backend Credentials Ready · ${broker.apiLabel}`
                        : broker.apiLabel}
                  </div>
                </button>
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

            <div className="p-5 space-y-4 text-xs">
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
                  <div className="font-semibold">
                    {selectedBroker.connected
                      ? `${selectedBroker.name} Live Session Active`
                      : selectedBroker.envConfigured
                        ? `Backend Credentials Detected (${selectedBroker.credentialMasked})`
                        : 'Place Credentials in Backend Environment (.env / Secrets)'}
                  </div>
                  <p className="mt-1 text-[11px] opacity-85 leading-relaxed">
                    All API keys, secrets, MPINs, and tokens stay strictly on your backend server
                    and are never sent to the browser.
                  </p>
                </div>
              </div>

              {/* Required Backend Env Vars */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold text-slate-700">
                  Backend Environment Variables
                </div>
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
              </div>

              {/* OAuth Callback URI for daily OAuth brokers */}
              {selectedBroker.authFlow === 'OAUTH_DAILY' && (
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold text-slate-700">
                    OAuth Redirect Callback URL
                  </div>
                  <div className="flex items-center gap-2 font-mono text-[11px] bg-slate-50 px-2.5 py-1.5 rounded border border-slate-200">
                    <span className="flex-1 truncate text-indigo-700">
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
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    Register this exact URL in your {selectedBroker.name} Developer Dashboard. Note: published URLs differ from preview URLs.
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
                      placeholder="Paste auth_code or full redirected callback URL"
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

              {error && (
                <div className="p-2.5 rounded-md bg-rose-50 border border-rose-200 text-rose-700 text-[11px]">
                  {error}
                </div>
              )}

              {/* Primary Action Buttons */}
              <div className="space-y-2 pt-1">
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
                    {selectedBroker.envConfigured &&
                      (selectedBroker.hasDirectToken ||
                        selectedBroker.authFlow === 'TOKEN_ENV' ||
                        selectedBroker.authFlow === 'TOTP_SESSION') && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleBackendConnect(selectedBroker)}
                          className="w-full py-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-semibold cursor-pointer"
                        >
                          {busy
                            ? `Connecting ${selectedBroker.name}...`
                            : `Verify Backend Credentials & Connect ${selectedBroker.name}`}
                        </button>
                      )}

                    {selectedBroker.envConfigured && selectedBroker.authFlow === 'OAUTH_DAILY' && (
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
                              ? `Waiting for ${selectedBroker.name} login...`
                              : `Launch ${selectedBroker.name} Daily OAuth Login`}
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
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
