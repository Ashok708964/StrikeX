import type { BrokerId } from '../shared/types.ts';
import { sha256Hex } from './crypto.ts';
import { db } from './db.ts';

const globalStore = globalThis as typeof globalThis & {
  __strikexRejectedEnvTokens?: Map<string, Set<string>>;
};

const rejectedEnvTokens = (globalStore.__strikexRejectedEnvTokens ??= new Map());

/**
 * Upstox access tokens expire daily at 03:30 IST (22:00 UTC).
 */
export function computeNextUpstoxTokenExpiry(): number {
  const now = new Date();
  const next = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 22, 0, 0, 0),
  );
  if (next.getTime() <= now.getTime()) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.getTime();
}

function keyFor(userId: string, broker: BrokerId): string {
  return `${userId}:${broker}`;
}

export function markEnvTokenRejected(
  userId: string,
  broker: BrokerId,
  token: string | null | undefined,
): void {
  const cleaned = token?.trim();
  if (!cleaned) return;
  const k = keyFor(userId, broker);
  let set = rejectedEnvTokens.get(k);
  if (!set) {
    set = new Set<string>();
    rejectedEnvTokens.set(k, set);
  }
  set.add(sha256Hex(cleaned));
}

export function isEnvTokenRejected(
  userId: string,
  broker: BrokerId,
  token: string | null | undefined,
): boolean {
  const cleaned = token?.trim();
  if (!cleaned) return false;
  const set = rejectedEnvTokens.get(keyFor(userId, broker));
  if (!set || set.size === 0) return false;
  return set.has(sha256Hex(cleaned));
}

export function clearEnvTokenRejection(userId: string, broker: BrokerId): void {
  rejectedEnvTokens.delete(keyFor(userId, broker));
}

/**
 * Atomically clears any dead stored access token, marks the session as TOKEN_EXPIRED,
 * and blacklists the exact rejected token hash so stale env tokens stop looping 401s.
 */
export function markBrokerSessionExpired(
  userId: string,
  broker: BrokerId,
  failedToken?: string | null,
): void {
  const now = Date.now();
  if (failedToken) {
    markEnvTokenRejected(userId, broker, failedToken);
  }
  if (broker === 'FYERS') {
    db.prepare(
      `UPDATE broker_connections
       SET access_token_enc = NULL,
           token_expires_at = NULL,
           health_status = 'TOKEN_EXPIRED',
           updated_at = ?
       WHERE user_id = ?`,
    ).run(now, userId);
    return;
  }

  db.prepare(
    `INSERT INTO broker_sessions (user_id, broker, access_token_enc, token_expires_at, health_status, updated_at)
     VALUES (?, ?, NULL, NULL, 'TOKEN_EXPIRED', ?)
     ON CONFLICT(user_id, broker) DO UPDATE SET
       access_token_enc = NULL,
       token_expires_at = NULL,
       health_status = 'TOKEN_EXPIRED',
       updated_at = excluded.updated_at`,
  ).run(userId, broker, now);
}
