import type {
  AuditLogRecord,
  BasketLeg,
  BrokerCatalogItem,
  BrokerId,
  BrokerStatus,
  CandleBar,
  Instrument,
  OptionChainResponse,
  OrderPreviewResult,
  OrderSide,
  OrderType,
  PaperAccount,
  ProductType,
  QuoteTick,
  SafetyLimits,
  TerminalSnapshot,
  TradingMode,
  UserProfile,
  WorkspaceTab,
} from '../../shared/types.ts';

// Strictly held in JS memory (never written to localStorage/sessionStorage)
let authToken: string | null = null;

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function getAuthToken(): string | null {
  return authToken;
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (authToken) {
    headers.set('Authorization', `Bearer ${authToken}`);
  }
  const resp = await fetch(path, {
    ...init,
    headers,
    credentials: 'include',
  });
  const text = await resp.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      if (resp.ok) {
        throw new Error('Temporary server response error. Please retry.');
      }
    }
  }
  if (!resp.ok) {
    const errMsg =
      (Array.isArray(data.errors) && typeof data.errors[0] === 'string' && data.errors[0]) ||
      (typeof data.error === 'string' && data.error) ||
      `Request failed (${resp.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

export const api = {
  bootstrapStatus: () => apiFetch<{ hasUsers: boolean }>('/api/auth/bootstrap-status'),
  register: (body: { email: string; password: string; displayName: string }) =>
    apiFetch<{ token: string; user: UserProfile }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  login: (body: { email: string; password: string }) =>
    apiFetch<{ token: string; user: UserProfile }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  logout: () => apiFetch<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  me: () => apiFetch<{ user: UserProfile }>('/api/auth/me'),

  getSnapshot: (mode: TradingMode) =>
    apiFetch<TerminalSnapshot>(`/api/terminal/snapshot?mode=${mode}`),

  searchInstruments: (q: string) =>
    apiFetch<{
      instruments: Instrument[];
      meta: { count: number; source: string; lastSyncAt: number };
    }>(`/api/instruments/search?q=${encodeURIComponent(q)}`),

  syncSymbolMaster: () =>
    apiFetch<{
      synced: boolean;
      addedOrUpdated: number;
      total: number;
      meta: { count: number; source: string; lastSyncAt: number };
    }>('/api/instruments/sync-master', { method: 'POST' }),

  getCandles: (symbol: string, tf: '1m' | '3m' | '5m' | '15m' | '1D') =>
    apiFetch<{ candles: CandleBar[]; feedSource: 'FYERS_LIVE' | 'UPSTOX_LIVE' | 'PAPER_SIMULATED' }>(
      `/api/market/candles?symbol=${encodeURIComponent(symbol)}&tf=${tf}`,
    ),

  getOptionChain: (underlying: string, expiry?: string) =>
    apiFetch<OptionChainResponse>(
      `/api/market/option-chain?underlying=${encodeURIComponent(underlying)}${expiry ? `&expiry=${encodeURIComponent(expiry)}` : ''}`,
    ),

  getQuotes: (symbols: string[]) =>
    apiFetch<{
      quotes: QuoteTick[];
      provider?: 'FYERS' | 'UPSTOX' | null;
      feedStatus?: {
        status: 'LIVE' | 'DEGRADED' | 'TOKEN_EXPIRED' | 'DISCONNECTED';
        provider: 'FYERS' | 'UPSTOX' | null;
        lastTickAt: number;
        lastError: string | null;
      };
      serverTime?: number;
    }>(`/api/market/quotes?symbols=${encodeURIComponent(symbols.join(','))}`),

  getDepth: (symbol: string) =>
    apiFetch<{ quote: QuoteTick }>(`/api/market/depth?symbol=${encodeURIComponent(symbol)}`),

  getUnderlyings: () =>
    apiFetch<{
      underlyings: Array<{
        label: string;
        underlying: string;
        symbol: string;
        exchange: 'NSE' | 'BSE' | 'MCX';
      }>;
    }>('/api/market/underlyings'),

  previewOrder: (body: {
    mode: TradingMode;
    symbol: string;
    side: OrderSide;
    orderType: OrderType;
    product: ProductType;
    qty: number;
    price: number;
    triggerPrice: number;
  }) =>
    apiFetch<OrderPreviewResult>('/api/orders/preview', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  submitOrder: (body: {
    mode: TradingMode;
    symbol: string;
    side: OrderSide;
    orderType: OrderType;
    product: ProductType;
    qty: number;
    price: number;
    triggerPrice: number;
    source: 'MANUAL' | 'LADDER' | 'BASKET' | 'BRACKET' | 'ALGO';
    confirmLive?: boolean;
    bracket?: {
      enabled: boolean;
      targetPoints: number;
      slPoints: number;
      trailingPoints?: number;
    };
  }) =>
    apiFetch<{ ok: boolean; snapshot: TerminalSnapshot; warnings?: string[] }>('/api/orders', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  modifyOrder: (id: string, body: { qty?: number; price?: number; triggerPrice?: number }) =>
    apiFetch<{ ok: boolean }>(`/api/orders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  cancelOrder: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/orders/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  executeBasket: (body: { mode: TradingMode; legs: BasketLeg[]; confirmLive?: boolean }) =>
    apiFetch<{
      ok: boolean;
      results: Array<{ legId: string; ok: boolean; error?: string; orderCount: number }>;
      snapshot: TerminalSnapshot;
    }>('/api/orders/basket', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  disarmBracket: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/brackets/${encodeURIComponent(id)}/disarm`, {
      method: 'POST',
    }),

  flattenPosition: (body: {
    mode: TradingMode;
    symbol: string;
    product: ProductType;
    confirmLive?: boolean;
  }) =>
    apiFetch<{ ok: boolean; snapshot: TerminalSnapshot }>('/api/positions/flatten', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  triggerKillSwitch: (body: { mode: TradingMode; squareOffPositions: boolean; reason?: string }) =>
    apiFetch<{
      cancelledOrders: number;
      squaredOffPositions: number;
      snapshot: TerminalSnapshot;
    }>('/api/kill-switch', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  resetKillSwitch: (mode: TradingMode) =>
    apiFetch<{ ok: boolean; snapshot: TerminalSnapshot }>('/api/kill-switch/reset', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  unlockLiveMode: (ackPhrase: string) =>
    apiFetch<{ ok: boolean; safetyLimits: SafetyLimits }>('/api/safety/unlock-live', {
      method: 'POST',
      body: JSON.stringify({ ackPhrase }),
    }),

  lockLiveMode: () =>
    apiFetch<{ ok: boolean; safetyLimits: SafetyLimits }>('/api/safety/lock-live', {
      method: 'POST',
    }),

  updateSafetyLimits: (body: Partial<SafetyLimits>) =>
    apiFetch<{ safetyLimits: SafetyLimits }>('/api/safety/limits', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  updatePaperSettings: (body: { slippageBps?: number; enablePartialFills?: boolean }) =>
    apiFetch<{ paperAccount: PaperAccount }>('/api/paper/settings', {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  resetPaperAccount: (startingCapital: number) =>
    apiFetch<{ snapshot: TerminalSnapshot }>('/api/paper/reset', {
      method: 'POST',
      body: JSON.stringify({ startingCapital }),
    }),

  // Multi-Broker API (Dhan, Zerodha, Upstox, AngelOne, Fyers, 5Paisa)
  listBrokers: () =>
    apiFetch<{
      activeBroker: BrokerId;
      activeStatus: BrokerStatus;
      brokers: BrokerCatalogItem[];
    }>('/api/brokers'),
  selectBroker: (broker: BrokerId) =>
    apiFetch<{
      activeBroker: BrokerId;
      activeStatus: BrokerStatus;
      brokers: BrokerCatalogItem[];
    }>('/api/brokers/select', {
      method: 'POST',
      body: JSON.stringify({ broker }),
    }),
  getBrokerAuthUrl: (broker: BrokerId) =>
    apiFetch<{ url: string; redirectUri?: string; clientIdMasked?: string }>(
      `/api/brokers/${encodeURIComponent(broker)}/auth-url?origin=${encodeURIComponent(window.location.origin)}`,
    ),
  autoGenerateBrokerToken: (broker: BrokerId, body: { pin?: string; totp?: string } = {}) =>
    apiFetch<{
      ok: boolean;
      mode: 'IMMEDIATE' | 'PENDING_APPROVAL';
      status: BrokerStatus;
      message: string;
      authorizationExpiry?: number;
      notifierUrl?: string;
      brokers: BrokerCatalogItem[];
    }>(`/api/brokers/${encodeURIComponent(broker)}/auto-token`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  connectBroker: (broker: BrokerId, body: { code?: string; totp?: string } = {}) =>
    apiFetch<{ ok: boolean; status: BrokerStatus; brokers: BrokerCatalogItem[] }>(
      `/api/brokers/${encodeURIComponent(broker)}/connect`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  checkBrokerHealth: (broker: BrokerId) =>
    apiFetch<BrokerStatus>(`/api/brokers/${encodeURIComponent(broker)}/health`, {
      method: 'POST',
    }),
  reconcileBroker: (broker: BrokerId) =>
    apiFetch<{
      ok: boolean;
      reconciledOrders: number;
      reconciledPositions: number;
      reconciledTrades: number;
      snapshot: TerminalSnapshot;
    }>(`/api/brokers/${encodeURIComponent(broker)}/reconcile`, { method: 'POST' }),
  disconnectBroker: (broker: BrokerId) =>
    apiFetch<{ ok: boolean; status: BrokerStatus; brokers: BrokerCatalogItem[] }>(
      `/api/brokers/${encodeURIComponent(broker)}/disconnect`,
      { method: 'POST' },
    ),

  // Fyers Broker API (Backward-compatible)
  getFyersStatus: () => apiFetch<BrokerStatus>('/api/fyers/status'),
  saveFyersCredentials: (body: { appId: string; secretId?: string; staticIpNote?: string }) =>
    apiFetch<BrokerStatus>('/api/fyers/credentials', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getFyersAuthUrl: () =>
    apiFetch<{ url: string }>(
      `/api/fyers/auth-url?origin=${encodeURIComponent(window.location.origin)}`,
    ),
  exchangeFyersCode: (authCode: string) =>
    apiFetch<{ ok: boolean; status: BrokerStatus }>('/api/fyers/exchange-code', {
      method: 'POST',
      body: JSON.stringify({ authCode }),
    }),
  checkFyersHealth: () => apiFetch<BrokerStatus>('/api/fyers/health', { method: 'POST' }),
  reconcileFyers: () =>
    apiFetch<{
      ok: boolean;
      reconciledOrders: number;
      reconciledPositions: number;
      reconciledTrades: number;
      snapshot: TerminalSnapshot;
    }>('/api/fyers/reconcile', { method: 'POST' }),
  disconnectFyers: () =>
    apiFetch<{ ok: boolean; status: BrokerStatus }>('/api/fyers/disconnect', { method: 'POST' }),

  // Alerts, Algo Rules, API Keys, Workspace & Audit
  createAlert: (body: {
    mode: TradingMode;
    symbol: string;
    metric: 'LTP' | 'IV' | 'MTM';
    condition: 'ABOVE' | 'BELOW';
    threshold: number;
    note: string;
  }) =>
    apiFetch<{ snapshot: TerminalSnapshot }>('/api/alerts', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deleteAlert: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/alerts/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  createAlgoRule: (body: {
    mode: TradingMode;
    name: string;
    symbol: string;
    triggerMetric: 'LTP_ABOVE' | 'LTP_BELOW' | 'VWAP_CROSS_ABOVE' | 'VWAP_CROSS_BELOW';
    triggerValue: number;
    side: OrderSide;
    qty: number;
    product: ProductType;
    orderType: OrderType;
    targetPoints: number;
    slPoints: number;
  }) =>
    apiFetch<{ snapshot: TerminalSnapshot }>('/api/algo/rules', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  toggleAlgoRule: (id: string, active: boolean) =>
    apiFetch<{ ok: boolean }>(`/api/algo/rules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ active }),
    }),

  deleteAlgoRule: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/algo/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  listApiKeys: () =>
    apiFetch<{
      keys: Array<{
        id: string;
        label: string;
        key_prefix: string;
        allowed_mode: TradingMode;
        active: number;
        last_used_at: number | null;
        created_at: number;
      }>;
    }>('/api/algo/api-keys'),

  createApiKey: (body: { label: string; allowedMode: TradingMode }) =>
    apiFetch<{
      id: string;
      label: string;
      keyPrefix: string;
      allowedMode: TradingMode;
      secretKeyOnce: string;
    }>('/api/algo/api-keys', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deleteApiKey: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/algo/api-keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  saveWorkspace: (body: { workspaces?: WorkspaceTab[]; watchlist?: string[] }) =>
    apiFetch<{ ok: boolean }>('/api/workspace', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  getAuditLogs: (mode: 'ALL' | 'PAPER' | 'LIVE' | 'SYSTEM' = 'ALL', limit = 150) =>
    apiFetch<{ logs: AuditLogRecord[] }>(`/api/audit?mode=${mode}&limit=${limit}`),
};

export interface StreamHandlers {
  onTicks: (ticks: QuoteTick[]) => void;
  onEvent: (event: { type: string; payload: unknown }) => void;
  onConnectionChange: (state: 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED') => void;
}

export class TerminalStreamClient {
  private ws: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private lastMessageAt = 0;
  private closedByUser = false;
  private symbols: string[] = [];
  private activeLadderSymbol: string | null = null;
  private handlers: StreamHandlers;

  constructor(handlers: StreamHandlers) {
    this.handlers = handlers;
  }

  connect(): void {
    this.closedByUser = false;
    this.openSocket();
  }

  updateSubscriptions(symbols: string[], activeLadderSymbol?: string): void {
    this.symbols = symbols;
    this.activeLadderSymbol = activeLadderSymbol ?? null;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: 'SUBSCRIBE',
          symbols: this.symbols,
          activeLadderSymbol: this.activeLadderSymbol,
        }),
      );
    }
  }

  disconnect(): void {
    this.closedByUser = true;
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close();
    this.ws = null;
    this.handlers.onConnectionChange('DISCONNECTED');
  }

  private stopHeartbeat(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    this.lastMessageAt = Date.now();
    this.pingTimer = window.setInterval(() => {
      if (this.closedByUser || this.ws !== ws) {
        this.stopHeartbeat();
        return;
      }
      if (Date.now() - this.lastMessageAt > 35_000) {
        // Reverse proxy silently stalled the socket — force clean reconnect
        this.stopHeartbeat();
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'PING' }));
        } catch {
          // ignore
        }
      }
    }, 12_000);
  }

  private openSocket(): void {
    const token = getAuthToken();
    if (!token || this.closedByUser) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      this.lastMessageAt = Date.now();
      ws.send(JSON.stringify({ type: 'AUTH', token }));
      this.startHeartbeat(ws);
    };

    ws.onmessage = (ev) => {
      this.lastMessageAt = Date.now();
      try {
        const msg = JSON.parse(String(ev.data)) as { type: string; payload: unknown };
        if (msg.type === 'PONG') {
          return;
        }
        if (msg.type === 'AUTH_OK') {
          this.handlers.onConnectionChange('CONNECTED');
          if (this.symbols.length > 0 || this.activeLadderSymbol) {
            this.updateSubscriptions(this.symbols, this.activeLadderSymbol ?? undefined);
          }
          // Trigger state sync on reconnect
          this.handlers.onEvent({ type: 'WS_RECONNECTED', payload: null });
        } else if (msg.type === 'TICKS' && Array.isArray(msg.payload)) {
          this.handlers.onTicks(msg.payload as QuoteTick[]);
        } else {
          this.handlers.onEvent(msg);
        }
      } catch {
        // Ignore malformed frame
      }
    };

    ws.onclose = () => {
      this.stopHeartbeat();
      if (this.closedByUser) return;
      this.handlers.onConnectionChange('RECONNECTING');
      const delay = Math.min(12_000, 800 * Math.pow(1.6, this.reconnectAttempt));
      this.reconnectAttempt++;
      this.reconnectTimer = window.setTimeout(() => this.openSocket(), delay);
    };

    ws.onerror = () => {
      ws.close();
    };
  }
}
