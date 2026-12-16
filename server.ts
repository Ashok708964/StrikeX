import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import { WebSocket, WebSocketServer } from 'ws';
import { createServer as createViteServer } from 'vite';
import type {
  BasketLeg,
  OrderSide,
  OrderType,
  ProductType,
  QuoteTick,
  TerminalSnapshot,
  TradingMode,
  UserProfile,
  WorkspaceTab,
} from './shared/types.ts';
import { generateToken, hashPassword, sha256Hex, verifyPassword } from './server/crypto.ts';
import {
  appendAuditLog,
  createUserSession,
  db,
  getPaperAccount,
  getSafetyLimits,
  getUserBySessionToken,
  getUserWorkspaceConfig,
  initializeUserDefaults,
  mapAlertRow,
  mapAlgoRow,
  mapAuditRow,
  mapBracketRow,
  mapOrderRow,
  mapPositionRow,
  mapTradeRow,
  revokeSessionToken,
  saveUserWorkspaceConfig,
} from './server/db.ts';
import {
  autoRenewBrokerIfEligible,
  BROKER_METADATA,
  buildBrokerAuthUrl,
  checkActiveBrokerHealthAndFunds,
  connectOrExchangeBroker,
  disconnectActiveBroker,
  getActiveBrokerId,
  getActiveBrokerStatus,
  getBrokerStatusFor,
  listAllBrokerStatuses,
  normalizeBrokerId,
  reconcileActiveBrokerLiveState,
  refreshActiveBrokerFunds,
  setActiveBroker,
  triggerBrokerAutoToken,
} from './server/brokerRouter.ts';
import { handleUpstoxNotifierWebhook } from './server/brokerAdapters.ts';
import {
  buildFyersAuthorizeUrl,
  checkFyersHealthAndFunds,
  disconnectFyersBroker,
  exchangeFyersAuthCode,
  fetchFyersLiveOptionChain,
  getBrokerStatus as getFyersBrokerStatus,
  reconcileFyersLiveState,
  saveUserFyersCredentials,
} from './server/fyersClient.ts';
import { marketEngine, type LiveFeedProvider } from './server/marketEngine.ts';
import {
  consumeFyersOAuthState,
  createFyersOAuthState,
  extractAuthCodeInput,
  FYERS_STATE_COOKIE_NAME,
  renderOAuthCallbackHtml,
} from './server/oauthHelpers.ts';
import { fetchUpstoxLiveOptionChain } from './server/upstoxClient.ts';
import {
  applyLiveReconciledFillDeltas,
  cancelOrder,
  disarmBracketGroup,
  executeBasket,
  modifyOrder,
  processMarketTickBatch,
  reconcileLiveBrokerAndSync,
  registerOrderEventBroadcaster,
  submitOrder,
  triggerKillSwitch,
} from './server/orderEngine.ts';
import {
  ensureLiveMcxFrontMonthFutures,
  getChartUnderlyingsList,
  getInstrument,
  getSymbolMasterInfo,
  searchInstruments,
  syncFyersSymbolMaster,
  validateAndSliceOrder,
} from './server/symbolMaster.ts';

interface AuthedRequest extends Request {
  user?: UserProfile;
  authToken?: string;
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(cookieParser());

const STATE_COOKIE_OPTS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none' as const,
  path: '/auth/callback',
};

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
  const user = getUserBySessionToken(token);
  if (!user) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return;
  }
  req.user = user;
  req.authToken = token;
  next();
}

function parseMode(val: unknown): TradingMode {
  return val === 'LIVE' ? 'LIVE' : 'PAPER';
}

function clampFinite(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function buildTerminalSnapshot(userId: string, mode: TradingMode): TerminalSnapshot {
  const paperAccount = getPaperAccount(userId);
  const safetyLimits = getSafetyLimits(userId);
  const brokerStatus = getActiveBrokerStatus(userId);
  const { workspaces, watchlist } = getUserWorkspaceConfig(userId);

  const orders = (
    db
      .prepare(`SELECT * FROM orders WHERE user_id = ? AND mode = ? ORDER BY created_at DESC LIMIT 150`)
      .all(userId, mode) as Array<Record<string, unknown>>
  ).map(mapOrderRow);

  const trades = (
    db
      .prepare(`SELECT * FROM trades WHERE user_id = ? AND mode = ? ORDER BY executed_at DESC LIMIT 150`)
      .all(userId, mode) as Array<Record<string, unknown>>
  ).map(mapTradeRow);

  const positions = (
    db
      .prepare(`SELECT * FROM positions WHERE user_id = ? AND mode = ? ORDER BY ABS(net_qty) DESC, updated_at DESC`)
      .all(userId, mode) as Array<Record<string, unknown>>
  ).map(mapPositionRow);

  const brackets = (
    db
      .prepare(`SELECT * FROM bracket_groups WHERE user_id = ? AND mode = ? ORDER BY created_at DESC LIMIT 60`)
      .all(userId, mode) as Array<Record<string, unknown>>
  ).map(mapBracketRow);

  const alerts = (
    db
      .prepare(`SELECT * FROM alerts WHERE user_id = ? AND mode = ? ORDER BY active DESC, created_at DESC LIMIT 60`)
      .all(userId, mode) as Array<Record<string, unknown>>
  ).map(mapAlertRow);

  const algoRules = (
    db
      .prepare(`SELECT * FROM algo_rules WHERE user_id = ? AND mode = ? ORDER BY created_at DESC LIMIT 40`)
      .all(userId, mode) as Array<Record<string, unknown>>
  ).map(mapAlgoRow);

  const liveFeedProvider = resolveLiveFeedProvider(userId);

  return {
    mode,
    paperAccount,
    safetyLimits,
    brokerStatus,
    liveFeedConnected: Boolean(liveFeedProvider),
    liveFeedProvider,
    orders,
    trades,
    positions,
    brackets,
    alerts,
    algoRules,
    workspaces,
    watchlist,
  };
}

// ---------------------------------------------------------------------------
// 1. User Auth Endpoints (Per-user isolation, scrypt hashing, in-memory Bearer)
// ---------------------------------------------------------------------------
app.get('/api/auth/bootstrap-status', (_req, res) => {
  const count = (db.prepare(`SELECT COUNT(*) as c FROM users`).get() as { c: number }).c;
  res.json({ hasUsers: count > 0 });
});

app.post('/api/auth/register', (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const displayName =
    typeof req.body?.displayName === 'string' && req.body.displayName.trim()
      ? req.body.displayName.trim().slice(0, 60)
      : email.split('@')[0] || 'Trader';

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'Enter a valid email address.' });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ error: 'Password must be at least 8 characters.' });
    return;
  }

  const existing = db.prepare(`SELECT id FROM users WHERE email = ?`).get(email);
  if (existing) {
    res.status(409).json({ error: 'An account with this email already exists. Please sign in.' });
    return;
  }

  const userId = `usr-${crypto.randomUUID()}`;
  const now = Date.now();
  db.prepare(
    `INSERT INTO users (id, email, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(userId, email, displayName, hashPassword(password), now);

  initializeUserDefaults(userId);
  const token = createUserSession(userId);
  appendAuditLog({
    userId,
    mode: 'SYSTEM',
    eventType: 'USER_REGISTERED',
    summary: `Trader account initialized for ${email}. Default mode set to PAPER.`,
  });

  res.status(201).json({
    token,
    user: { id: userId, email, displayName, createdAt: now },
  });
});

app.post('/api/auth/login', (req, res) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  const row = db
    .prepare(`SELECT id, email, display_name, password_hash, created_at FROM users WHERE email = ?`)
    .get(email) as
    | { id: string; email: string; display_name: string; password_hash: string; created_at: number }
    | undefined;

  if (!row || !verifyPassword(password, row.password_hash)) {
    res.status(401).json({ error: 'Invalid email or password.' });
    return;
  }

  initializeUserDefaults(row.id);
  // Always lock live mode on fresh sign-in so trader starts safely in PAPER mode
  db.prepare(`UPDATE safety_limits SET live_mode_unlocked_at = NULL, updated_at = ? WHERE user_id = ?`).run(
    Date.now(),
    row.id,
  );
  const token = createUserSession(row.id);
  appendAuditLog({
    userId: row.id,
    mode: 'SYSTEM',
    eventType: 'USER_SIGNED_IN',
    summary: `Authenticated session started for ${row.email}. Live trading locked by default.`,
  });

  res.json({
    token,
    user: {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      createdAt: row.created_at,
    },
  });
});

app.post('/api/auth/logout', requireAuth, (req: AuthedRequest, res) => {
  revokeSessionToken(req.authToken);
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req: AuthedRequest, res) => {
  res.json({ user: req.user });
});

// ---------------------------------------------------------------------------
// 2. Multi-Broker Connection, Backend-Env Detection & OAuth Callback Routes
//    Supports: Dhan, Zerodha, Upstox, AngelOne, Fyers, 5Paisa
// ---------------------------------------------------------------------------
app.get('/api/brokers', requireAuth, (req: AuthedRequest, res) => {
  res.json({
    activeBroker: getActiveBrokerId(req.user!.id),
    activeStatus: getActiveBrokerStatus(req.user!.id),
    brokers: listAllBrokerStatuses(req.user!.id),
  });
});

app.post('/api/brokers/select', requireAuth, (req: AuthedRequest, res) => {
  const brokerId = normalizeBrokerId(req.body?.broker);
  if (!brokerId) {
    res.status(400).json({ error: 'Unsupported broker. Choose Dhan, Zerodha, Upstox, AngelOne, Fyers, or 5Paisa.' });
    return;
  }
  const activeStatus = setActiveBroker(req.user!.id, brokerId);
  const feedProvider = resolveLiveFeedProvider(req.user!.id);
  marketEngine.clearUserFeedState(req.user!.id, feedProvider, Boolean(feedProvider));
  lastBroadcastFeedStatus.delete(req.user!.id);
  notifyUserFeedStatusIfChanged(req.user!.id);
  res.json({
    activeBroker: brokerId,
    activeStatus,
    brokers: listAllBrokerStatuses(req.user!.id),
  });
});

app.get('/api/brokers/:broker/auth-url', requireAuth, (req: AuthedRequest, res) => {
  const brokerId = normalizeBrokerId(req.params.broker);
  if (!brokerId) {
    res.status(400).json({ error: 'Unsupported broker.' });
    return;
  }
  setActiveBroker(req.user!.id, brokerId);
  const openerOrigin = typeof req.query['origin'] === 'string' ? req.query['origin'] : undefined;
  const { state, nonce } = createFyersOAuthState(req.user!.id, brokerId, openerOrigin);
  const built = buildBrokerAuthUrl(req.user!.id, brokerId, state);
  if ('error' in built) {
    res.status(400).json({ error: built.error });
    return;
  }
  res.cookie(FYERS_STATE_COOKIE_NAME, nonce, {
    ...STATE_COOKIE_OPTS,
    maxAge: 10 * 60 * 1000,
  });
  res.json({
    url: built.url,
    redirectUri: built.redirectUri,
    clientIdMasked: built.clientIdMasked,
  });
});

app.post('/api/brokers/:broker/auto-token', requireAuth, async (req: AuthedRequest, res) => {
  const brokerId = normalizeBrokerId(req.params.broker);
  if (!brokerId) {
    res.status(400).json({ error: 'Unsupported broker.' });
    return;
  }
  const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : undefined;
  const totp = typeof req.body?.totp === 'string' ? req.body.totp.trim() : undefined;
  const result = await triggerBrokerAutoToken(req.user!.id, brokerId, { pin, totp });
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  if (result.mode === 'IMMEDIATE') {
    lastBroadcastFeedStatus.delete(req.user!.id);
    broadcastToUser(req.user!.id, {
      type: 'STATE_SYNC',
      payload: { reason: 'BROKER_AUTO_TOKEN_RENEWED', broker: brokerId },
    });
  }
  res.json({
    ...result,
    brokers: listAllBrokerStatuses(req.user!.id),
  });
});

// Public Notifier Webhook for Upstox v3 Automated Access Token Generation
// Upstox sends POST with { client_id, user_id, access_token, token_type, expires_at, issued_at }
app.post(
  ['/api/brokers/upstox/notifier', '/api/webhooks/upstox/token'],
  express.text({ type: '*/*', limit: '1mb' }),
  async (req, res) => {
    try {
      let body: Record<string, unknown> = {};
      if (typeof req.body === 'string' && req.body.trim()) {
        try {
          body = JSON.parse(req.body) as Record<string, unknown>;
        } catch {
          body = {};
        }
      } else if (req.body && typeof req.body === 'object') {
        body = req.body as Record<string, unknown>;
      }
      const handled = await handleUpstoxNotifierWebhook(body);
      if (handled.matchedUserIds.length > 0) {
        for (const uid of handled.matchedUserIds) {
          lastBroadcastFeedStatus.delete(uid);
          marketEngine.setUserFeedState(uid, {
            status: 'LIVE',
            provider: 'UPSTOX',
            lastTickAt: marketEngine.getUserFeedState(uid).lastTickAt,
            lastError: null,
          });
          notifyUserFeedStatusIfChanged(uid);
          broadcastToUser(uid, {
            type: 'STATE_SYNC',
            payload: { reason: 'UPSTOX_AUTO_TOKEN_APPROVED', broker: 'UPSTOX' },
          });
        }
      }
      res.status(200).json({ ok: true, matched: handled.matchedUserIds.length });
    } catch (err) {
      console.error('Upstox notifier webhook error:', err);
      res.status(200).json({ ok: false });
    }
  },
);

app.post('/api/brokers/:broker/connect', requireAuth, async (req: AuthedRequest, res) => {
  const brokerId = normalizeBrokerId(req.params.broker);
  if (!brokerId) {
    res.status(400).json({ error: 'Unsupported broker.' });
    return;
  }
  const code = typeof req.body?.code === 'string' ? extractAuthCodeInput(req.body.code) : undefined;
  const totpOverride = typeof req.body?.totp === 'string' ? req.body.totp.trim() : undefined;
  const result = await connectOrExchangeBroker({
    userId: req.user!.id,
    broker: brokerId,
    code: code || undefined,
    totpOverride: totpOverride || undefined,
  });
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  const feedProvider = resolveLiveFeedProvider(req.user!.id);
  marketEngine.clearUserFeedState(req.user!.id, feedProvider, Boolean(feedProvider));
  lastBroadcastFeedStatus.delete(req.user!.id);
  notifyUserFeedStatusIfChanged(req.user!.id);
  res.json({
    ok: true,
    status: result.status,
    brokers: listAllBrokerStatuses(req.user!.id),
  });
});

app.post('/api/brokers/:broker/health', requireAuth, async (req: AuthedRequest, res) => {
  const brokerId = normalizeBrokerId(req.params.broker);
  if (!brokerId) {
    res.status(400).json({ error: 'Unsupported broker.' });
    return;
  }
  const status = await checkActiveBrokerHealthAndFunds(req.user!.id, brokerId);
  res.json(status);
});

app.post('/api/brokers/:broker/reconcile', requireAuth, async (req: AuthedRequest, res) => {
  const brokerId = normalizeBrokerId(req.params.broker);
  if (!brokerId) {
    res.status(400).json({ error: 'Unsupported broker.' });
    return;
  }
  const result = await reconcileActiveBrokerLiveState(req.user!.id, brokerId);
  if (!result.ok) {
    res.status(400).json({ error: result.error || 'Reconciliation failed.' });
    return;
  }
  if (result.fillDeltas && result.fillDeltas.length > 0) {
    await applyLiveReconciledFillDeltas(req.user!.id, result.fillDeltas);
  }
  res.json({
    ...result,
    snapshot: buildTerminalSnapshot(req.user!.id, 'LIVE'),
  });
});

app.post('/api/brokers/:broker/disconnect', requireAuth, (req: AuthedRequest, res) => {
  const brokerId = normalizeBrokerId(req.params.broker);
  if (!brokerId) {
    res.status(400).json({ error: 'Unsupported broker.' });
    return;
  }
  const status = disconnectActiveBroker(req.user!.id, brokerId);
  const feedProvider = resolveLiveFeedProvider(req.user!.id);
  marketEngine.clearUserFeedState(req.user!.id, feedProvider, Boolean(feedProvider));
  lastBroadcastFeedStatus.delete(req.user!.id);
  notifyUserFeedStatusIfChanged(req.user!.id);
  res.json({ ok: true, status, brokers: listAllBrokerStatuses(req.user!.id) });
});

// Universal OAuth callback for Zerodha, Upstox, 5Paisa, and Fyers
app.get(['/auth/callback/:broker', '/auth/callback/:broker/'], async (req, res) => {
  const brokerId = normalizeBrokerId(req.params.broker);
  if (!brokerId) {
    res.status(400).type('html').send(renderOAuthCallbackHtml(false, 'Unsupported broker callback.'));
    return;
  }
  const meta = BROKER_METADATA[brokerId];
  const code =
    typeof req.query['request_token'] === 'string'
      ? req.query['request_token']
      : typeof req.query['RequestToken'] === 'string'
        ? req.query['RequestToken']
        : typeof req.query['auth_code'] === 'string'
          ? req.query['auth_code']
          : typeof req.query['code'] === 'string'
            ? req.query['code']
            : undefined;
  const state =
    typeof req.query['state'] === 'string'
      ? req.query['state']
      : typeof req.query['State'] === 'string'
        ? req.query['State']
        : undefined;
  const error =
    typeof req.query['error'] === 'string'
      ? req.query['error']
      : req.query['status'] === 'error'
        ? String(req.query['message'] || `${meta.name} authorization denied`)
        : undefined;
  const stateNonce = req.cookies?.[FYERS_STATE_COOKIE_NAME] as string | undefined;
  res.clearCookie(FYERS_STATE_COOKIE_NAME, STATE_COOKIE_OPTS);

  const verified = consumeFyersOAuthState(state, stateNonce);
  if (error || !code || !verified.valid || !verified.userId) {
    const reasonMsg =
      error ||
      (!code
        ? `${meta.name} did not return an authorization code. Check that your Redirect URL matches exactly.`
        : verified.reason === 'missing_cookie'
          ? `Browser blocked the ${meta.name} OAuth state cookie. Allow third-party cookies or copy the code below into StrikeX.`
          : verified.reason === 'unknown_or_expired_state'
            ? `${meta.name} OAuth state expired or was issued by a different server instance. Copy the code below into StrikeX or retry.`
            : `Invalid or expired ${meta.name} OAuth state.`);
    res
      .status(400)
      .type('html')
      .send(
        renderOAuthCallbackHtml(
          false,
          reasonMsg,
          meta.name,
          brokerId,
          !error && code ? code : undefined,
          verified.openerOrigin,
        ),
      );
    return;
  }

  try {
    setActiveBroker(verified.userId, brokerId);
    const connected = await connectOrExchangeBroker({
      userId: verified.userId,
      broker: brokerId,
      code,
    });
    if (!connected.ok) {
      res
        .status(400)
        .type('html')
        .send(renderOAuthCallbackHtml(false, connected.error, meta.name, brokerId, undefined, verified.openerOrigin));
      return;
    }
    await reconcileActiveBrokerLiveState(verified.userId, brokerId).catch(() => {});
    const feedProvider = resolveLiveFeedProvider(verified.userId);
    marketEngine.clearUserFeedState(verified.userId, feedProvider, Boolean(feedProvider));
    lastBroadcastFeedStatus.delete(verified.userId);
    broadcastToUser(verified.userId, { type: 'STATE_SYNC', payload: { reason: 'BROKER_OAUTH_CONNECTED', broker: brokerId } });
    res.type('html').send(renderOAuthCallbackHtml(true, undefined, meta.name, brokerId, undefined, verified.openerOrigin));
  } catch (err) {
    console.error(`${meta.name} callback error:`, err);
    res
      .status(500)
      .type('html')
      .send(renderOAuthCallbackHtml(false, `${meta.name} token exchange failed.`, meta.name, brokerId, undefined, verified.openerOrigin));
  }
});

// Backward-compatible Fyers-specific endpoints (all route cleanly into the same engine)
app.get('/api/fyers/status', requireAuth, (req: AuthedRequest, res) => {
  res.json(getFyersBrokerStatus(req.user!.id));
});

app.post('/api/fyers/credentials', requireAuth, (req: AuthedRequest, res) => {
  const appId = typeof req.body?.appId === 'string' ? req.body.appId.trim() : '';
  const secretId = typeof req.body?.secretId === 'string' ? req.body.secretId.trim() : '';
  const staticIpNote = typeof req.body?.staticIpNote === 'string' ? req.body.staticIpNote.trim() : '';

  if (!appId || appId.length < 6) {
    res.status(400).json({ error: 'Enter a valid Fyers API v3 App ID (e.g. XXXXXXXX-100).' });
    return;
  }

  saveUserFyersCredentials({
    userId: req.user!.id,
    appId,
    secretId: secretId || undefined,
    staticIpNote,
  });
  res.json(getFyersBrokerStatus(req.user!.id));
});

app.get('/api/fyers/auth-url', requireAuth, (req: AuthedRequest, res) => {
  const openerOrigin = typeof req.query['origin'] === 'string' ? req.query['origin'] : undefined;
  const { state, nonce } = createFyersOAuthState(req.user!.id, 'FYERS', openerOrigin);
  const built = buildFyersAuthorizeUrl(req.user!.id, state);
  if ('error' in built) {
    res.status(400).json({ error: built.error });
    return;
  }
  res.cookie(FYERS_STATE_COOKIE_NAME, nonce, {
    ...STATE_COOKIE_OPTS,
    maxAge: 10 * 60 * 1000,
  });
  res.json({ url: built.url });
});

// Register BOTH with and without trailing slash per OAuth guidelines
app.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
  const authCode =
    typeof req.query['auth_code'] === 'string'
      ? req.query['auth_code']
      : typeof req.query['code'] === 'string'
        ? req.query['code']
        : undefined;
  const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
  const error =
    typeof req.query['error'] === 'string'
      ? req.query['error']
      : req.query['s'] === 'error'
        ? String(req.query['message'] || 'Fyers authorization denied')
        : undefined;
  const stateNonce = req.cookies?.[FYERS_STATE_COOKIE_NAME] as string | undefined;

  res.clearCookie(FYERS_STATE_COOKIE_NAME, STATE_COOKIE_OPTS);

  const verified = consumeFyersOAuthState(state, stateNonce);
  if (error || !authCode || !verified.valid || !verified.userId) {
    const reasonMsg =
      error ||
      (!authCode
        ? 'Fyers did not return an auth_code. Check that your Fyers App Redirect URL matches the published URL exactly.'
        : verified.reason === 'missing_cookie'
          ? 'Browser blocked the Fyers OAuth state cookie. Allow third-party cookies or copy the auth_code below and paste it into StrikeX.'
          : verified.reason === 'unknown_or_expired_state'
            ? 'Fyers OAuth state expired or was issued by another instance. Copy the auth_code below into StrikeX or retry login.'
            : 'Invalid or expired Fyers OAuth state.');
    res
      .status(400)
      .type('html')
      .send(
        renderOAuthCallbackHtml(
          false,
          reasonMsg,
          'Fyers',
          'FYERS',
          !error && authCode ? authCode : undefined,
          verified.openerOrigin,
        ),
      );
    return;
  }

  const targetBroker = normalizeBrokerId(verified.broker) ?? 'FYERS';
  const targetMeta = BROKER_METADATA[targetBroker];

  try {
    setActiveBroker(verified.userId, targetBroker);
    if (targetBroker === 'FYERS') {
      const exchanged = await exchangeFyersAuthCode(verified.userId, authCode);
      if (!exchanged.ok) {
        res
          .status(400)
          .type('html')
          .send(renderOAuthCallbackHtml(false, exchanged.error, 'Fyers', 'FYERS', undefined, verified.openerOrigin));
        return;
      }
      await reconcileFyersLiveState(verified.userId);
      lastBroadcastFeedStatus.delete(verified.userId);
      broadcastToUser(verified.userId, { type: 'STATE_SYNC', payload: { reason: 'BROKER_OAUTH_CONNECTED', broker: 'FYERS' } });
      res.type('html').send(renderOAuthCallbackHtml(true, undefined, 'Fyers', 'FYERS', undefined, verified.openerOrigin));
      return;
    }

    const connected = await connectOrExchangeBroker({
      userId: verified.userId,
      broker: targetBroker,
      code: authCode,
    });
    if (!connected.ok) {
      res
        .status(400)
        .type('html')
        .send(renderOAuthCallbackHtml(false, connected.error, targetMeta.name, targetBroker, undefined, verified.openerOrigin));
      return;
    }
    await reconcileActiveBrokerLiveState(verified.userId, targetBroker).catch(() => {});
    lastBroadcastFeedStatus.delete(verified.userId);
    broadcastToUser(verified.userId, { type: 'STATE_SYNC', payload: { reason: 'BROKER_OAUTH_CONNECTED', broker: targetBroker } });
    res.type('html').send(renderOAuthCallbackHtml(true, undefined, targetMeta.name, targetBroker, undefined, verified.openerOrigin));
  } catch (err) {
    console.error(`${targetMeta.name} callback error:`, err);
    res
      .status(500)
      .type('html')
      .send(renderOAuthCallbackHtml(false, `${targetMeta.name} token exchange failed.`, targetMeta.name, targetBroker, undefined, verified.openerOrigin));
  }
});

app.post('/api/fyers/exchange-code', requireAuth, async (req: AuthedRequest, res) => {
  const authCode = typeof req.body?.authCode === 'string' ? extractAuthCodeInput(req.body.authCode) : '';
  if (!authCode) {
    res.status(400).json({ error: 'Paste the auth_code returned by Fyers redirect URL.' });
    return;
  }
  setActiveBroker(req.user!.id, 'FYERS');
  const exchanged = await exchangeFyersAuthCode(req.user!.id, authCode);
  if (!exchanged.ok) {
    res.status(400).json({ error: exchanged.error });
    return;
  }
  await reconcileFyersLiveState(req.user!.id);
  marketEngine.clearUserFeedState(req.user!.id, 'FYERS', true);
  lastBroadcastFeedStatus.delete(req.user!.id);
  notifyUserFeedStatusIfChanged(req.user!.id);
  res.json({ ok: true, status: getFyersBrokerStatus(req.user!.id) });
});

app.post('/api/fyers/health', requireAuth, async (req: AuthedRequest, res) => {
  const status = await checkActiveBrokerHealthAndFunds(req.user!.id);
  res.json(status);
});

app.post('/api/fyers/reconcile', requireAuth, async (req: AuthedRequest, res) => {
  const result = await reconcileLiveBrokerAndSync(req.user!.id, { silent: false });
  if (!result.ok) {
    res.status(400).json({ error: result.error || 'Reconciliation failed.' });
    return;
  }
  res.json({
    ...result,
    snapshot: buildTerminalSnapshot(req.user!.id, 'LIVE'),
  });
});

app.post('/api/fyers/disconnect', requireAuth, (req: AuthedRequest, res) => {
  const status = disconnectActiveBroker(req.user!.id);
  res.json({ ok: true, status });
});

// ---------------------------------------------------------------------------
// 3. Terminal Snapshot, Instruments & Market Data
// ---------------------------------------------------------------------------
app.get('/api/terminal/snapshot', requireAuth, async (req: AuthedRequest, res) => {
  const mode = parseMode(req.query['mode']);
  let broker = getActiveBrokerStatus(req.user!.id);
  if (!broker.connected) {
    const renewed = await autoRenewBrokerIfEligible(req.user!.id, broker.broker).catch(() => false);
    if (renewed) {
      broker = getActiveBrokerStatus(req.user!.id);
    }
  }
  if (broker.connected) {
    const now = Date.now();
    if (mode === 'LIVE' && (!broker.lastReconciledAt || now - broker.lastReconciledAt > 8000)) {
      await reconcileLiveBrokerAndSync(req.user!.id, { silent: true }).catch(() => {});
    } else if (!broker.liveFunds) {
      await refreshActiveBrokerFunds(req.user!.id, false).catch(() => {});
    }
  }
  res.json(buildTerminalSnapshot(req.user!.id, mode));
});

app.get('/api/instruments/search', requireAuth, (req, res) => {
  const q = typeof req.query['q'] === 'string' ? req.query['q'] : '';
  res.json({
    instruments: searchInstruments(q, 50),
    meta: getSymbolMasterInfo(),
  });
});

app.post('/api/instruments/sync-master', requireAuth, async (req: AuthedRequest, res) => {
  const result = await syncFyersSymbolMaster();
  appendAuditLog({
    userId: req.user!.id,
    mode: 'SYSTEM',
    eventType: 'SYMBOL_MASTER_SYNC',
    summary: `Symbol master sync: ${result.total} contracts active (${result.addedOrUpdated} synced from Fyers CSV).`,
  });
  res.json({ ...result, meta: getSymbolMasterInfo() });
});

function resolveLiveFeedProvider(userId: string): LiveFeedProvider | null {
  const broker = getActiveBrokerStatus(userId);
  if (broker.connected && (broker.broker === 'FYERS' || broker.broker === 'UPSTOX')) {
    return broker.broker;
  }
  // If user is trading via another execution broker (Dhan/Zerodha/AngelOne/5Paisa) or disconnected primary,
  // check if either Fyers or Upstox live data session is connected for streaming quotes & charts.
  const fyers = getBrokerStatusFor(userId, 'FYERS');
  if (fyers.connected) return 'FYERS';
  const upstox = getBrokerStatusFor(userId, 'UPSTOX');
  if (upstox.connected) return 'UPSTOX';
  return null;
}

app.get('/api/market/quotes', requireAuth, async (req: AuthedRequest, res) => {
  const raw = typeof req.query['symbols'] === 'string' ? req.query['symbols'] : '';
  const syms = raw
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  const provider = resolveLiveFeedProvider(req.user!.id);
  if (syms.length > 0 && provider) {
    const now = Date.now();
    const userFeed = marketEngine.getUserFeedState(req.user!.id);
    const needsFetch =
      userFeed.status !== 'LIVE' ||
      syms.some((s) => {
        const q = marketEngine.getQuote(s);
        return !q || now - q.timestamp > 1000;
      });
    if (needsFetch) {
      const ladderSym = syms.find((s) => !s.endsWith('-INDEX'));
      await pullBrokerLiveFeedForUser(req.user!.id, syms, ladderSym, 800);
    }
  } else if (!provider) {
    marketEngine.setUserFeedState(req.user!.id, {
      status: 'DISCONNECTED',
      provider: null,
      lastTickAt: marketEngine.getUserFeedState(req.user!.id).lastTickAt,
      lastError: null,
    });
  }

  res.json({
    quotes: marketEngine.getQuotes(syms),
    provider,
    feedStatus: marketEngine.getUserFeedState(req.user!.id),
    serverTime: Date.now(),
  });
});

app.get('/api/market/underlyings', requireAuth, async (_req, res) => {
  await ensureLiveMcxFrontMonthFutures();
  res.json({ underlyings: getChartUnderlyingsList() });
});

app.get('/api/market/depth', requireAuth, async (req: AuthedRequest, res) => {
  const symbol = typeof req.query['symbol'] === 'string' ? req.query['symbol'].trim().toUpperCase() : '';
  if (!symbol || !symbol.includes(':')) {
    res.status(400).json({ error: 'Provide a valid NSE/BSE symbol for live market depth.' });
    return;
  }
  const provider = resolveLiveFeedProvider(req.user!.id);
  if (!provider) {
    res.status(503).json({ error: 'Connect Fyers or Upstox to load live market depth.' });
    return;
  }
  const tick = await marketEngine.fetchAndIngestLiveDepth(req.user!.id, symbol, provider);
  if (!tick) {
    res.status(404).json({ error: `No live ${provider} market depth available for ${symbol}.` });
    return;
  }
  res.json({ quote: tick });
});

app.get('/api/market/candles', requireAuth, async (req: AuthedRequest, res) => {
  const symbol = typeof req.query['symbol'] === 'string' ? req.query['symbol'] : 'NSE:NIFTY50-INDEX';
  const tfRaw = typeof req.query['tf'] === 'string' ? req.query['tf'] : '1m';
  const tf = (['1m', '3m', '5m', '15m', '1D'].includes(tfRaw) ? tfRaw : '1m') as
    | '1m'
    | '3m'
    | '5m'
    | '15m'
    | '1D';
  const provider = resolveLiveFeedProvider(req.user!.id);
  const result = await marketEngine.getCandles(
    symbol,
    tf,
    provider ? req.user!.id : undefined,
    provider ?? 'FYERS',
  );
  if (!result.ok) {
    res.status(result.statusCode).json({ error: result.error });
    return;
  }
  res.json({ candles: result.candles, feedSource: result.feedSource });
});

app.get('/api/market/option-chain', requireAuth, async (req: AuthedRequest, res) => {
  const underlying = typeof req.query['underlying'] === 'string' ? req.query['underlying'] : 'NIFTY';
  const expiry = typeof req.query['expiry'] === 'string' ? req.query['expiry'] : undefined;
  const broker = getActiveBrokerStatus(req.user!.id);
  const provider = resolveLiveFeedProvider(req.user!.id);
  const effectiveProvider =
    broker.broker === 'UPSTOX' || broker.broker === 'FYERS'
      ? broker.broker
      : (provider ?? broker.broker);
  const result =
    effectiveProvider === 'UPSTOX'
      ? await fetchUpstoxLiveOptionChain(req.user!.id, underlying, expiry)
      : await fetchFyersLiveOptionChain(req.user!.id, underlying, expiry);
  if (!result.ok) {
    res.status(result.statusCode).json({ error: result.error });
    return;
  }
  marketEngine.ingestLiveOptionChain(result.chain, result.meta);
  res.json(result.chain);
});

// ---------------------------------------------------------------------------
// 4. Orders, Baskets, Brackets, Positions, Safety & Kill Switch
// ---------------------------------------------------------------------------
app.post('/api/orders/preview', requireAuth, async (req: AuthedRequest, res) => {
  const mode = parseMode(req.body?.mode);
  const limits = getSafetyLimits(req.user!.id);
  const symbol = String(req.body?.symbol || '');
  let quote = marketEngine.getQuote(symbol);
  if ((!quote || !(quote.ltp > 0) || Date.now() - quote.timestamp > 5000) && symbol.includes(':')) {
    const provider = resolveLiveFeedProvider(req.user!.id);
    if (provider) {
      await marketEngine.overlayBrokerLiveFeed(req.user!.id, provider, [symbol], symbol).catch(() => {});
      quote = marketEngine.getQuote(symbol);
    }
  }
  const preview = validateAndSliceOrder({
    mode,
    symbol,
    side: req.body?.side === 'SELL' ? 'SELL' : 'BUY',
    orderType: (['MARKET', 'LIMIT', 'SL-M', 'SL-L'].includes(req.body?.orderType)
      ? req.body.orderType
      : 'LIMIT') as OrderType,
    product: (['INTRADAY', 'MARGIN', 'CNC'].includes(req.body?.product)
      ? req.body.product
      : 'INTRADAY') as ProductType,
    qty: Number(req.body?.qty || 0),
    price: Number(req.body?.price || 0),
    triggerPrice: Number(req.body?.triggerPrice || 0),
    currentLtp: quote?.ltp ?? 0,
    maxOrderValue: limits.maxOrderValue,
    killSwitchActive: mode === 'LIVE' ? limits.killSwitchLive : limits.killSwitchPaper,
    sessionOrdersUsed:
      mode === 'LIVE' ? limits.sessionOrderCountLive : limits.sessionOrderCountPaper,
    maxOrdersPerSession: limits.maxOrdersPerSession,
  });
  res.json(preview);
});

app.post('/api/orders', requireAuth, async (req: AuthedRequest, res) => {
  const mode = parseMode(req.body?.mode);
  const result = await submitOrder({
    userId: req.user!.id,
    mode,
    symbol: String(req.body?.symbol || ''),
    side: req.body?.side === 'SELL' ? 'SELL' : 'BUY',
    orderType: (['MARKET', 'LIMIT', 'SL-M', 'SL-L'].includes(req.body?.orderType)
      ? req.body.orderType
      : 'LIMIT') as OrderType,
    product: (['INTRADAY', 'MARGIN', 'CNC'].includes(req.body?.product)
      ? req.body.product
      : 'INTRADAY') as ProductType,
    qty: Number(req.body?.qty || 0),
    price: Number(req.body?.price || 0),
    triggerPrice: Number(req.body?.triggerPrice || 0),
    source: (['MANUAL', 'LADDER', 'BASKET', 'BRACKET', 'ALGO'].includes(req.body?.source)
      ? req.body.source
      : 'MANUAL') as 'MANUAL' | 'LADDER' | 'BASKET' | 'BRACKET' | 'ALGO',
    confirmLive: Boolean(req.body?.confirmLive),
    bracket: req.body?.bracket
      ? {
          enabled: Boolean(req.body.bracket.enabled),
          targetPoints: Number(req.body.bracket.targetPoints || 0),
          slPoints: Number(req.body.bracket.slPoints || 0),
          trailingPoints: Number(req.body.bracket.trailingPoints || 0),
        }
      : undefined,
  });

  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json({ ...result, snapshot: buildTerminalSnapshot(req.user!.id, mode) });
});

app.patch('/api/orders/:id', requireAuth, async (req: AuthedRequest, res) => {
  const result = await modifyOrder({
    userId: req.user!.id,
    orderId: String(req.params.id),
    qty: req.body?.qty !== undefined ? Number(req.body.qty) : undefined,
    price: req.body?.price !== undefined ? Number(req.body.price) : undefined,
    triggerPrice: req.body?.triggerPrice !== undefined ? Number(req.body.triggerPrice) : undefined,
  });
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

app.delete('/api/orders/:id', requireAuth, async (req: AuthedRequest, res) => {
  const result = await cancelOrder(req.user!.id, String(req.params.id), 'User cancelled');
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json(result);
});

app.post('/api/orders/basket', requireAuth, async (req: AuthedRequest, res) => {
  const mode = parseMode(req.body?.mode);
  const legs = Array.isArray(req.body?.legs) ? (req.body.legs as BasketLeg[]) : [];
  if (legs.length === 0 || legs.length > 20) {
    res.status(400).json({ error: 'Basket must contain between 1 and 20 legs.' });
    return;
  }
  const result = await executeBasket({
    userId: req.user!.id,
    mode,
    legs,
    confirmLive: Boolean(req.body?.confirmLive),
  });
  res.json({ ...result, snapshot: buildTerminalSnapshot(req.user!.id, mode) });
});

app.post('/api/brackets/:id/disarm', requireAuth, async (req: AuthedRequest, res) => {
  const result = await disarmBracketGroup(req.user!.id, String(req.params.id));
  res.json(result);
});

app.post('/api/positions/flatten', requireAuth, async (req: AuthedRequest, res) => {
  const mode = parseMode(req.body?.mode);
  const symbol = String(req.body?.symbol || '');
  const product = String(req.body?.product || 'INTRADAY') as ProductType;
  const row = db
    .prepare(`SELECT * FROM positions WHERE user_id = ? AND mode = ? AND symbol = ? AND product = ?`)
    .get(req.user!.id, mode, symbol, product) as Record<string, unknown> | undefined;
  if (!row || Number(row.net_qty) === 0) {
    res.status(400).json({ error: 'No open net position to square off.' });
    return;
  }
  const netQty = Number(row.net_qty);
  const result = await submitOrder({
    userId: req.user!.id,
    mode,
    symbol,
    side: netQty > 0 ? 'SELL' : 'BUY',
    orderType: 'MARKET',
    product,
    qty: Math.abs(netQty),
    price: 0,
    triggerPrice: 0,
    source: 'MANUAL',
    confirmLive: Boolean(req.body?.confirmLive),
  });
  if (!result.ok) {
    res.status(400).json(result);
    return;
  }
  res.json({ ...result, snapshot: buildTerminalSnapshot(req.user!.id, mode) });
});

app.post('/api/kill-switch', requireAuth, async (req: AuthedRequest, res) => {
  const mode = parseMode(req.body?.mode);
  const squareOffPositions = Boolean(req.body?.squareOffPositions);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 140) : 'Manual Kill Switch';
  const result = await triggerKillSwitch({
    userId: req.user!.id,
    mode,
    squareOffPositions,
    reason,
  });
  res.json({ ...result, snapshot: buildTerminalSnapshot(req.user!.id, mode) });
});

app.post('/api/kill-switch/reset', requireAuth, (req: AuthedRequest, res) => {
  const mode = parseMode(req.body?.mode);
  const col = mode === 'LIVE' ? 'kill_switch_live' : 'kill_switch_paper';
  db.prepare(`UPDATE safety_limits SET ${col} = 0, updated_at = ? WHERE user_id = ?`).run(
    Date.now(),
    req.user!.id,
  );
  appendAuditLog({
    userId: req.user!.id,
    mode,
    eventType: 'KILL_SWITCH_RESET',
    summary: `Kill switch manually cleared for ${mode} mode.`,
  });
  res.json({ ok: true, snapshot: buildTerminalSnapshot(req.user!.id, mode) });
});

app.post('/api/safety/unlock-live', requireAuth, (req: AuthedRequest, res) => {
  const broker = getActiveBrokerStatus(req.user!.id);
  if (!broker.connected) {
    res.status(400).json({
      error: `Connect and verify ${broker.brokerName} before unlocking LIVE mode.`,
    });
    return;
  }
  const ackPhrase = typeof req.body?.ackPhrase === 'string' ? req.body.ackPhrase.trim().toUpperCase() : '';
  if (ackPhrase !== 'ENABLE LIVE') {
    res.status(400).json({ error: 'Type "ENABLE LIVE" exactly to unlock real-money order routing.' });
    return;
  }
  const now = Date.now();
  db.prepare(`UPDATE safety_limits SET live_mode_unlocked_at = ?, updated_at = ? WHERE user_id = ?`).run(
    now,
    now,
    req.user!.id,
  );
  appendAuditLog({
    userId: req.user!.id,
    mode: 'LIVE',
    eventType: 'LIVE_MODE_UNLOCKED',
    summary: `Trader explicitly unlocked LIVE real-money trading for ${broker.brokerName} account ${broker.clientId || 'connected'}.`,
  });
  res.json({ ok: true, safetyLimits: getSafetyLimits(req.user!.id) });
});

app.post('/api/safety/lock-live', requireAuth, (req: AuthedRequest, res) => {
  db.prepare(`UPDATE safety_limits SET live_mode_unlocked_at = NULL, updated_at = ? WHERE user_id = ?`).run(
    Date.now(),
    req.user!.id,
  );
  appendAuditLog({
    userId: req.user!.id,
    mode: 'LIVE',
    eventType: 'LIVE_MODE_LOCKED',
    summary: 'LIVE trading locked; terminal returned to PAPER safety state.',
  });
  res.json({ ok: true, safetyLimits: getSafetyLimits(req.user!.id) });
});

app.patch('/api/safety/limits', requireAuth, (req: AuthedRequest, res) => {
  const cur = getSafetyLimits(req.user!.id);
  const maxOrdersPerSession = Math.round(
    clampFinite(req.body?.maxOrdersPerSession, cur.maxOrdersPerSession, 1, 500),
  );
  const maxOrderValue = clampFinite(req.body?.maxOrderValue, cur.maxOrderValue, 10_000, 100_000_000);
  const maxDailyLoss = clampFinite(req.body?.maxDailyLoss, cur.maxDailyLoss, 1000, 50_000_000);
  const requireLadderConfirmPaper =
    req.body?.requireLadderConfirmPaper !== undefined
      ? Boolean(req.body.requireLadderConfirmPaper)
      : cur.requireLadderConfirmPaper;

  db.prepare(
    `UPDATE safety_limits
     SET max_orders_per_session = ?, max_order_value = ?, max_daily_loss = ?, require_ladder_confirm_paper = ?, updated_at = ?
     WHERE user_id = ?`,
  ).run(
    maxOrdersPerSession,
    maxOrderValue,
    maxDailyLoss,
    requireLadderConfirmPaper ? 1 : 0,
    Date.now(),
    req.user!.id,
  );

  appendAuditLog({
    userId: req.user!.id,
    mode: 'SYSTEM',
    eventType: 'SAFETY_LIMITS_UPDATED',
    summary: `Risk limits updated: max ${maxOrdersPerSession} orders/session, max ₹${maxOrderValue.toLocaleString('en-IN')}/order, max daily loss ₹${maxDailyLoss.toLocaleString('en-IN')}.`,
  });

  res.json({ safetyLimits: getSafetyLimits(req.user!.id) });
});

app.patch('/api/paper/settings', requireAuth, (req: AuthedRequest, res) => {
  const cur = getPaperAccount(req.user!.id);
  const slippageBps = clampFinite(req.body?.slippageBps, cur.slippageBps, 0, 50);
  const enablePartialFills =
    req.body?.enablePartialFills !== undefined
      ? Boolean(req.body.enablePartialFills)
      : cur.enablePartialFills;

  db.prepare(
    `UPDATE paper_accounts SET slippage_bps = ?, enable_partial_fills = ?, updated_at = ? WHERE user_id = ?`,
  ).run(slippageBps, enablePartialFills ? 1 : 0, Date.now(), req.user!.id);

  res.json({ paperAccount: getPaperAccount(req.user!.id) });
});

app.post('/api/paper/reset', requireAuth, (req: AuthedRequest, res) => {
  const startingCapital = clampFinite(req.body?.startingCapital, 1_000_000, 50_000, 100_000_000);
  const now = Date.now();
  db.prepare(`DELETE FROM orders WHERE user_id = ? AND mode = 'PAPER'`).run(req.user!.id);
  db.prepare(`DELETE FROM trades WHERE user_id = ? AND mode = 'PAPER'`).run(req.user!.id);
  db.prepare(`DELETE FROM positions WHERE user_id = ? AND mode = 'PAPER'`).run(req.user!.id);
  db.prepare(`DELETE FROM bracket_groups WHERE user_id = ? AND mode = 'PAPER'`).run(req.user!.id);
  db.prepare(
    `UPDATE paper_accounts
     SET starting_capital = ?, available_cash = ?, used_margin = 0, realized_pnl = 0, unrealized_pnl = 0, updated_at = ?
     WHERE user_id = ?`,
  ).run(startingCapital, startingCapital, now, req.user!.id);
  db.prepare(
    `UPDATE safety_limits SET session_order_count_paper = 0, kill_switch_paper = 0, updated_at = ? WHERE user_id = ?`,
  ).run(now, req.user!.id);

  appendAuditLog({
    userId: req.user!.id,
    mode: 'PAPER',
    eventType: 'PAPER_ACCOUNT_RESET',
    summary: `Local paper account reset to ₹${startingCapital.toLocaleString('en-IN')}. Immutable audit trail preserved.`,
  });

  res.json({ snapshot: buildTerminalSnapshot(req.user!.id, 'PAPER') });
});

// ---------------------------------------------------------------------------
// 5. Alerts, Algo Rules, Protected Personal API Keys, Workspace & Audit Log
// ---------------------------------------------------------------------------
app.post('/api/alerts', requireAuth, (req: AuthedRequest, res) => {
  const mode = parseMode(req.body?.mode);
  const symbol = String(req.body?.symbol || '').toUpperCase();
  const metric = (['LTP', 'IV', 'MTM'].includes(req.body?.metric) ? req.body.metric : 'LTP') as
    | 'LTP'
    | 'IV'
    | 'MTM';
  const condition = req.body?.condition === 'BELOW' ? 'BELOW' : 'ABOVE';
  const threshold = Number(req.body?.threshold);
  const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 120) : '';

  if (!Number.isFinite(threshold)) {
    res.status(400).json({ error: 'Enter a valid numeric threshold.' });
    return;
  }
  const id = `alt-${crypto.randomUUID()}`;
  const now = Date.now();
  db.prepare(
    `INSERT INTO alerts (id, user_id, mode, symbol, metric, condition, threshold, active, triggered_at, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL, ?, ?)`,
  ).run(id, req.user!.id, mode, symbol || 'PORTFOLIO', metric, condition, threshold, note, now);

  appendAuditLog({
    userId: req.user!.id,
    mode,
    eventType: 'ALERT_CREATED',
    entityId: id,
    symbol: symbol || 'PORTFOLIO',
    summary: `Created alert: ${symbol || 'PORTFOLIO'} ${metric} ${condition} ${threshold}`,
  });

  res.status(201).json({ snapshot: buildTerminalSnapshot(req.user!.id, mode) });
});

app.delete('/api/alerts/:id', requireAuth, (req: AuthedRequest, res) => {
  db.prepare(`DELETE FROM alerts WHERE id = ? AND user_id = ?`).run(String(req.params.id), req.user!.id);
  res.json({ ok: true });
});

app.post('/api/algo/rules', requireAuth, (req: AuthedRequest, res) => {
  const mode = parseMode(req.body?.mode);
  const symbol = String(req.body?.symbol || '').toUpperCase();
  const inst = getInstrument(symbol);
  if (!inst || inst.instrumentType === 'INDEX') {
    res.status(400).json({ error: 'Select a valid tradable NSE/BSE symbol for the algo rule.' });
    return;
  }
  const qty = Number(req.body?.qty || inst.lotSize);
  if (qty <= 0 || qty % inst.lotSize !== 0) {
    res.status(400).json({ error: `Quantity must be a multiple of lot size ${inst.lotSize}.` });
    return;
  }
  const id = `alg-${crypto.randomUUID()}`;
  const now = Date.now();
  const name =
    typeof req.body?.name === 'string' && req.body.name.trim()
      ? req.body.name.trim().slice(0, 60)
      : `${inst.displayName} Trigger`;

  db.prepare(
    `INSERT INTO algo_rules (
       id, user_id, mode, name, symbol, trigger_metric, trigger_value, side, qty, product,
       order_type, target_points, sl_points, active, triggered_count, last_triggered_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, ?)`,
  ).run(
    id,
    req.user!.id,
    mode,
    name,
    symbol,
    ['LTP_ABOVE', 'LTP_BELOW', 'VWAP_CROSS_ABOVE', 'VWAP_CROSS_BELOW'].includes(req.body?.triggerMetric)
      ? req.body.triggerMetric
      : 'LTP_ABOVE',
    clampFinite(req.body?.triggerValue, 0, 0, 10_000_000),
    req.body?.side === 'SELL' ? 'SELL' : 'BUY',
    qty,
    ['INTRADAY', 'MARGIN', 'CNC'].includes(req.body?.product) ? req.body.product : 'INTRADAY',
    ['MARKET', 'LIMIT'].includes(req.body?.orderType) ? req.body.orderType : 'MARKET',
    clampFinite(req.body?.targetPoints, 0, 0, 100_000),
    clampFinite(req.body?.slPoints, 0, 0, 100_000),
    now,
  );

  appendAuditLog({
    userId: req.user!.id,
    mode,
    eventType: 'ALGO_RULE_CREATED',
    entityId: id,
    symbol,
    summary: `Armed algo rule "${name}" on ${symbol} (${mode})`,
  });

  res.status(201).json({ snapshot: buildTerminalSnapshot(req.user!.id, mode) });
});

app.patch('/api/algo/rules/:id', requireAuth, (req: AuthedRequest, res) => {
  const active = Boolean(req.body?.active);
  db.prepare(`UPDATE algo_rules SET active = ? WHERE id = ? AND user_id = ?`).run(
    active ? 1 : 0,
    String(req.params.id),
    req.user!.id,
  );
  res.json({ ok: true });
});

app.delete('/api/algo/rules/:id', requireAuth, (req: AuthedRequest, res) => {
  db.prepare(`DELETE FROM algo_rules WHERE id = ? AND user_id = ?`).run(
    String(req.params.id),
    req.user!.id,
  );
  res.json({ ok: true });
});

app.get('/api/algo/api-keys', requireAuth, (req: AuthedRequest, res) => {
  const rows = db
    .prepare(
      `SELECT id, label, key_prefix, allowed_mode, active, last_used_at, created_at
       FROM algo_api_keys WHERE user_id = ? ORDER BY created_at DESC`,
    )
    .all(req.user!.id);
  res.json({ keys: rows });
});

app.post('/api/algo/api-keys', requireAuth, (req: AuthedRequest, res) => {
  const label =
    typeof req.body?.label === 'string' && req.body.label.trim()
      ? req.body.label.trim().slice(0, 50)
      : 'Personal Webhook Key';
  const allowedMode = parseMode(req.body?.allowedMode);
  const rawKey = `sxk_${allowedMode.toLowerCase()}_${generateToken(18)}`;
  const keyHash = sha256Hex(rawKey);
  const keyPrefix = rawKey.slice(0, 14) + '••••';
  const id = `key-${crypto.randomUUID()}`;
  const now = Date.now();

  db.prepare(
    `INSERT INTO algo_api_keys (id, user_id, label, key_prefix, key_hash, allowed_mode, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
  ).run(id, req.user!.id, label, keyPrefix, keyHash, allowedMode, now);

  appendAuditLog({
    userId: req.user!.id,
    mode: allowedMode,
    eventType: 'ALGO_API_KEY_ISSUED',
    entityId: id,
    summary: `Issued scoped ${allowedMode} API order key "${label}" (${keyPrefix}).`,
  });

  // Return plaintext key ONCE at creation time
  res.status(201).json({ id, label, keyPrefix, allowedMode, secretKeyOnce: rawKey });
});

app.delete('/api/algo/api-keys/:id', requireAuth, (req: AuthedRequest, res) => {
  db.prepare(`DELETE FROM algo_api_keys WHERE id = ? AND user_id = ?`).run(
    String(req.params.id),
    req.user!.id,
  );
  res.json({ ok: true });
});

// Scoped Personal Algo / Webhook Order Endpoint (enforces exact same risk, freeze-slicing & kill switch)
app.post('/api/v1/algo/order', async (req, res) => {
  const rawKey = typeof req.headers['x-strikex-api-key'] === 'string' ? req.headers['x-strikex-api-key'].trim() : '';
  if (!rawKey) {
    res.status(401).json({ error: 'Missing X-StrikeX-Api-Key header.' });
    return;
  }
  const keyRow = db
    .prepare(`SELECT id, user_id, allowed_mode, active FROM algo_api_keys WHERE key_hash = ?`)
    .get(sha256Hex(rawKey)) as
    | { id: string; user_id: string; allowed_mode: TradingMode; active: number }
    | undefined;

  if (!keyRow || !keyRow.active) {
    res.status(401).json({ error: 'Invalid or revoked StrikeX API key.' });
    return;
  }

  const reqMode = parseMode(req.body?.mode ?? keyRow.allowed_mode);
  if (reqMode !== keyRow.allowed_mode) {
    res.status(403).json({
      error: `API key is strictly scoped to ${keyRow.allowed_mode} mode and cannot place ${reqMode} orders.`,
    });
    return;
  }

  db.prepare(`UPDATE algo_api_keys SET last_used_at = ? WHERE id = ?`).run(Date.now(), keyRow.id);

  const result = await submitOrder({
    userId: keyRow.user_id,
    mode: reqMode,
    symbol: String(req.body?.symbol || ''),
    side: req.body?.side === 'SELL' ? 'SELL' : 'BUY',
    orderType: (['MARKET', 'LIMIT', 'SL-M', 'SL-L'].includes(req.body?.orderType)
      ? req.body.orderType
      : 'LIMIT') as OrderType,
    product: (['INTRADAY', 'MARGIN', 'CNC'].includes(req.body?.product)
      ? req.body.product
      : 'INTRADAY') as ProductType,
    qty: Number(req.body?.qty || 0),
    price: Number(req.body?.price || 0),
    triggerPrice: Number(req.body?.triggerPrice || 0),
    source: 'ALGO',
    confirmLive: reqMode === 'LIVE' && Boolean(req.body?.confirmLive),
    bracket: req.body?.bracket,
  });

  res.status(result.ok ? 200 : 400).json(result);
});

app.put('/api/workspace', requireAuth, (req: AuthedRequest, res) => {
  const workspaces = Array.isArray(req.body?.workspaces) ? (req.body.workspaces as WorkspaceTab[]) : null;
  const watchlist = Array.isArray(req.body?.watchlist)
    ? (req.body.watchlist as string[]).filter((s) => typeof s === 'string').slice(0, 60)
    : null;
  const current = getUserWorkspaceConfig(req.user!.id);
  saveUserWorkspaceConfig(
    req.user!.id,
    workspaces && workspaces.length > 0 ? workspaces.slice(0, 12) : current.workspaces,
    watchlist && watchlist.length > 0 ? watchlist : current.watchlist,
  );
  res.json({ ok: true });
});

app.get('/api/audit', requireAuth, (req: AuthedRequest, res) => {
  const modeFilter = typeof req.query['mode'] === 'string' ? req.query['mode'] : 'ALL';
  const limit = Math.round(clampFinite(req.query['limit'], 150, 10, 400));
  const rows =
    modeFilter === 'ALL'
      ? (db
          .prepare(`SELECT * FROM audit_logs WHERE user_id = ? ORDER BY id DESC LIMIT ?`)
          .all(req.user!.id, limit) as Array<Record<string, unknown>>)
      : (db
          .prepare(`SELECT * FROM audit_logs WHERE user_id = ? AND mode = ? ORDER BY id DESC LIMIT ?`)
          .all(req.user!.id, modeFilter, limit) as Array<Record<string, unknown>>);

  res.json({ logs: rows.map(mapAuditRow) });
});

// ---------------------------------------------------------------------------
// 6. Real-Time WebSocket Hub & Fyers Live Feed Relay
// ---------------------------------------------------------------------------
interface ClientConnection {
  ws: WebSocket;
  userId: string | null;
  subscriptions: Set<string>;
  activeLadderSymbol: string | null;
}

const clients = new Set<ClientConnection>();

function broadcastToUser(userId: string, event: { type: string; payload: unknown }): void {
  const data = JSON.stringify(event);
  for (const client of clients) {
    if (client.userId === userId && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(data);
    }
  }
}

registerOrderEventBroadcaster(broadcastToUser);

const ALWAYS_STREAM_SYMBOLS = new Set([
  'NSE:NIFTY50-INDEX',
  'NSE:NIFTYBANK-INDEX',
  'NSE:FINNIFTY-INDEX',
  'NSE:MIDCPNIFTY-INDEX',
  'BSE:SENSEX-INDEX',
  'BSE:BANKEX-INDEX',
  'NSE:INDIAVIX-INDEX',
]);

marketEngine.subscribeTicks((ticks: QuoteTick[]) => {
  // Process paper order matching, MTM, brackets, alerts & algo rules on every live tick
  void processMarketTickBatch(ticks);

  if (clients.size === 0) return;
  for (const client of clients) {
    if (!client.userId || client.ws.readyState !== WebSocket.OPEN) continue;
    const filtered = ticks.filter(
      (t) => ALWAYS_STREAM_SYMBOLS.has(t.symbol) || client.subscriptions.has(t.symbol),
    );
    if (filtered.length > 0) {
      client.ws.send(JSON.stringify({ type: 'TICKS', payload: filtered }));
    }
  }
});

const livePollInFlight = new Map<string, Promise<void>>();
const lastLivePullAt = new Map<string, number>();
const lastBroadcastFeedStatus = new Map<string, string>();

function notifyUserFeedStatusIfChanged(userId: string): void {
  const st = marketEngine.getUserFeedState(userId);
  const sig = `${st.status}|${st.provider ?? ''}|${st.lastError ?? ''}`;
  if (lastBroadcastFeedStatus.get(userId) === sig) return;
  lastBroadcastFeedStatus.set(userId, sig);
  broadcastToUser(userId, { type: 'BROKER_FEED_STATUS', payload: st });
}

async function pullBrokerLiveFeedForUser(
  userId: string,
  symbols: string[],
  ladderSymbol?: string,
  minIntervalMs = 0,
): Promise<void> {
  const existing = livePollInFlight.get(userId);
  if (existing) {
    return existing;
  }
  const now = Date.now();
  if (minIntervalMs > 0 && now - (lastLivePullAt.get(userId) ?? 0) < minIntervalMs) {
    return;
  }
  const provider = resolveLiveFeedProvider(userId);
  if (!provider) {
    marketEngine.setUserFeedState(userId, {
      status: 'DISCONNECTED',
      provider: null,
      lastTickAt: marketEngine.getUserFeedState(userId).lastTickAt,
      lastError: null,
    });
    notifyUserFeedStatusIfChanged(userId);
    return;
  }

  lastLivePullAt.set(userId, now);
  const run = (async () => {
    try {
      await marketEngine.overlayBrokerLiveFeed(userId, provider, symbols, ladderSymbol, {
        depthIntervalMs: 3000,
      });
      notifyUserFeedStatusIfChanged(userId);
    } catch {
      notifyUserFeedStatusIfChanged(userId);
    } finally {
      livePollInFlight.delete(userId);
    }
  })();

  livePollInFlight.set(userId, run);
  return run;
}

// Rate-limited live broker feed poller for connected Fyers / Upstox users
setInterval(() => {
  const userSubs = new Map<string, { symbols: Set<string>; ladder?: string }>();
  for (const c of clients) {
    if (!c.userId || c.ws.readyState !== WebSocket.OPEN) continue;
    if (!resolveLiveFeedProvider(c.userId)) continue;
    let entry = userSubs.get(c.userId);
    if (!entry) {
      entry = { symbols: new Set(ALWAYS_STREAM_SYMBOLS), ladder: c.activeLadderSymbol ?? undefined };
      userSubs.set(c.userId, entry);
    }
    for (const s of c.subscriptions) entry.symbols.add(s);
    if (c.activeLadderSymbol) entry.ladder = c.activeLadderSymbol;
  }

  for (const [uid, info] of userSubs.entries()) {
    void pullBrokerLiveFeedForUser(uid, Array.from(info.symbols), info.ladder);
  }
}, 1500);

// Periodic LIVE broker reconciliation (orders, positions, trades, funds) for active connected users
setInterval(() => {
  const activeUsers = new Set<string>();
  for (const c of clients) {
    if (c.userId && c.ws.readyState === WebSocket.OPEN) {
      activeUsers.add(c.userId);
    }
  }
  for (const uid of activeUsers) {
    const broker = getActiveBrokerStatus(uid);
    if (!broker.connected) continue;
    const limits = getSafetyLimits(uid);
    const hasLiveWorking =
      Boolean(limits.liveModeUnlockedAt) ||
      Boolean(
        db
          .prepare(
            `SELECT 1 FROM orders WHERE user_id = ? AND mode = 'LIVE' AND status IN ('OPEN', 'PARTIALLY_FILLED', 'PENDING') LIMIT 1`,
          )
          .get(uid),
      ) ||
      Boolean(
        db
          .prepare(`SELECT 1 FROM positions WHERE user_id = ? AND mode = 'LIVE' AND net_qty != 0 LIMIT 1`)
          .get(uid),
      );

    if (hasLiveWorking) {
      void reconcileLiveBrokerAndSync(uid, { silent: true }).catch(() => {});
    } else if (!broker.liveFunds) {
      void refreshActiveBrokerFunds(uid, false).catch(() => {});
    }
  }
}, 15000);

// ---------------------------------------------------------------------------
// 7. Start HTTP + WS + Vite / Production Static Server on Port 3000
// ---------------------------------------------------------------------------
async function startServer() {
  const port = Number(process.env['PORT'] || 3000);
  const server = http.createServer(app);

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws) => {
    const conn: ClientConnection = {
      ws,
      userId: null,
      subscriptions: new Set(ALWAYS_STREAM_SYMBOLS),
      activeLadderSymbol: null,
    };
    clients.add(conn);

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          token?: string;
          symbols?: string[];
          activeLadderSymbol?: string;
        };
        if (msg.type === 'AUTH' && typeof msg.token === 'string') {
          const user = getUserBySessionToken(msg.token);
          if (!user) {
            ws.send(JSON.stringify({ type: 'AUTH_ERROR', payload: 'Invalid session' }));
            ws.close();
            return;
          }
          conn.userId = user.id;
          ws.send(JSON.stringify({ type: 'AUTH_OK', payload: { userId: user.id } }));
          ws.send(
            JSON.stringify({
              type: 'BROKER_FEED_STATUS',
              payload: marketEngine.getUserFeedState(user.id),
            }),
          );
          const cached = marketEngine.getQuotes(Array.from(conn.subscriptions));
          if (cached.length > 0) {
            ws.send(JSON.stringify({ type: 'TICKS', payload: cached }));
          }
          void (async () => {
            if (!resolveLiveFeedProvider(user.id)) {
              const renewed = await autoRenewBrokerIfEligible(user.id).catch(() => false);
              if (renewed) {
                lastBroadcastFeedStatus.delete(user.id);
                broadcastToUser(user.id, {
                  type: 'STATE_SYNC',
                  payload: { reason: 'BROKER_AUTO_TOKEN_RENEWED' },
                });
              }
            }
            await pullBrokerLiveFeedForUser(user.id, Array.from(conn.subscriptions), undefined, 300);
          })();
        } else if (msg.type === 'SUBSCRIBE' && conn.userId) {
          if (Array.isArray(msg.symbols)) {
            conn.subscriptions = new Set([
              ...ALWAYS_STREAM_SYMBOLS,
              ...msg.symbols
                .filter((s): s is string => typeof s === 'string')
                .map((s) => s.trim().toUpperCase())
                .filter(Boolean)
                .slice(0, 80),
            ]);
          }
          if (typeof msg.activeLadderSymbol === 'string' && msg.activeLadderSymbol.trim()) {
            conn.activeLadderSymbol = msg.activeLadderSymbol.trim().toUpperCase();
            conn.subscriptions.add(conn.activeLadderSymbol);
          }
          const cached = marketEngine.getQuotes(Array.from(conn.subscriptions));
          if (cached.length > 0) {
            ws.send(JSON.stringify({ type: 'TICKS', payload: cached }));
          }
          void pullBrokerLiveFeedForUser(
            conn.userId,
            Array.from(conn.subscriptions),
            conn.activeLadderSymbol ?? undefined,
          );
        } else if (msg.type === 'PING') {
          ws.send(JSON.stringify({ type: 'PONG', payload: Date.now() }));
        }
      } catch {
        // Ignore malformed client WS messages
      }
    });

    ws.on('close', () => {
      clients.delete(conn);
    });
  });

  // Safe JSON error handler for malformed JSON payloads and unexpected API errors
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status =
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    if (req.path.startsWith('/api/')) {
      const message =
        status === 400
          ? 'Malformed JSON request body.'
          : 'Internal server error. Please retry.';
      res.status(status).json({ error: message });
      return;
    }
    next(err);
  });

  if (process.env['NODE_ENV'] !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve('dist');
    app.use(express.static(distPath));
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  server.listen(port, '0.0.0.0', () => {
    console.log(`StrikeX Trading Terminal listening on http://0.0.0.0:${port}`);
  });
}

startServer();
