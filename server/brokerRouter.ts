import type { BrokerCatalogItem, BrokerId, BrokerStatus, OrderRecord } from '../shared/types.ts';
import { appendAuditLog, db } from './db.ts';
import {
  ALL_BROKER_IDS,
  authenticateNonFyersBroker,
  BROKER_METADATA,
  buildNonFyersAuthorizeUrl,
  cancelLiveNonFyersOrder,
  checkNonFyersHealthAndFunds,
  clearBrokerSessionToken,
  getNonFyersBrokerStatus,
  inspectBrokerEnv,
  modifyLiveNonFyersOrder,
  normalizeBrokerId,
  placeLiveNonFyersOrder,
  reconcileNonFyersLiveState,
  refreshAngelOneSession,
  requestUpstoxAutomatedToken,
} from './brokerAdapters.ts';
import {
  buildFyersAuthorizeUrl,
  cancelLiveFyersOrder,
  checkFyersHealthAndFunds,
  disconnectFyersBroker,
  exchangeFyersAuthCode,
  exitAllLiveFyersPositions,
  getBrokerStatus as getFyersBrokerStatus,
  modifyLiveFyersOrder,
  placeLiveFyersOrder,
  reconcileFyersLiveState,
  refreshFyersAccessToken,
  refreshFyersFundsOnly,
  type ReconciledFillDelta,
} from './fyersClient.ts';
import {
  getBrokerCredentialModes,
  getBrokerEnvChecks,
  getBrokerRedirectUri,
  getBrokerRedirectUriSource,
} from './oauthHelpers.ts';

export { ALL_BROKER_IDS, BROKER_METADATA, normalizeBrokerId, type ReconciledFillDelta };

export function getActiveBrokerId(userId: string): BrokerId {
  const row = db
    .prepare(`SELECT broker FROM broker_connections WHERE user_id = ?`)
    .get(userId) as { broker?: string } | undefined;
  return normalizeBrokerId(row?.broker) ?? 'FYERS';
}

export function setActiveBroker(userId: string, broker: BrokerId): BrokerStatus {
  const now = Date.now();
  const prev = getActiveBrokerId(userId);
  db.prepare(
    `INSERT INTO broker_connections (user_id, broker, static_ip_note, health_status, updated_at)
     VALUES (?, ?, '', 'DISCONNECTED', ?)
     ON CONFLICT(user_id) DO UPDATE SET broker = excluded.broker, updated_at = excluded.updated_at`,
  ).run(userId, broker, now);

  if (prev !== broker) {
    // Switching brokers always re-locks LIVE mode until explicitly unlocked for the new broker
    db.prepare(`UPDATE safety_limits SET live_mode_unlocked_at = NULL, updated_at = ? WHERE user_id = ?`).run(
      now,
      userId,
    );
    appendAuditLog({
      userId,
      mode: 'SYSTEM',
      eventType: 'ACTIVE_BROKER_CHANGED',
      summary: `Active broker switched from ${BROKER_METADATA[prev].name} to ${BROKER_METADATA[broker].name}. Live mode re-locked.`,
    });
  }
  return getBrokerStatusFor(userId, broker);
}

export function getBrokerStatusFor(userId: string, broker: BrokerId): BrokerStatus {
  if (broker === 'FYERS') {
    return getFyersBrokerStatus(userId);
  }
  return getNonFyersBrokerStatus(userId, broker);
}

export function getActiveBrokerStatus(userId: string): BrokerStatus {
  return getBrokerStatusFor(userId, getActiveBrokerId(userId));
}

export function listAllBrokerStatuses(userId: string): BrokerCatalogItem[] {
  const active = getActiveBrokerId(userId);
  return ALL_BROKER_IDS.map((id) => {
    const meta = BROKER_METADATA[id];
    const st = getBrokerStatusFor(userId, id);
    const envInfo = inspectBrokerEnv(id);
    return {
      id,
      name: meta.name,
      apiLabel: meta.apiLabel,
      authFlow: meta.authFlow,
      envConfigured: st.hasAppCredentials,
      hasDirectToken: Boolean(envInfo.directAccessToken),
      connected: st.connected,
      healthStatus: st.healthStatus,
      clientId: st.clientId,
      clientName: st.clientName,
      credentialMasked: st.appIdMasked,
      redirectUri: getBrokerRedirectUri(meta.slug),
      redirectUriSource: getBrokerRedirectUriSource(meta.slug),
      notifierUrl: st.notifierUrl,
      tokenRequestPending: st.tokenRequestPending,
      hasRefreshToken: st.hasRefreshToken,
      hasPinConfigured: st.hasPinConfigured,
      autoTokenSupported: st.autoTokenSupported,
      requiredEnvVars: meta.requiredEnvVars,
      envVarChecks: getBrokerEnvChecks(id),
      credentialModes: getBrokerCredentialModes(id),
      isActive: id === active,
    };
  });
}

export function buildBrokerAuthUrl(
  userId: string,
  broker: BrokerId,
  state: string,
): { url: string; redirectUri?: string; clientIdMasked?: string } | { error: string } {
  if (broker === 'FYERS') {
    const built = buildFyersAuthorizeUrl(userId, state);
    if ('error' in built) return built;
    return {
      ...built,
      redirectUri: getBrokerRedirectUri('fyers'),
    };
  }
  return buildNonFyersAuthorizeUrl(broker, state);
}

export async function triggerBrokerAutoToken(
  userId: string,
  broker: BrokerId,
  options?: { pin?: string; totp?: string },
): Promise<
  | {
      ok: true;
      mode: 'IMMEDIATE' | 'PENDING_APPROVAL';
      status: BrokerStatus;
      message: string;
      authorizationExpiry?: number;
      notifierUrl?: string;
    }
  | { ok: false; error: string }
> {
  setActiveBroker(userId, broker);

  if (broker === 'FYERS') {
    const res = await refreshFyersAccessToken(userId, options?.pin, true);
    if (!res.ok) return { ok: false, error: res.error };
    await reconcileFyersLiveState(userId, { silent: true }).catch(() => {});
    return {
      ok: true,
      mode: 'IMMEDIATE',
      status: getFyersBrokerStatus(userId),
      message: `Fyers daily token auto-renewed (${res.clientId}).`,
    };
  }

  if (broker === 'UPSTOX') {
    const res = await requestUpstoxAutomatedToken(userId);
    if (!res.ok) return { ok: false, error: res.error };
    return {
      ok: true,
      mode: 'PENDING_APPROVAL',
      status: getNonFyersBrokerStatus(userId, 'UPSTOX'),
      authorizationExpiry: res.authorizationExpiry,
      notifierUrl: res.notifierUrl,
      message:
        'Approval request sent to your Upstox app & WhatsApp. Tap Approve to connect automatically.',
    };
  }

  if (broker === 'ANGELONE') {
    const res = await refreshAngelOneSession(userId, options?.totp, true);
    if (!res.ok) return { ok: false, error: res.error };
    await reconcileNonFyersLiveState(userId, 'ANGELONE').catch(() => {});
    return {
      ok: true,
      mode: 'IMMEDIATE',
      status: getNonFyersBrokerStatus(userId, 'ANGELONE'),
      message: `AngelOne SmartAPI session auto-generated (${res.clientId}).`,
    };
  }

  return {
    ok: false,
    error: `${BROKER_METADATA[broker].name} does not support automatic token generation. Use OAuth Login or update your daily token in Settings > Secrets.`,
  };
}

export async function autoRenewBrokerIfEligible(
  userId: string,
  broker?: BrokerId,
): Promise<boolean> {
  const target = broker ?? getActiveBrokerId(userId);
  const st = getBrokerStatusFor(userId, target);
  if (st.connected) return false;

  if (target === 'FYERS' && st.hasRefreshToken && st.hasPinConfigured) {
    const res = await refreshFyersAccessToken(userId).catch(() => ({ ok: false as const }));
    return res.ok;
  }
  if (target === 'ANGELONE' && st.hasAppCredentials) {
    const res = await refreshAngelOneSession(userId).catch(() => ({ ok: false as const }));
    return res.ok;
  }
  return false;
}

export async function connectOrExchangeBroker(params: {
  userId: string;
  broker: BrokerId;
  code?: string;
  totpOverride?: string;
}): Promise<{ ok: true; status: BrokerStatus } | { ok: false; error: string }> {
  setActiveBroker(params.userId, params.broker);

  if (params.broker === 'FYERS') {
    if (params.code) {
      const ex = await exchangeFyersAuthCode(params.userId, params.code);
      if (!ex.ok) return { ok: false, error: ex.error };
      await reconcileFyersLiveState(params.userId);
      return { ok: true, status: getFyersBrokerStatus(params.userId) };
    }
    // Check if backend FYERS_ACCESS_TOKEN is already configured & valid
    let st = await checkFyersHealthAndFunds(params.userId);
    if (!st.connected && st.hasRefreshToken && st.hasPinConfigured) {
      const renewed = await refreshFyersAccessToken(params.userId);
      if (renewed.ok) {
        st = getFyersBrokerStatus(params.userId);
      }
    }
    if (st.connected) {
      await reconcileFyersLiveState(params.userId);
      return { ok: true, status: getFyersBrokerStatus(params.userId) };
    }
    return {
      ok: false,
      error: st.hasRefreshToken
        ? 'Fyers daily token expired. Enter your 4-digit Fyers PIN in Auto-Renew Token or complete OAuth login.'
        : 'Fyers requires either FYERS_ACCESS_TOKEN in backend env or completing daily OAuth login with FYERS_APP_ID & FYERS_SECRET_ID.',
    };
  }

  const res = await authenticateNonFyersBroker({
    userId: params.userId,
    broker: params.broker,
    code: params.code,
    totpOverride: params.totpOverride,
  });
  if (!res.ok) return { ok: false, error: res.error };

  await reconcileNonFyersLiveState(params.userId, params.broker).catch(() => {});
  return { ok: true, status: getNonFyersBrokerStatus(params.userId, params.broker) };
}

export async function checkActiveBrokerHealthAndFunds(
  userId: string,
  broker?: BrokerId,
): Promise<BrokerStatus> {
  const target = broker ?? getActiveBrokerId(userId);
  if (target === 'FYERS') {
    return checkFyersHealthAndFunds(userId);
  }
  return checkNonFyersHealthAndFunds(userId, target);
}

export async function refreshActiveBrokerFunds(
  userId: string,
  force = false,
): Promise<BrokerStatus['liveFunds']> {
  const target = getActiveBrokerId(userId);
  if (target === 'FYERS') {
    return refreshFyersFundsOnly(userId, force);
  }
  const st = await checkNonFyersHealthAndFunds(userId, target);
  return st.liveFunds;
}

export async function reconcileActiveBrokerLiveState(
  userId: string,
  broker?: BrokerId,
  options?: { silent?: boolean },
): Promise<{
  ok: boolean;
  reconciledOrders: number;
  reconciledPositions: number;
  reconciledTrades: number;
  fillDeltas?: ReconciledFillDelta[];
  error?: string;
}> {
  const target = broker ?? getActiveBrokerId(userId);
  if (target === 'FYERS') {
    return reconcileFyersLiveState(userId, options);
  }
  return reconcileNonFyersLiveState(userId, target);
}

export function disconnectActiveBroker(userId: string, broker?: BrokerId): BrokerStatus {
  const target = broker ?? getActiveBrokerId(userId);
  if (target === 'FYERS') {
    disconnectFyersBroker(userId);
    return getFyersBrokerStatus(userId);
  }
  clearBrokerSessionToken(userId, target);
  db.prepare(`UPDATE safety_limits SET live_mode_unlocked_at = NULL, updated_at = ? WHERE user_id = ?`).run(
    Date.now(),
    userId,
  );
  appendAuditLog({
    userId,
    mode: 'SYSTEM',
    eventType: 'BROKER_DISCONNECTED',
    summary: `${BROKER_METADATA[target].name} session disconnected and live mode locked.`,
  });
  return getNonFyersBrokerStatus(userId, target);
}

export async function placeLiveBrokerOrder(
  userId: string,
  order: OrderRecord,
): Promise<{
  brokerOrderId?: string;
  intentStatus: OrderRecord['intentStatus'];
  status: OrderRecord['status'];
  rejectReason?: string;
}> {
  const broker = getActiveBrokerId(userId);
  if (broker === 'FYERS') {
    return placeLiveFyersOrder(userId, order);
  }
  return placeLiveNonFyersOrder(userId, broker, order);
}

export async function modifyLiveBrokerOrder(
  userId: string,
  brokerOrderId: string,
  updates: { qty?: number; price?: number; triggerPrice?: number; orderType: OrderRecord['orderType'] },
): Promise<{ ok: boolean; error?: string }> {
  const broker = getActiveBrokerId(userId);
  if (broker === 'FYERS') {
    return modifyLiveFyersOrder(userId, brokerOrderId, updates);
  }
  return modifyLiveNonFyersOrder(userId, broker, brokerOrderId, updates);
}

export async function cancelLiveBrokerOrder(
  userId: string,
  brokerOrderId: string,
): Promise<{ ok: boolean; error?: string }> {
  const broker = getActiveBrokerId(userId);
  if (broker === 'FYERS') {
    return cancelLiveFyersOrder(userId, brokerOrderId);
  }
  return cancelLiveNonFyersOrder(userId, broker, brokerOrderId);
}

export async function exitAllLiveBrokerPositions(userId: string): Promise<{ ok: boolean; error?: string }> {
  const broker = getActiveBrokerId(userId);
  if (broker === 'FYERS') {
    return exitAllLiveFyersPositions(userId);
  }

  // For non-Fyers brokers without a single exit-all endpoint, place opposing MARKET orders per open LIVE position
  const openRows = db
    .prepare(`SELECT * FROM positions WHERE user_id = ? AND mode = 'LIVE' AND net_qty != 0`)
    .all(userId) as Array<Record<string, unknown>>;

  for (const r of openRows) {
    const netQty = Number(r.net_qty);
    const exitOrd: OrderRecord = {
      id: `kill-${Date.now()}`,
      userId,
      mode: 'LIVE',
      orderTag: `SXK${Date.now().toString(36).slice(-8).toUpperCase()}`,
      symbol: String(r.symbol),
      exchange:
        String(r.exchange) === 'MCX'
          ? 'MCX'
          : String(r.exchange) === 'BSE'
            ? 'BSE'
            : 'NSE',
      segment: (String(r.segment) === 'CM' ? 'CM' : 'FO'),
      side: netQty > 0 ? 'SELL' : 'BUY',
      orderType: 'MARKET',
      product: (String(r.product) as OrderRecord['product']) || 'INTRADAY',
      qty: Math.abs(netQty),
      filledQty: 0,
      price: 0,
      triggerPrice: 0,
      avgFillPrice: 0,
      intentStatus: 'LOCAL_INTENT',
      status: 'OPEN',
      sliceIndex: 1,
      sliceTotal: 1,
      source: 'KILL_SWITCH',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await placeLiveNonFyersOrder(userId, broker, exitOrd);
  }
  return { ok: true };
}
