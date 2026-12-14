import crypto from 'node:crypto';

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING_STATES = 1000;

interface PendingFyersStateEntry {
  nonceHash: string;
  userId: string;
  broker: string;
  expiresAt: number;
}

const globalStore = globalThis as typeof globalThis & {
  __fyersPendingStates?: Map<string, PendingFyersStateEntry>;
};

const pendingStates = (globalStore.__fyersPendingStates ??= new Map());

export const FYERS_STATE_COOKIE_NAME = 'fyers_oauth_state_nonce';

export function getAppUrl(): string {
  const raw = process.env['APP_URL'] || 'http://localhost:3000';
  return raw.replace(/\/+$/, '');
}

export function getExpectedOrigin(): string {
  return new URL(getAppUrl()).origin;
}

export function isAllowedRequestOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return false;
  return originHeader === getExpectedOrigin() || originHeader === 'http://localhost:3000';
}

export function getFyersRedirectUri(callbackPath = '/auth/callback'): string {
  const override = process.env['FYERS_REDIRECT_URI']?.trim();
  if (override) return override;
  return `${getAppUrl()}${callbackPath}`;
}

export function getBrokerRedirectUri(brokerSlug: string): string {
  if (brokerSlug === 'fyers') {
    return getFyersRedirectUri('/auth/callback');
  }
  if (brokerSlug === 'upstox') {
    const override = process.env['UPSTOX_REDIRECT_URI']?.trim();
    if (override) return override;
  }
  return `${getAppUrl()}/auth/callback/${brokerSlug}`;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function createFyersOAuthState(
  userId: string,
  broker = 'FYERS',
): { state: string; nonce: string } {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (!oldestKey) break;
    pendingStates.delete(oldestKey);
  }
  const state = crypto.randomBytes(24).toString('hex');
  const nonce = crypto.randomBytes(24).toString('hex');
  pendingStates.set(state, {
    nonceHash: sha256Hex(nonce),
    userId,
    broker,
    expiresAt: now + STATE_TTL_MS,
  });
  return { state, nonce };
}

export function consumeFyersOAuthState(
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): { valid: boolean; userId?: string; broker?: string } {
  if (!incomingState || !cookieNonce) return { valid: false };
  const entry = pendingStates.get(incomingState);
  if (!entry) return { valid: false };
  pendingStates.delete(incomingState); // Single-use
  if (entry.expiresAt <= Date.now()) return { valid: false };

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  const match =
    expectedBuf.length === actualBuf.length &&
    crypto.timingSafeEqual(expectedBuf, actualBuf);

  return match ? { valid: true, userId: entry.userId, broker: entry.broker } : { valid: false };
}

export function extractAuthCodeInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.includes('auth_code=') || trimmed.includes('request_token=')) {
    try {
      const parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://callback.local/?${trimmed.replace(/^\?/, '')}`);
      const extracted =
        parsed.searchParams.get('auth_code') ||
        parsed.searchParams.get('request_token') ||
        parsed.searchParams.get('RequestToken') ||
        parsed.searchParams.get('code');
      if (extracted && extracted.trim()) {
        return extracted.trim();
      }
    } catch {
      // Fall back to raw trimmed token
    }
  }
  return trimmed;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderOAuthCallbackHtml(
  success: boolean,
  message?: string,
  brokerLabel = 'Broker',
  brokerId = 'FYERS',
): string {
  const payload = success
    ? { type: 'BROKER_OAUTH_SUCCESS', legacyType: 'FYERS_OAUTH_SUCCESS', broker: brokerId }
    : {
        type: 'BROKER_OAUTH_ERROR',
        legacyType: 'FYERS_OAUTH_ERROR',
        broker: brokerId,
        error: message || `${brokerLabel} authentication failed`,
      };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const safeLabel = escapeHtml(brokerLabel);
  const safeDetail = message ? escapeHtml(message) : '';
  const statusText = success
    ? `${safeLabel} broker session verified. This window will close automatically.`
    : safeDetail
      ? `${safeLabel} authentication failed: ${safeDetail}`
      : `${safeLabel} authentication failed. You can close this window and retry.`;

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>StrikeX — ${safeLabel} Callback</title>
    <style>
      body { background:#ffffff; color:#0f172a; font-family:system-ui,sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; }
      .box { border:1px solid #e2e8f0; background:#f8fafc; padding:24px 28px; border-radius:12px; max-width:420px; text-align:center; }
      h2 { margin:0 0 8px; font-size:17px; color:${success ? '#047857' : '#be123c'}; }
      p { font-size:13px; line-height:1.5; color:#475569; margin:0 0 16px; word-break:break-word; }
      button { padding:8px 18px; border:0; border-radius:8px; background:#4f46e5; color:#fff; font-weight:600; font-size:13px; cursor:pointer; }
    </style>
  </head>
  <body>
    <div class="box">
      <h2>${success ? `${safeLabel} Connected` : `${safeLabel} Login Failed`}</h2>
      <p>${statusText}</p>
      <button type="button" onclick="window.close()">Close Window</button>
    </div>
    <script>
      (function () {
        var msg = ${safeJson};
        var isSuccess = ${success ? 'true' : 'false'};
        try {
          if (typeof BroadcastChannel !== 'undefined') {
            var ch = new BroadcastChannel('strikex_oauth_channel');
            ch.postMessage(msg);
            ch.close();
          }
        } catch (e) {}
        try {
          if (window.opener) {
            window.opener.postMessage(msg, window.location.origin);
            if (msg.legacyType) {
              window.opener.postMessage({ type: msg.legacyType, error: msg.error, broker: msg.broker }, window.location.origin);
            }
          }
        } catch (e) {}
        if (isSuccess) {
          try {
            window.close();
          } catch (e) {}
        }
      })();
    </script>
  </body>
</html>`;
}
