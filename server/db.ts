import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import type {
  AlertRule,
  AlgoRule,
  AuditLogRecord,
  BracketGroup,
  OrderRecord,
  PaperAccount,
  PositionRecord,
  SafetyLimits,
  TradeRecord,
  TradingMode,
  UserProfile,
  WorkspaceTab,
} from '../shared/types.ts';
import { sha256Hex } from './crypto.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'strikex_terminal.db');
export const db = new Database(DB_PATH);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    display_name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS broker_connections (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    broker TEXT NOT NULL DEFAULT 'FYERS',
    app_id_enc TEXT,
    secret_id_enc TEXT,
    access_token_enc TEXT,
    token_expires_at INTEGER,
    client_id TEXT,
    client_name TEXT,
    static_ip_note TEXT NOT NULL DEFAULT '',
    last_reconciled_at INTEGER,
    last_health_check_at INTEGER,
    health_status TEXT NOT NULL DEFAULT 'DISCONNECTED',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS broker_sessions (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    broker TEXT NOT NULL,
    access_token_enc TEXT,
    refresh_token_enc TEXT,
    token_expires_at INTEGER,
    client_id TEXT,
    client_name TEXT,
    last_reconciled_at INTEGER,
    last_health_check_at INTEGER,
    health_status TEXT NOT NULL DEFAULT 'DISCONNECTED',
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, broker)
  );

  CREATE TABLE IF NOT EXISTS upstox_token_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    api_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    authorization_expiry INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_upstox_req_user ON upstox_token_requests(user_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS paper_accounts (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    starting_capital REAL NOT NULL DEFAULT 1000000,
    available_cash REAL NOT NULL DEFAULT 1000000,
    used_margin REAL NOT NULL DEFAULT 0,
    realized_pnl REAL NOT NULL DEFAULT 0,
    unrealized_pnl REAL NOT NULL DEFAULT 0,
    slippage_bps REAL NOT NULL DEFAULT 3,
    enable_partial_fills INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS safety_limits (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    max_orders_per_session INTEGER NOT NULL DEFAULT 60,
    max_order_value REAL NOT NULL DEFAULT 1500000,
    max_daily_loss REAL NOT NULL DEFAULT 50000,
    session_order_count_paper INTEGER NOT NULL DEFAULT 0,
    session_order_count_live INTEGER NOT NULL DEFAULT 0,
    kill_switch_paper INTEGER NOT NULL DEFAULT 0,
    kill_switch_live INTEGER NOT NULL DEFAULT 0,
    require_ladder_confirm_paper INTEGER NOT NULL DEFAULT 0,
    live_mode_unlocked_at INTEGER,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('PAPER', 'LIVE')),
    order_tag TEXT NOT NULL,
    broker_order_id TEXT,
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL,
    segment TEXT NOT NULL,
    side TEXT NOT NULL,
    order_type TEXT NOT NULL,
    product TEXT NOT NULL,
    qty INTEGER NOT NULL,
    filled_qty INTEGER NOT NULL DEFAULT 0,
    price REAL NOT NULL DEFAULT 0,
    trigger_price REAL NOT NULL DEFAULT 0,
    avg_fill_price REAL NOT NULL DEFAULT 0,
    intent_status TEXT NOT NULL,
    status TEXT NOT NULL,
    bracket_group_id TEXT,
    bracket_role TEXT,
    slice_index INTEGER NOT NULL DEFAULT 1,
    slice_total INTEGER NOT NULL DEFAULT 1,
    reject_reason TEXT,
    source TEXT NOT NULL DEFAULT 'MANUAL',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(user_id, order_tag)
  );

  CREATE INDEX IF NOT EXISTS idx_orders_user_mode ON orders(user_id, mode, created_at DESC);

  CREATE TABLE IF NOT EXISTS trades (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('PAPER', 'LIVE')),
    order_id TEXT NOT NULL,
    broker_trade_id TEXT,
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL,
    side TEXT NOT NULL,
    product TEXT NOT NULL,
    qty INTEGER NOT NULL,
    price REAL NOT NULL,
    slippage REAL NOT NULL DEFAULT 0,
    charges REAL NOT NULL DEFAULT 0,
    executed_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_trades_user_mode ON trades(user_id, mode, executed_at DESC);

  CREATE TABLE IF NOT EXISTS positions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('PAPER', 'LIVE')),
    symbol TEXT NOT NULL,
    exchange TEXT NOT NULL,
    segment TEXT NOT NULL,
    product TEXT NOT NULL,
    net_qty INTEGER NOT NULL DEFAULT 0,
    buy_qty INTEGER NOT NULL DEFAULT 0,
    sell_qty INTEGER NOT NULL DEFAULT 0,
    avg_price REAL NOT NULL DEFAULT 0,
    ltp REAL NOT NULL DEFAULT 0,
    realized_pnl REAL NOT NULL DEFAULT 0,
    unrealized_pnl REAL NOT NULL DEFAULT 0,
    day_mtm REAL NOT NULL DEFAULT 0,
    margin_used REAL NOT NULL DEFAULT 0,
    state_source TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(user_id, mode, symbol, product)
  );

  CREATE TABLE IF NOT EXISTS bracket_groups (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('PAPER', 'LIVE')),
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    product TEXT NOT NULL,
    total_qty INTEGER NOT NULL,
    filled_entry_qty INTEGER NOT NULL DEFAULT 0,
    entry_order_id TEXT NOT NULL,
    target_order_id TEXT,
    sl_order_id TEXT,
    target_price REAL NOT NULL,
    stop_loss_price REAL NOT NULL,
    trailing_points REAL NOT NULL DEFAULT 0,
    best_price_seen REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS alerts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('PAPER', 'LIVE')),
    symbol TEXT NOT NULL,
    metric TEXT NOT NULL,
    condition TEXT NOT NULL,
    threshold REAL NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    triggered_at INTEGER,
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS algo_rules (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK(mode IN ('PAPER', 'LIVE')),
    name TEXT NOT NULL,
    symbol TEXT NOT NULL,
    trigger_metric TEXT NOT NULL,
    trigger_value REAL NOT NULL,
    side TEXT NOT NULL,
    qty INTEGER NOT NULL,
    product TEXT NOT NULL,
    order_type TEXT NOT NULL,
    target_points REAL NOT NULL DEFAULT 0,
    sl_points REAL NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    triggered_count INTEGER NOT NULL DEFAULT 0,
    last_triggered_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS algo_api_keys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    allowed_mode TEXT NOT NULL CHECK(allowed_mode IN ('PAPER', 'LIVE')),
    active INTEGER NOT NULL DEFAULT 1,
    last_used_at INTEGER,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_workspaces (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    tabs_json TEXT NOT NULL,
    watchlist_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    mode TEXT NOT NULL,
    event_type TEXT NOT NULL,
    entity_id TEXT,
    symbol TEXT,
    summary TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id, id DESC);

  CREATE TRIGGER IF NOT EXISTS prevent_audit_update
  BEFORE UPDATE ON audit_logs
  BEGIN
    SELECT RAISE(ABORT, 'Audit logs are strictly append-only');
  END;

  CREATE TRIGGER IF NOT EXISTS prevent_audit_delete
  BEFORE DELETE ON audit_logs
  BEGIN
    SELECT RAISE(ABORT, 'Audit logs are strictly append-only');
  END;
`);

// Safe additive schema migrations for existing databases
const brokerConnCols = new Set(
  (db.prepare(`PRAGMA table_info(broker_connections)`).all() as Array<{ name: string }>).map((c) => c.name),
);
if (!brokerConnCols.has('refresh_token_enc')) {
  db.exec(`ALTER TABLE broker_connections ADD COLUMN refresh_token_enc TEXT`);
}
if (!brokerConnCols.has('pin_enc')) {
  db.exec(`ALTER TABLE broker_connections ADD COLUMN pin_enc TEXT`);
}

export const DEFAULT_WATCHLIST: string[] = [
  'NSE:NIFTY50-INDEX',
  'NSE:NIFTYBANK-INDEX',
  'NSE:FINNIFTY-INDEX',
  'NSE:MIDCPNIFTY-INDEX',
  'BSE:SENSEX-INDEX',
  'BSE:BANKEX-INDEX',
  'NSE:INDIAVIX-INDEX',
  'NSE:RELIANCE-EQ',
  'NSE:HDFCBANK-EQ',
  'NSE:ICICIBANK-EQ',
];

export const DEFAULT_WORKSPACES: WorkspaceTab[] = [
  {
    id: 'ws-scalper',
    name: 'NIFTY Scalper',
    layout: 'SCALPER',
    symbol: 'NSE:NIFTY50-INDEX',
    underlying: 'NIFTY',
    timeframe: '1m',
  },
  {
    id: 'ws-chain',
    name: 'Option Chain',
    layout: 'CHAIN',
    symbol: 'NSE:NIFTY50-INDEX',
    underlying: 'NIFTY',
    timeframe: '5m',
  },
  {
    id: 'ws-banknifty',
    name: 'BANKNIFTY Desk',
    layout: 'SCALPER',
    symbol: 'NSE:NIFTYBANK-INDEX',
    underlying: 'BANKNIFTY',
    timeframe: '3m',
  },
  {
    id: 'ws-sensex',
    name: 'BSE SENSEX',
    layout: 'SCALPER',
    symbol: 'BSE:SENSEX-INDEX',
    underlying: 'SENSEX',
    timeframe: '1m',
  },
];

export function initializeUserDefaults(userId: string): void {
  const now = Date.now();
  db.prepare(
    `INSERT OR IGNORE INTO paper_accounts (user_id, starting_capital, available_cash, used_margin, realized_pnl, unrealized_pnl, slippage_bps, enable_partial_fills, updated_at)
     VALUES (?, 1000000, 1000000, 0, 0, 0, 3, 1, ?)`,
  ).run(userId, now);

  db.prepare(
    `INSERT OR IGNORE INTO safety_limits (user_id, max_orders_per_session, max_order_value, max_daily_loss, session_order_count_paper, session_order_count_live, kill_switch_paper, kill_switch_live, require_ladder_confirm_paper, live_mode_unlocked_at, updated_at)
     VALUES (?, 60, 1500000, 50000, 0, 0, 0, 0, 0, NULL, ?)`,
  ).run(userId, now);

  db.prepare(
    `INSERT OR IGNORE INTO user_workspaces (user_id, tabs_json, watchlist_json, updated_at)
     VALUES (?, ?, ?, ?)`,
  ).run(userId, JSON.stringify(DEFAULT_WORKSPACES), JSON.stringify(DEFAULT_WATCHLIST), now);

  db.prepare(
    `INSERT OR IGNORE INTO broker_connections (user_id, broker, static_ip_note, health_status, updated_at)
     VALUES (?, 'FYERS', '', 'DISCONNECTED', ?)`,
  ).run(userId, now);
}

export function appendAuditLog(params: {
  userId: string;
  mode: TradingMode | 'SYSTEM';
  eventType: string;
  entityId?: string | null;
  symbol?: string | null;
  summary: string;
  details?: Record<string, unknown>;
}): AuditLogRecord {
  const now = Date.now();
  const detailsJson = JSON.stringify(params.details ?? {});
  const info = db
    .prepare(
      `INSERT INTO audit_logs (user_id, mode, event_type, entity_id, symbol, summary, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.userId,
      params.mode,
      params.eventType,
      params.entityId ?? null,
      params.symbol ?? null,
      params.summary,
      detailsJson,
      now,
    );

  return {
    id: Number(info.lastInsertRowid),
    userId: params.userId,
    mode: params.mode,
    eventType: params.eventType,
    entityId: params.entityId ?? null,
    symbol: params.symbol ?? null,
    summary: params.summary,
    detailsJson,
    createdAt: now,
  };
}

export function createUserSession(userId: string): string {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = sha256Hex(rawToken);
  const now = Date.now();
  const expiresAt = now + 7 * 24 * 60 * 60 * 1000;
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)`,
  ).run(tokenHash, userId, expiresAt, now);
  return rawToken;
}

export function getUserBySessionToken(rawToken: string | undefined): UserProfile | null {
  if (!rawToken) return null;
  const tokenHash = sha256Hex(rawToken);
  const row = db
    .prepare(
      `SELECT u.id, u.email, u.display_name, u.created_at, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(tokenHash) as
    | { id: string; email: string; display_name: string; created_at: number; expires_at: number }
    | undefined;

  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(tokenHash);
    return null;
  }
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    createdAt: row.created_at,
  };
}

export function revokeSessionToken(rawToken: string | undefined): void {
  if (!rawToken) return;
  db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(sha256Hex(rawToken));
}

export function getPaperAccount(userId: string): PaperAccount {
  initializeUserDefaults(userId);
  const row = db.prepare(`SELECT * FROM paper_accounts WHERE user_id = ?`).get(userId) as Record<
    string,
    unknown
  >;
  return {
    userId: String(row.user_id),
    startingCapital: Number(row.starting_capital),
    availableCash: Number(row.available_cash),
    usedMargin: Number(row.used_margin),
    realizedPnl: Number(row.realized_pnl),
    unrealizedPnl: Number(row.unrealized_pnl),
    slippageBps: Number(row.slippage_bps),
    enablePartialFills: Boolean(row.enable_partial_fills),
    updatedAt: Number(row.updated_at),
  };
}

export function getSafetyLimits(userId: string): SafetyLimits {
  initializeUserDefaults(userId);
  const row = db.prepare(`SELECT * FROM safety_limits WHERE user_id = ?`).get(userId) as Record<
    string,
    unknown
  >;
  return {
    userId: String(row.user_id),
    maxOrdersPerSession: Number(row.max_orders_per_session),
    maxOrderValue: Number(row.max_order_value),
    maxDailyLoss: Number(row.max_daily_loss),
    sessionOrderCountPaper: Number(row.session_order_count_paper),
    sessionOrderCountLive: Number(row.session_order_count_live),
    killSwitchPaper: Boolean(row.kill_switch_paper),
    killSwitchLive: Boolean(row.kill_switch_live),
    requireLadderConfirmPaper: Boolean(row.require_ladder_confirm_paper),
    liveModeUnlockedAt: row.live_mode_unlocked_at ? Number(row.live_mode_unlocked_at) : null,
    updatedAt: Number(row.updated_at),
  };
}

export function mapOrderRow(row: Record<string, unknown>): OrderRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    mode: row.mode as TradingMode,
    orderTag: String(row.order_tag),
    brokerOrderId: row.broker_order_id ? String(row.broker_order_id) : null,
    symbol: String(row.symbol),
    exchange: row.exchange as OrderRecord['exchange'],
    segment: row.segment as OrderRecord['segment'],
    side: row.side as OrderRecord['side'],
    orderType: row.order_type as OrderRecord['orderType'],
    product: row.product as OrderRecord['product'],
    qty: Number(row.qty),
    filledQty: Number(row.filled_qty),
    price: Number(row.price),
    triggerPrice: Number(row.trigger_price),
    avgFillPrice: Number(row.avg_fill_price),
    intentStatus: row.intent_status as OrderRecord['intentStatus'],
    status: row.status as OrderRecord['status'],
    bracketGroupId: row.bracket_group_id ? String(row.bracket_group_id) : null,
    bracketRole: (row.bracket_role as OrderRecord['bracketRole']) ?? null,
    sliceIndex: Number(row.slice_index),
    sliceTotal: Number(row.slice_total),
    rejectReason: row.reject_reason ? String(row.reject_reason) : null,
    source: row.source as OrderRecord['source'],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapTradeRow(row: Record<string, unknown>): TradeRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    mode: row.mode as TradingMode,
    orderId: String(row.order_id),
    brokerTradeId: row.broker_trade_id ? String(row.broker_trade_id) : null,
    symbol: String(row.symbol),
    exchange: row.exchange as TradeRecord['exchange'],
    side: row.side as TradeRecord['side'],
    product: row.product as TradeRecord['product'],
    qty: Number(row.qty),
    price: Number(row.price),
    slippage: Number(row.slippage),
    charges: Number(row.charges),
    executedAt: Number(row.executed_at),
  };
}

export function mapPositionRow(row: Record<string, unknown>): PositionRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    mode: row.mode as TradingMode,
    symbol: String(row.symbol),
    exchange: row.exchange as PositionRecord['exchange'],
    segment: row.segment as PositionRecord['segment'],
    product: row.product as PositionRecord['product'],
    netQty: Number(row.net_qty),
    buyQty: Number(row.buy_qty),
    sellQty: Number(row.sell_qty),
    avgPrice: Number(row.avg_price),
    ltp: Number(row.ltp),
    realizedPnl: Number(row.realized_pnl),
    unrealizedPnl: Number(row.unrealized_pnl),
    dayMtm: Number(row.day_mtm),
    marginUsed: Number(row.margin_used),
    stateSource: row.state_source as PositionRecord['stateSource'],
    updatedAt: Number(row.updated_at),
  };
}

export function mapBracketRow(row: Record<string, unknown>): BracketGroup {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    mode: row.mode as TradingMode,
    symbol: String(row.symbol),
    side: row.side as BracketGroup['side'],
    product: row.product as BracketGroup['product'],
    totalQty: Number(row.total_qty),
    filledEntryQty: Number(row.filled_entry_qty),
    entryOrderId: String(row.entry_order_id),
    targetOrderId: row.target_order_id ? String(row.target_order_id) : null,
    slOrderId: row.sl_order_id ? String(row.sl_order_id) : null,
    targetPrice: Number(row.target_price),
    stopLossPrice: Number(row.stop_loss_price),
    trailingPoints: Number(row.trailing_points),
    bestPriceSeen: Number(row.best_price_seen),
    status: row.status as BracketGroup['status'],
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapAlertRow(row: Record<string, unknown>): AlertRule {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    mode: row.mode as TradingMode,
    symbol: String(row.symbol),
    metric: row.metric as AlertRule['metric'],
    condition: row.condition as AlertRule['condition'],
    threshold: Number(row.threshold),
    active: Boolean(row.active),
    triggeredAt: row.triggered_at ? Number(row.triggered_at) : null,
    note: String(row.note),
    createdAt: Number(row.created_at),
  };
}

export function mapAlgoRow(row: Record<string, unknown>): AlgoRule {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    mode: row.mode as TradingMode,
    name: String(row.name),
    symbol: String(row.symbol),
    triggerMetric: row.trigger_metric as AlgoRule['triggerMetric'],
    triggerValue: Number(row.trigger_value),
    side: row.side as AlgoRule['side'],
    qty: Number(row.qty),
    product: row.product as AlgoRule['product'],
    orderType: row.order_type as AlgoRule['orderType'],
    targetPoints: Number(row.target_points),
    slPoints: Number(row.sl_points),
    active: Boolean(row.active),
    triggeredCount: Number(row.triggered_count),
    lastTriggeredAt: row.last_triggered_at ? Number(row.last_triggered_at) : null,
    createdAt: Number(row.created_at),
  };
}

export function mapAuditRow(row: Record<string, unknown>): AuditLogRecord {
  return {
    id: Number(row.id),
    userId: String(row.user_id),
    mode: row.mode as AuditLogRecord['mode'],
    eventType: String(row.event_type),
    entityId: row.entity_id ? String(row.entity_id) : null,
    symbol: row.symbol ? String(row.symbol) : null,
    summary: String(row.summary),
    detailsJson: String(row.details_json),
    createdAt: Number(row.created_at),
  };
}

export function getUserWorkspaceConfig(userId: string): {
  workspaces: WorkspaceTab[];
  watchlist: string[];
} {
  initializeUserDefaults(userId);
  const row = db
    .prepare(`SELECT tabs_json, watchlist_json FROM user_workspaces WHERE user_id = ?`)
    .get(userId) as { tabs_json: string; watchlist_json: string };
  return {
    workspaces: JSON.parse(row.tabs_json) as WorkspaceTab[],
    watchlist: JSON.parse(row.watchlist_json) as string[],
  };
}

export function saveUserWorkspaceConfig(
  userId: string,
  workspaces: WorkspaceTab[],
  watchlist: string[],
): void {
  db.prepare(
    `UPDATE user_workspaces SET tabs_json = ?, watchlist_json = ?, updated_at = ? WHERE user_id = ?`,
  ).run(JSON.stringify(workspaces), JSON.stringify(watchlist), Date.now(), userId);
}
