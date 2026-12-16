import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import type {
  BrokerStatus,
  CandleBar,
  Instrument,
  OptionChainResponse,
  OptionChainRow,
  OrderRecord,
  PositionRecord,
  QuoteTick,
  TradeRecord,
} from '../shared/types.ts';
import { decryptSecret, encryptSecret, maskCredential, sha256Hex } from './crypto.ts';
import { appendAuditLog, db } from './db.ts';
import {
  getBrokerCredentialModes,
  getBrokerEnvChecks,
  getBrokerRedirectUriSource,
  getFyersRedirectUri,
} from './oauthHelpers.ts';
import {
  clearEnvTokenRejection,
  isEnvTokenRejected,
  markBrokerSessionExpired,
} from './tokenState.ts';
import {
  ensureLiveMcxFrontMonthFutures,
  getInstrument,
  UNDERLYINGS,
  updateUnderlyingExpiries,
  upsertInstruments,
} from './symbolMaster.ts';

const ENV_FILE_PATH = path.resolve(process.cwd(), '.env');
let lastEnvMtimeMs = 0;

function syncDotEnvIfUpdated(): void {
  try {
    if (!fs.existsSync(ENV_FILE_PATH)) return;
    const stat = fs.statSync(ENV_FILE_PATH);
    if (stat.mtimeMs > lastEnvMtimeMs) {
      lastEnvMtimeMs = stat.mtimeMs;
      dotenv.config({ path: ENV_FILE_PATH, override: true });
    }
  } catch {
    // Non-fatal
  }
}

const FYERS_API_BASE = 'https://api-t1.fyers.in/api/v3';
const FYERS_DATA_BASE = 'https://api-t1.fyers.in/data';

// Fyers enforces strict rate limits: 10 req/sec, 200 req/min
class FyersRateLimiter {
  private secTimestamps: number[] = [];
  private minTimestamps: number[] = [];

  private prune(now: number): void {
    this.secTimestamps = this.secTimestamps.filter((t) => now - t < 1000);
    this.minTimestamps = this.minTimestamps.filter((t) => now - t < 60_000);
  }

  canConsume(): boolean {
    const now = Date.now();
    this.prune(now);
    return this.secTimestamps.length < 9 && this.minTimestamps.length < 185;
  }

  consume(): void {
    const now = Date.now();
    this.prune(now);
    this.secTimestamps.push(now);
    this.minTimestamps.push(now);
  }

  getHeadroom(): { secRemaining: number; minRemaining: number } {
    const now = Date.now();
    this.prune(now);
    return {
      secRemaining: Math.max(0, 10 - this.secTimestamps.length),
      minRemaining: Math.max(0, 200 - this.minTimestamps.length),
    };
  }
}

const userRateLimiters = new Map<string, FyersRateLimiter>();

function getLimiter(userId: string): FyersRateLimiter {
  let lim = userRateLimiters.get(userId);
  if (!lim) {
    lim = new FyersRateLimiter();
    userRateLimiters.set(userId, lim);
  }
  return lim;
}

interface StoredBrokerRow {
  user_id: string;
  app_id_enc: string | null;
  secret_id_enc: string | null;
  access_token_enc: string | null;
  refresh_token_enc: string | null;
  pin_enc: string | null;
  token_expires_at: number | null;
  client_id: string | null;
  client_name: string | null;
  static_ip_note: string;
  last_reconciled_at: number | null;
  last_health_check_at: number | null;
  health_status: string;
}

interface ResolvedFyersCredentials {
  appId: string;
  secretId: string;
  source: 'USER_VAULT' | 'ENV';
  accessToken: string | null;
  refreshToken: string | null;
  pin: string | null;
  tokenExpiresAt: number | null;
  row: StoredBrokerRow | undefined;
}

const fyersRefreshInFlight = new Map<
  string,
  Promise<{ ok: true; clientId: string; clientName: string } | { ok: false; error: string }>
>();
const fyersRefreshCooldownUntil = new Map<string, number>();

/**
 * Fyers access tokens expire daily at 06:00 IST (00:30 UTC).
 */
export function computeNextFyersTokenExpiry(): number {
  const now = new Date();
  const nextExpiry = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 30, 0, 0),
  );
  if (nextExpiry.getTime() <= now.getTime()) {
    nextExpiry.setUTCDate(nextExpiry.getUTCDate() + 1);
  }
  return nextExpiry.getTime();
}

export function getResolvedFyersCredentials(userId: string): ResolvedFyersCredentials | null {
  syncDotEnvIfUpdated();
  const row = db
    .prepare(`SELECT * FROM broker_connections WHERE user_id = ?`)
    .get(userId) as StoredBrokerRow | undefined;

  const vaultAppId = decryptSecret(row?.app_id_enc);
  const vaultSecretId = decryptSecret(row?.secret_id_enc);
  const accessToken = decryptSecret(row?.access_token_enc);
  const storedRefreshToken = decryptSecret(row?.refresh_token_enc);
  const storedPin = decryptSecret(row?.pin_enc);
  const isStoredExpired = Boolean(
    row?.health_status === 'TOKEN_EXPIRED' ||
      (row?.token_expires_at && row.token_expires_at <= Date.now()),
  );

  const envAppId = process.env['FYERS_APP_ID']?.trim();
  const envSecretId =
    process.env['FYERS_SECRET_ID']?.trim() ||
    process.env['FYERS_SECRET_KEY']?.trim() ||
    process.env['FYERS_APP_SECRET']?.trim() ||
    process.env['FYERS_CLIENT_SECRET']?.trim() ||
    '';
  const rawEnvAccessToken = process.env['FYERS_ACCESS_TOKEN']?.trim() || null;
  const envAccessToken =
    rawEnvAccessToken && !isEnvTokenRejected(userId, 'FYERS', rawEnvAccessToken)
      ? rawEnvAccessToken
      : null;
  const envRefreshToken = process.env['FYERS_REFRESH_TOKEN']?.trim() || null;
  const envPin = process.env['FYERS_PIN']?.trim() || null;

  const effectiveToken = !isStoredExpired && accessToken ? accessToken : envAccessToken;
  const effectiveExpiresAt =
    !isStoredExpired && accessToken ? (row?.token_expires_at ?? null) : null;
  const effectiveRefreshToken = storedRefreshToken || envRefreshToken;
  const effectivePin = storedPin || envPin;

  if (vaultAppId && (vaultSecretId || effectiveToken || effectiveRefreshToken)) {
    return {
      appId: vaultAppId,
      secretId: vaultSecretId || envSecretId,
      source: 'USER_VAULT',
      accessToken: effectiveToken,
      refreshToken: effectiveRefreshToken,
      pin: effectivePin,
      tokenExpiresAt: effectiveExpiresAt,
      row,
    };
  }

  if (envAppId && (envSecretId || effectiveToken || effectiveRefreshToken)) {
    return {
      appId: envAppId,
      secretId: envSecretId,
      source: 'ENV',
      accessToken: effectiveToken,
      refreshToken: effectiveRefreshToken,
      pin: effectivePin,
      tokenExpiresAt: effectiveExpiresAt,
      row,
    };
  }

  return null;
}

export function saveUserFyersCredentials(params: {
  userId: string;
  appId: string;
  secretId?: string;
  staticIpNote?: string;
}): void {
  const existing = db
    .prepare(`SELECT app_id_enc, secret_id_enc FROM broker_connections WHERE user_id = ?`)
    .get(params.userId) as { app_id_enc: string | null; secret_id_enc: string | null } | undefined;

  const appIdEnc = encryptSecret(params.appId.trim());
  const secretIdEnc =
    params.secretId && params.secretId.trim().length > 0
      ? encryptSecret(params.secretId.trim())
      : (existing?.secret_id_enc ?? null);

  const now = Date.now();
  db.prepare(
    `INSERT INTO broker_connections (user_id, broker, app_id_enc, secret_id_enc, static_ip_note, health_status, updated_at)
     VALUES (?, 'FYERS', ?, ?, ?, 'DISCONNECTED', ?)
     ON CONFLICT(user_id) DO UPDATE SET
       app_id_enc = excluded.app_id_enc,
       secret_id_enc = excluded.secret_id_enc,
       static_ip_note = excluded.static_ip_note,
       updated_at = excluded.updated_at`,
  ).run(params.userId, appIdEnc, secretIdEnc, (params.staticIpNote ?? '').trim().slice(0, 120), now);

  appendAuditLog({
    userId: params.userId,
    mode: 'SYSTEM',
    eventType: 'BROKER_CREDENTIALS_SAVED',
    summary: `Saved encrypted Fyers API v3 credentials (${maskCredential(params.appId.trim())})`,
    details: { hasStaticIpNote: Boolean(params.staticIpNote?.trim()) },
  });
}

export function saveUserFyersPin(userId: string, pin: string): void {
  const cleaned = pin.trim();
  if (!cleaned) return;
  const now = Date.now();
  const pinEnc = encryptSecret(cleaned);
  db.prepare(
    `INSERT INTO broker_connections (user_id, broker, pin_enc, static_ip_note, health_status, updated_at)
     VALUES (?, 'FYERS', ?, '', 'DISCONNECTED', ?)
     ON CONFLICT(user_id) DO UPDATE SET
       pin_enc = excluded.pin_enc,
       updated_at = excluded.updated_at`,
  ).run(userId, pinEnc, now);
}

export function disconnectFyersBroker(userId: string): void {
  const now = Date.now();
  db.prepare(
    `UPDATE broker_connections
     SET access_token_enc = NULL, refresh_token_enc = NULL, token_expires_at = NULL,
         health_status = 'DISCONNECTED', updated_at = ?
     WHERE user_id = ?`,
  ).run(now, userId);

  // Immediately lock live mode when disconnecting
  db.prepare(
    `UPDATE safety_limits SET live_mode_unlocked_at = NULL, updated_at = ? WHERE user_id = ?`,
  ).run(now, userId);

  appendAuditLog({
    userId,
    mode: 'SYSTEM',
    eventType: 'BROKER_DISCONNECTED',
    summary: 'Fyers daily session token revoked and live mode locked.',
  });
}

export function buildFyersAuthorizeUrl(userId: string, state: string): { url: string } | { error: string } {
  const creds = getResolvedFyersCredentials(userId);
  if (!creds) {
    return {
      error:
        'Fyers App ID and Secret ID are not configured yet. Save them in the Broker Connection drawer or Settings > Secrets.',
    };
  }
  const params = new URLSearchParams({
    client_id: creds.appId,
    redirect_uri: getFyersRedirectUri('/auth/callback'),
    response_type: 'code',
    state,
  });
  return {
    url: `${FYERS_API_BASE}/generate-authcode?${params.toString()}`,
  };
}

export async function exchangeFyersAuthCode(
  userId: string,
  authCode: string,
): Promise<{ ok: true; clientId: string; clientName: string } | { ok: false; error: string }> {
  const creds = getResolvedFyersCredentials(userId);
  if (!creds) {
    return { ok: false, error: 'Missing Fyers App ID / Secret ID in encrypted vault.' };
  }

  const appIdHash = sha256Hex(`${creds.appId}:${creds.secretId}`);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const resp = await fetch(`${FYERS_API_BASE}/validate-authcode`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        appIdHash,
        code: authCode.trim(),
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    const data = (await resp.json()) as {
      s?: string;
      code?: number;
      message?: string;
      access_token?: string;
      refresh_token?: string;
    };

    if (!resp.ok || data.s !== 'ok' || !data.access_token) {
      appendAuditLog({
        userId,
        mode: 'SYSTEM',
        eventType: 'FYERS_AUTH_FAILED',
        summary: `Fyers token exchange failed: ${data.message || resp.statusText}`,
      });
      return { ok: false, error: data.message || 'Fyers rejected the auth_code.' };
    }

    const tokenEnc = encryptSecret(data.access_token);
    const refreshTokenEnc = data.refresh_token ? encryptSecret(data.refresh_token) : null;
    const expiresAt = computeNextFyersTokenExpiry();
    const now = Date.now();
    clearEnvTokenRejection(userId, 'FYERS');
    fyersRefreshCooldownUntil.delete(userId);

    // Verify profile immediately
    let clientId = 'FYERS_CLIENT';
    let clientName = 'Fyers Trader';
    try {
      const profRes = await fetch(`${FYERS_API_BASE}/profile`, {
        headers: { Authorization: `${creds.appId}:${data.access_token}` },
      });
      if (profRes.ok) {
        const prof = (await profRes.json()) as {
          s?: string;
          data?: { fy_id?: string; name?: string };
        };
        if (prof.s === 'ok' && prof.data) {
          clientId = prof.data.fy_id || clientId;
          clientName = prof.data.name || clientName;
        }
      }
    } catch {
      // Non-fatal; token still valid
    }

    db.prepare(
      `INSERT INTO broker_connections (
         user_id, broker, access_token_enc, refresh_token_enc, token_expires_at, client_id, client_name,
         static_ip_note, health_status, last_health_check_at, updated_at
       ) VALUES (?, 'FYERS', ?, ?, ?, ?, ?, '', 'HEALTHY', ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         broker = 'FYERS',
         access_token_enc = excluded.access_token_enc,
         refresh_token_enc = COALESCE(excluded.refresh_token_enc, broker_connections.refresh_token_enc),
         token_expires_at = excluded.token_expires_at,
         client_id = excluded.client_id,
         client_name = excluded.client_name,
         health_status = 'HEALTHY',
         last_health_check_at = excluded.last_health_check_at,
         updated_at = excluded.updated_at`,
    ).run(userId, tokenEnc, refreshTokenEnc, expiresAt, clientId, clientName, now, now);

    appendAuditLog({
      userId,
      mode: 'LIVE',
      eventType: 'FYERS_AUTH_VERIFIED',
      summary: `Fyers daily 2FA session established for ${clientId} (${clientName}).`,
      details: { expiresAt, hasRefreshToken: Boolean(refreshTokenEnc) },
    });

    return { ok: true, clientId, clientName };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error connecting to Fyers API v3.',
    };
  }
}

export async function refreshFyersAccessToken(
  userId: string,
  pinOverride?: string,
  force = false,
): Promise<{ ok: true; clientId: string; clientName: string } | { ok: false; error: string }> {
  const inFlight = fyersRefreshInFlight.get(userId);
  if (inFlight) return inFlight;

  if (!force && !pinOverride) {
    const cooldownUntil = fyersRefreshCooldownUntil.get(userId) ?? 0;
    if (cooldownUntil > Date.now()) {
      return { ok: false, error: 'Fyers auto-renewal cooling down after recent failure.' };
    }
  }

  const task = (async (): Promise<
    { ok: true; clientId: string; clientName: string } | { ok: false; error: string }
  > => {
    const creds = getResolvedFyersCredentials(userId);
    if (!creds || !creds.appId || !creds.secretId) {
      return {
        ok: false,
        error: 'Set FYERS_APP_ID and FYERS_SECRET_ID in Settings > Secrets for auto-renewal.',
      };
    }
    const refreshToken = creds.refreshToken;
    if (!refreshToken) {
      return {
        ok: false,
        error:
          'No Fyers refresh_token saved yet. Complete one Fyers OAuth login (or set FYERS_REFRESH_TOKEN) to enable automatic daily renewal.',
      };
    }
    const pin = (pinOverride?.trim() || creds.pin || '').trim();
    if (!pin) {
      return {
        ok: false,
        error:
          'Enter your 4-digit Fyers trading PIN below (or set FYERS_PIN in Settings > Secrets) to auto-generate today’s access token.',
      };
    }

    const appIdHash = sha256Hex(`${creds.appId}:${creds.secretId}`);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      const resp = await fetch(`${FYERS_API_BASE}/validate-refresh-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          appIdHash,
          refresh_token: refreshToken,
          pin,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      const data = (await resp.json()) as {
        s?: string;
        code?: number;
        message?: string;
        access_token?: string;
        refresh_token?: string;
      };

      if (!resp.ok || data.s !== 'ok' || !data.access_token) {
        fyersRefreshCooldownUntil.set(userId, Date.now() + 30_000);
        appendAuditLog({
          userId,
          mode: 'SYSTEM',
          eventType: 'FYERS_AUTO_RENEW_FAILED',
          summary: `Fyers automatic token renewal failed: ${data.message || resp.statusText}`,
        });
        return {
          ok: false,
          error: data.message || 'Fyers rejected refresh_token or PIN. Re-login via OAuth.',
        };
      }

      if (pinOverride?.trim()) {
        saveUserFyersPin(userId, pinOverride.trim());
      }

      const tokenEnc = encryptSecret(data.access_token);
      const nextRefreshEnc = data.refresh_token ? encryptSecret(data.refresh_token) : null;
      const expiresAt = computeNextFyersTokenExpiry();
      const now = Date.now();
      clearEnvTokenRejection(userId, 'FYERS');
      fyersRefreshCooldownUntil.delete(userId);

      let clientId = creds.row?.client_id || 'FYERS_CLIENT';
      let clientName = creds.row?.client_name || 'Fyers Trader';
      try {
        const profRes = await fetch(`${FYERS_API_BASE}/profile`, {
          headers: { Authorization: `${creds.appId}:${data.access_token}` },
        });
        if (profRes.ok) {
          const prof = (await profRes.json()) as {
            s?: string;
            data?: { fy_id?: string; name?: string };
          };
          if (prof.s === 'ok' && prof.data) {
            clientId = prof.data.fy_id || clientId;
            clientName = prof.data.name || clientName;
          }
        }
      } catch {
        // Non-fatal
      }

      db.prepare(
        `INSERT INTO broker_connections (
           user_id, broker, access_token_enc, refresh_token_enc, token_expires_at, client_id, client_name,
           static_ip_note, health_status, last_health_check_at, updated_at
         ) VALUES (?, 'FYERS', ?, ?, ?, ?, ?, '', 'HEALTHY', ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           broker = 'FYERS',
           access_token_enc = excluded.access_token_enc,
           refresh_token_enc = COALESCE(excluded.refresh_token_enc, broker_connections.refresh_token_enc),
           token_expires_at = excluded.token_expires_at,
           client_id = excluded.client_id,
           client_name = excluded.client_name,
           health_status = 'HEALTHY',
           last_health_check_at = excluded.last_health_check_at,
           updated_at = excluded.updated_at`,
      ).run(userId, tokenEnc, nextRefreshEnc, expiresAt, clientId, clientName, now, now);

      appendAuditLog({
        userId,
        mode: 'LIVE',
        eventType: 'FYERS_TOKEN_AUTO_RENEWED',
        summary: `Fyers daily access token auto-renewed via refresh_token for ${clientId}.`,
        details: { expiresAt },
      });

      return { ok: true, clientId, clientName };
    } catch (err) {
      fyersRefreshCooldownUntil.set(userId, Date.now() + 20_000);
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Network error renewing Fyers token.',
      };
    }
  })();

  fyersRefreshInFlight.set(userId, task);
  try {
    return await task;
  } finally {
    fyersRefreshInFlight.delete(userId);
  }
}

async function fyersFetch<T>(
  userId: string,
  url: string,
  options: {
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    body?: unknown;
    timeoutMs?: number;
    allowAutoRefresh?: boolean;
  } = {},
): Promise<{ ok: true; data: T } | { ok: false; error: string; ambiguous?: boolean; status?: number }> {
  let creds = getResolvedFyersCredentials(userId);
  const expiredOrMissing =
    !creds ||
    !creds.accessToken ||
    Boolean(creds.tokenExpiresAt && creds.tokenExpiresAt <= Date.now());

  if (expiredOrMissing && options.allowAutoRefresh !== false && creds?.refreshToken && creds?.pin) {
    const renewed = await refreshFyersAccessToken(userId);
    if (renewed.ok) {
      creds = getResolvedFyersCredentials(userId);
    }
  }

  if (!creds || !creds.accessToken) {
    return { ok: false, error: 'Fyers broker session is not connected.', status: 401 };
  }
  if (creds.tokenExpiresAt && creds.tokenExpiresAt <= Date.now()) {
    markBrokerSessionExpired(userId, 'FYERS', creds.accessToken);
    return {
      ok: false,
      error: 'Fyers daily access token expired (06:00 IST reset). Re-authenticate.',
      status: 401,
    };
  }

  const limiter = getLimiter(userId);
  if (!limiter.canConsume()) {
    return {
      ok: false,
      error: 'Fyers API rate limit protection active (10 req/sec, 200 req/min). Retry shortly.',
      status: 429,
    };
  }
  limiter.consume();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 8000);
  try {
    const resp = await fetch(url, {
      method: options.method ?? 'GET',
      headers: {
        Authorization: `${creds.appId}:${creds.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    clearTimeout(timer);

    const text = await resp.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        error: `Unexpected non-JSON broker response (HTTP ${resp.status})`,
        ambiguous: resp.status >= 500,
        status: resp.status,
      };
    }

    if (resp.status === 401 || Number(json['code']) === -16 || Number(json['code']) === -17) {
      markBrokerSessionExpired(userId, 'FYERS', creds.accessToken);
      if (options.allowAutoRefresh !== false && creds.refreshToken && creds.pin) {
        const renewed = await refreshFyersAccessToken(userId);
        if (renewed.ok) {
          return fyersFetch<T>(userId, url, { ...options, allowAutoRefresh: false });
        }
      }
      return {
        ok: false,
        error: String(json['message'] || 'Fyers access token expired or revoked.'),
        status: 401,
      };
    }

    if (!resp.ok || json['s'] === 'error') {
      return {
        ok: false,
        error: String(json['message'] || `Fyers API error (${resp.status})`),
        ambiguous: resp.status >= 500 || resp.status === 408,
        status: resp.status,
      };
    }

    return { ok: true, data: json as T };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Fyers network timeout',
      ambiguous: true,
    };
  }
}

const cachedFunds = new Map<string, BrokerStatus['liveFunds']>();
const fundsLastFetchedAt = new Map<string, number>();

function parseFyersFundsLimit(
  fundLimit: Array<{ id?: number; title?: string; equityAmount?: number }>,
): NonNullable<BrokerStatus['liveFunds']> {
  const byId = (id: number, titleMatch?: RegExp): number => {
    const exact = fundLimit.find((f) => Number(f.id) === id);
    if (exact && Number.isFinite(Number(exact.equityAmount))) {
      return Number(exact.equityAmount);
    }
    if (titleMatch) {
      const byTitle = fundLimit.find((f) => titleMatch.test(String(f.title ?? '')));
      if (byTitle && Number.isFinite(Number(byTitle.equityAmount))) {
        return Number(byTitle.equityAmount);
      }
    }
    return 0;
  };
  const totalBalance = byId(1, /total\s*balance/i);
  const utilizedAmount = byId(2, /utilized\s*amount/i);
  const realizedPnl = byId(4, /realized/i);
  const availDirect = byId(10, /available\s*balance/i);
  const availableBalance =
    availDirect !== 0 || fundLimit.some((f) => Number(f.id) === 10)
      ? availDirect
      : Math.max(0, totalBalance - utilizedAmount);
  return {
    totalBalance,
    utilizedAmount,
    realizedPnl,
    availableBalance,
  };
}

export async function refreshFyersFundsOnly(
  userId: string,
  force = false,
): Promise<BrokerStatus['liveFunds']> {
  const now = Date.now();
  const last = fundsLastFetchedAt.get(userId) ?? 0;
  if (!force && cachedFunds.has(userId) && now - last < 15_000) {
    return cachedFunds.get(userId) ?? null;
  }
  const fundsRes = await fyersFetch<{
    fund_limit?: Array<{ id?: number; title?: string; equityAmount?: number }>;
  }>(userId, `${FYERS_API_BASE}/funds`);

  if (fundsRes.ok && Array.isArray(fundsRes.data.fund_limit)) {
    const parsed = parseFyersFundsLimit(fundsRes.data.fund_limit);
    cachedFunds.set(userId, parsed);
    fundsLastFetchedAt.set(userId, now);
    return parsed;
  }
  return cachedFunds.get(userId) ?? null;
}

export function getBrokerStatus(userId: string): BrokerStatus {
  const creds = getResolvedFyersCredentials(userId);
  const row = db
    .prepare(`SELECT * FROM broker_connections WHERE user_id = ?`)
    .get(userId) as StoredBrokerRow | undefined;
  const headroom = getLimiter(userId).getHeadroom();

  const hasToken = Boolean(creds?.accessToken);
  const isExpired = Boolean(creds?.tokenExpiresAt && creds.tokenExpiresAt <= Date.now());
  const connected = hasToken && !isExpired;
  let healthStatus: BrokerStatus['healthStatus'] = 'DISCONNECTED';
  if ((isExpired && hasToken) || (!connected && row?.health_status === 'TOKEN_EXPIRED')) {
    healthStatus = 'TOKEN_EXPIRED';
  } else if (connected) {
    healthStatus =
      (row?.health_status as BrokerStatus['healthStatus']) === 'DEGRADED'
        ? 'DEGRADED'
        : 'HEALTHY';
  }

  return {
    broker: 'FYERS',
    brokerName: 'Fyers',
    authFlow: 'OAUTH_DAILY',
    hasAppCredentials: Boolean(creds),
    credentialSource: creds ? creds.source : 'NONE',
    appIdMasked: creds ? maskCredential(creds.appId) : null,
    connected,
    healthStatus,
    clientId: row?.client_id ?? process.env['FYERS_CLIENT_ID']?.trim() ?? null,
    clientName: row?.client_name ?? null,
    tokenExpiresAt: connected ? (row?.token_expires_at ?? null) : null,
    staticIpNote: row?.static_ip_note ?? '',
    lastReconciledAt: row?.last_reconciled_at ?? null,
    lastHealthCheckAt: row?.last_health_check_at ?? null,
    rateLimitRemainingSec: headroom.secRemaining,
    rateLimitRemainingMin: headroom.minRemaining,
    liveFunds: connected ? (cachedFunds.get(userId) ?? null) : null,
    redirectUri: getFyersRedirectUri('/auth/callback'),
    redirectUriSource: getBrokerRedirectUriSource('fyers'),
    hasRefreshToken: Boolean(creds?.refreshToken),
    hasPinConfigured: Boolean(creds?.pin),
    autoTokenSupported: true,
    requiredEnvVars: [
      'FYERS_APP_ID',
      'FYERS_SECRET_ID',
      'FYERS_PIN (optional)',
      'FYERS_ACCESS_TOKEN (optional)',
      'FYERS_REDIRECT_URI (optional)',
    ],
    envVarChecks: getBrokerEnvChecks('FYERS'),
    credentialModes: getBrokerCredentialModes('FYERS'),
  };
}

export async function checkFyersHealthAndFunds(userId: string): Promise<BrokerStatus> {
  const now = Date.now();
  const prof = await fyersFetch<{ s?: string; data?: { fy_id?: string; name?: string } }>(
    userId,
    `${FYERS_API_BASE}/profile`,
  );
  if (!prof.ok) {
    if (prof.status === 401) {
      markBrokerSessionExpired(userId, 'FYERS');
      db.prepare(`UPDATE broker_connections SET last_health_check_at = ?, updated_at = ? WHERE user_id = ?`).run(
        now,
        now,
        userId,
      );
    } else {
      const existing = db
        .prepare(`SELECT health_status FROM broker_connections WHERE user_id = ?`)
        .get(userId) as { health_status?: string } | undefined;
      const nextHealth = existing?.health_status === 'TOKEN_EXPIRED' ? 'TOKEN_EXPIRED' : 'DEGRADED';
      db.prepare(
        `UPDATE broker_connections SET health_status = ?, last_health_check_at = ?, updated_at = ? WHERE user_id = ?`,
      ).run(nextHealth, now, now, userId);
    }
    return getBrokerStatus(userId);
  }

  await refreshFyersFundsOnly(userId, true);

  db.prepare(
    `INSERT INTO broker_connections (
       user_id, broker, client_id, client_name, static_ip_note,
       health_status, last_health_check_at, updated_at
     ) VALUES (?, 'FYERS', ?, ?, '', 'HEALTHY', ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       health_status = 'HEALTHY',
       client_id = COALESCE(excluded.client_id, broker_connections.client_id),
       client_name = COALESCE(excluded.client_name, broker_connections.client_name),
       last_health_check_at = excluded.last_health_check_at,
       updated_at = excluded.updated_at`,
  ).run(userId, prof.data.data?.fy_id ?? null, prof.data.data?.name ?? null, now, now);

  return getBrokerStatus(userId);
}

function mapOrderTypeToFyers(orderType: OrderRecord['orderType']): number {
  switch (orderType) {
    case 'LIMIT':
      return 1;
    case 'MARKET':
      return 2;
    case 'SL-M':
      return 3;
    case 'SL-L':
      return 4;
  }
}

function mapFyersStatus(code: number): OrderRecord['status'] {
  // Fyers status: 1=Cancelled, 2=Traded/Filled, 4=Transit, 5=Rejected, 6=Pending/Open
  switch (code) {
    case 1:
      return 'CANCELLED';
    case 2:
      return 'FILLED';
    case 5:
      return 'REJECTED';
    case 4:
    case 6:
      return 'OPEN';
    default:
      return 'PENDING';
  }
}

export async function placeLiveFyersOrder(
  userId: string,
  order: OrderRecord,
): Promise<{
  brokerOrderId?: string;
  intentStatus: OrderRecord['intentStatus'];
  status: OrderRecord['status'];
  rejectReason?: string;
}> {
  const payload = {
    symbol: order.symbol,
    qty: order.qty,
    type: mapOrderTypeToFyers(order.orderType),
    side: order.side === 'BUY' ? 1 : -1,
    productType: order.product, // INTRADAY | MARGIN | CNC (never deprecated BO/CO)
    limitPrice: order.orderType === 'LIMIT' || order.orderType === 'SL-L' ? order.price : 0,
    stopPrice: order.orderType === 'SL-M' || order.orderType === 'SL-L' ? order.triggerPrice : 0,
    validity: 'DAY',
    disclosedQty: 0,
    offlineOrder: false,
    orderTag: order.orderTag,
  };

  const res = await fyersFetch<{ id?: string; message?: string; code?: number }>(
    userId,
    `${FYERS_API_BASE}/orders/sync`,
    { method: 'POST', body: payload, timeoutMs: 9000 },
  );

  if (res.ok && res.data.id) {
    return {
      brokerOrderId: String(res.data.id),
      intentStatus: 'BROKER_CONFIRMED',
      status: 'OPEN',
    };
  }

  // CRITICAL LIVE SAFETY: On ambiguous response / timeout, NEVER blindly retry.
  // Query Fyers orderbook by idempotent orderTag to reconcile whether the broker accepted it.
  if (!res.ok && res.ambiguous) {
    appendAuditLog({
      userId,
      mode: 'LIVE',
      eventType: 'ORDER_AMBIGUOUS_RECONCILING',
      entityId: order.id,
      symbol: order.symbol,
      summary: `Ambiguous broker response on ${order.orderTag}; querying Fyers orderbook instead of retrying.`,
      details: { error: res.error },
    });

    const bookRes = await fyersFetch<{ orderBook?: Array<Record<string, unknown>> }>(
      userId,
      `${FYERS_API_BASE}/orders`,
    );
    if (bookRes.ok && Array.isArray(bookRes.data.orderBook)) {
      const matched = bookRes.data.orderBook.find(
        (b) => String(b['orderTag'] ?? '') === order.orderTag,
      );
      if (matched) {
        const mappedStatus = mapFyersStatus(Number(matched['status'] ?? 6));
        return {
          brokerOrderId: String(matched['id']),
          intentStatus: 'BROKER_CONFIRMED',
          status: mappedStatus,
        };
      }
    }
    return {
      intentStatus: 'AMBIGUOUS_RECONCILING',
      status: 'PENDING',
      rejectReason: `${res.error} — Run Reconcile before re-submitting.`,
    };
  }

  return {
    intentStatus: 'REJECTED',
    status: 'REJECTED',
    rejectReason: !res.ok ? res.error : 'Broker returned no order ID.',
  };
}

export async function modifyLiveFyersOrder(
  userId: string,
  brokerOrderId: string,
  updates: { qty?: number; price?: number; triggerPrice?: number; orderType: OrderRecord['orderType'] },
): Promise<{ ok: boolean; error?: string }> {
  const res = await fyersFetch(userId, `${FYERS_API_BASE}/orders/sync`, {
    method: 'PATCH',
    body: {
      id: brokerOrderId,
      type: mapOrderTypeToFyers(updates.orderType),
      qty: updates.qty,
      limitPrice: updates.price ?? 0,
      stopPrice: updates.triggerPrice ?? 0,
    },
  });
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

export async function cancelLiveFyersOrder(
  userId: string,
  brokerOrderId: string,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fyersFetch(userId, `${FYERS_API_BASE}/orders/sync`, {
    method: 'DELETE',
    body: { id: brokerOrderId },
  });
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

export async function exitAllLiveFyersPositions(userId: string): Promise<{ ok: boolean; error?: string }> {
  const res = await fyersFetch(userId, `${FYERS_API_BASE}/positions`, {
    method: 'DELETE',
    body: {},
  });
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

export interface ReconciledFillDelta {
  orderId: string;
  symbol: string;
  bracketGroupId: string;
  bracketRole: OrderRecord['bracketRole'];
  deltaQty: number;
  fillPrice: number;
}

const reconcileInFlight = new Map<
  string,
  Promise<{
    ok: boolean;
    reconciledOrders: number;
    reconciledPositions: number;
    reconciledTrades: number;
    fillDeltas: ReconciledFillDelta[];
    error?: string;
  }>
>();

export async function reconcileFyersLiveState(
  userId: string,
  options: { silent?: boolean } = {},
): Promise<{
  ok: boolean;
  reconciledOrders: number;
  reconciledPositions: number;
  reconciledTrades: number;
  fillDeltas: ReconciledFillDelta[];
  error?: string;
}> {
  const existingRun = reconcileInFlight.get(userId);
  if (existingRun) return existingRun;

  const run = (async () => {
    const now = Date.now();
    const [ordersRes, posRes, tradesRes] = await Promise.all([
      fyersFetch<{ orderBook?: Array<Record<string, unknown>> }>(userId, `${FYERS_API_BASE}/orders`),
      fyersFetch<{ netPositions?: Array<Record<string, unknown>> }>(
        userId,
        `${FYERS_API_BASE}/positions`,
      ),
      fyersFetch<{ tradeBook?: Array<Record<string, unknown>> }>(
        userId,
        `${FYERS_API_BASE}/tradebook`,
      ),
    ]);

    if (!ordersRes.ok && !posRes.ok) {
      return {
        ok: false,
        reconciledOrders: 0,
        reconciledPositions: 0,
        reconciledTrades: 0,
        fillDeltas: [],
        error: !ordersRes.ok ? ordersRes.error : 'Unable to reach Fyers reconciliation endpoints.',
      };
    }

    const discoveredInstruments: Instrument[] = [];
    const registerIfUnknown = (sym: string, ltpGuess = 0.05) => {
      if (!sym || !sym.includes(':') || getInstrument(sym)) return;
      const exchange: Instrument['exchange'] = sym.startsWith('BSE:') ? 'BSE' : 'NSE';
      const isCe = sym.endsWith('CE');
      const isPe = sym.endsWith('PE');
      const isFut = sym.endsWith('FUT');
      const segment: Instrument['segment'] = isCe || isPe || isFut ? 'FO' : 'CM';
      const bare = sym.replace(/^(NSE|BSE):/, '');
      const uMatch = Object.values(UNDERLYINGS).find((u) => bare.startsWith(u.underlying));
      discoveredInstruments.push({
        symbol: sym,
        displayName: bare,
        underlying: uMatch?.underlying ?? bare.replace(/-EQ$/, ''),
        exchange,
        segment,
        instrumentType: isCe ? 'CE' : isPe ? 'PE' : isFut ? 'FUT' : 'EQ',
        lotSize: uMatch?.lotSize ?? 1,
        tickSize: 0.05,
        freezeQty: uMatch?.freezeQty ?? 10_000,
        optionType: isCe ? 'CE' : isPe ? 'PE' : undefined,
        basePrice: ltpGuess > 0 ? ltpGuess : 0.05,
      });
    };

    let reconciledOrders = 0;
    const fillDeltas: ReconciledFillDelta[] = [];

    if (ordersRes.ok && Array.isArray(ordersRes.data.orderBook)) {
      for (const bo of ordersRes.data.orderBook) {
        const brokerId = String(bo['id'] ?? '');
        const tag = String(bo['orderTag'] || `FY${brokerId.slice(-10)}`);
        const symbol = String(bo['symbol'] ?? '');
        if (symbol) registerIfUnknown(symbol, Number(bo['tradedPrice'] ?? bo['limitPrice'] ?? 0));
        const inst = getInstrument(symbol);
        const rawStatus = mapFyersStatus(Number(bo['status'] ?? 6));
        const filledQty = Number(bo['filledQty'] ?? 0);
        const qty = Number(bo['qty'] ?? 0);
        const status: OrderRecord['status'] =
          rawStatus === 'OPEN' && filledQty > 0 && filledQty < qty ? 'PARTIALLY_FILLED' : rawStatus;
        const avgPrice = Number(bo['tradedPrice'] ?? 0);

        const existing = db
          .prepare(
            `SELECT id, filled_qty, bracket_group_id, bracket_role
             FROM orders WHERE user_id = ? AND mode = 'LIVE' AND (broker_order_id = ? OR order_tag = ?)`,
          )
          .get(userId, brokerId, tag) as
          | {
              id: string;
              filled_qty: number;
              bracket_group_id: string | null;
              bracket_role: OrderRecord['bracketRole'];
            }
          | undefined;

        if (existing) {
          const prevFilled = Number(existing.filled_qty ?? 0);
          db.prepare(
            `UPDATE orders
             SET broker_order_id = ?, filled_qty = ?, avg_fill_price = ?, status = ?,
                 intent_status = 'BROKER_CONFIRMED', reject_reason = ?, updated_at = ?
             WHERE id = ?`,
          ).run(
            brokerId,
            filledQty,
            avgPrice,
            status,
            bo['message'] ? String(bo['message']) : null,
            now,
            existing.id,
          );
          if (filledQty > prevFilled && existing.bracket_group_id && existing.bracket_role) {
            fillDeltas.push({
              orderId: existing.id,
              symbol,
              bracketGroupId: existing.bracket_group_id,
              bracketRole: existing.bracket_role,
              deltaQty: filledQty - prevFilled,
              fillPrice: avgPrice || Number(bo['limitPrice'] ?? 0),
            });
          }
        } else if (symbol) {
          db.prepare(
            `INSERT OR IGNORE INTO orders (
               id, user_id, mode, order_tag, broker_order_id, symbol, exchange, segment,
               side, order_type, product, qty, filled_qty, price, trigger_price, avg_fill_price,
               intent_status, status, slice_index, slice_total, source, created_at, updated_at
             ) VALUES (?, ?, 'LIVE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'BROKER_CONFIRMED', ?, 1, 1, 'MANUAL', ?, ?)`,
          ).run(
            `ord-${crypto.randomUUID()}`,
            userId,
            tag,
            brokerId,
            symbol,
            inst?.exchange ?? (symbol.startsWith('BSE:') ? 'BSE' : 'NSE'),
            inst?.segment ??
              (symbol.endsWith('CE') || symbol.endsWith('PE') || symbol.endsWith('FUT') ? 'FO' : 'CM'),
            Number(bo['side'] ?? 1) === 1 ? 'BUY' : 'SELL',
            Number(bo['type'] ?? 2) === 1
              ? 'LIMIT'
              : Number(bo['type'] ?? 2) === 3
                ? 'SL-M'
                : Number(bo['type'] ?? 2) === 4
                  ? 'SL-L'
                  : 'MARKET',
            String(bo['productType'] || 'INTRADAY'),
            qty,
            filledQty,
            Number(bo['limitPrice'] ?? 0),
            Number(bo['stopPrice'] ?? 0),
            avgPrice,
            status,
            now,
            now,
          );
        }
        reconciledOrders++;
      }
    }

    let reconciledPositions = 0;
    if (posRes.ok && Array.isArray(posRes.data.netPositions)) {
      const seenKeys = new Set<string>();
      for (const bp of posRes.data.netPositions) {
        const symbol = String(bp['symbol'] ?? '');
        if (!symbol) continue;
        const product = String(bp['productType'] || 'INTRADAY');
        seenKeys.add(`${symbol}::${product}`);

        const netQty = Number(bp['netQty'] ?? 0);
        const buyQty = Number(bp['buyQty'] ?? 0);
        const sellQty = Number(bp['sellQty'] ?? 0);
        const avgPrice = Number(bp['netAvg'] ?? (netQty >= 0 ? bp['buyAvg'] : bp['sellAvg']) ?? 0);
        const ltp = Number(bp['ltp'] ?? avgPrice);
        registerIfUnknown(symbol, ltp);
        const realized = Number(bp['realized_profit'] ?? 0);
        const unrealized = Number(bp['unrealized_profit'] ?? 0);
        const dayMtm = Number(bp['pl'] ?? realized + unrealized);
        const inst = getInstrument(symbol);

        db.prepare(
          `INSERT INTO positions (
             id, user_id, mode, symbol, exchange, segment, product, net_qty, buy_qty, sell_qty,
             avg_price, ltp, realized_pnl, unrealized_pnl, day_mtm, margin_used, state_source, updated_at
           ) VALUES (?, ?, 'LIVE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'BROKER_CONFIRMED', ?)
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
          inst?.exchange ?? (symbol.startsWith('BSE:') ? 'BSE' : 'NSE'),
          inst?.segment ?? (symbol.endsWith('CE') || symbol.endsWith('PE') || symbol.endsWith('FUT') ? 'FO' : 'CM'),
          product,
          netQty,
          buyQty,
          sellQty,
          avgPrice,
          ltp,
          realized,
          unrealized,
          dayMtm,
          now,
        );
        reconciledPositions++;
      }

      // Close out any stale local LIVE positions not reported in Fyers netPositions
      const localLiveOpen = db
        .prepare(`SELECT id, symbol, product FROM positions WHERE user_id = ? AND mode = 'LIVE' AND net_qty != 0`)
        .all(userId) as Array<{ id: string; symbol: string; product: string }>;
      for (const stale of localLiveOpen) {
        if (!seenKeys.has(`${stale.symbol}::${stale.product}`)) {
          db.prepare(
            `UPDATE positions SET net_qty = 0, unrealized_pnl = 0, updated_at = ? WHERE id = ?`,
          ).run(now, stale.id);
        }
      }
    }

    if (discoveredInstruments.length > 0) {
      upsertInstruments(discoveredInstruments);
    }

    let reconciledTrades = 0;
    if (tradesRes.ok && Array.isArray(tradesRes.data.tradeBook)) {
      for (const bt of tradesRes.data.tradeBook) {
        const tradeNumber = String(bt['tradeNumber'] ?? '');
        if (!tradeNumber) continue;
        const exists = db
          .prepare(`SELECT id FROM trades WHERE user_id = ? AND broker_trade_id = ?`)
          .get(userId, tradeNumber);
        if (!exists) {
          const symbol = String(bt['symbol'] ?? '');
          db.prepare(
            `INSERT INTO trades (id, user_id, mode, order_id, broker_trade_id, symbol, exchange, side, product, qty, price, slippage, charges, executed_at)
             VALUES (?, ?, 'LIVE', ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)`,
          ).run(
            `trd-${crypto.randomUUID()}`,
            userId,
            String(bt['orderNumber'] ?? ''),
            tradeNumber,
            symbol,
            symbol.startsWith('BSE:') ? 'BSE' : 'NSE',
            Number(bt['side'] ?? 1) === 1 ? 'BUY' : 'SELL',
            String(bt['productType'] || 'INTRADAY'),
            Number(bt['tradedQty'] ?? 0),
            Number(bt['tradePrice'] ?? 0),
            now,
          );
          reconciledTrades++;
        }
      }
    }

    await refreshFyersFundsOnly(userId, true);
    db.prepare(
      `UPDATE broker_connections SET last_reconciled_at = ?, health_status = 'HEALTHY', updated_at = ? WHERE user_id = ?`,
    ).run(now, now, userId);

    if (!options.silent || reconciledTrades > 0 || fillDeltas.length > 0) {
      appendAuditLog({
        userId,
        mode: 'LIVE',
        eventType: 'BROKER_RECONCILED',
        summary: `Reconciled Fyers live state: ${reconciledOrders} orders, ${reconciledPositions} positions, ${reconciledTrades} new trades.`,
      });
    }

    return { ok: true, reconciledOrders, reconciledPositions, reconciledTrades, fillDeltas };
  })().finally(() => {
    reconcileInFlight.delete(userId);
  });

  reconcileInFlight.set(userId, run);
  return run;
}

const LEGACY_FAKE_EXPIRY_RE = /(?:02JAN|03JAN|09JAN|10JAN|30JAN|31JAN|27FEB)\d*(?:CE|PE|FUT)$/i;
const UPSTOX_CANONICAL_OPT_RE = /:(?:NIFTY|BANKNIFTY|FINNIFTY|MIDCPNIFTY|SENSEX|BANKEX)\d{6}\d+(?:CE|PE)$/i;
const invalidQuoteSymbols = new Map<string, number>(); // sym -> expiresAt
const INVALID_SYMBOL_CACHE_MS = 5 * 60_000;

export async function fetchFyersLiveQuotes(
  userId: string,
  symbols: string[],
): Promise<Map<string, Partial<QuoteTick>>> {
  const result = new Map<string, Partial<QuoteTick>>();
  const now = Date.now();
  const cleaned = Array.from(
    new Set(
      symbols
        .map((s) => s.trim().toUpperCase())
        .filter((s) => {
          if (!s.includes(':') || LEGACY_FAKE_EXPIRY_RE.test(s) || UPSTOX_CANONICAL_OPT_RE.test(s)) {
            return false;
          }
          const blockedUntil = invalidQuoteSymbols.get(s);
          if (blockedUntil && blockedUntil > now) return false;
          if (blockedUntil) invalidQuoteSymbols.delete(s);
          return true;
        }),
    ),
  );
  if (cleaned.length === 0) return result;

  // Prioritize index benchmarks & active contracts first
  cleaned.sort((a, b) => {
    const aIdx = a.endsWith('-INDEX') ? 0 : 1;
    const bIdx = b.endsWith('-INDEX') ? 0 : 1;
    return aIdx - bIdx;
  });

  const ingestFyersQuoteItems = (items: Array<{ n?: string; s?: string; v?: Record<string, unknown> }>) => {
    const ts = Date.now();
    for (const item of items) {
      if (!item.n) continue;
      const sym = item.n.toUpperCase();
      if (item.s === 'error') {
        invalidQuoteSymbols.set(sym, ts + INVALID_SYMBOL_CACHE_MS);
        continue;
      }
      const v = item.v || {};
      const cmd = (v['cmd'] as Record<string, unknown> | undefined) || {};
      const lp = Number(v['lp'] ?? cmd['c'] ?? 0);
      if (!Number.isFinite(lp) || lp <= 0) continue;

      const open = Number(v['open_price'] ?? cmd['o'] ?? lp) || lp;
      const high = Number(v['high_price'] ?? cmd['h'] ?? lp) || lp;
      const low = Number(v['low_price'] ?? cmd['l'] ?? lp) || lp;
      const ch = Number(v['ch'] ?? 0);
      const prevClose = Number(v['prev_close_price'] ?? lp - ch) || lp;
      const change = Number.isFinite(ch) ? Number(ch.toFixed(2)) : Number((lp - prevClose).toFixed(2));
      const chpRaw = Number(v['chp']);
      const changePct = Number.isFinite(chpRaw)
        ? Number(chpRaw.toFixed(2))
        : prevClose > 0
          ? Number((((lp - prevClose) / prevClose) * 100).toFixed(2))
          : 0;
      const volume = Math.max(0, Number(v['volume'] ?? cmd['v'] ?? 0) || 0);
      const atp = Number(v['atp'] ?? 0);
      const bidRaw = Number(v['bid'] ?? 0);
      const askRaw = Number(v['ask'] ?? 0);
      const oiRaw = Number(v['oi']);

      const patch: Partial<QuoteTick> = {
        symbol: sym,
        ltp: lp,
        open,
        high,
        low,
        prevClose,
        change,
        changePct,
        volume,
        vwap: atp > 0 ? atp : lp,
        bid: bidRaw > 0 ? bidRaw : lp,
        ask: askRaw > 0 ? askRaw : lp,
        timestamp: ts,
        feedSource: 'FYERS_LIVE',
      };
      if (Number.isFinite(oiRaw) && oiRaw > 0) {
        patch.oi = oiRaw;
      }
      result.set(sym, patch);
    }
  };

  let lastFatalError: string | null = null;

  const fetchBatchWithIsolation = async (batchSyms: string[], depth = 0): Promise<void> => {
    if (batchSyms.length === 0) return;
    const res = await fyersFetch<{
      d?: Array<{ n?: string; s?: string; v?: Record<string, unknown> }>;
    }>(userId, `${FYERS_DATA_BASE}/quotes?symbols=${encodeURIComponent(batchSyms.join(','))}`, {
      timeoutMs: 5000,
    });

    if (res.ok && Array.isArray(res.data.d)) {
      ingestFyersQuoteItems(res.data.d);
      return;
    }

    if (!res.ok) {
      if (res.status === 401 || res.status === 429) {
        lastFatalError = res.error;
        return;
      }
      // If Fyers rejects a multi-symbol batch because of one bad/expired symbol, bisect down to single symbols to isolate it
      if (batchSyms.length > 1 && depth < 6) {
        const mid = Math.ceil(batchSyms.length / 2);
        await fetchBatchWithIsolation(batchSyms.slice(0, mid), depth + 1);
        await fetchBatchWithIsolation(batchSyms.slice(mid), depth + 1);
        return;
      }
      if (batchSyms.length === 1) {
        invalidQuoteSymbols.set(batchSyms[0], Date.now() + INVALID_SYMBOL_CACHE_MS);
      }
      lastFatalError = res.error;
    }
  };

  // Fyers /data/quotes accepts up to 50 symbols per call; chunk into max 2 batches (90 symbols)
  const chunks: string[][] = [];
  for (let i = 0; i < Math.min(cleaned.length, 90); i += 45) {
    chunks.push(cleaned.slice(i, i + 45));
  }

  for (const chunk of chunks) {
    await fetchBatchWithIsolation(chunk);
  }

  if (result.size === 0 && lastFatalError) {
    throw new Error(lastFatalError);
  }

  return result;
}

export async function fetchFyersLiveDepth(
  userId: string,
  symbol: string,
): Promise<{
  bids: QuoteTick['bids'];
  asks: QuoteTick['asks'];
  oi?: number;
  ltp?: number;
  open?: number;
  high?: number;
  low?: number;
  prevClose?: number;
  change?: number;
  changePct?: number;
  volume?: number;
  vwap?: number;
  totalBuyQty?: number;
  totalSellQty?: number;
  upperCircuit?: number;
  lowerCircuit?: number;
} | null> {
  const sym = symbol.trim().toUpperCase();
  if (!sym.includes(':') || LEGACY_FAKE_EXPIRY_RE.test(sym)) return null;

  const res = await fyersFetch<{ d?: Record<string, Record<string, unknown>> }>(
    userId,
    `${FYERS_DATA_BASE}/depth?symbol=${encodeURIComponent(sym)}&ohlcv_flag=1`,
    { timeoutMs: 4500 },
  );
  if (!res.ok || !res.data.d) return null;
  const entry = res.data.d[sym] ?? res.data.d[symbol] ?? Object.values(res.data.d)[0];
  if (!entry) return null;

  const rawBids = (entry['bids'] as Array<Record<string, number>>) || [];
  const rawAsks = (entry['ask'] as Array<Record<string, number>>) || [];
  const ltp = Number(entry['ltp'] ?? 0);
  const atp = Number(entry['atp'] ?? 0);
  const totalBuyQty = Number(entry['totalbuyqty'] ?? 0);
  const totalSellQty = Number(entry['totalsellqty'] ?? 0);
  const upperCircuit = Number(entry['upper_ckt'] ?? 0);
  const lowerCircuit = Number(entry['lower_ckt'] ?? 0);
  return {
    bids: rawBids
      .slice(0, 5)
      .map((b) => ({
        price: Number(b.price ?? 0),
        qty: Number(b.volume ?? 0),
        orders: Number(b.ord ?? 0),
      }))
      .filter((b) => b.price > 0),
    asks: rawAsks
      .slice(0, 5)
      .map((a) => ({
        price: Number(a.price ?? 0),
        qty: Number(a.volume ?? 0),
        orders: Number(a.ord ?? 0),
      }))
      .filter((a) => a.price > 0),
    oi: Number(entry['oi'] ?? 0) || undefined,
    ltp: ltp > 0 ? ltp : undefined,
    open: Number(entry['o'] ?? 0) || undefined,
    high: Number(entry['h'] ?? 0) || undefined,
    low: Number(entry['l'] ?? 0) || undefined,
    prevClose: Number(entry['c'] ?? 0) || undefined,
    change: Number.isFinite(Number(entry['ch'])) ? Number(entry['ch']) : undefined,
    changePct: Number.isFinite(Number(entry['chp'])) ? Number(entry['chp']) : undefined,
    volume: Number(entry['v'] ?? 0) || undefined,
    vwap: atp > 0 ? atp : undefined,
    totalBuyQty: totalBuyQty > 0 ? totalBuyQty : undefined,
    totalSellQty: totalSellQty > 0 ? totalSellQty : undefined,
    upperCircuit: upperCircuit > 0 ? upperCircuit : undefined,
    lowerCircuit: lowerCircuit > 0 ? lowerCircuit : undefined,
  };
}

export type LiveHistoryResult =
  | { ok: true; candles: CandleBar[] }
  | { ok: false; statusCode: number; error: string };

const historyCache = new Map<string, { expiresAt: number; candles: CandleBar[] }>();
const historyInFlight = new Map<string, Promise<LiveHistoryResult>>();
const HISTORY_CACHE_TTL_MS = 5000;

export async function fetchFyersLiveHistory(
  userId: string,
  symbol: string,
  resolution: '1' | '3' | '5' | '15' | 'D',
): Promise<LiveHistoryResult> {
  const sym = symbol.trim().toUpperCase();
  if (!sym.includes(':') || LEGACY_FAKE_EXPIRY_RE.test(sym)) {
    return {
      ok: false,
      statusCode: 400,
      error: `Invalid or expired contract symbol "${symbol}". Select a live contract.`,
    };
  }

  const creds = getResolvedFyersCredentials(userId);
  if (!creds || !creds.accessToken) {
    return {
      ok: false,
      statusCode: 503,
      error: 'Fyers is not connected. Connect your Fyers account to load live charts.',
    };
  }
  if (creds.tokenExpiresAt && creds.tokenExpiresAt <= Date.now()) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Fyers daily session token expired. Re-authenticate Fyers to load live charts.',
    };
  }

  const cacheKey = `${userId}::${sym}::${resolution}`;
  const cached = historyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, candles: cached.candles };
  }

  const existing = historyInFlight.get(cacheKey);
  if (existing) return existing;

  const promise = (async (): Promise<LiveHistoryResult> => {
    const nowSec = Math.floor(Date.now() / 1000);
    // Cover weekends/holidays cleanly: 10d for intraday, 180d for daily
    const lookbackSec = resolution === 'D' ? 180 * 86400 : 10 * 86400;
    const fromSec = nowSec - lookbackSec;
    const url = `${FYERS_DATA_BASE}/history?symbol=${encodeURIComponent(sym)}&resolution=${resolution}&date_format=0&range_from=${fromSec}&range_to=${nowSec}&cont_flag=1`;

    const res = await fyersFetch<{
      s?: string;
      message?: string;
      candles?: Array<[number, number, number, number, number, number]>;
    }>(userId, url, { timeoutMs: 7000 });

    if (!res.ok) {
      return {
        ok: false,
        statusCode: res.status === 401 ? 401 : res.status === 429 ? 429 : 502,
        error: res.error || `Fyers chart history failed for ${sym}.`,
      };
    }

    const raw = Array.isArray(res.data.candles) ? res.data.candles : [];
    if (raw.length === 0) {
      return {
        ok: false,
        statusCode: 404,
        error: `No live candles returned by Fyers for ${sym} (${resolution}).`,
      };
    }

    // Sort ascending & deduplicate timestamps (required by Lightweight Charts)
    const sorted = [...raw].sort((a, b) => a[0] - b[0]);
    const bars: CandleBar[] = [];
    let lastTime = -1;
    let currentDayKey = '';
    let cumPv = 0;
    let cumVol = 0;

    for (const [t, o, h, l, c, v] of sorted) {
      if (!Number.isFinite(t) || t <= lastTime) continue;
      lastTime = t;

      // Reset intraday VWAP cumulative sums on each IST trading day (UTC+5:30)
      if (resolution !== 'D') {
        const istDate = new Date((t + 19800) * 1000);
        const dayKey = `${istDate.getUTCFullYear()}-${istDate.getUTCMonth()}-${istDate.getUTCDate()}`;
        if (dayKey !== currentDayKey) {
          currentDayKey = dayKey;
          cumPv = 0;
          cumVol = 0;
        }
      }

      const typ = (h + l + c) / 3;
      const volWeight = Math.max(v, 1);
      cumPv += typ * volWeight;
      cumVol += volWeight;

      bars.push({
        time: t,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: v,
        vwap: Number((cumPv / cumVol).toFixed(2)),
      });
    }

    if (bars.length === 0) {
      return {
        ok: false,
        statusCode: 404,
        error: `No valid live candles available for ${sym}.`,
      };
    }

    historyCache.set(cacheKey, { expiresAt: Date.now() + HISTORY_CACHE_TTL_MS, candles: bars });
    return { ok: true, candles: bars };
  })();

  historyInFlight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    historyInFlight.delete(cacheKey);
  }
}

// ---------------------------------------------------------------------------
// Live Fyers Option Chain v3 + Real Black-Scholes IV / Greeks Engine
// ---------------------------------------------------------------------------
interface FyersExpiryEntry {
  date?: string;
  expiry?: string | number;
  expiry_flag?: string;
}

interface FyersOptionLegRaw {
  symbol?: string;
  strike_price?: number;
  option_type?: string;
  ltp?: number;
  ltpch?: number;
  ltpchp?: number;
  bid?: number;
  ask?: number;
  oi?: number;
  oich?: number;
  prev_oi?: number;
  volume?: number;
  fp?: number;
  greeks?: {
    delta?: number;
    gamma?: number;
    theta?: number;
    vega?: number;
    iv?: number;
  };
}

interface FyersOptionChainPayload {
  s?: string;
  code?: number;
  message?: string;
  data?: {
    callOi?: number;
    putOi?: number;
    expiryData?: FyersExpiryEntry[];
    indiavixData?: {
      ltp?: number;
      ltpch?: number;
      ltpchp?: number;
      symbol?: string;
    };
    optionsChain?: FyersOptionLegRaw[];
  };
}

export interface LiveOptionChainMeta {
  spotChange?: number;
  spotChangePct?: number;
  vix?: { ltp: number; change: number; changePct: number };
}

export type LiveOptionChainResult =
  | { ok: true; chain: OptionChainResponse; meta: LiveOptionChainMeta }
  | { ok: false; statusCode: number; error: string };

const RISK_FREE_RATE = 0.065; // India 91-day T-bill yield proxy

function normCdf(x: number): number {
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.sqrt(2);
  const t = 1 / (1 + p * ax);
  const y = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function bsPrice(spot: number, strike: number, tYears: number, vol: number, type: 'CE' | 'PE'): number {
  const sqrtT = Math.sqrt(tYears);
  const d1 = (Math.log(spot / strike) + (RISK_FREE_RATE + 0.5 * vol * vol) * tYears) / (vol * sqrtT);
  const d2 = d1 - vol * sqrtT;
  const disc = Math.exp(-RISK_FREE_RATE * tYears);
  if (type === 'CE') {
    return spot * normCdf(d1) - strike * disc * normCdf(d2);
  }
  return strike * disc * normCdf(-d2) - spot * normCdf(-d1);
}

function solveImpliedVolatility(
  marketPrice: number,
  spot: number,
  strike: number,
  tYears: number,
  type: 'CE' | 'PE',
): number {
  if (marketPrice <= 0 || spot <= 0 || strike <= 0 || tYears <= 0) return 0;
  const discStrike = strike * Math.exp(-RISK_FREE_RATE * tYears);
  const intrinsic = type === 'CE' ? Math.max(0, spot - discStrike) : Math.max(0, discStrike - spot);
  if (marketPrice <= intrinsic + 0.01) return 0;

  let lo = 0.01;
  let hi = 3.0;
  if (bsPrice(spot, strike, tYears, hi, type) < marketPrice) return hi;

  for (let i = 0; i < 36; i++) {
    const mid = 0.5 * (lo + hi);
    const val = bsPrice(spot, strike, tYears, mid, type);
    if (Math.abs(val - marketPrice) < 1e-4) return mid;
    if (val < marketPrice) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

function computeGreeksFromLivePrice(
  spot: number,
  strike: number,
  tYears: number,
  marketPrice: number,
  type: 'CE' | 'PE',
  brokerGreeks?: FyersOptionLegRaw['greeks'],
): { iv: number; delta: number; gamma: number; theta: number; vega: number } {
  if (
    brokerGreeks &&
    Number.isFinite(Number(brokerGreeks.iv)) &&
    Number(brokerGreeks.iv) > 0 &&
    Number.isFinite(Number(brokerGreeks.delta))
  ) {
    const rawIv = Number(brokerGreeks.iv);
    return {
      iv: Number((rawIv < 2 ? rawIv * 100 : rawIv).toFixed(2)),
      delta: Number(Number(brokerGreeks.delta).toFixed(3)),
      gamma: Number(Number(brokerGreeks.gamma ?? 0).toFixed(5)),
      theta: Number(Number(brokerGreeks.theta ?? 0).toFixed(2)),
      vega: Number(Number(brokerGreeks.vega ?? 0).toFixed(2)),
    };
  }

  if (marketPrice <= 0 || spot <= 0 || strike <= 0) {
    return { iv: 0, delta: 0, gamma: 0, theta: 0, vega: 0 };
  }

  const vol = solveImpliedVolatility(marketPrice, spot, strike, tYears, type);
  if (vol <= 0) {
    // Deep ITM with zero time value: intrinsic delta
    const intrinsicDelta =
      type === 'CE' ? (spot > strike ? 1 : 0) : spot < strike ? -1 : 0;
    return { iv: 0, delta: intrinsicDelta, gamma: 0, theta: 0, vega: 0 };
  }

  const sqrtT = Math.sqrt(tYears);
  const d1 = (Math.log(spot / strike) + (RISK_FREE_RATE + 0.5 * vol * vol) * tYears) / (vol * sqrtT);
  const d2 = d1 - vol * sqrtT;
  const pdfD1 = normPdf(d1);
  const disc = Math.exp(-RISK_FREE_RATE * tYears);

  const delta = type === 'CE' ? normCdf(d1) : normCdf(d1) - 1;
  const gamma = pdfD1 / (spot * vol * sqrtT);
  const vega = (spot * pdfD1 * sqrtT) / 100;
  const theta =
    type === 'CE'
      ? (-(spot * pdfD1 * vol) / (2 * sqrtT) - RISK_FREE_RATE * strike * disc * normCdf(d2)) / 365
      : (-(spot * pdfD1 * vol) / (2 * sqrtT) + RISK_FREE_RATE * strike * disc * normCdf(-d2)) / 365;

  return {
    iv: Number((vol * 100).toFixed(2)),
    delta: Number(delta.toFixed(3)),
    gamma: Number(gamma.toFixed(5)),
    theta: Number(theta.toFixed(2)),
    vega: Number(vega.toFixed(2)),
  };
}

// underlying -> (expiryLabel -> epochSecString)
const expiryEpochCache = new Map<string, Map<string, string>>();
const optionChainCache = new Map<
  string,
  { expiresAt: number; chain: OptionChainResponse; meta: LiveOptionChainMeta }
>();
const optionChainInFlight = new Map<string, Promise<LiveOptionChainResult>>();

const OPTION_CHAIN_CACHE_TTL_MS = 3000;

function parseFyersOptionChainPayload(
  underlying: string,
  payload: FyersOptionChainPayload,
  requestedExpiry?: string,
): { chain: OptionChainResponse; meta: LiveOptionChainMeta; resolvedExpiryEpoch: number } | null {
  const cfg = UNDERLYINGS[underlying] ?? UNDERLYINGS['NIFTY'];
  const data = payload.data;
  if (!data || !Array.isArray(data.optionsChain) || data.optionsChain.length === 0) {
    return null;
  }

  // Extract real expiries and update epoch lookup map
  const expiryList = Array.isArray(data.expiryData) ? data.expiryData : [];
  const epochMap = expiryEpochCache.get(cfg.underlying) ?? new Map<string, string>();
  const expiries: string[] = [];
  for (const e of expiryList) {
    const label = String(e.date || '').trim();
    const epochStr = String(e.expiry ?? '').trim();
    if (label) {
      expiries.push(label);
      if (epochStr) epochMap.set(label, epochStr);
    }
  }
  if (epochMap.size > 0) {
    expiryEpochCache.set(cfg.underlying, epochMap);
  }
  if (expiries.length > 0) {
    updateUnderlyingExpiries(cfg.underlying, expiries);
  }

  // Determine active expiry label & epoch
  let activeExpiry = expiries[0] || requestedExpiry || '';
  if (requestedExpiry && expiries.includes(requestedExpiry)) {
    activeExpiry = requestedExpiry;
  } else if (requestedExpiry) {
    // Check if caller passed epoch directly
    for (const [label, ep] of epochMap.entries()) {
      if (ep === requestedExpiry) {
        activeExpiry = label;
        break;
      }
    }
  }
  const epochStr = epochMap.get(activeExpiry) || (expiryList[0]?.expiry ? String(expiryList[0].expiry) : '');
  const resolvedExpiryEpoch = Number(epochStr) || Math.floor(Date.now() / 1000) + 5 * 86400;
  // Market close on expiry day (ensure positive time to expiry >= 1 hour)
  const nowSec = Math.floor(Date.now() / 1000);
  const secondsToExpiry = Math.max(3600, resolvedExpiryEpoch - nowSec);
  const tYears = secondsToExpiry / (365 * 86400);

  // Extract underlying spot row (strike_price === -1 or empty option_type)
  const spotEntry = data.optionsChain.find(
    (item) =>
      Number(item.strike_price) === -1 ||
      !item.option_type ||
      String(item.symbol || '').toUpperCase() === cfg.spotSymbol,
  );
  const spotLtp = Number(spotEntry?.ltp ?? 0);
  const spotChange = Number(spotEntry?.ltpch ?? 0);
  const spotChangePct = Number(spotEntry?.ltpchp ?? 0);

  // Group real CE & PE rows by strike
  const byStrike = new Map<number, { ce?: FyersOptionLegRaw; pe?: FyersOptionLegRaw }>();
  for (const item of data.optionsChain) {
    const strike = Number(item.strike_price);
    const optType = String(item.option_type || '').toUpperCase();
    if (!Number.isFinite(strike) || strike <= 0 || (optType !== 'CE' && optType !== 'PE')) {
      continue;
    }
    const bucket = byStrike.get(strike) ?? {};
    if (optType === 'CE') bucket.ce = item;
    else bucket.pe = item;
    byStrike.set(strike, bucket);
  }

  const sortedStrikes = Array.from(byStrike.keys()).sort((a, b) => a - b);
  if (sortedStrikes.length === 0) return null;

  // Determine exact ATM strike (nearest strike to live spot)
  let atmStrike = sortedStrikes[Math.floor(sortedStrikes.length / 2)];
  if (spotLtp > 0) {
    let bestDist = Number.POSITIVE_INFINITY;
    for (const s of sortedStrikes) {
      const dist = Math.abs(s - spotLtp);
      if (dist < bestDist) {
        bestDist = dist;
        atmStrike = s;
      }
    }
  }

  const instrumentsToRegister: Instrument[] = [];
  const rows: OptionChainRow[] = [];
  let sumCallOi = 0;
  let sumPutOi = 0;

  const buildLeg = (
    raw: FyersOptionLegRaw | undefined,
    strike: number,
    optType: 'CE' | 'PE',
  ): OptionChainRow['ce'] => {
    const symbol = String(raw?.symbol || '').toUpperCase();
    const ltp = Number(raw?.ltp ?? 0);
    const changePct = Number(raw?.ltpchp ?? 0);
    const rawBid = Number(raw?.bid ?? 0);
    const rawAsk = Number(raw?.ask ?? 0);
    const bid = rawBid > 0 ? rawBid : ltp;
    const ask = rawAsk > 0 ? rawAsk : ltp;
    const oi = Math.max(0, Number(raw?.oi ?? 0));
    const prevOi = Number(raw?.prev_oi ?? oi);
    const oiChange =
      raw?.oich !== undefined && Number.isFinite(Number(raw.oich))
        ? Number(raw.oich)
        : oi - prevOi;
    const volume = Math.max(0, Number(raw?.volume ?? 0));
    const greeks = computeGreeksFromLivePrice(spotLtp, strike, tYears, ltp, optType, raw?.greeks);

    if (symbol) {
      instrumentsToRegister.push({
        symbol,
        displayName: `${cfg.underlying} ${activeExpiry} ${strike} ${optType}`,
        underlying: cfg.underlying,
        exchange: cfg.exchange,
        segment: 'FO',
        instrumentType: optType,
        lotSize: cfg.lotSize,
        tickSize: 0.05,
        freezeQty: cfg.freezeQty,
        expiry: activeExpiry,
        strike,
        optionType: optType,
        basePrice: ltp > 0 ? ltp : 0.05,
      });
    }

    return {
      symbol,
      ltp,
      changePct: Number(changePct.toFixed(2)),
      bid,
      ask,
      oi,
      oiChange,
      volume,
      iv: greeks.iv,
      delta: greeks.delta,
      gamma: greeks.gamma,
      theta: greeks.theta,
      vega: greeks.vega,
    };
  };

  for (const strike of sortedStrikes) {
    const pair = byStrike.get(strike)!;
    // Skip incomplete strikes missing both symbols
    if (!pair.ce?.symbol && !pair.pe?.symbol) continue;
    const ce = buildLeg(pair.ce, strike, 'CE');
    const pe = buildLeg(pair.pe, strike, 'PE');
    sumCallOi += ce.oi;
    sumPutOi += pe.oi;
    rows.push({
      strike,
      isAtm: strike === atmStrike,
      ce,
      pe,
    });
  }

  if (instrumentsToRegister.length > 0) {
    upsertInstruments(instrumentsToRegister);
  }

  // Exact PCR (prefer exchange-wide totals returned by Fyers callOi/putOi when > 0)
  const totalCallOi = Number(data.callOi ?? 0) > 0 ? Number(data.callOi) : sumCallOi;
  const totalPutOi = Number(data.putOi ?? 0) > 0 ? Number(data.putOi) : sumPutOi;
  const pcr = totalCallOi > 0 ? Number((totalPutOi / totalCallOi).toFixed(2)) : 0;

  // Exact Max Pain across all returned live strikes
  let maxPain = atmStrike;
  let minPainVal = Number.POSITIVE_INFINITY;
  for (const candidate of rows) {
    let pain = 0;
    for (const r of rows) {
      if (candidate.strike > r.strike) pain += (candidate.strike - r.strike) * r.ce.oi;
      if (candidate.strike < r.strike) pain += (r.strike - candidate.strike) * r.pe.oi;
    }
    if (pain < minPainVal) {
      minPainVal = pain;
      maxPain = candidate.strike;
    }
  }

  const vixRaw = data.indiavixData;
  const vix =
    vixRaw && Number(vixRaw.ltp ?? 0) > 0
      ? {
          ltp: Number(vixRaw.ltp),
          change: Number(vixRaw.ltpch ?? 0),
          changePct: Number(vixRaw.ltpchp ?? 0),
        }
      : undefined;

  return {
    chain: {
      underlying: cfg.underlying,
      spotSymbol: cfg.spotSymbol,
      spotLtp,
      expiry: activeExpiry,
      expiries,
      lotSize: cfg.lotSize,
      freezeQty: cfg.freezeQty,
      pcr,
      maxPain,
      feedSource: 'FYERS_LIVE',
      rows,
    },
    meta: {
      spotChange,
      spotChangePct,
      vix,
    },
    resolvedExpiryEpoch,
  };
}

export async function fetchFyersLiveOptionChain(
  userId: string,
  underlyingName: string,
  requestedExpiry?: string,
): Promise<LiveOptionChainResult> {
  const normalizedUnderlying = underlyingName.toUpperCase();
  const cfg = UNDERLYINGS[normalizedUnderlying] ?? UNDERLYINGS['NIFTY'];
  if (cfg.exchange === 'MCX') {
    await ensureLiveMcxFrontMonthFutures();
  }
  const cleanReqExpiry = requestedExpiry?.trim() || undefined;

  const creds = getResolvedFyersCredentials(userId);
  if (!creds || !creds.accessToken) {
    return {
      ok: false,
      statusCode: 503,
      error: 'Fyers is not connected. Connect your Fyers account to load the live Option Chain.',
    };
  }
  if (creds.tokenExpiresAt && creds.tokenExpiresAt <= Date.now()) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Fyers daily session token expired. Re-authenticate Fyers to resume live Option Chain.',
    };
  }

  const cacheKey = `${userId}::${cfg.underlying}::${cleanReqExpiry || 'NEAREST'}`;
  const cached = optionChainCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, chain: cached.chain, meta: cached.meta };
  }

  const existingInFlight = optionChainInFlight.get(cacheKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = (async (): Promise<LiveOptionChainResult> => {
    const resolveTimestamp = (exp?: string): string | undefined => {
      if (!exp) return undefined;
      if (/^\d{9,12}$/.test(exp)) return exp;
      return expiryEpochCache.get(cfg.underlying)?.get(exp);
    };

    const callEndpoint = async (timestamp?: string) => {
      const qs = new URLSearchParams({
        symbol: cfg.spotSymbol,
        strikecount: '15',
        greeks: '1',
      });
      if (timestamp) qs.set('timestamp', timestamp);
      return fyersFetch<FyersOptionChainPayload>(
        userId,
        `${FYERS_DATA_BASE}/options-chain-v3?${qs.toString()}`,
        { timeoutMs: 8000 },
      );
    };

    let timestamp = resolveTimestamp(cleanReqExpiry);
    let res = await callEndpoint(timestamp);

    if (!res.ok) {
      return {
        ok: false,
        statusCode: res.status === 401 ? 401 : res.status === 429 ? 429 : 502,
        error: res.error || `Fyers Option Chain request failed for ${cfg.underlying}.`,
      };
    }

    // If caller asked for a specific expiry label that wasn't cached yet, now we have expiryData:
    // check if it maps to a non-nearest expiry and fetch that exact expiry once.
    if (cleanReqExpiry && !timestamp && Array.isArray(res.data?.data?.expiryData)) {
      const match = res.data.data.expiryData.find(
        (e) => String(e.date || '').trim() === cleanReqExpiry,
      );
      const firstDate = String(res.data.data.expiryData[0]?.date || '').trim();
      if (match?.expiry && cleanReqExpiry !== firstDate) {
        const secondRes = await callEndpoint(String(match.expiry));
        if (secondRes.ok) {
          res = secondRes;
        }
      }
    }

    const parsed = parseFyersOptionChainPayload(cfg.underlying, res.data, cleanReqExpiry);
    if (!parsed || parsed.chain.rows.length === 0) {
      return {
        ok: false,
        statusCode: 502,
        error: `Fyers returned an empty Option Chain for ${cfg.underlying}.`,
      };
    }

    const expiresAt = Date.now() + OPTION_CHAIN_CACHE_TTL_MS;
    optionChainCache.set(cacheKey, { expiresAt, chain: parsed.chain, meta: parsed.meta });
    // Also cache under exact resolved expiry label so switching / polling shares cache
    if (parsed.chain.expiry) {
      optionChainCache.set(`${userId}::${cfg.underlying}::${parsed.chain.expiry}`, {
        expiresAt,
        chain: parsed.chain,
        meta: parsed.meta,
      });
    }

    return { ok: true, chain: parsed.chain, meta: parsed.meta };
  })();

  optionChainInFlight.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    optionChainInFlight.delete(cacheKey);
  }
}

