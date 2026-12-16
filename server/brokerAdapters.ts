import crypto from 'node:crypto';
import type {
  BrokerId,
  BrokerStatus,
  OrderRecord,
} from '../shared/types.ts';
import { decryptSecret, encryptSecret, maskCredential, sha256Hex } from './crypto.ts';
import { appendAuditLog, db } from './db.ts';
import {
  extractAuthCodeInput,
  getAppUrl,
  getBrokerCredentialModes,
  getBrokerEnvChecks,
  getBrokerRedirectUri,
  getBrokerRedirectUriSource,
  getExpectedOrigin,
  getUpstoxNotifierUrl,
} from './oauthHelpers.ts';
import { getInstrument } from './symbolMaster.ts';
import {
  clearEnvTokenRejection,
  computeNextUpstoxTokenExpiry,
  isEnvTokenRejected,
  markBrokerSessionExpired,
} from './tokenState.ts';
import {
  registerUpstoxInstrumentKey,
  resolveSymbolFromUpstoxKey,
  resolveUpstoxInstrumentKey,
} from './upstoxClient.ts';

export interface BrokerMetadata {
  id: BrokerId;
  name: string;
  slug: string;
  apiLabel: string;
  authFlow: 'OAUTH_DAILY' | 'TOKEN_ENV' | 'TOTP_SESSION';
  requiredEnvVars: string[];
  rateLimitPerSec: number;
  rateLimitPerMin: number;
}

export const BROKER_METADATA: Record<BrokerId, BrokerMetadata> = {
  DHAN: {
    id: 'DHAN',
    name: 'Dhan',
    slug: 'dhan',
    apiLabel: 'DhanHQ API v2',
    authFlow: 'TOKEN_ENV',
    requiredEnvVars: ['DHAN_CLIENT_ID', 'DHAN_ACCESS_TOKEN'],
    rateLimitPerSec: 10,
    rateLimitPerMin: 250,
  },
  ZERODHA: {
    id: 'ZERODHA',
    name: 'Zerodha',
    slug: 'zerodha',
    apiLabel: 'Kite Connect v3',
    authFlow: 'OAUTH_DAILY',
    requiredEnvVars: ['ZERODHA_API_KEY', 'ZERODHA_API_SECRET', 'ZERODHA_ACCESS_TOKEN (optional)'],
    rateLimitPerSec: 10,
    rateLimitPerMin: 200,
  },
  UPSTOX: {
    id: 'UPSTOX',
    name: 'Upstox',
    slug: 'upstox',
    apiLabel: 'Upstox API v2',
    authFlow: 'OAUTH_DAILY',
    requiredEnvVars: [
      'UPSTOX_API_KEY',
      'UPSTOX_API_SECRET',
      'UPSTOX_ACCESS_TOKEN (optional)',
      'UPSTOX_REDIRECT_URI (optional)',
    ],
    rateLimitPerSec: 25,
    rateLimitPerMin: 250,
  },
  ANGELONE: {
    id: 'ANGELONE',
    name: 'AngelOne',
    slug: 'angelone',
    apiLabel: 'SmartAPI v1',
    authFlow: 'TOTP_SESSION',
    requiredEnvVars: [
      'ANGELONE_API_KEY',
      'ANGELONE_CLIENT_CODE',
      'ANGELONE_MPIN',
      'ANGELONE_TOTP_SECRET',
    ],
    rateLimitPerSec: 10,
    rateLimitPerMin: 180,
  },
  FYERS: {
    id: 'FYERS',
    name: 'Fyers',
    slug: 'fyers',
    apiLabel: 'Fyers API v3',
    authFlow: 'OAUTH_DAILY',
    requiredEnvVars: [
      'FYERS_APP_ID',
      'FYERS_SECRET_ID',
      'FYERS_ACCESS_TOKEN (optional)',
      'FYERS_REDIRECT_URI (optional)',
    ],
    rateLimitPerSec: 10,
    rateLimitPerMin: 200,
  },
  FIVEPAISA: {
    id: 'FIVEPAISA',
    name: '5Paisa',
    slug: 'fivepaisa',
    apiLabel: '5Paisa OpenAPI',
    authFlow: 'OAUTH_DAILY',
    requiredEnvVars: [
      'FIVEPAISA_APP_NAME',
      'FIVEPAISA_APP_SOURCE',
      'FIVEPAISA_USER_ID',
      'FIVEPAISA_USER_KEY',
      'FIVEPAISA_ENCRYPTION_KEY',
      'FIVEPAISA_CLIENT_CODE',
    ],
    rateLimitPerSec: 10,
    rateLimitPerMin: 150,
  },
};

export const ALL_BROKER_IDS: BrokerId[] = [
  'DHAN',
  'ZERODHA',
  'UPSTOX',
  'ANGELONE',
  'FYERS',
  'FIVEPAISA',
];

export function normalizeBrokerId(input: unknown): BrokerId | null {
  if (typeof input !== 'string') return null;
  const cleaned = input.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  switch (cleaned) {
    case 'DHAN':
      return 'DHAN';
    case 'ZERODHA':
    case 'KITE':
      return 'ZERODHA';
    case 'UPSTOX':
      return 'UPSTOX';
    case 'ANGELONE':
    case 'ANGEL':
      return 'ANGELONE';
    case 'FYERS':
      return 'FYERS';
    case 'FIVEPAISA':
    case '5PAISA':
      return 'FIVEPAISA';
    default:
      return null;
  }
}

// Per-user per-broker sliding-window rate limiter
class BrokerRateLimiter {
  private secTs: number[] = [];
  private minTs: number[] = [];
  private maxSec: number;
  private maxMin: number;

  constructor(maxSec: number, maxMin: number) {
    this.maxSec = maxSec;
    this.maxMin = maxMin;
  }

  private prune(now: number): void {
    this.secTs = this.secTs.filter((t) => now - t < 1000);
    this.minTs = this.minTs.filter((t) => now - t < 60_000);
  }

  canConsume(): boolean {
    const now = Date.now();
    this.prune(now);
    return this.secTs.length < Math.max(1, this.maxSec - 1) && this.minTs.length < Math.max(5, this.maxMin - 10);
  }

  consume(): void {
    const now = Date.now();
    this.prune(now);
    this.secTs.push(now);
    this.minTs.push(now);
  }

  getHeadroom(): { secRemaining: number; minRemaining: number } {
    const now = Date.now();
    this.prune(now);
    return {
      secRemaining: Math.max(0, this.maxSec - this.secTs.length),
      minRemaining: Math.max(0, this.maxMin - this.minTs.length),
    };
  }
}

const brokerLimiters = new Map<string, BrokerRateLimiter>();
const cachedBrokerFunds = new Map<string, BrokerStatus['liveFunds']>();

function getBrokerLimiter(userId: string, broker: BrokerId): BrokerRateLimiter {
  const key = `${userId}:${broker}`;
  let lim = brokerLimiters.get(key);
  if (!lim) {
    const meta = BROKER_METADATA[broker];
    lim = new BrokerRateLimiter(meta.rateLimitPerSec, meta.rateLimitPerMin);
    brokerLimiters.set(key, lim);
  }
  return lim;
}

interface StoredSessionRow {
  user_id: string;
  broker: string;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  token_expires_at: number | null;
  client_id: string | null;
  client_name: string | null;
  last_reconciled_at: number | null;
  last_health_check_at: number | null;
  health_status: string;
}

function getSessionRow(userId: string, broker: BrokerId): StoredSessionRow | undefined {
  return db
    .prepare(`SELECT * FROM broker_sessions WHERE user_id = ? AND broker = ?`)
    .get(userId, broker) as StoredSessionRow | undefined;
}

export function computeNextIstResetExpiry(): number {
  // Most Indian brokers (Fyers, Zerodha, Dhan, 5Paisa, AngelOne) reset at 06:00 IST (00:30 UTC)
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 30, 0, 0));
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.getTime();
}

export function saveBrokerSessionToken(params: {
  userId: string;
  broker: BrokerId;
  accessToken: string;
  refreshToken?: string | null;
  clientId?: string | null;
  clientName?: string | null;
  expiresAt?: number | null;
}): void {
  const now = Date.now();
  const encAccess = encryptSecret(params.accessToken);
  const encRefresh = params.refreshToken ? encryptSecret(params.refreshToken) : null;
  const defaultExpiry =
    params.broker === 'UPSTOX' ? computeNextUpstoxTokenExpiry() : computeNextIstResetExpiry();
  const expiresAt = params.expiresAt ?? defaultExpiry;
  clearEnvTokenRejection(params.userId, params.broker);

  db.prepare(
    `INSERT INTO broker_sessions (
       user_id, broker, access_token_enc, refresh_token_enc, token_expires_at,
       client_id, client_name, health_status, last_health_check_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 'HEALTHY', ?, ?)
     ON CONFLICT(user_id, broker) DO UPDATE SET
       access_token_enc = excluded.access_token_enc,
       refresh_token_enc = COALESCE(excluded.refresh_token_enc, broker_sessions.refresh_token_enc),
       token_expires_at = excluded.token_expires_at,
       client_id = COALESCE(excluded.client_id, broker_sessions.client_id),
       client_name = COALESCE(excluded.client_name, broker_sessions.client_name),
       health_status = 'HEALTHY',
       last_health_check_at = excluded.last_health_check_at,
       updated_at = excluded.updated_at`,
  ).run(
    params.userId,
    params.broker,
    encAccess,
    encRefresh,
    expiresAt,
    params.clientId ?? null,
    params.clientName ?? null,
    now,
    now,
  );
}

export function clearBrokerSessionToken(userId: string, broker: BrokerId): void {
  const now = Date.now();
  db.prepare(
    `UPDATE broker_sessions
     SET access_token_enc = NULL, refresh_token_enc = NULL, token_expires_at = NULL,
         health_status = 'DISCONNECTED', updated_at = ?
     WHERE user_id = ? AND broker = ?`,
  ).run(now, userId, broker);
  cachedBrokerFunds.delete(`${userId}:${broker}`);
}

// ---------------------------------------------------------------------------
// Backend Environment Credential Readers (Strictly Server-Side)
// ---------------------------------------------------------------------------
function envStr(name: string): string {
  const trimmed = (process.env[name] ?? '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function getUpstoxEnv(): { apiKey: string; apiSecret: string; directToken: string } {
  return {
    apiKey: envStr('UPSTOX_API_KEY') || envStr('UPSTOX_CLIENT_ID'),
    apiSecret:
      envStr('UPSTOX_API_SECRET') ||
      envStr('UPSTOX_CLIENT_SECRET') ||
      envStr('UPSTOX_SECRET_KEY') ||
      envStr('UPSTOX_SECRET'),
    directToken: envStr('UPSTOX_ACCESS_TOKEN'),
  };
}

export interface EnvBrokerConfig {
  configured: boolean;
  primaryKeyMasked: string | null;
  directAccessToken: string | null;
  clientId: string | null;
}

export function inspectBrokerEnv(broker: BrokerId): EnvBrokerConfig {
  switch (broker) {
    case 'DHAN': {
      const clientId = envStr('DHAN_CLIENT_ID');
      const token = envStr('DHAN_ACCESS_TOKEN');
      return {
        configured: Boolean(clientId && token),
        primaryKeyMasked: clientId ? maskCredential(clientId) : null,
        directAccessToken: token || null,
        clientId: clientId || null,
      };
    }
    case 'ZERODHA': {
      const apiKey = envStr('ZERODHA_API_KEY');
      const apiSecret = envStr('ZERODHA_API_SECRET');
      const token = envStr('ZERODHA_ACCESS_TOKEN');
      return {
        configured: Boolean(apiKey && (apiSecret || token)),
        primaryKeyMasked: apiKey ? maskCredential(apiKey) : null,
        directAccessToken: token || null,
        clientId: null,
      };
    }
    case 'UPSTOX': {
      const { apiKey, apiSecret, directToken: token } = getUpstoxEnv();
      return {
        configured: Boolean((apiKey && apiSecret) || token),
        primaryKeyMasked: apiKey ? maskCredential(apiKey) : token ? maskCredential(token) : null,
        directAccessToken: token || null,
        clientId: null,
      };
    }
    case 'ANGELONE': {
      const apiKey = envStr('ANGELONE_API_KEY');
      const clientCode = envStr('ANGELONE_CLIENT_CODE');
      const mpin = envStr('ANGELONE_MPIN');
      const totp = envStr('ANGELONE_TOTP_SECRET');
      const jwt = envStr('ANGELONE_JWT_TOKEN');
      return {
        configured: Boolean(apiKey && clientCode && ((mpin && totp) || jwt)),
        primaryKeyMasked: apiKey ? maskCredential(apiKey) : null,
        directAccessToken: jwt || null,
        clientId: clientCode || null,
      };
    }
    case 'FIVEPAISA': {
      const appName = envStr('FIVEPAISA_APP_NAME');
      const userKey = envStr('FIVEPAISA_USER_KEY');
      const clientCode = envStr('FIVEPAISA_CLIENT_CODE');
      const token = envStr('FIVEPAISA_ACCESS_TOKEN');
      return {
        configured: Boolean(userKey && clientCode && (appName || token)),
        primaryKeyMasked: userKey ? maskCredential(userKey) : null,
        directAccessToken: token || null,
        clientId: clientCode || null,
      };
    }
    case 'FYERS':
    default: {
      const appId = envStr('FYERS_APP_ID');
      const secretId = envStr('FYERS_SECRET_ID');
      const token = envStr('FYERS_ACCESS_TOKEN');
      return {
        configured: Boolean(appId && (secretId || token)),
        primaryKeyMasked: appId ? maskCredential(appId) : null,
        directAccessToken: token || null,
        clientId: envStr('FYERS_CLIENT_ID') || null,
      };
    }
  }
}

function getEffectiveAccessToken(userId: string, broker: BrokerId): {
  token: string | null;
  expired: boolean;
  row: StoredSessionRow | undefined;
} {
  const row = getSessionRow(userId, broker);
  const storedToken = decryptSecret(row?.access_token_enc);
  const storedExpired = Boolean(
    row?.health_status === 'TOKEN_EXPIRED' ||
      (row?.token_expires_at && row.token_expires_at <= Date.now()),
  );
  if (storedToken && !storedExpired) {
    return { token: storedToken, expired: false, row };
  }
  const envCfg = inspectBrokerEnv(broker);
  if (envCfg.directAccessToken && !isEnvTokenRejected(userId, broker, envCfg.directAccessToken)) {
    return { token: envCfg.directAccessToken, expired: false, row };
  }
  return {
    token: null,
    expired: Boolean(
      (storedToken && storedExpired) ||
        row?.health_status === 'TOKEN_EXPIRED' ||
        (envCfg.directAccessToken && isEnvTokenRejected(userId, broker, envCfg.directAccessToken)),
    ),
    row,
  };
}

// ---------------------------------------------------------------------------
// RFC 6238 TOTP Generator for AngelOne SmartAPI (Zero External Dependencies)
// ---------------------------------------------------------------------------
function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = input.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = '';
  for (const ch of cleaned) {
    const val = alphabet.indexOf(ch);
    if (val >= 0) bits += val.toString(2).padStart(5, '0');
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  return Buffer.from(bytes);
}

export function generateTotpCode(base32Secret: string): string {
  const key = base32Decode(base32Secret);
  const counter = Math.floor(Date.now() / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1_000_000;
  return code.toString().padStart(6, '0');
}

// ---------------------------------------------------------------------------
// Safe Broker HTTP Helper (Hardcoded HTTPS Hosts Only — No SSRF)
// ---------------------------------------------------------------------------
async function brokerHttpFetch<T>(
  userId: string,
  broker: BrokerId,
  url: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    headers?: Record<string, string>;
    body?: string | Record<string, unknown>;
    timeoutMs?: number;
  } = {},
): Promise<{ ok: true; data: T; status: number } | { ok: false; error: string; ambiguous?: boolean; status?: number }> {
  const limiter = getBrokerLimiter(userId, broker);
  if (!limiter.canConsume()) {
    return {
      ok: false,
      error: `${BROKER_METADATA[broker].name} API rate-limit guard active. Retry shortly.`,
      status: 429,
    };
  }
  limiter.consume();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 9000);
  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.headers ?? {}),
    };
    let serializedBody: string | undefined;
    if (typeof options.body === 'string') {
      serializedBody = options.body;
    } else if (options.body !== undefined) {
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(options.body);
    }

    const resp = await fetch(url, {
      method: options.method ?? 'GET',
      headers,
      body: serializedBody,
      signal: controller.signal,
    });
    clearTimeout(timer);

    const rawText = await resp.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
      return {
        ok: false,
        error: `${BROKER_METADATA[broker].name} returned non-JSON response (HTTP ${resp.status}).`,
        ambiguous: resp.status >= 500,
        status: resp.status,
      };
    }

    const extractParsedError = (): string => {
      if (Array.isArray(parsed['errors']) && parsed['errors'].length > 0) {
        const first = parsed['errors'][0] as Record<string, unknown> | string;
        if (typeof first === 'string' && first.trim()) return first.trim();
        if (first && typeof first === 'object') {
          const msgPart = typeof first['message'] === 'string' ? first['message'].trim() : '';
          const codePart = typeof first['errorCode'] === 'string' ? first['errorCode'].trim() : '';
          if (msgPart) return codePart ? `${msgPart} (${codePart})` : msgPart;
        }
      }
      for (const key of ['message', 'errorMessage', 'error_description', 'error']) {
        const val = parsed[key];
        if (typeof val === 'string' && val.trim()) return val.trim();
      }
      return '';
    };

    const failedTokenHeader =
      options.headers?.['Authorization']?.replace(/^(?:Bearer|token)\s+/i, '').trim() ||
      options.headers?.['access-token']?.trim() ||
      undefined;

    const msg = extractParsedError();
    const isAuthFailure =
      resp.status === 401 ||
      resp.status === 403 ||
      /invalid token/i.test(msg);

    if (isAuthFailure) {
      markBrokerSessionExpired(userId, broker, failedTokenHeader);
      return {
        ok: false,
        error:
          msg ||
          `${BROKER_METADATA[broker].name} token expired or unauthorized (HTTP ${resp.status}).`,
        status: resp.status === 403 ? 403 : 401,
      };
    }

    if (!resp.ok || parsed['status'] === 'error' || parsed['status'] === false) {
      const msg =
        extractParsedError() ||
        `${BROKER_METADATA[broker].name} API error (HTTP ${resp.status}).`;
      return {
        ok: false,
        error: msg,
        ambiguous: resp.status >= 500 || resp.status === 408,
        status: resp.status,
      };
    }

    return { ok: true, data: parsed as T, status: resp.status };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      error: err instanceof Error ? err.message : `${BROKER_METADATA[broker].name} network timeout`,
      ambiguous: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Symbol & Order Parameter Translation Helpers
// ---------------------------------------------------------------------------
function stripExchangePrefix(symbol: string): string {
  const idx = symbol.indexOf(':');
  const raw = idx >= 0 ? symbol.slice(idx + 1) : symbol;
  return raw.replace(/-EQ$/i, '').replace(/-INDEX$/i, '');
}

function mapZerodhaExchange(order: OrderRecord): string {
  if (order.exchange === 'MCX') return 'MCX';
  if (order.exchange === 'BSE') return order.segment === 'FO' ? 'BFO' : 'BSE';
  return order.segment === 'FO' ? 'NFO' : 'NSE';
}

function mapZerodhaProduct(product: OrderRecord['product'], segment: OrderRecord['segment']): string {
  if (product === 'INTRADAY') return 'MIS';
  if (product === 'CNC' && segment === 'CM') return 'CNC';
  return 'NRML';
}

function mapZerodhaOrderType(orderType: OrderRecord['orderType']): string {
  switch (orderType) {
    case 'MARKET':
      return 'MARKET';
    case 'LIMIT':
      return 'LIMIT';
    case 'SL-M':
      return 'SL-M';
    case 'SL-L':
      return 'SL';
  }
}

function mapDhanSegment(order: OrderRecord): string {
  if (order.exchange === 'MCX') return 'MCX_COMM';
  if (order.exchange === 'BSE') return order.segment === 'FO' ? 'BSE_FNO' : 'BSE_EQ';
  return order.segment === 'FO' ? 'NSE_FNO' : 'NSE_EQ';
}

function mapDhanProduct(product: OrderRecord['product']): string {
  if (product === 'INTRADAY') return 'INTRADAY';
  if (product === 'CNC') return 'CNC';
  return 'MARGIN';
}

function mapDhanOrderType(orderType: OrderRecord['orderType']): string {
  switch (orderType) {
    case 'MARKET':
      return 'MARKET';
    case 'LIMIT':
      return 'LIMIT';
    case 'SL-M':
      return 'STOP_LOSS_MARKET';
    case 'SL-L':
      return 'STOP_LOSS';
  }
}

function mapUpstoxProduct(product: OrderRecord['product']): string {
  return product === 'INTRADAY' ? 'I' : 'D';
}

function mapUpstoxOrderType(orderType: OrderRecord['orderType']): string {
  switch (orderType) {
    case 'MARKET':
      return 'MARKET';
    case 'LIMIT':
      return 'LIMIT';
    case 'SL-M':
      return 'SL-M';
    case 'SL-L':
      return 'SL';
  }
}

function mapAngelExchange(order: OrderRecord): string {
  if (order.exchange === 'MCX') return 'MCX';
  if (order.exchange === 'BSE') return order.segment === 'FO' ? 'BFO' : 'BSE';
  return order.segment === 'FO' ? 'NFO' : 'NSE';
}

function mapAngelProduct(product: OrderRecord['product'], segment: OrderRecord['segment']): string {
  if (product === 'INTRADAY') return 'INTRADAY';
  if (product === 'CNC' && segment === 'CM') return 'DELIVERY';
  return 'CARRYFORWARD';
}

function mapAngelOrderType(orderType: OrderRecord['orderType']): string {
  switch (orderType) {
    case 'MARKET':
      return 'MARKET';
    case 'LIMIT':
      return 'LIMIT';
    case 'SL-M':
      return 'STOPLOSS_MARKET';
    case 'SL-L':
      return 'STOPLOSS_LIMIT';
  }
}

function mapNormalizedStatus(raw: string): OrderRecord['status'] {
  const s = raw.toUpperCase();
  if (s.includes('COMPLETE') || s.includes('TRADED') || s.includes('FILLED')) return 'FILLED';
  if (s.includes('CANCEL')) return 'CANCELLED';
  if (s.includes('REJECT')) return 'REJECTED';
  if (s.includes('PARTIAL')) return 'PARTIALLY_FILLED';
  if (s.includes('OPEN') || s.includes('PENDING') || s.includes('TRIGGER') || s.includes('TRANSIT')) return 'OPEN';
  return 'PENDING';
}

// ---------------------------------------------------------------------------
// Generic Broker Status Builder (for Dhan, Zerodha, Upstox, AngelOne, 5Paisa)
// ---------------------------------------------------------------------------
export function hasPendingUpstoxTokenRequest(userId: string): boolean {
  const now = Date.now();
  const row = db
    .prepare(
      `SELECT id, authorization_expiry, created_at
       FROM upstox_token_requests
       WHERE user_id = ? AND status = 'PENDING'
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(userId) as { id: string; authorization_expiry: number | null; created_at: number } | undefined;
  if (!row) return false;
  if (row.authorization_expiry && row.authorization_expiry <= now) return false;
  return now - row.created_at < 30 * 60 * 1000;
}

export function getNonFyersBrokerStatus(userId: string, broker: Exclude<BrokerId, 'FYERS'>): BrokerStatus {
  const meta = BROKER_METADATA[broker];
  const envCfg = inspectBrokerEnv(broker);
  const { token, expired, row } = getEffectiveAccessToken(userId, broker);
  const headroom = getBrokerLimiter(userId, broker).getHeadroom();

  const connected = Boolean(token) && !expired;
  let healthStatus: BrokerStatus['healthStatus'] = 'DISCONNECTED';
  if (expired || (!connected && row?.health_status === 'TOKEN_EXPIRED')) {
    healthStatus = 'TOKEN_EXPIRED';
  } else if (connected) {
    healthStatus =
      (row?.health_status as BrokerStatus['healthStatus']) === 'DEGRADED' ? 'DEGRADED' : 'HEALTHY';
  }

  return {
    broker,
    brokerName: meta.name,
    authFlow: meta.authFlow,
    hasAppCredentials: envCfg.configured,
    credentialSource: envCfg.configured ? 'ENV' : 'NONE',
    appIdMasked: envCfg.primaryKeyMasked,
    connected,
    healthStatus,
    clientId: row?.client_id ?? envCfg.clientId,
    clientName: row?.client_name ?? null,
    tokenExpiresAt: connected ? (row?.token_expires_at ?? null) : null,
    staticIpNote: '',
    lastReconciledAt: row?.last_reconciled_at ?? null,
    lastHealthCheckAt: row?.last_health_check_at ?? null,
    rateLimitRemainingSec: headroom.secRemaining,
    rateLimitRemainingMin: headroom.minRemaining,
    liveFunds: connected ? (cachedBrokerFunds.get(`${userId}:${broker}`) ?? null) : null,
    redirectUri: getBrokerRedirectUri(meta.slug),
    redirectUriSource: getBrokerRedirectUriSource(meta.slug),
    notifierUrl: broker === 'UPSTOX' ? getUpstoxNotifierUrl() : undefined,
    tokenRequestPending: broker === 'UPSTOX' ? hasPendingUpstoxTokenRequest(userId) : undefined,
    autoTokenSupported: broker === 'UPSTOX' || broker === 'ANGELONE',
    requiredEnvVars: meta.requiredEnvVars,
    envVarChecks: getBrokerEnvChecks(broker),
    credentialModes: getBrokerCredentialModes(broker),
  };
}

// ---------------------------------------------------------------------------
// OAuth URL Builders (Zerodha, Upstox, 5Paisa)
// ---------------------------------------------------------------------------
export function buildNonFyersAuthorizeUrl(
  broker: Exclude<BrokerId, 'FYERS'>,
  state: string,
): { url: string; redirectUri: string; clientIdMasked?: string } | { error: string } {
  const meta = BROKER_METADATA[broker];
  const redirectUri = getBrokerRedirectUri(meta.slug);

  if (broker === 'ZERODHA') {
    const apiKey = envStr('ZERODHA_API_KEY');
    if (!apiKey) {
      return { error: 'Set ZERODHA_API_KEY and ZERODHA_API_SECRET in your backend environment first.' };
    }
    const params = new URLSearchParams({ v: '3', api_key: apiKey, redirect_params: `state=${state}` });
    return {
      url: `https://kite.zerodha.com/connect/login?${params.toString()}`,
      redirectUri,
      clientIdMasked: maskCredential(apiKey) ?? undefined,
    };
  }

  if (broker === 'UPSTOX') {
    const { apiKey } = getUpstoxEnv();
    if (!apiKey) {
      return { error: 'Set UPSTOX_API_KEY and UPSTOX_API_SECRET in your backend environment first.' };
    }
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: apiKey,
      redirect_uri: redirectUri,
      state,
    });
    return {
      url: `https://api.upstox.com/v2/login/authorization/dialog?${params.toString()}`,
      redirectUri,
      clientIdMasked: maskCredential(apiKey) ?? undefined,
    };
  }

  if (broker === 'FIVEPAISA') {
    const userKey = envStr('FIVEPAISA_USER_KEY');
    if (!userKey) {
      return { error: 'Set FIVEPAISA_USER_KEY and FIVEPAISA_CLIENT_CODE in your backend environment first.' };
    }
    const params = new URLSearchParams({
      VendorKey: userKey,
      ResponseURL: redirectUri,
      State: state,
    });
    return {
      url: `https://dev-openapi.5paisa.com/WebVendorLogin/VLogin/Index?${params.toString()}`,
      redirectUri,
      clientIdMasked: maskCredential(userKey) ?? undefined,
    };
  }

  if (broker === 'DHAN') {
    return {
      error: 'Dhan uses DHAN_CLIENT_ID and DHAN_ACCESS_TOKEN directly from your backend environment (no OAuth redirect needed).',
    };
  }

  return {
    error: 'AngelOne authenticates via backend SmartAPI MPIN + TOTP session login (no browser OAuth redirect needed).',
  };
}

// ---------------------------------------------------------------------------
// Authentication / Session Establishment (All 5 Non-Fyers Brokers)
// ---------------------------------------------------------------------------
export async function authenticateNonFyersBroker(params: {
  userId: string;
  broker: Exclude<BrokerId, 'FYERS'>;
  code?: string;
  totpOverride?: string;
}): Promise<{ ok: true; clientId: string; clientName: string } | { ok: false; error: string }> {
  const { userId, broker } = params;

  // 1. DHAN: Verify direct backend DHAN_CLIENT_ID + DHAN_ACCESS_TOKEN against /v2/fundlimit
  if (broker === 'DHAN') {
    const clientId = envStr('DHAN_CLIENT_ID');
    const accessToken = envStr('DHAN_ACCESS_TOKEN');
    if (!clientId || !accessToken) {
      return {
        ok: false,
        error: 'Place DHAN_CLIENT_ID and DHAN_ACCESS_TOKEN in your backend environment first.',
      };
    }
    const res = await brokerHttpFetch<Record<string, unknown>>(
      userId,
      'DHAN',
      'https://api.dhan.co/v2/fundlimit',
      { headers: { 'access-token': accessToken, 'client-id': clientId } },
    );
    if (!res.ok) return { ok: false, error: res.error };

    saveBrokerSessionToken({
      userId,
      broker: 'DHAN',
      accessToken,
      clientId,
      clientName: `Dhan (${clientId})`,
    });
    const avail = Number(res.data['availabelBalance'] ?? res.data['availableBalance'] ?? 0);
    const utilized = Number(res.data['utilizedAmount'] ?? 0);
    cachedBrokerFunds.set(`${userId}:DHAN`, {
      availableBalance: avail,
      utilizedAmount: utilized,
      totalBalance: avail + utilized,
      realizedPnl: 0,
    });
    appendAuditLog({
      userId,
      mode: 'LIVE',
      eventType: 'BROKER_AUTH_VERIFIED',
      summary: `DhanHQ API v2 session verified for Client ID ${clientId}.`,
    });
    return { ok: true, clientId, clientName: `Dhan (${clientId})` };
  }

  // 2. ZERODHA: Either direct ZERODHA_ACCESS_TOKEN or exchange request_token via Kite Connect v3
  if (broker === 'ZERODHA') {
    const apiKey = envStr('ZERODHA_API_KEY');
    const apiSecret = envStr('ZERODHA_API_SECRET');
    const directToken = envStr('ZERODHA_ACCESS_TOKEN');

    if (!apiKey) {
      return { ok: false, error: 'Place ZERODHA_API_KEY and ZERODHA_API_SECRET in your backend environment.' };
    }

    let finalToken = directToken;
    let clientId = 'ZERODHA';
    let clientName = 'Zerodha Trader';

    if (params.code && apiSecret) {
      const checksum = sha256Hex(`${apiKey}${params.code.trim()}${apiSecret}`);
      const form = new URLSearchParams({
        api_key: apiKey,
        request_token: params.code.trim(),
        checksum,
      }).toString();

      const res = await brokerHttpFetch<{
        data?: { access_token?: string; user_id?: string; user_name?: string };
      }>(userId, 'ZERODHA', 'https://api.kite.trade/session/token', {
        method: 'POST',
        headers: {
          'X-Kite-Version': '3',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form,
      });
      if (!res.ok || !res.data.data?.access_token) {
        return { ok: false, error: !res.ok ? res.error : 'Kite Connect did not return an access_token.' };
      }
      finalToken = res.data.data.access_token;
      clientId = res.data.data.user_id || clientId;
      clientName = res.data.data.user_name || clientName;
    } else if (!finalToken) {
      return { ok: false, error: 'Complete Zerodha Kite login or set ZERODHA_ACCESS_TOKEN in backend env.' };
    }

    saveBrokerSessionToken({ userId, broker: 'ZERODHA', accessToken: finalToken, clientId, clientName });
    const status = await checkNonFyersHealthAndFunds(userId, 'ZERODHA');
    if (!status.connected) {
      return { ok: false, error: 'Zerodha token verification failed against Kite profile API.' };
    }
    appendAuditLog({
      userId,
      mode: 'LIVE',
      eventType: 'BROKER_AUTH_VERIFIED',
      summary: `Zerodha Kite Connect v3 session verified (${status.clientId || clientId}).`,
    });
    return { ok: true, clientId: status.clientId || clientId, clientName: status.clientName || clientName };
  }

  // 3. UPSTOX: Either direct UPSTOX_ACCESS_TOKEN or OAuth2 code exchange via /v2/login/authorization/token
  if (broker === 'UPSTOX') {
    const { apiKey, apiSecret, directToken } = getUpstoxEnv();
    const cleanedCode = params.code ? extractAuthCodeInput(params.code) : '';

    let finalToken = directToken;
    let extendedToken: string | null = null;
    let exchangedClientId: string | null = null;
    let exchangedClientName: string | null = null;
    let exchangedViaOAuth = false;

    if (cleanedCode) {
      if (!apiKey || !apiSecret) {
        return {
          ok: false,
          error: 'Set both UPSTOX_API_KEY and UPSTOX_API_SECRET in Settings > Secrets to exchange an Upstox auth code.',
        };
      }
      const redirectUri = getBrokerRedirectUri('upstox');
      const form = new URLSearchParams({
        code: cleanedCode,
        client_id: apiKey,
        client_secret: apiSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }).toString();

      const res = await brokerHttpFetch<{
        access_token?: string;
        extended_token?: string | null;
        user_id?: string;
        user_name?: string;
      }>(
        userId,
        'UPSTOX',
        'https://api.upstox.com/v2/login/authorization/token',
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Api-Version': '2.0',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form,
        },
      );
      if (!res.ok || !res.data.access_token) {
        return {
          ok: false,
          error: !res.ok
            ? `${res.error} (Make sure Upstox Redirect URL matches ${redirectUri})`
            : 'Upstox did not return an access_token.',
        };
      }
      finalToken = res.data.access_token;
      extendedToken = res.data.extended_token ?? null;
      exchangedClientId = res.data.user_id ?? null;
      exchangedClientName = res.data.user_name ?? null;
      exchangedViaOAuth = true;
    } else {
      if (!finalToken) {
        return {
          ok: false,
          error: 'Place UPSTOX_API_KEY & UPSTOX_API_SECRET (or UPSTOX_ACCESS_TOKEN) in Settings > Secrets, then click Auto-Generate Token or Login via Upstox OAuth.',
        };
      }
      // Verify direct UPSTOX_ACCESS_TOKEN live before saving so expired daily env tokens never falsely show CONNECTED
      const probe = await brokerHttpFetch<{ data?: { user_id?: string; user_name?: string } }>(
        userId,
        'UPSTOX',
        'https://api.upstox.com/v2/user/profile',
        {
          headers: {
            Accept: 'application/json',
            'Api-Version': '2.0',
            Authorization: `Bearer ${finalToken}`,
          },
        },
      );
      if (!probe.ok) {
        markBrokerSessionExpired(userId, 'UPSTOX', finalToken);
        return {
          ok: false,
          error: `${probe.error} Upstox daily tokens expire at 03:30 IST — click Auto-Generate Token or Login via Upstox OAuth to generate a fresh token automatically.`,
        };
      }
      exchangedClientId = probe.data.data?.user_id ?? null;
      exchangedClientName = probe.data.data?.user_name ?? null;
    }

    saveBrokerSessionToken({
      userId,
      broker: 'UPSTOX',
      accessToken: finalToken,
      refreshToken: extendedToken,
      clientId: exchangedClientId,
      clientName: exchangedClientName,
      expiresAt: computeNextUpstoxTokenExpiry(),
    });

    const status = await checkNonFyersHealthAndFunds(userId, 'UPSTOX');
    if (!exchangedViaOAuth && (!status.connected || status.healthStatus === 'TOKEN_EXPIRED' || status.healthStatus === 'DEGRADED')) {
      return {
        ok: false,
        error: 'Upstox access token verification failed against Upstox profile API. Click Auto-Generate Token or use Upstox OAuth login.',
      };
    }
    appendAuditLog({
      userId,
      mode: 'LIVE',
      eventType: 'BROKER_AUTH_VERIFIED',
      summary: `Upstox API v2 session verified (${status.clientId || exchangedClientId || 'Upstox'}).`,
    });
    return {
      ok: true,
      clientId: status.clientId || exchangedClientId || 'UPSTOX',
      clientName: status.clientName || exchangedClientName || 'Upstox Trader',
    };
  }

  // 4. ANGELONE: SmartAPI MPIN + RFC 6238 TOTP login (or direct ANGELONE_JWT_TOKEN)
  if (broker === 'ANGELONE') {
    const apiKey = envStr('ANGELONE_API_KEY');
    const clientCode = envStr('ANGELONE_CLIENT_CODE');
    const mpin = envStr('ANGELONE_MPIN');
    const totpSecret = envStr('ANGELONE_TOTP_SECRET');
    const rawDirectJwt = envStr('ANGELONE_JWT_TOKEN');
    const directJwt =
      rawDirectJwt && !isEnvTokenRejected(userId, 'ANGELONE', rawDirectJwt) ? rawDirectJwt : '';

    if (!apiKey || !clientCode) {
      return {
        ok: false,
        error: 'Place ANGELONE_API_KEY and ANGELONE_CLIENT_CODE in your backend environment first.',
      };
    }

    let jwtToken = directJwt;
    let refreshToken: string | null = null;

    if (!jwtToken || params.totpOverride?.trim()) {
      const totp = params.totpOverride?.trim() || (totpSecret ? generateTotpCode(totpSecret) : '');
      if (!mpin || !totp) {
        return {
          ok: false,
          error: 'Set ANGELONE_MPIN + ANGELONE_TOTP_SECRET (or ANGELONE_JWT_TOKEN) in backend environment.',
        };
      }

      const res = await brokerHttpFetch<{
        data?: { jwtToken?: string; refreshToken?: string };
      }>(userId, 'ANGELONE', 'https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword', {
        method: 'POST',
        headers: {
          'X-UserType': 'USER',
          'X-SourceID': 'WEB',
          'X-ClientLocalIP': '127.0.0.1',
          'X-ClientPublicIP': '127.0.0.1',
          'X-MACAddress': '00:00:00:00:00:00',
          'X-PrivateKey': apiKey,
        },
        body: { clientcode: clientCode, password: mpin, totp },
      });
      if (!res.ok || !res.data.data?.jwtToken) {
        return { ok: false, error: !res.ok ? res.error : 'AngelOne SmartAPI login did not return jwtToken.' };
      }
      jwtToken = res.data.data.jwtToken;
      refreshToken = res.data.data.refreshToken ?? null;
    }

    saveBrokerSessionToken({
      userId,
      broker: 'ANGELONE',
      accessToken: jwtToken,
      refreshToken,
      clientId: clientCode,
      clientName: `AngelOne (${clientCode})`,
    });
    const status = await checkNonFyersHealthAndFunds(userId, 'ANGELONE');
    if (!status.connected) {
      return {
        ok: false,
        error: 'AngelOne session verification failed. Ensure ANGELONE_MPIN and ANGELONE_TOTP_SECRET are valid.',
      };
    }
    appendAuditLog({
      userId,
      mode: 'LIVE',
      eventType: 'BROKER_AUTH_VERIFIED',
      summary: `AngelOne SmartAPI session verified for ${clientCode}.`,
    });
    return { ok: true, clientId: clientCode, clientName: status.clientName || `AngelOne (${clientCode})` };
  }

  // 5. 5PAISA: Either direct FIVEPAISA_ACCESS_TOKEN or RequestToken exchange
  const userKey = envStr('FIVEPAISA_USER_KEY');
  const encKey = envStr('FIVEPAISA_ENCRYPTION_KEY');
  const userIdEnv = envStr('FIVEPAISA_USER_ID');
  const clientCode = envStr('FIVEPAISA_CLIENT_CODE');
  const directToken = envStr('FIVEPAISA_ACCESS_TOKEN');

  if (!userKey || !clientCode) {
    return {
      ok: false,
      error: 'Place FIVEPAISA_USER_KEY and FIVEPAISA_CLIENT_CODE in your backend environment first.',
    };
  }

  let accessToken = directToken;
  if (params.code && encKey && userIdEnv) {
    const res = await brokerHttpFetch<{ body?: { AccessToken?: string; ClientCode?: string } }>(
      userId,
      'FIVEPAISA',
      'https://Openapi.5paisa.com/VendorsAPI/Service1.svc/GetAccessToken',
      {
        method: 'POST',
        body: {
          head: { Key: userKey },
          body: {
            RequestToken: params.code.trim(),
            EncryKey: encKey,
            UserId: userIdEnv,
          },
        },
      },
    );
    if (!res.ok || !res.data.body?.AccessToken) {
      return { ok: false, error: !res.ok ? res.error : '5Paisa did not return an AccessToken.' };
    }
    accessToken = res.data.body.AccessToken;
  } else if (!accessToken) {
    return {
      ok: false,
      error: 'Complete 5Paisa OAuth login or set FIVEPAISA_ACCESS_TOKEN in backend environment.',
    };
  }

  saveBrokerSessionToken({
    userId,
    broker: 'FIVEPAISA',
    accessToken,
    clientId: clientCode,
    clientName: `5Paisa (${clientCode})`,
  });
  await checkNonFyersHealthAndFunds(userId, 'FIVEPAISA');
  appendAuditLog({
    userId,
    mode: 'LIVE',
    eventType: 'BROKER_AUTH_VERIFIED',
    summary: `5Paisa OpenAPI session verified for ${clientCode}.`,
  });
  return { ok: true, clientId: clientCode, clientName: `5Paisa (${clientCode})` };
}

// ---------------------------------------------------------------------------
// Automated Token Generation Helpers (Upstox v3 Approval + AngelOne TOTP)
// ---------------------------------------------------------------------------
function parseFlexibleEpochMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num > 1_000_000_000) {
      return num > 1e12 ? num : num * 1000;
    }
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export async function requestUpstoxAutomatedToken(userId: string): Promise<
  | { ok: true; authorizationExpiry: number; notifierUrl: string }
  | { ok: false; error: string }
> {
  const { apiKey, apiSecret } = getUpstoxEnv();
  if (!apiKey || !apiSecret) {
    return {
      ok: false,
      error: 'Set both UPSTOX_API_KEY and UPSTOX_API_SECRET in Settings > Secrets first.',
    };
  }

  const appUrl = getAppUrl();
  const notifierUrl = getUpstoxNotifierUrl();
  if (/^https:\/\/ais-dev-/i.test(appUrl)) {
    return {
      ok: false,
      error:
        'Upstox App Approval relies on an incoming webhook, which AI Studio private preview URLs (ais-dev-*) block at the proxy. Click "Login via Upstox OAuth" instead (works in preview), or open your Published app URL after publishing to use App Approval.',
    };
  }

  const res = await brokerHttpFetch<{
    status?: string;
    data?: { authorization_expiry?: string | number; notifier_url?: string };
  }>(
    userId,
    'UPSTOX',
    `https://api.upstox.com/v3/login/auth/token/request/${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: { client_secret: apiSecret },
      timeoutMs: 10_000,
    },
  );

  if (!res.ok) {
    return {
      ok: false,
      error: /notifier/i.test(res.error)
        ? `${res.error} — Register this Notifier Webhook URL in account.upstox.com/developer/apps: ${notifierUrl}`
        : res.error,
    };
  }

  const configuredNotifier = res.data.data?.notifier_url?.trim();
  if (!configuredNotifier) {
    return {
      ok: false,
      error: `Upstox returned no Notifier URL for this app. Register ${notifierUrl} in account.upstox.com/developer/apps, or use "Login via Upstox OAuth".`,
    };
  }
  try {
    const expectedOrigin = getExpectedOrigin();
    const configuredOrigin = new URL(configuredNotifier).origin;
    if (configuredOrigin !== expectedOrigin) {
      return {
        ok: false,
        error: `Upstox sent the approval webhook to ${configuredNotifier}, which does not match this server (${notifierUrl}). Update your Notifier URL in account.upstox.com/developer/apps or use "Login via Upstox OAuth".`,
      };
    }
  } catch {
    return {
      ok: false,
      error: `Upstox Notifier URL (${configuredNotifier}) is invalid. Update it to ${notifierUrl} in account.upstox.com/developer/apps.`,
    };
  }

  const now = Date.now();
  const authExpiry =
    parseFlexibleEpochMs(res.data.data?.authorization_expiry) ?? now + 15 * 60 * 1000;

  db.prepare(
    `UPDATE upstox_token_requests SET status = 'SUPERSEDED', updated_at = ?
     WHERE user_id = ? AND status = 'PENDING'`,
  ).run(now, userId);

  db.prepare(
    `INSERT INTO upstox_token_requests (id, user_id, api_key, status, authorization_expiry, created_at, updated_at)
     VALUES (?, ?, ?, 'PENDING', ?, ?, ?)`,
  ).run(`utr-${crypto.randomUUID()}`, userId, apiKey, authExpiry, now, now);

  appendAuditLog({
    userId,
    mode: 'SYSTEM',
    eventType: 'UPSTOX_AUTO_TOKEN_REQUESTED',
    summary: 'Sent Upstox v3 automated token approval request (approve via Upstox app / WhatsApp).',
    details: { authorizationExpiry: authExpiry, notifierUrl: configuredNotifier || notifierUrl },
  });

  return {
    ok: true,
    authorizationExpiry: authExpiry,
    notifierUrl: configuredNotifier || notifierUrl,
  };
}

export async function handleUpstoxNotifierWebhook(payload: Record<string, unknown>): Promise<{
  ok: boolean;
  matchedUserIds: string[];
  reason?: string;
}> {
  const nested =
    payload['data'] && typeof payload['data'] === 'object' && !Array.isArray(payload['data'])
      ? (payload['data'] as Record<string, unknown>)
      : {};
  const rawToken = payload['access_token'] ?? nested['access_token'];
  const rawClientId = payload['client_id'] ?? nested['client_id'];
  const rawUserId = payload['user_id'] ?? nested['user_id'];
  const rawExpiresAt = payload['expires_at'] ?? nested['expires_at'];

  const accessToken = typeof rawToken === 'string' ? rawToken.trim() : '';
  const payloadClientId = typeof rawClientId === 'string' ? rawClientId.trim() : '';

  if (!accessToken || accessToken.length < 10) {
    return { ok: false, matchedUserIds: [], reason: 'Missing access_token in webhook payload' };
  }

  // Security verification: validate token against Upstox profile API before storing (only reject on explicit 401/403)
  let verifiedUserId = typeof rawUserId === 'string' ? rawUserId.trim() : '';
  let verifiedUserName = 'Upstox Trader';
  let profileRejectedAuth = false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const profRes = await fetch('https://api.upstox.com/v2/user/profile', {
      headers: {
        Accept: 'application/json',
        'Api-Version': '2.0',
        Authorization: `Bearer ${accessToken}`,
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (profRes.status === 401 || profRes.status === 403) {
      profileRejectedAuth = true;
    } else if (profRes.ok) {
      const profJson = (await profRes.json()) as {
        status?: string;
        data?: { user_id?: string; user_name?: string };
      };
      if (profJson.data?.user_id) verifiedUserId = profJson.data.user_id;
      if (profJson.data?.user_name) verifiedUserName = profJson.data.user_name;
    }
  } catch {
    // Allow matching pending request to still capture token on transient network timeout
  }
  if (profileRejectedAuth) {
    return { ok: false, matchedUserIds: [], reason: 'Upstox rejected webhook token (401/403)' };
  }

  const now = Date.now();
  const pendingRows = (
    payloadClientId
      ? db
          .prepare(
            `SELECT DISTINCT user_id FROM upstox_token_requests
             WHERE status = 'PENDING' AND LOWER(TRIM(api_key)) = LOWER(?) AND created_at > ?`,
          )
          .all(payloadClientId, now - 60 * 60 * 1000)
      : db
          .prepare(
            `SELECT DISTINCT user_id FROM upstox_token_requests
             WHERE status = 'PENDING' AND created_at > ?`,
          )
          .all(now - 60 * 60 * 1000)
  ) as Array<{ user_id: string }>;

  const userIdSet = new Set<string>(pendingRows.map((r) => r.user_id));

  // Fallback match if backend restarts mid-approval or a matching UPSTOX_API_KEY owner exists
  const envApiKey = getUpstoxEnv().apiKey;
  if (
    userIdSet.size === 0 &&
    (!payloadClientId || !envApiKey || payloadClientId.toLowerCase() === envApiKey.toLowerCase())
  ) {
    const anyRecentPending = db
      .prepare(
        `SELECT DISTINCT user_id FROM upstox_token_requests
         WHERE status = 'PENDING' AND created_at > ?`,
      )
      .all(now - 60 * 60 * 1000) as Array<{ user_id: string }>;
    for (const r of anyRecentPending) userIdSet.add(r.user_id);

    const sessionMatches = db
      .prepare(
        `SELECT DISTINCT user_id FROM broker_sessions WHERE broker = 'UPSTOX' AND (? = '' OR client_id IS NULL OR client_id = ?)`,
      )
      .all(verifiedUserId, verifiedUserId) as Array<{ user_id: string }>;
    for (const r of sessionMatches) userIdSet.add(r.user_id);

    if (userIdSet.size === 0) {
      const activeConnRows = db
        .prepare(`SELECT user_id FROM broker_connections WHERE broker = 'UPSTOX'`)
        .all() as Array<{ user_id: string }>;
      for (const r of activeConnRows) userIdSet.add(r.user_id);
    }
  }

  const parsedExpiresAt = parseFlexibleEpochMs(rawExpiresAt);
  const expiresAt =
    parsedExpiresAt && parsedExpiresAt > Date.now()
      ? parsedExpiresAt
      : computeNextUpstoxTokenExpiry();
  const matchedUserIds = Array.from(userIdSet);

  for (const uid of matchedUserIds) {
    saveBrokerSessionToken({
      userId: uid,
      broker: 'UPSTOX',
      accessToken,
      clientId: verifiedUserId || null,
      clientName: verifiedUserName,
      expiresAt,
    });
    db.prepare(
      `UPDATE upstox_token_requests SET status = 'APPROVED', updated_at = ?
       WHERE user_id = ? AND status = 'PENDING'`,
    ).run(now, uid);
    db.prepare(
      `INSERT INTO broker_connections (user_id, broker, static_ip_note, health_status, updated_at)
       VALUES (?, 'UPSTOX', '', 'DISCONNECTED', ?)
       ON CONFLICT(user_id) DO UPDATE SET broker = 'UPSTOX', updated_at = excluded.updated_at`,
    ).run(uid, now);
    await checkNonFyersHealthAndFunds(uid, 'UPSTOX').catch(() => {});
    appendAuditLog({
      userId: uid,
      mode: 'LIVE',
      eventType: 'UPSTOX_AUTO_TOKEN_RECEIVED',
      summary: `Upstox automated token received via Notifier Webhook & verified (${verifiedUserId || 'Upstox'}).`,
      details: { expiresAt },
    });
  }

  return { ok: matchedUserIds.length > 0, matchedUserIds };
}

const angelRefreshInFlight = new Map<
  string,
  Promise<{ ok: true; clientId: string; clientName: string } | { ok: false; error: string }>
>();
const angelRefreshCooldownUntil = new Map<string, number>();

export async function refreshAngelOneSession(
  userId: string,
  totpOverride?: string,
  force = false,
): Promise<{ ok: true; clientId: string; clientName: string } | { ok: false; error: string }> {
  const existing = angelRefreshInFlight.get(userId);
  if (existing) return existing;

  if (!force && !totpOverride) {
    const cooldown = angelRefreshCooldownUntil.get(userId) ?? 0;
    if (cooldown > Date.now()) {
      return { ok: false, error: 'AngelOne auto-renewal cooling down after recent failure.' };
    }
  }

  const task = (async () => {
    const res = await authenticateNonFyersBroker({
      userId,
      broker: 'ANGELONE',
      totpOverride,
    });
    if (!res.ok) {
      angelRefreshCooldownUntil.set(userId, Date.now() + 30_000);
    } else {
      angelRefreshCooldownUntil.delete(userId);
    }
    return res;
  })();

  angelRefreshInFlight.set(userId, task);
  try {
    return await task;
  } finally {
    angelRefreshInFlight.delete(userId);
  }
}

// ---------------------------------------------------------------------------
// Health & Live Funds Check (All 5 Non-Fyers Brokers)
// ---------------------------------------------------------------------------
export async function checkNonFyersHealthAndFunds(
  userId: string,
  broker: Exclude<BrokerId, 'FYERS'>,
): Promise<BrokerStatus> {
  const now = Date.now();
  const { token } = getEffectiveAccessToken(userId, broker);
  if (!token) {
    if (broker === 'ANGELONE' && envStr('ANGELONE_MPIN') && envStr('ANGELONE_TOTP_SECRET')) {
      const autoRes = await refreshAngelOneSession(userId).catch(() => ({ ok: false as const }));
      if (autoRes.ok) {
        return getNonFyersBrokerStatus(userId, broker);
      }
    }
    return getNonFyersBrokerStatus(userId, broker);
  }

  let healthy = false;
  let authFailed = false;
  let clientId: string | null = null;
  let clientName: string | null = null;

  if (broker === 'DHAN') {
    const cid = envStr('DHAN_CLIENT_ID');
    const res = await brokerHttpFetch<Record<string, unknown>>(
      userId,
      'DHAN',
      'https://api.dhan.co/v2/fundlimit',
      { headers: { 'access-token': token, 'client-id': cid } },
    );
    if (res.ok) {
      healthy = true;
      clientId = cid;
      clientName = `Dhan (${cid})`;
      const avail = Number(res.data['availabelBalance'] ?? res.data['availableBalance'] ?? 0);
      const utilized = Number(res.data['utilizedAmount'] ?? 0);
      cachedBrokerFunds.set(`${userId}:DHAN`, {
        availableBalance: avail,
        utilizedAmount: utilized,
        totalBalance: avail + utilized,
        realizedPnl: 0,
      });
    } else if (res.status === 401 || res.status === 403) {
      authFailed = true;
    }
  } else if (broker === 'ZERODHA') {
    const apiKey = envStr('ZERODHA_API_KEY');
    const authHeaders = { 'X-Kite-Version': '3', Authorization: `token ${apiKey}:${token}` };
    const [prof, margins] = await Promise.all([
      brokerHttpFetch<{ data?: { user_id?: string; user_name?: string } }>(
        userId,
        'ZERODHA',
        'https://api.kite.trade/user/profile',
        { headers: authHeaders },
      ),
      brokerHttpFetch<{ data?: { equity?: { available?: { live_balance?: number }; utilised?: { debits?: number }; net?: number } } }>(
        userId,
        'ZERODHA',
        'https://api.kite.trade/user/margins',
        { headers: authHeaders },
      ),
    ]);
    if (prof.ok) {
      healthy = true;
      clientId = prof.data.data?.user_id ?? null;
      clientName = prof.data.data?.user_name ?? null;
      if (margins.ok && margins.data.data?.equity) {
        const eq = margins.data.data.equity;
        const avail = Number(eq.available?.live_balance ?? eq.net ?? 0);
        const utilized = Number(eq.utilised?.debits ?? 0);
        cachedBrokerFunds.set(`${userId}:ZERODHA`, {
          availableBalance: avail,
          utilizedAmount: utilized,
          totalBalance: avail + utilized,
          realizedPnl: 0,
        });
      }
    } else if (prof.status === 401 || prof.status === 403 || (!margins.ok && (margins.status === 401 || margins.status === 403))) {
      authFailed = true;
    }
  } else if (broker === 'UPSTOX') {
    const authHeaders = { Accept: 'application/json', 'Api-Version': '2.0', Authorization: `Bearer ${token}` };
    const [prof, funds] = await Promise.all([
      brokerHttpFetch<{ data?: { user_id?: string; user_name?: string } }>(
        userId,
        'UPSTOX',
        'https://api.upstox.com/v2/user/profile',
        { headers: authHeaders },
      ),
      brokerHttpFetch<{ data?: { equity?: { available_margin?: number; used_margin?: number } } }>(
        userId,
        'UPSTOX',
        'https://api.upstox.com/v2/user/get-funds-and-margin',
        { headers: authHeaders },
      ),
    ]);
    if (prof.ok) {
      healthy = true;
      clientId = prof.data.data?.user_id ?? null;
      clientName = prof.data.data?.user_name ?? null;
      if (funds.ok && funds.data.data?.equity) {
        const eq = funds.data.data.equity;
        const avail = Number(eq.available_margin ?? 0);
        const utilized = Number(eq.used_margin ?? 0);
        cachedBrokerFunds.set(`${userId}:UPSTOX`, {
          availableBalance: avail,
          utilizedAmount: utilized,
          totalBalance: avail + utilized,
          realizedPnl: 0,
        });
      }
    } else if (prof.status === 401 || prof.status === 403 || (!funds.ok && (funds.status === 401 || funds.status === 403))) {
      authFailed = true;
    }
  } else if (broker === 'ANGELONE') {
    const apiKey = envStr('ANGELONE_API_KEY');
    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'X-UserType': 'USER',
      'X-SourceID': 'WEB',
      'X-ClientLocalIP': '127.0.0.1',
      'X-ClientPublicIP': '127.0.0.1',
      'X-MACAddress': '00:00:00:00:00:00',
      'X-PrivateKey': apiKey,
    };
    const rms = await brokerHttpFetch<{ data?: { net?: string | number; availablecash?: string | number; utiliseddebits?: string | number } }>(
      userId,
      'ANGELONE',
      'https://apiconnect.angelone.in/rest/secure/angelbroking/user/v1/getRMS',
      { headers: authHeaders },
    );
    if (rms.ok) {
      healthy = true;
      clientId = envStr('ANGELONE_CLIENT_CODE') || null;
      clientName = clientId ? `AngelOne (${clientId})` : null;
      const avail = Number(rms.data.data?.availablecash ?? rms.data.data?.net ?? 0);
      const utilized = Number(rms.data.data?.utiliseddebits ?? 0);
      cachedBrokerFunds.set(`${userId}:ANGELONE`, {
        availableBalance: avail,
        utilizedAmount: utilized,
        totalBalance: avail + utilized,
        realizedPnl: 0,
      });
    } else if (rms.status === 401 || rms.status === 403) {
      authFailed = true;
    }
  } else if (broker === 'FIVEPAISA') {
    const userKey = envStr('FIVEPAISA_USER_KEY');
    const clientCode = envStr('FIVEPAISA_CLIENT_CODE');
    const res = await brokerHttpFetch<{ body?: { EquityMargin?: Array<{ AvailableMargin?: number; MarginUtilized?: number }> } }>(
      userId,
      'FIVEPAISA',
      'https://Openapi.5paisa.com/VendorsAPI/Service1.svc/V4/Margin',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: { head: { key: userKey }, body: { ClientCode: clientCode } },
      },
    );
    if (res.ok) {
      healthy = true;
      clientId = clientCode;
      clientName = `5Paisa (${clientCode})`;
      const m = res.data.body?.EquityMargin?.[0];
      if (m) {
        const avail = Number(m.AvailableMargin ?? 0);
        const utilized = Number(m.MarginUtilized ?? 0);
        cachedBrokerFunds.set(`${userId}:FIVEPAISA`, {
          availableBalance: avail,
          utilizedAmount: utilized,
          totalBalance: avail + utilized,
          realizedPnl: 0,
        });
      }
    } else if (res.status === 401 || res.status === 403) {
      authFailed = true;
    }
  }

  if (authFailed) {
    markBrokerSessionExpired(userId, broker, token);
    if (broker === 'ANGELONE' && envStr('ANGELONE_MPIN') && envStr('ANGELONE_TOTP_SECRET')) {
      const autoRes = await refreshAngelOneSession(userId).catch(() => ({ ok: false as const }));
      if (autoRes.ok) {
        return getNonFyersBrokerStatus(userId, broker);
      }
    }
  }

  const existingRow = getSessionRow(userId, broker);
  const nextHealthStatus = healthy
    ? 'HEALTHY'
    : authFailed || existingRow?.health_status === 'TOKEN_EXPIRED'
      ? 'TOKEN_EXPIRED'
      : 'DEGRADED';

  db.prepare(
    `INSERT INTO broker_sessions (user_id, broker, client_id, client_name, health_status, last_health_check_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, broker) DO UPDATE SET
       client_id = COALESCE(excluded.client_id, broker_sessions.client_id),
       client_name = COALESCE(excluded.client_name, broker_sessions.client_name),
       health_status = excluded.health_status,
       last_health_check_at = excluded.last_health_check_at,
       updated_at = excluded.updated_at`,
  ).run(userId, broker, clientId, clientName, nextHealthStatus, now, now);

  return getNonFyersBrokerStatus(userId, broker);
}

// ---------------------------------------------------------------------------
// Live Order Execution (Place / Modify / Cancel / Exit All) for All 5 Brokers
// ---------------------------------------------------------------------------
export async function placeLiveNonFyersOrder(
  userId: string,
  broker: Exclude<BrokerId, 'FYERS'>,
  order: OrderRecord,
): Promise<{
  brokerOrderId?: string;
  intentStatus: OrderRecord['intentStatus'];
  status: OrderRecord['status'];
  rejectReason?: string;
}> {
  const { token } = getEffectiveAccessToken(userId, broker);
  if (!token) {
    return {
      intentStatus: 'REJECTED',
      status: 'REJECTED',
      rejectReason: `${BROKER_METADATA[broker].name} session is not authenticated.`,
    };
  }

  const tradingSymbol = stripExchangePrefix(order.symbol);

  if (broker === 'DHAN') {
    const cid = envStr('DHAN_CLIENT_ID');
    const res = await brokerHttpFetch<{ orderId?: string; orderStatus?: string }>(
      userId,
      'DHAN',
      'https://api.dhan.co/v2/orders',
      {
        method: 'POST',
        headers: { 'access-token': token, 'client-id': cid },
        body: {
          dhanClientId: cid,
          correlationId: order.orderTag.slice(0, 25),
          transactionType: order.side,
          exchangeSegment: mapDhanSegment(order),
          productType: mapDhanProduct(order.product),
          orderType: mapDhanOrderType(order.orderType),
          validity: 'DAY',
          tradingSymbol,
          quantity: order.qty,
          price: order.orderType === 'LIMIT' || order.orderType === 'SL-L' ? order.price : 0,
          triggerPrice: order.orderType === 'SL-M' || order.orderType === 'SL-L' ? order.triggerPrice : 0,
        },
      },
    );
    if (res.ok && res.data.orderId) {
      return {
        brokerOrderId: String(res.data.orderId),
        intentStatus: 'BROKER_CONFIRMED',
        status: mapNormalizedStatus(res.data.orderStatus || 'OPEN'),
      };
    }
    if (!res.ok && res.ambiguous) {
      return {
        intentStatus: 'AMBIGUOUS_RECONCILING',
        status: 'PENDING',
        rejectReason: `${res.error} — Run Reconcile before retrying.`,
      };
    }
    return { intentStatus: 'REJECTED', status: 'REJECTED', rejectReason: !res.ok ? res.error : 'No Dhan orderId returned.' };
  }

  if (broker === 'ZERODHA') {
    const apiKey = envStr('ZERODHA_API_KEY');
    const form = new URLSearchParams({
      tradingsymbol: tradingSymbol,
      exchange: mapZerodhaExchange(order),
      transaction_type: order.side,
      order_type: mapZerodhaOrderType(order.orderType),
      quantity: String(order.qty),
      product: mapZerodhaProduct(order.product, order.segment),
      validity: 'DAY',
      tag: order.orderTag.slice(0, 20),
      ...(order.orderType === 'LIMIT' || order.orderType === 'SL-L' ? { price: String(order.price) } : {}),
      ...(order.orderType === 'SL-M' || order.orderType === 'SL-L' ? { trigger_price: String(order.triggerPrice) } : {}),
    }).toString();

    const res = await brokerHttpFetch<{ data?: { order_id?: string } }>(
      userId,
      'ZERODHA',
      'https://api.kite.trade/orders/regular',
      {
        method: 'POST',
        headers: {
          'X-Kite-Version': '3',
          Authorization: `token ${apiKey}:${token}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form,
      },
    );
    if (res.ok && res.data.data?.order_id) {
      return {
        brokerOrderId: String(res.data.data.order_id),
        intentStatus: 'BROKER_CONFIRMED',
        status: 'OPEN',
      };
    }
    if (!res.ok && res.ambiguous) {
      return {
        intentStatus: 'AMBIGUOUS_RECONCILING',
        status: 'PENDING',
        rejectReason: `${res.error} — Run Reconcile before retrying.`,
      };
    }
    return { intentStatus: 'REJECTED', status: 'REJECTED', rejectReason: !res.ok ? res.error : 'No Kite order_id returned.' };
  }

  if (broker === 'UPSTOX') {
    const res = await brokerHttpFetch<{ data?: { order_id?: string } }>(
      userId,
      'UPSTOX',
      'https://api-hft.upstox.com/v2/order/place',
      {
        method: 'POST',
          headers: {
            Accept: 'application/json',
            'Api-Version': '2.0',
            Authorization: `Bearer ${token}`,
          },
          body: {
            quantity: order.qty,
            product: mapUpstoxProduct(order.product),
            validity: 'DAY',
            price: order.orderType === 'LIMIT' || order.orderType === 'SL-L' ? order.price : 0,
            tag: order.orderTag.slice(0, 20),
            instrument_token:
              resolveUpstoxInstrumentKey(order.symbol) ?? `${mapDhanSegment(order)}|${tradingSymbol}`,
            order_type: mapUpstoxOrderType(order.orderType),
            transaction_type: order.side,
            disclosed_quantity: 0,
            trigger_price: order.orderType === 'SL-M' || order.orderType === 'SL-L' ? order.triggerPrice : 0,
            is_amo: false,
          },
      },
    );
    if (res.ok && res.data.data?.order_id) {
      return {
        brokerOrderId: String(res.data.data.order_id),
        intentStatus: 'BROKER_CONFIRMED',
        status: 'OPEN',
      };
    }
    if (!res.ok && res.ambiguous) {
      return {
        intentStatus: 'AMBIGUOUS_RECONCILING',
        status: 'PENDING',
        rejectReason: `${res.error} — Run Reconcile before retrying.`,
      };
    }
    return { intentStatus: 'REJECTED', status: 'REJECTED', rejectReason: !res.ok ? res.error : 'No Upstox order_id returned.' };
  }

  if (broker === 'ANGELONE') {
    const apiKey = envStr('ANGELONE_API_KEY');
    const res = await brokerHttpFetch<{ data?: { orderid?: string } }>(
      userId,
      'ANGELONE',
      'https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/placeOrder',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-UserType': 'USER',
          'X-SourceID': 'WEB',
          'X-ClientLocalIP': '127.0.0.1',
          'X-ClientPublicIP': '127.0.0.1',
          'X-MACAddress': '00:00:00:00:00:00',
          'X-PrivateKey': apiKey,
        },
        body: {
          variety: 'NORMAL',
          tradingsymbol: tradingSymbol,
          exchange: mapAngelExchange(order),
          transactiontype: order.side,
          ordertype: mapAngelOrderType(order.orderType),
          producttype: mapAngelProduct(order.product, order.segment),
          duration: 'DAY',
          price: String(order.orderType === 'LIMIT' || order.orderType === 'SL-L' ? order.price : 0),
          triggerprice: String(order.orderType === 'SL-M' || order.orderType === 'SL-L' ? order.triggerPrice : 0),
          quantity: String(order.qty),
          ordertag: order.orderTag.slice(0, 20),
        },
      },
    );
    if (res.ok && res.data.data?.orderid) {
      return {
        brokerOrderId: String(res.data.data.orderid),
        intentStatus: 'BROKER_CONFIRMED',
        status: 'OPEN',
      };
    }
    if (!res.ok && res.ambiguous) {
      return {
        intentStatus: 'AMBIGUOUS_RECONCILING',
        status: 'PENDING',
        rejectReason: `${res.error} — Run Reconcile before retrying.`,
      };
    }
    return { intentStatus: 'REJECTED', status: 'REJECTED', rejectReason: !res.ok ? res.error : 'No AngelOne orderid returned.' };
  }

  // 5PAISA
  const userKey = envStr('FIVEPAISA_USER_KEY');
  const clientCode = envStr('FIVEPAISA_CLIENT_CODE');
  const res = await brokerHttpFetch<{ body?: { BrokerOrderId?: number | string; Message?: string } }>(
    userId,
    'FIVEPAISA',
    'https://Openapi.5paisa.com/VendorsAPI/Service1.svc/V1/PlaceOrderRequest',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: {
        head: { key: userKey },
        body: {
          ClientCode: clientCode,
          OrderType: order.side === 'BUY' ? 'B' : 'S',
          Exchange: order.exchange === 'BSE' ? 'B' : 'N',
          ExchangeType: order.segment === 'FO' ? 'D' : 'C',
          ScripData: tradingSymbol,
          Price: order.orderType === 'LIMIT' || order.orderType === 'SL-L' ? order.price : 0,
          Qty: order.qty,
          StopLossPrice: order.orderType === 'SL-M' || order.orderType === 'SL-L' ? order.triggerPrice : 0,
          IsIntraday: order.product === 'INTRADAY',
          RemoteOrderID: order.orderTag.slice(0, 20),
        },
      },
    },
  );
  if (res.ok && res.data.body?.BrokerOrderId) {
    return {
      brokerOrderId: String(res.data.body.BrokerOrderId),
      intentStatus: 'BROKER_CONFIRMED',
      status: 'OPEN',
    };
  }
  if (!res.ok && res.ambiguous) {
    return {
      intentStatus: 'AMBIGUOUS_RECONCILING',
      status: 'PENDING',
      rejectReason: `${res.error} — Run Reconcile before retrying.`,
    };
  }
  return {
    intentStatus: 'REJECTED',
    status: 'REJECTED',
    rejectReason: !res.ok ? res.error : res.data.body?.Message || 'No 5Paisa BrokerOrderId returned.',
  };
}

export async function modifyLiveNonFyersOrder(
  userId: string,
  broker: Exclude<BrokerId, 'FYERS'>,
  brokerOrderId: string,
  updates: { qty?: number; price?: number; triggerPrice?: number; orderType: OrderRecord['orderType'] },
): Promise<{ ok: boolean; error?: string }> {
  const { token } = getEffectiveAccessToken(userId, broker);
  if (!token) return { ok: false, error: `${BROKER_METADATA[broker].name} session not authenticated.` };

  if (broker === 'DHAN') {
    const cid = envStr('DHAN_CLIENT_ID');
    const res = await brokerHttpFetch(userId, 'DHAN', `https://api.dhan.co/v2/orders/${encodeURIComponent(brokerOrderId)}`, {
      method: 'PUT',
      headers: { 'access-token': token, 'client-id': cid },
      body: {
        dhanClientId: cid,
        orderId: brokerOrderId,
        orderType: mapDhanOrderType(updates.orderType),
        quantity: updates.qty,
        price: updates.price ?? 0,
        triggerPrice: updates.triggerPrice ?? 0,
        validity: 'DAY',
      },
    });
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  if (broker === 'ZERODHA') {
    const apiKey = envStr('ZERODHA_API_KEY');
    const form = new URLSearchParams({
      order_type: mapZerodhaOrderType(updates.orderType),
      ...(updates.qty !== undefined ? { quantity: String(updates.qty) } : {}),
      ...(updates.price !== undefined ? { price: String(updates.price) } : {}),
      ...(updates.triggerPrice !== undefined ? { trigger_price: String(updates.triggerPrice) } : {}),
      validity: 'DAY',
    }).toString();
    const res = await brokerHttpFetch(
      userId,
      'ZERODHA',
      `https://api.kite.trade/orders/regular/${encodeURIComponent(brokerOrderId)}`,
      {
        method: 'PUT',
        headers: {
          'X-Kite-Version': '3',
          Authorization: `token ${apiKey}:${token}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form,
      },
    );
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  if (broker === 'UPSTOX') {
    const res = await brokerHttpFetch(userId, 'UPSTOX', 'https://api-hft.upstox.com/v2/order/modify', {
      method: 'PUT',
      headers: { Accept: 'application/json', 'Api-Version': '2.0', Authorization: `Bearer ${token}` },
      body: {
        order_id: brokerOrderId,
        order_type: mapUpstoxOrderType(updates.orderType),
        quantity: updates.qty,
        disclosed_quantity: 0,
        price: updates.price ?? 0,
        trigger_price: updates.triggerPrice ?? 0,
        validity: 'DAY',
      },
    });
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  if (broker === 'ANGELONE') {
    const apiKey = envStr('ANGELONE_API_KEY');
    const res = await brokerHttpFetch(
      userId,
      'ANGELONE',
      'https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/modifyOrder',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-UserType': 'USER',
          'X-SourceID': 'WEB',
          'X-ClientLocalIP': '127.0.0.1',
          'X-ClientPublicIP': '127.0.0.1',
          'X-MACAddress': '00:00:00:00:00:00',
          'X-PrivateKey': apiKey,
        },
        body: {
          variety: 'NORMAL',
          orderid: brokerOrderId,
          ordertype: mapAngelOrderType(updates.orderType),
          quantity: String(updates.qty ?? 0),
          price: String(updates.price ?? 0),
          triggerprice: String(updates.triggerPrice ?? 0),
          duration: 'DAY',
        },
      },
    );
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  // 5PAISA
  const userKey = envStr('FIVEPAISA_USER_KEY');
  const clientCode = envStr('FIVEPAISA_CLIENT_CODE');
  const res = await brokerHttpFetch(
    userId,
    'FIVEPAISA',
    'https://Openapi.5paisa.com/VendorsAPI/Service1.svc/V1/ModifyOrderRequest',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: {
        head: { key: userKey },
        body: {
          ClientCode: clientCode,
          ExchOrderID: brokerOrderId,
          Price: updates.price ?? 0,
          Qty: updates.qty ?? 0,
          StopLossPrice: updates.triggerPrice ?? 0,
        },
      },
    },
  );
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

export async function cancelLiveNonFyersOrder(
  userId: string,
  broker: Exclude<BrokerId, 'FYERS'>,
  brokerOrderId: string,
): Promise<{ ok: boolean; error?: string }> {
  const { token } = getEffectiveAccessToken(userId, broker);
  if (!token) return { ok: false, error: `${BROKER_METADATA[broker].name} session not authenticated.` };

  if (broker === 'DHAN') {
    const cid = envStr('DHAN_CLIENT_ID');
    const res = await brokerHttpFetch(
      userId,
      'DHAN',
      `https://api.dhan.co/v2/orders/${encodeURIComponent(brokerOrderId)}`,
      { method: 'DELETE', headers: { 'access-token': token, 'client-id': cid } },
    );
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  if (broker === 'ZERODHA') {
    const apiKey = envStr('ZERODHA_API_KEY');
    const res = await brokerHttpFetch(
      userId,
      'ZERODHA',
      `https://api.kite.trade/orders/regular/${encodeURIComponent(brokerOrderId)}`,
      { method: 'DELETE', headers: { 'X-Kite-Version': '3', Authorization: `token ${apiKey}:${token}` } },
    );
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  if (broker === 'UPSTOX') {
    const res = await brokerHttpFetch(
      userId,
      'UPSTOX',
      `https://api-hft.upstox.com/v2/order/cancel?order_id=${encodeURIComponent(brokerOrderId)}`,
      { method: 'DELETE', headers: { Accept: 'application/json', 'Api-Version': '2.0', Authorization: `Bearer ${token}` } },
    );
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  if (broker === 'ANGELONE') {
    const apiKey = envStr('ANGELONE_API_KEY');
    const res = await brokerHttpFetch(
      userId,
      'ANGELONE',
      'https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/cancelOrder',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-UserType': 'USER',
          'X-SourceID': 'WEB',
          'X-ClientLocalIP': '127.0.0.1',
          'X-ClientPublicIP': '127.0.0.1',
          'X-MACAddress': '00:00:00:00:00:00',
          'X-PrivateKey': apiKey,
        },
        body: { variety: 'NORMAL', orderid: brokerOrderId },
      },
    );
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  }

  const userKey = envStr('FIVEPAISA_USER_KEY');
  const clientCode = envStr('FIVEPAISA_CLIENT_CODE');
  const res = await brokerHttpFetch(
    userId,
    'FIVEPAISA',
    'https://Openapi.5paisa.com/VendorsAPI/Service1.svc/V1/CancelOrderRequest',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: { head: { key: userKey }, body: { ClientCode: clientCode, ExchOrderID: brokerOrderId } },
    },
  );
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

// ---------------------------------------------------------------------------
// Live State Reconciliation (Orderbook + Positions) for All 5 Non-Fyers Brokers
// ---------------------------------------------------------------------------
export async function reconcileNonFyersLiveState(
  userId: string,
  broker: Exclude<BrokerId, 'FYERS'>,
): Promise<{
  ok: boolean;
  reconciledOrders: number;
  reconciledPositions: number;
  reconciledTrades: number;
  fillDeltas?: Array<{
    orderId: string;
    symbol: string;
    bracketGroupId: string;
    bracketRole: OrderRecord['bracketRole'];
    deltaQty: number;
    fillPrice: number;
  }>;
  error?: string;
}> {
  const { token } = getEffectiveAccessToken(userId, broker);
  if (!token) {
    return {
      ok: false,
      reconciledOrders: 0,
      reconciledPositions: 0,
      reconciledTrades: 0,
      error: `${BROKER_METADATA[broker].name} is not connected.`,
    };
  }

  const now = Date.now();
  let rawOrders: Array<Record<string, unknown>> = [];
  let rawPositions: Array<Record<string, unknown>> = [];
  let reconciledTrades = 0;

  if (broker === 'DHAN') {
    const cid = envStr('DHAN_CLIENT_ID');
    const headers = { 'access-token': token, 'client-id': cid };
    const [oRes, pRes] = await Promise.all([
      brokerHttpFetch<Array<Record<string, unknown>>>(userId, 'DHAN', 'https://api.dhan.co/v2/orders', { headers }),
      brokerHttpFetch<Array<Record<string, unknown>>>(userId, 'DHAN', 'https://api.dhan.co/v2/positions', { headers }),
    ]);
    if (!oRes.ok && !pRes.ok) {
      return { ok: false, reconciledOrders: 0, reconciledPositions: 0, reconciledTrades: 0, error: oRes.error };
    }
    if (oRes.ok && Array.isArray(oRes.data)) rawOrders = oRes.data;
    if (pRes.ok && Array.isArray(pRes.data)) rawPositions = pRes.data;
  } else if (broker === 'ZERODHA') {
    const apiKey = envStr('ZERODHA_API_KEY');
    const headers = { 'X-Kite-Version': '3', Authorization: `token ${apiKey}:${token}` };
    const [oRes, pRes] = await Promise.all([
      brokerHttpFetch<{ data?: Array<Record<string, unknown>> }>(userId, 'ZERODHA', 'https://api.kite.trade/orders', { headers }),
      brokerHttpFetch<{ data?: { net?: Array<Record<string, unknown>> } }>(userId, 'ZERODHA', 'https://api.kite.trade/positions', { headers }),
    ]);
    if (!oRes.ok && !pRes.ok) {
      return { ok: false, reconciledOrders: 0, reconciledPositions: 0, reconciledTrades: 0, error: oRes.error };
    }
    if (oRes.ok && Array.isArray(oRes.data.data)) rawOrders = oRes.data.data;
    if (pRes.ok && Array.isArray(pRes.data.data?.net)) rawPositions = pRes.data.data.net;
  } else if (broker === 'UPSTOX') {
    const headers = { Accept: 'application/json', 'Api-Version': '2.0', Authorization: `Bearer ${token}` };
    const [oRes, pRes, tRes] = await Promise.all([
      brokerHttpFetch<{ data?: Array<Record<string, unknown>> }>(userId, 'UPSTOX', 'https://api.upstox.com/v2/order/retrieve-all', { headers }),
      brokerHttpFetch<{ data?: Array<Record<string, unknown>> }>(userId, 'UPSTOX', 'https://api.upstox.com/v2/portfolio/short-term-positions', { headers }),
      brokerHttpFetch<{ data?: Array<Record<string, unknown>> }>(userId, 'UPSTOX', 'https://api.upstox.com/v2/order/trades/get-trades-for-day', { headers }),
    ]);
    if (!oRes.ok && !pRes.ok) {
      return { ok: false, reconciledOrders: 0, reconciledPositions: 0, reconciledTrades: 0, error: oRes.error };
    }
    if (oRes.ok && Array.isArray(oRes.data.data)) rawOrders = oRes.data.data;
    if (pRes.ok && Array.isArray(pRes.data.data)) rawPositions = pRes.data.data;
    if (tRes.ok && Array.isArray(tRes.data.data)) {
      for (const bt of tRes.data.data) {
        const tradeId = String(bt['trade_id'] ?? bt['exchange_order_id'] ?? '');
        const orderId = String(bt['order_id'] ?? '');
        const instToken = String(bt['instrument_token'] ?? '');
        const rawSym = String(bt['trading_symbol'] ?? bt['tradingsymbol'] ?? '');
        const exchRaw = String(bt['exchange'] ?? 'NSE').toUpperCase();
        const exchange: OrderRecord['exchange'] = exchRaw.includes('B') && !exchRaw.includes('N') ? 'BSE' : 'NSE';
        const mappedSym =
          (instToken ? resolveSymbolFromUpstoxKey(instToken) : null) ||
          (rawSym.includes(':') ? rawSym : rawSym ? `${exchange}:${rawSym}` : '');
        if (mappedSym && instToken) {
          registerUpstoxInstrumentKey(mappedSym, instToken);
        }
        const qty = Number(bt['quantity'] ?? 0);
        const price = Number(bt['average_price'] ?? bt['price'] ?? 0);
        if (!tradeId || !mappedSym || !(qty > 0)) continue;
        const side = String(bt['transaction_type'] ?? 'BUY').toUpperCase().startsWith('S') ? 'SELL' : 'BUY';
        const productRaw = String(bt['product'] ?? 'I').toUpperCase();
        const product = productRaw === 'I' || productRaw.includes('INTRA') ? 'INTRADAY' : 'MARGIN';
        const executedAt =
          typeof bt['exchange_timestamp'] === 'string' && Number.isFinite(Date.parse(bt['exchange_timestamp']))
            ? Date.parse(bt['exchange_timestamp'])
            : now;
        db.prepare(
          `INSERT OR IGNORE INTO trades (
             id, user_id, mode, order_id, broker_trade_id, symbol, exchange, side, product, qty, price, slippage, charges, executed_at
           ) VALUES (?, ?, 'LIVE', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`,
        ).run(
          `trd-upstox-${tradeId}`,
          userId,
          orderId || `upstox-${tradeId}`,
          tradeId,
          mappedSym,
          exchange,
          side,
          product,
          qty,
          price,
          executedAt,
        );
        reconciledTrades++;
      }
    }
  } else if (broker === 'ANGELONE') {
    const apiKey = envStr('ANGELONE_API_KEY');
    const headers = {
      Authorization: `Bearer ${token}`,
      'X-UserType': 'USER',
      'X-SourceID': 'WEB',
      'X-ClientLocalIP': '127.0.0.1',
      'X-ClientPublicIP': '127.0.0.1',
      'X-MACAddress': '00:00:00:00:00:00',
      'X-PrivateKey': apiKey,
    };
    const [oRes, pRes] = await Promise.all([
      brokerHttpFetch<{ data?: Array<Record<string, unknown>> }>(
        userId,
        'ANGELONE',
        'https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/getOrderBook',
        { headers },
      ),
      brokerHttpFetch<{ data?: Array<Record<string, unknown>> }>(
        userId,
        'ANGELONE',
        'https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/getPosition',
        { headers },
      ),
    ]);
    if (!oRes.ok && !pRes.ok) {
      return { ok: false, reconciledOrders: 0, reconciledPositions: 0, reconciledTrades: 0, error: oRes.error };
    }
    if (oRes.ok && Array.isArray(oRes.data.data)) rawOrders = oRes.data.data;
    if (pRes.ok && Array.isArray(pRes.data.data)) rawPositions = pRes.data.data;
  } else if (broker === 'FIVEPAISA') {
    const userKey = envStr('FIVEPAISA_USER_KEY');
    const clientCode = envStr('FIVEPAISA_CLIENT_CODE');
    const headers = { Authorization: `Bearer ${token}` };
    const body = { head: { key: userKey }, body: { ClientCode: clientCode } };
    const [oRes, pRes] = await Promise.all([
      brokerHttpFetch<{ body?: { OrderBookDetail?: Array<Record<string, unknown>> } }>(
        userId,
        'FIVEPAISA',
        'https://Openapi.5paisa.com/VendorsAPI/Service1.svc/V3/OrderBook',
        { method: 'POST', headers, body },
      ),
      brokerHttpFetch<{ body?: { NetPositionDetail?: Array<Record<string, unknown>> } }>(
        userId,
        'FIVEPAISA',
        'https://Openapi.5paisa.com/VendorsAPI/Service1.svc/V4/NetPositionNetWise',
        { method: 'POST', headers, body },
      ),
    ]);
    if (!oRes.ok && !pRes.ok) {
      return { ok: false, reconciledOrders: 0, reconciledPositions: 0, reconciledTrades: 0, error: oRes.error };
    }
    if (oRes.ok && Array.isArray(oRes.data.body?.OrderBookDetail)) rawOrders = oRes.data.body.OrderBookDetail;
    if (pRes.ok && Array.isArray(pRes.data.body?.NetPositionDetail)) rawPositions = pRes.data.body.NetPositionDetail;
  }

  let reconciledOrders = 0;
  const fillDeltas: Array<{
    orderId: string;
    symbol: string;
    bracketGroupId: string;
    bracketRole: OrderRecord['bracketRole'];
    deltaQty: number;
    fillPrice: number;
  }> = [];
  for (const bo of rawOrders) {
    const brokerId = String(
      bo['orderId'] ?? bo['order_id'] ?? bo['orderid'] ?? bo['BrokerOrderId'] ?? '',
    );
    if (!brokerId) continue;
    const tag = String(
      bo['correlationId'] ?? bo['tag'] ?? bo['ordertag'] ?? bo['RemoteOrderID'] ?? `${broker.slice(0, 2)}${brokerId.slice(-10)}`,
    );
    const rawSym = String(bo['trading_symbol'] ?? bo['tradingSymbol'] ?? bo['tradingsymbol'] ?? bo['ScripName'] ?? '');
    const instToken = String(bo['instrument_token'] ?? '');
    const exchRaw = String(bo['exchange'] ?? bo['exchangeSegment'] ?? 'NSE').toUpperCase();
    const exchange: OrderRecord['exchange'] = exchRaw.includes('B') && !exchRaw.includes('N') ? 'BSE' : 'NSE';
    const symbol =
      (instToken ? resolveSymbolFromUpstoxKey(instToken) : null) ||
      (rawSym.includes(':') ? rawSym : `${exchange}:${rawSym}`);
    if (broker === 'UPSTOX' && symbol && instToken) {
      registerUpstoxInstrumentKey(symbol, instToken);
    }
    const inst = getInstrument(symbol);
    const status = mapNormalizedStatus(
      String(bo['orderStatus'] ?? bo['status'] ?? bo['orderstatus'] ?? bo['OrderStatus'] ?? 'OPEN'),
    );
    const qty = Number(bo['quantity'] ?? bo['Qty'] ?? 0);
    const filledQty = Number(bo['filledQty'] ?? bo['filled_quantity'] ?? bo['filledshares'] ?? 0);
    const avgPrice = Number(bo['averageTradedPrice'] ?? bo['average_price'] ?? bo['averageprice'] ?? 0);

    const existing = db
      .prepare(
        `SELECT id, filled_qty, bracket_group_id, bracket_role, symbol FROM orders WHERE user_id = ? AND (broker_order_id = ? OR order_tag = ?)`,
      )
      .get(userId, brokerId, tag) as
      | {
          id: string;
          filled_qty: number;
          bracket_group_id: string | null;
          bracket_role: OrderRecord['bracketRole'];
          symbol: string;
        }
      | undefined;

    if (existing) {
      const prevFilled = Number(existing.filled_qty || 0);
      db.prepare(
        `UPDATE orders
         SET broker_order_id = ?, filled_qty = ?, avg_fill_price = ?, status = ?,
             intent_status = 'BROKER_CONFIRMED', updated_at = ?
         WHERE id = ?`,
      ).run(brokerId, filledQty, avgPrice, status, now, existing.id);
      if (existing.bracket_group_id && filledQty > prevFilled) {
        fillDeltas.push({
          orderId: existing.id,
          symbol: existing.symbol || symbol,
          bracketGroupId: existing.bracket_group_id,
          bracketRole: existing.bracket_role,
          deltaQty: filledQty - prevFilled,
          fillPrice: avgPrice,
        });
      }
    } else if (rawSym) {
      db.prepare(
        `INSERT OR IGNORE INTO orders (
           id, user_id, mode, order_tag, broker_order_id, symbol, exchange, segment,
           side, order_type, product, qty, filled_qty, price, trigger_price, avg_fill_price,
           intent_status, status, slice_index, slice_total, source, created_at, updated_at
         ) VALUES (?, ?, 'LIVE', ?, ?, ?, ?, ?, ?, 'LIMIT', 'INTRADAY', ?, ?, ?, 0, ?, 'BROKER_CONFIRMED', ?, 1, 1, 'MANUAL', ?, ?)`,
      ).run(
        `ord-${crypto.randomUUID()}`,
        userId,
        tag,
        brokerId,
        symbol,
        exchange,
        inst?.segment ?? (rawSym.endsWith('CE') || rawSym.endsWith('PE') || rawSym.endsWith('FUT') ? 'FO' : 'CM'),
        String(bo['transactionType'] ?? bo['transaction_type'] ?? bo['transactiontype'] ?? 'BUY')
          .toUpperCase()
          .startsWith('S')
          ? 'SELL'
          : 'BUY',
        qty,
        filledQty,
        Number(bo['price'] ?? 0),
        avgPrice,
        status,
        now,
        now,
      );
    }
    reconciledOrders++;
  }

  let reconciledPositions = 0;
  for (const bp of rawPositions) {
    const rawSym = String(bp['trading_symbol'] ?? bp['tradingSymbol'] ?? bp['tradingsymbol'] ?? bp['ScripName'] ?? '');
    const instToken = String(bp['instrument_token'] ?? '');
    if (!rawSym) continue;
    const exchRaw = String(bp['exchange'] ?? bp['exchangeSegment'] ?? 'NSE').toUpperCase();
    const exchange: OrderRecord['exchange'] = exchRaw.includes('B') && !exchRaw.includes('N') ? 'BSE' : 'NSE';
    const symbol =
      (instToken ? resolveSymbolFromUpstoxKey(instToken) : null) ||
      (rawSym.includes(':') ? rawSym : `${exchange}:${rawSym}`);
    if (broker === 'UPSTOX' && symbol && instToken) {
      registerUpstoxInstrumentKey(symbol, instToken);
    }
    const productRaw = String(bp['productType'] ?? bp['product'] ?? bp['producttype'] ?? 'INTRADAY').toUpperCase();
    const product = productRaw.includes('INTRA') || productRaw === 'MIS' || productRaw === 'I' ? 'INTRADAY' : 'MARGIN';
    const netQty = Number(bp['netQty'] ?? bp['quantity'] ?? bp['netqty'] ?? bp['NetQty'] ?? 0);
    const buyQty = Number(bp['buyQty'] ?? bp['buy_quantity'] ?? bp['buyqty'] ?? 0);
    const sellQty = Number(bp['sellQty'] ?? bp['sell_quantity'] ?? bp['sellqty'] ?? 0);
    const avgPrice = Number(bp['costPrice'] ?? bp['average_price'] ?? bp['avgnetprice'] ?? bp['BuyAvgRate'] ?? 0);
    const ltp = Number(bp['ltp'] ?? bp['last_price'] ?? bp['LTP'] ?? avgPrice);
    const realized = Number(bp['realizedProfit'] ?? bp['realised'] ?? bp['realisedpnl'] ?? bp['BookedPL'] ?? 0);
    const unrealized = Number(bp['unrealizedProfit'] ?? bp['unrealised'] ?? bp['unrealisedpnl'] ?? bp['MTOM'] ?? 0);

    db.prepare(
      `INSERT INTO positions (
         id, user_id, mode, symbol, exchange, segment, product, net_qty, buy_qty, sell_qty,
         avg_price, ltp, realized_pnl, unrealized_pnl, day_mtm, margin_used, state_source, updated_at
       ) VALUES (?, ?, 'LIVE', ?, ?, 'FO', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'BROKER_CONFIRMED', ?)
       ON CONFLICT(user_id, mode, symbol, product) DO UPDATE SET
         net_qty = excluded.net_qty,
         buy_qty = excluded.buy_qty,
         sell_qty = excluded.sell_qty,
         avg_price = excluded.avg_price,
         ltp = excluded.ltp,
         realized_pnl = excluded.realized_pnl,
         unrealized_pnl = excluded.unrealized_pnl,
         day_mtm = excluded.day_mtm,
         state_source = 'BROKER_CONFIRMED',
         updated_at = excluded.updated_at`,
    ).run(
      `pos-${crypto.randomUUID()}`,
      userId,
      symbol,
      exchange,
      product,
      netQty,
      buyQty,
      sellQty,
      avgPrice,
      ltp,
      realized,
      unrealized,
      realized + unrealized,
      now,
    );
    reconciledPositions++;
  }

  await checkNonFyersHealthAndFunds(userId, broker);
  db.prepare(
    `UPDATE broker_sessions SET last_reconciled_at = ?, updated_at = ? WHERE user_id = ? AND broker = ?`,
  ).run(now, now, userId, broker);

  appendAuditLog({
    userId,
    mode: 'LIVE',
    eventType: 'BROKER_RECONCILED',
    summary: `Reconciled ${BROKER_METADATA[broker].name} live state: ${reconciledOrders} orders, ${reconciledPositions} positions, ${reconciledTrades} trades.`,
  });

  return { ok: true, reconciledOrders, reconciledPositions, reconciledTrades, fillDeltas };
}
