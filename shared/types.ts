export type TradingMode = 'PAPER' | 'LIVE';

export type Exchange = 'NSE' | 'BSE' | 'MCX';
export type Segment = 'CM' | 'FO';
export type InstrumentType = 'EQ' | 'FUT' | 'CE' | 'PE' | 'INDEX';
export type OrderSide = 'BUY' | 'SELL';
export type OrderType = 'MARKET' | 'LIMIT' | 'SL-M' | 'SL-L';
export type ProductType = 'INTRADAY' | 'MARGIN' | 'CNC';

export type OrderIntentStatus =
  | 'LOCAL_INTENT'
  | 'SUBMITTED'
  | 'AMBIGUOUS_RECONCILING'
  | 'BROKER_CONFIRMED'
  | 'PAPER_SIMULATED'
  | 'REJECTED';

export type OrderExecutionStatus =
  | 'PENDING'
  | 'OPEN'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CANCELLED'
  | 'REJECTED';

export interface Instrument {
  symbol: string; // Fyers symbol format e.g. NSE:NIFTY50-INDEX or live option contract
  displayName: string;
  underlying: string;
  exchange: Exchange;
  segment: Segment;
  instrumentType: InstrumentType;
  lotSize: number;
  tickSize: number;
  freezeQty: number;
  expiry?: string;
  strike?: number;
  optionType?: 'CE' | 'PE';
  basePrice: number;
}

export interface DepthLevel {
  price: number;
  qty: number;
  orders: number;
}

export interface QuoteTick {
  symbol: string;
  ltp: number;
  open: number;
  high: number;
  low: number;
  prevClose: number;
  change: number;
  changePct: number;
  volume: number;
  oi: number;
  oiChange: number;
  vwap: number;
  bid: number;
  ask: number;
  bids: DepthLevel[];
  asks: DepthLevel[];
  totalBuyQty?: number;
  totalSellQty?: number;
  upperCircuit?: number;
  lowerCircuit?: number;
  iv?: number;
  delta?: number;
  gamma?: number;
  theta?: number;
  vega?: number;
  timestamp: number;
  feedSource: 'FYERS_LIVE' | 'UPSTOX_LIVE' | 'PAPER_SIMULATED';
}

export interface CandleBar {
  time: number; // Unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  vwap?: number;
}

export interface OptionChainRow {
  strike: number;
  isAtm: boolean;
  ce: {
    symbol: string;
    ltp: number;
    changePct: number;
    bid: number;
    ask: number;
    oi: number;
    oiChange: number;
    volume: number;
    iv: number;
    delta: number;
    gamma: number;
    theta: number;
    vega: number;
  };
  pe: {
    symbol: string;
    ltp: number;
    changePct: number;
    bid: number;
    ask: number;
    oi: number;
    oiChange: number;
    volume: number;
    iv: number;
    delta: number;
    gamma: number;
    theta: number;
    vega: number;
  };
}

export interface OptionChainResponse {
  underlying: string;
  spotSymbol: string;
  spotLtp: number;
  expiry: string;
  expiries: string[];
  lotSize: number;
  freezeQty: number;
  pcr: number;
  maxPain: number;
  feedSource: 'FYERS_LIVE' | 'UPSTOX_LIVE' | 'PAPER_SIMULATED';
  rows: OptionChainRow[];
}

export interface OrderRecord {
  id: string;
  userId: string;
  mode: TradingMode;
  orderTag: string;
  brokerOrderId?: string | null;
  symbol: string;
  exchange: Exchange;
  segment: Segment;
  side: OrderSide;
  orderType: OrderType;
  product: ProductType;
  qty: number;
  filledQty: number;
  price: number;
  triggerPrice: number;
  avgFillPrice: number;
  intentStatus: OrderIntentStatus;
  status: OrderExecutionStatus;
  bracketGroupId?: string | null;
  bracketRole?: 'ENTRY' | 'TARGET' | 'STOPLOSS' | null;
  sliceIndex: number;
  sliceTotal: number;
  rejectReason?: string | null;
  source: 'MANUAL' | 'LADDER' | 'BASKET' | 'BRACKET' | 'ALGO' | 'KILL_SWITCH';
  createdAt: number;
  updatedAt: number;
}

export interface TradeRecord {
  id: string;
  userId: string;
  mode: TradingMode;
  orderId: string;
  brokerTradeId?: string | null;
  symbol: string;
  exchange: Exchange;
  side: OrderSide;
  product: ProductType;
  qty: number;
  price: number;
  slippage: number;
  charges: number;
  executedAt: number;
}

export interface PositionRecord {
  id: string;
  userId: string;
  mode: TradingMode;
  symbol: string;
  exchange: Exchange;
  segment: Segment;
  product: ProductType;
  netQty: number;
  buyQty: number;
  sellQty: number;
  avgPrice: number;
  ltp: number;
  realizedPnl: number;
  unrealizedPnl: number;
  dayMtm: number;
  marginUsed: number;
  stateSource: 'BROKER_CONFIRMED' | 'PAPER_SIMULATED';
  updatedAt: number;
}

export interface BracketGroup {
  id: string;
  userId: string;
  mode: TradingMode;
  symbol: string;
  side: OrderSide;
  product: ProductType;
  totalQty: number;
  filledEntryQty: number;
  entryOrderId: string;
  targetOrderId?: string | null;
  slOrderId?: string | null;
  targetPrice: number;
  stopLossPrice: number;
  trailingPoints: number;
  bestPriceSeen: number;
  status: 'ARMED' | 'ACTIVE' | 'TARGET_HIT' | 'SL_HIT' | 'CANCELLED' | 'PARTIAL_EXIT';
  createdAt: number;
  updatedAt: number;
}

export interface AlertRule {
  id: string;
  userId: string;
  mode: TradingMode;
  symbol: string;
  metric: 'LTP' | 'IV' | 'MTM';
  condition: 'ABOVE' | 'BELOW';
  threshold: number;
  active: boolean;
  triggeredAt?: number | null;
  note: string;
  createdAt: number;
}

export interface AuditLogRecord {
  id: number;
  userId: string;
  mode: TradingMode | 'SYSTEM';
  eventType: string;
  entityId?: string | null;
  symbol?: string | null;
  summary: string;
  detailsJson: string;
  createdAt: number;
}

export interface SafetyLimits {
  userId: string;
  maxOrdersPerSession: number;
  maxOrderValue: number;
  maxDailyLoss: number;
  sessionOrderCountPaper: number;
  sessionOrderCountLive: number;
  killSwitchPaper: boolean;
  killSwitchLive: boolean;
  requireLadderConfirmPaper: boolean;
  liveModeUnlockedAt: number | null;
  updatedAt: number;
}

export interface PaperAccount {
  userId: string;
  startingCapital: number;
  availableCash: number;
  usedMargin: number;
  realizedPnl: number;
  unrealizedPnl: number;
  slippageBps: number;
  enablePartialFills: boolean;
  updatedAt: number;
}

export type BrokerId = 'DHAN' | 'ZERODHA' | 'UPSTOX' | 'ANGELONE' | 'FYERS' | 'FIVEPAISA';

export interface EnvVarCheckItem {
  name: string;
  set: boolean;
  optional: boolean;
  hint: string;
}

export interface BrokerCredentialMode {
  id: string;
  title: string;
  vars: string[];
  summary: string;
}

export interface BrokerCatalogItem {
  id: BrokerId;
  name: string;
  apiLabel: string;
  authFlow: 'OAUTH_DAILY' | 'TOKEN_ENV' | 'TOTP_SESSION';
  envConfigured: boolean;
  hasDirectToken: boolean;
  connected: boolean;
  healthStatus: 'HEALTHY' | 'DEGRADED' | 'DISCONNECTED' | 'TOKEN_EXPIRED';
  clientId: string | null;
  clientName: string | null;
  credentialMasked: string | null;
  redirectUri: string;
  redirectUriSource?: 'ENV_OVERRIDE' | 'APP_URL';
  requiredEnvVars: string[];
  envVarChecks?: EnvVarCheckItem[];
  credentialModes?: BrokerCredentialMode[];
  notifierUrl?: string;
  tokenRequestPending?: boolean;
  hasRefreshToken?: boolean;
  hasPinConfigured?: boolean;
  autoTokenSupported?: boolean;
  isActive: boolean;
}

export interface BrokerStatus {
  broker: BrokerId;
  brokerName: string;
  authFlow: 'OAUTH_DAILY' | 'TOKEN_ENV' | 'TOTP_SESSION';
  hasAppCredentials: boolean;
  credentialSource: 'USER_VAULT' | 'ENV' | 'NONE';
  appIdMasked: string | null;
  connected: boolean;
  healthStatus: 'HEALTHY' | 'DEGRADED' | 'DISCONNECTED' | 'TOKEN_EXPIRED';
  clientId: string | null;
  clientName: string | null;
  tokenExpiresAt: number | null;
  staticIpNote: string;
  lastReconciledAt: number | null;
  lastHealthCheckAt: number | null;
  rateLimitRemainingSec: number;
  rateLimitRemainingMin: number;
  liveFunds: {
    availableBalance: number;
    utilizedAmount: number;
    totalBalance: number;
    realizedPnl: number;
  } | null;
  redirectUri: string;
  redirectUriSource?: 'ENV_OVERRIDE' | 'APP_URL';
  notifierUrl?: string;
  tokenRequestPending?: boolean;
  hasRefreshToken?: boolean;
  hasPinConfigured?: boolean;
  autoTokenSupported?: boolean;
  requiredEnvVars: string[];
  envVarChecks?: EnvVarCheckItem[];
  credentialModes?: BrokerCredentialMode[];
}

export interface WorkspaceTab {
  id: string;
  name: string;
  layout: 'SCALPER' | 'CHAIN' | 'BASKET' | 'RISK';
  symbol: string;
  underlying: string;
  expiry?: string;
  timeframe: '1m' | '3m' | '5m' | '15m' | '1D';
}

export interface AlgoRule {
  id: string;
  userId: string;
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
  active: boolean;
  triggeredCount: number;
  lastTriggeredAt?: number | null;
  createdAt: number;
}

export interface BasketLeg {
  id: string;
  symbol: string;
  side: OrderSide;
  qty: number;
  orderType: OrderType;
  product: ProductType;
  price: number;
  triggerPrice: number;
}

export interface OrderPreviewResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  instrument: Instrument | null;
  slices: Array<{
    sliceIndex: number;
    sliceTotal: number;
    qty: number;
    orderTag: string;
  }>;
  estimatedPrice: number;
  estimatedValue: number;
  estimatedMargin: number;
  estimatedCharges: number;
  mode: TradingMode;
}

export interface UserProfile {
  id: string;
  email: string;
  displayName: string;
  createdAt: number;
}

export interface TerminalSnapshot {
  mode: TradingMode;
  paperAccount: PaperAccount;
  safetyLimits: SafetyLimits;
  brokerStatus: BrokerStatus;
  liveFeedConnected?: boolean;
  liveFeedProvider?: 'FYERS' | 'UPSTOX' | null;
  orders: OrderRecord[];
  trades: TradeRecord[];
  positions: PositionRecord[];
  brackets: BracketGroup[];
  alerts: AlertRule[];
  algoRules: AlgoRule[];
  workspaces: WorkspaceTab[];
  watchlist: string[];
}
