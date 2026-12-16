import crypto from 'node:crypto';
import type { BrokerCredentialMode, BrokerId, EnvVarCheckItem } from '../shared/types.ts';

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING_STATES = 1000;

interface PendingFyersStateEntry {
  nonceHash: string;
  userId: string;
  broker: string;
  openerOrigin?: string;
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

export function sanitizeSafeOrigin(raw: string | undefined): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.origin === getExpectedOrigin()) return parsed.origin;
    if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return parsed.origin;
    }
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'ai.studio' ||
        parsed.hostname.endsWith('.ai.studio') ||
        parsed.hostname.endsWith('.run.app'))
    ) {
      return parsed.origin;
    }
  } catch {
    // ignore malformed origin
  }
  return undefined;
}

export function isAllowedRequestOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return false;
  return originHeader === getExpectedOrigin() || originHeader === 'http://localhost:3000';
}

export function getUpstoxNotifierUrl(): string {
  return `${getAppUrl()}/api/brokers/upstox/notifier`;
}

export function sanitizeRedirectOverride(raw: string | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  let candidate = raw.trim().replace(/^['"]+|['"]+$/g, '').trim();
  if (!candidate) return '';
  for (let i = 0; i < 2; i += 1) {
    try {
      const parsed = new URL(candidate);
      const host = parsed.hostname.toLowerCase();
      if ((host === 'google.com' || host.endsWith('.google.com')) && parsed.pathname === '/url') {
        const unwrapped = parsed.searchParams.get('q') || parsed.searchParams.get('url');
        if (unwrapped && /^https?:\/\//i.test(unwrapped.trim())) {
          candidate = unwrapped.trim();
          continue;
        }
      }
      return candidate;
    } catch {
      return candidate;
    }
  }
  return candidate;
}

export function getFyersRedirectUri(callbackPath = '/auth/callback'): string {
  const override = sanitizeRedirectOverride(process.env['FYERS_REDIRECT_URI']);
  if (override) return override;
  return `${getAppUrl()}${callbackPath}`;
}

export function getBrokerRedirectUri(brokerSlug: string): string {
  if (brokerSlug === 'fyers') {
    return getFyersRedirectUri('/auth/callback');
  }
  if (brokerSlug === 'upstox') {
    const override = sanitizeRedirectOverride(
      process.env['UPSTOX_REDIRECT_URI'] || process.env['UPSTOX_REDIRECT_URL'],
    );
    if (override) return override;
  }
  return `${getAppUrl()}/auth/callback/${brokerSlug}`;
}

export function getBrokerRedirectUriSource(brokerSlug: string): 'ENV_OVERRIDE' | 'APP_URL' {
  if (brokerSlug === 'fyers' && sanitizeRedirectOverride(process.env['FYERS_REDIRECT_URI'])) {
    return 'ENV_OVERRIDE';
  }
  if (
    brokerSlug === 'upstox' &&
    sanitizeRedirectOverride(process.env['UPSTOX_REDIRECT_URI'] || process.env['UPSTOX_REDIRECT_URL'])
  ) {
    return 'ENV_OVERRIDE';
  }
  return 'APP_URL';
}

function hasEnv(name: string): boolean {
  return Boolean(process.env[name]?.trim());
}

function hasAnyEnv(...names: string[]): boolean {
  return names.some((n) => Boolean(process.env[n]?.trim()));
}

export function getBrokerEnvChecks(broker: BrokerId): EnvVarCheckItem[] {
  switch (broker) {
    case 'FYERS':
      return [
        { name: 'FYERS_APP_ID', set: hasEnv('FYERS_APP_ID'), optional: false, hint: 'App ID including -100 suffix (e.g. XXXXXXXX-100)' },
        { name: 'FYERS_SECRET_ID', set: hasAnyEnv('FYERS_SECRET_ID', 'FYERS_SECRET_KEY', 'FYERS_APP_SECRET', 'FYERS_CLIENT_SECRET'), optional: false, hint: 'Secret ID from myapi.fyers.in (needed for OAuth & auto-renewal)' },
        { name: 'FYERS_PIN', set: hasEnv('FYERS_PIN'), optional: true, hint: 'Optional 4-digit Fyers trading PIN for automatic daily token renewal' },
        { name: 'FYERS_REFRESH_TOKEN', set: hasEnv('FYERS_REFRESH_TOKEN'), optional: true, hint: 'Optional refresh token (auto-saved after OAuth login for 15-day renewal)' },
        { name: 'FYERS_ACCESS_TOKEN', set: hasEnv('FYERS_ACCESS_TOKEN'), optional: true, hint: 'Optional daily access token to connect directly without OAuth popup' },
        { name: 'FYERS_REDIRECT_URI', set: hasEnv('FYERS_REDIRECT_URI'), optional: true, hint: 'Optional override — leave empty to auto-use active APP_URL/auth/callback' },
      ];
    case 'UPSTOX':
      return [
        { name: 'UPSTOX_API_KEY', set: hasAnyEnv('UPSTOX_API_KEY', 'UPSTOX_CLIENT_ID'), optional: false, hint: 'API Key (Client ID) from account.upstox.com/developer/apps' },
        { name: 'UPSTOX_API_SECRET', set: hasAnyEnv('UPSTOX_API_SECRET', 'UPSTOX_CLIENT_SECRET', 'UPSTOX_SECRET_KEY', 'UPSTOX_SECRET'), optional: false, hint: 'API Secret (needed for OAuth & v3 automated token requests)' },
        { name: 'UPSTOX_ACCESS_TOKEN', set: hasEnv('UPSTOX_ACCESS_TOKEN'), optional: true, hint: 'Optional daily access token (expires 03:30 IST daily)' },
        { name: 'UPSTOX_REDIRECT_URI', set: hasAnyEnv('UPSTOX_REDIRECT_URI', 'UPSTOX_REDIRECT_URL'), optional: true, hint: 'Optional override — leave empty to auto-use active APP_URL/auth/callback/upstox' },
      ];
    case 'DHAN':
      return [
        { name: 'DHAN_CLIENT_ID', set: hasEnv('DHAN_CLIENT_ID'), optional: false, hint: 'DhanHQ Client ID' },
        { name: 'DHAN_ACCESS_TOKEN', set: hasEnv('DHAN_ACCESS_TOKEN'), optional: false, hint: 'DhanHQ API v2 Access Token' },
      ];
    case 'ZERODHA':
      return [
        { name: 'ZERODHA_API_KEY', set: hasEnv('ZERODHA_API_KEY'), optional: false, hint: 'Kite Connect API Key' },
        { name: 'ZERODHA_API_SECRET', set: hasEnv('ZERODHA_API_SECRET'), optional: false, hint: 'Kite Connect API Secret' },
        { name: 'ZERODHA_ACCESS_TOKEN', set: hasEnv('ZERODHA_ACCESS_TOKEN'), optional: true, hint: 'Optional daily Kite Access Token' },
      ];
    case 'ANGELONE':
      return [
        { name: 'ANGELONE_API_KEY', set: hasEnv('ANGELONE_API_KEY'), optional: false, hint: 'SmartAPI Trading API Key' },
        { name: 'ANGELONE_CLIENT_CODE', set: hasEnv('ANGELONE_CLIENT_CODE'), optional: false, hint: 'AngelOne Client Code' },
        { name: 'ANGELONE_MPIN', set: hasEnv('ANGELONE_MPIN'), optional: false, hint: '4-digit MPIN (or supply ANGELONE_JWT_TOKEN)' },
        { name: 'ANGELONE_TOTP_SECRET', set: hasEnv('ANGELONE_TOTP_SECRET'), optional: false, hint: 'Base32 TOTP secret (or supply ANGELONE_JWT_TOKEN)' },
        { name: 'ANGELONE_JWT_TOKEN', set: hasEnv('ANGELONE_JWT_TOKEN'), optional: true, hint: 'Optional pre-generated SmartAPI JWT token' },
      ];
    case 'FIVEPAISA':
      return [
        { name: 'FIVEPAISA_APP_NAME', set: hasEnv('FIVEPAISA_APP_NAME'), optional: false, hint: '5Paisa App Name' },
        { name: 'FIVEPAISA_APP_SOURCE', set: hasEnv('FIVEPAISA_APP_SOURCE'), optional: false, hint: '5Paisa App Source' },
        { name: 'FIVEPAISA_USER_ID', set: hasEnv('FIVEPAISA_USER_ID'), optional: false, hint: '5Paisa User ID' },
        { name: 'FIVEPAISA_USER_KEY', set: hasEnv('FIVEPAISA_USER_KEY'), optional: false, hint: '5Paisa Vendor / User Key' },
        { name: 'FIVEPAISA_ENCRYPTION_KEY', set: hasEnv('FIVEPAISA_ENCRYPTION_KEY'), optional: false, hint: '5Paisa Encryption Key' },
        { name: 'FIVEPAISA_CLIENT_CODE', set: hasEnv('FIVEPAISA_CLIENT_CODE'), optional: false, hint: '5Paisa Client Code' },
        { name: 'FIVEPAISA_ACCESS_TOKEN', set: hasEnv('FIVEPAISA_ACCESS_TOKEN'), optional: true, hint: 'Optional daily access token' },
      ];
  }
}

export function getBrokerCredentialModes(broker: BrokerId): BrokerCredentialMode[] {
  switch (broker) {
    case 'FYERS':
      return [
        {
          id: 'oauth',
          title: 'Option 1: Daily OAuth Login',
          vars: ['FYERS_APP_ID', 'FYERS_SECRET_ID'],
          summary:
            'Recommended first login. Saves a 15-day refresh_token automatically after OAuth so StrikeX can auto-renew daily tokens.',
        },
        {
          id: 'auto_refresh',
          title: 'Option 2: Auto Daily Renewal (PIN)',
          vars: ['FYERS_APP_ID', 'FYERS_SECRET_ID', 'FYERS_PIN'],
          summary:
            'After 1 OAuth login (or setting FYERS_REFRESH_TOKEN), StrikeX auto-renews expired 06:00 IST tokens via Fyers v3 validate-refresh-token.',
        },
        {
          id: 'direct_token',
          title: 'Option 3: Direct Daily Token',
          vars: ['FYERS_APP_ID', 'FYERS_ACCESS_TOKEN'],
          summary:
            'Skips OAuth redirect completely. Put your daily Fyers v3 access_token in Settings > Secrets, re-publish, and click Verify.',
        },
        {
          id: 'custom_redirect',
          title: 'Option 4: Custom Redirect + Code',
          vars: ['FYERS_APP_ID', 'FYERS_SECRET_ID', 'FYERS_REDIRECT_URI'],
          summary:
            'Set FYERS_REDIRECT_URI to match your Fyers App, then paste the redirected URL or auth_code into Verify Code.',
        },
      ];
    case 'UPSTOX':
      return [
        {
          id: 'oauth',
          title: 'Option 1: Daily OAuth Login',
          vars: ['UPSTOX_API_KEY', 'UPSTOX_API_SECRET'],
          summary:
            'Set both in Settings > Secrets, leave UPSTOX_REDIRECT_URI blank, and register the Callback URL below in account.upstox.com/developer/apps.',
        },
        {
          id: 'auto_token',
          title: 'Option 2: Auto-Token (App Approval)',
          vars: ['UPSTOX_API_KEY', 'UPSTOX_API_SECRET'],
          summary:
            'No OAuth redirect needed. Paste the Notifier Webhook URL below in Upstox Developer Console once, then approve via Upstox app/WhatsApp.',
        },
        {
          id: 'direct_token',
          title: 'Option 3: Direct Daily Token',
          vars: ['UPSTOX_ACCESS_TOKEN'],
          summary:
            'Paste your daily Upstox token (valid until 03:30 IST) in Settings > Secrets and re-publish.',
        },
        {
          id: 'custom_redirect',
          title: 'Option 4: Custom Redirect + Code',
          vars: ['UPSTOX_API_KEY', 'UPSTOX_API_SECRET', 'UPSTOX_REDIRECT_URI'],
          summary:
            'Set UPSTOX_REDIRECT_URI to match Upstox, then paste the redirected URL or code into Verify Code.',
        },
      ];
    case 'ZERODHA':
      return [
        {
          id: 'oauth',
          title: 'Option 1: Daily Kite OAuth',
          vars: ['ZERODHA_API_KEY', 'ZERODHA_API_SECRET'],
          summary: 'Set Kite API Key & Secret in Settings > Secrets and register the Callback URL below.',
        },
        {
          id: 'direct_token',
          title: 'Option 2: Direct Daily Token',
          vars: ['ZERODHA_API_KEY', 'ZERODHA_ACCESS_TOKEN'],
          summary: 'Supply a pre-generated Kite access_token directly in Settings > Secrets.',
        },
      ];
    case 'DHAN':
      return [
        {
          id: 'direct_token',
          title: 'Direct DhanHQ Token',
          vars: ['DHAN_CLIENT_ID', 'DHAN_ACCESS_TOKEN'],
          summary: 'No OAuth redirect needed. Generate a DhanHQ token in web.dhan.co and save both vars in Settings > Secrets.',
        },
      ];
    case 'ANGELONE':
      return [
        {
          id: 'totp',
          title: 'Option 1: Auto TOTP + MPIN Login',
          vars: ['ANGELONE_API_KEY', 'ANGELONE_CLIENT_CODE', 'ANGELONE_MPIN', 'ANGELONE_TOTP_SECRET'],
          summary: 'Backend generates RFC 6238 TOTP automatically and signs into SmartAPI without browser popups.',
        },
        {
          id: 'jwt',
          title: 'Option 2: Direct SmartAPI JWT Token',
          vars: ['ANGELONE_API_KEY', 'ANGELONE_CLIENT_CODE', 'ANGELONE_JWT_TOKEN'],
          summary: 'Supply a pre-generated SmartAPI JWT token directly in Settings > Secrets.',
        },
      ];
    case 'FIVEPAISA':
      return [
        {
          id: 'oauth',
          title: 'Option 1: Daily 5Paisa OAuth',
          vars: ['FIVEPAISA_APP_NAME', 'FIVEPAISA_APP_SOURCE', 'FIVEPAISA_USER_ID', 'FIVEPAISA_USER_KEY', 'FIVEPAISA_ENCRYPTION_KEY', 'FIVEPAISA_CLIENT_CODE'],
          summary: 'Configure 5Paisa OpenAPI vars in Settings > Secrets and register the Callback URL below.',
        },
        {
          id: 'direct_token',
          title: 'Option 2: Direct Daily Token',
          vars: ['FIVEPAISA_USER_KEY', 'FIVEPAISA_CLIENT_CODE', 'FIVEPAISA_ACCESS_TOKEN'],
          summary: 'Supply a pre-generated 5Paisa access token in Settings > Secrets.',
        },
      ];
  }
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function createFyersOAuthState(
  userId: string,
  broker = 'FYERS',
  openerOrigin?: string,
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
    openerOrigin: sanitizeSafeOrigin(openerOrigin),
    expiresAt: now + STATE_TTL_MS,
  });
  return { state, nonce };
}

export function consumeFyersOAuthState(
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): {
  valid: boolean;
  userId?: string;
  broker?: string;
  openerOrigin?: string;
  reason?: 'missing_state' | 'missing_cookie' | 'unknown_or_expired_state' | 'nonce_mismatch';
} {
  if (!incomingState) return { valid: false, reason: 'missing_state' };
  const entry = pendingStates.get(incomingState);
  if (!entry) return { valid: false, reason: 'unknown_or_expired_state' };
  pendingStates.delete(incomingState); // Single-use 192-bit cryptographic state
  if (entry.expiresAt <= Date.now()) return { valid: false, reason: 'unknown_or_expired_state' };

  if (cookieNonce) {
    const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
    const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
    const match =
      expectedBuf.length === actualBuf.length &&
      crypto.timingSafeEqual(expectedBuf, actualBuf);
    if (!match) {
      return { valid: false, reason: 'nonce_mismatch' };
    }
  }

  return {
    valid: true,
    userId: entry.userId,
    broker: entry.broker,
    openerOrigin: entry.openerOrigin,
  };
}

export function extractAuthCodeInput(raw: string): string {
  const trimmed = sanitizeRedirectOverride(raw);
  if (!trimmed) return '';
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.includes('auth_code=') ||
    trimmed.includes('request_token=') ||
    trimmed.includes('RequestToken=') ||
    trimmed.includes('code=')
  ) {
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
  manualFallbackCode?: string,
  openerOrigin?: string,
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
  const safeOpenerOrigin = sanitizeSafeOrigin(openerOrigin);
  const safeOpenerJson = JSON.stringify(safeOpenerOrigin || '').replace(/</g, '\\u003c');
  const safeLabel = escapeHtml(brokerLabel);
  const safeDetail = message ? escapeHtml(message) : '';
  const statusText = success
    ? `${safeLabel} broker session verified. This window will close automatically.`
    : safeDetail
      ? `${safeLabel} authentication failed: ${safeDetail}`
      : `${safeLabel} authentication failed. You can close this window and retry.`;
  const safeManualCode = manualFallbackCode ? escapeHtml(manualFallbackCode) : '';
  const manualBoxHtml = !success && safeManualCode
    ? `<div style="margin:0 0 14px;padding:10px;border-radius:8px;background:#fff;border:1px solid #cbd5e1;text-align:left;">
         <div style="font-size:11px;font-weight:600;color:#334155;margin-bottom:6px;">Manual Fallback (paste into StrikeX &ldquo;Verify Code&rdquo; box):</div>
         <input id="fallbackCode" readonly value="${safeManualCode}" style="width:100%;box-sizing:border-box;font-family:monospace;font-size:11px;padding:6px 8px;border:1px solid #cbd5e1;border-radius:6px;color:#0f172a;background:#f8fafc;" />
         <button type="button" id="copyCodeBtn" style="margin-top:8px;padding:6px 12px;border:0;border-radius:6px;background:#0f172a;color:#fff;font-size:11px;font-weight:600;cursor:pointer;">Copy Auth Code</button>
       </div>`
    : '';

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>StrikeX — ${safeLabel} Callback</title>
    <style>
      body { background:#ffffff; color:#0f172a; font-family:system-ui,sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; margin:0; }
      .box { border:1px solid #e2e8f0; background:#f8fafc; padding:24px 28px; border-radius:12px; max-width:440px; text-align:center; }
      h2 { margin:0 0 8px; font-size:17px; color:${success ? '#047857' : '#be123c'}; }
      p { font-size:13px; line-height:1.5; color:#475569; margin:0 0 16px; word-break:break-word; }
      button { padding:8px 18px; border:0; border-radius:8px; background:#4f46e5; color:#fff; font-weight:600; font-size:13px; cursor:pointer; }
    </style>
  </head>
  <body>
    <div class="box">
      <h2>${success ? `${safeLabel} Connected` : `${safeLabel} Login Failed`}</h2>
      <p>${statusText}</p>
      ${manualBoxHtml}
      <button type="button" onclick="window.close()">Close Window</button>
    </div>
    <script>
      (function () {
        var msg = ${safeJson};
        var extraOrigin = ${safeOpenerJson};
        var isSuccess = ${success ? 'true' : 'false'};
        var copyBtn = document.getElementById('copyCodeBtn');
        var codeInput = document.getElementById('fallbackCode');
        if (copyBtn && codeInput) {
          copyBtn.addEventListener('click', function () {
            codeInput.select();
            try { navigator.clipboard.writeText(codeInput.value); copyBtn.textContent = 'Copied!'; } catch (e) {}
          });
        }
        try {
          if (typeof BroadcastChannel !== 'undefined') {
            var ch = new BroadcastChannel('strikex_oauth_channel');
            ch.postMessage(msg);
            ch.close();
          }
        } catch (e) {}
        try {
          if (window.opener) {
            var targets = [window.location.origin];
            if (extraOrigin && extraOrigin !== window.location.origin) {
              targets.push(extraOrigin);
            }
            for (var i = 0; i < targets.length; i++) {
              window.opener.postMessage(msg, targets[i]);
              if (msg.legacyType) {
                window.opener.postMessage({ type: msg.legacyType, error: msg.error, broker: msg.broker }, targets[i]);
              }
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
