import type {
  CandleBar,
  DepthLevel,
  Exchange,
  Instrument,
  OptionChainResponse,
  OptionChainRow,
  QuoteTick,
} from '../shared/types.ts';
import { decryptSecret } from './crypto.ts';
import { db } from './db.ts';
import type { LiveOptionChainMeta } from './fyersClient.ts';
import {
  UNDERLYINGS,
  updateUnderlyingExpiries,
  upsertInstruments,
} from './symbolMaster.ts';
import { isEnvTokenRejected, markBrokerSessionExpired } from './tokenState.ts';

export interface LiveDepthResult {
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
}

const UPSTOX_API_BASE = 'https://api.upstox.com/v2';
const UPSTOX_API_V3_BASE = 'https://api.upstox.com/v3';
const LEGACY_FAKE_EXPIRY_RE = /(?:02JAN|03JAN|09JAN|10JAN|30JAN|31JAN|27FEB)\d*(?:CE|PE|FUT)$/i;
const invalidUpstoxSymbols = new Map<string, number>(); // sym -> expiresAt
const INVALID_SYMBOL_CACHE_MS = 5 * 60_000;
const upstoxHistoryCache = new Map<string, { expiresAt: number; candles: CandleBar[] }>();
const upstoxHistoryInFlight = new Map<
  string,
  Promise<{ ok: true; candles: CandleBar[] } | { ok: false; statusCode: number; error: string }>
>();
const HISTORY_CACHE_TTL_MS = 5000;

// Canonical StrikeX symbol <-> Upstox v2 instrument_key
const STATIC_SYMBOL_TO_UPSTOX_KEY: Record<string, string> = {
  'NSE:NIFTY50-INDEX': 'NSE_INDEX|Nifty 50',
  'NSE:NIFTYBANK-INDEX': 'NSE_INDEX|Nifty Bank',
  'NSE:FINNIFTY-INDEX': 'NSE_INDEX|Nifty Fin Service',
  'NSE:MIDCPNIFTY-INDEX': 'NSE_INDEX|NIFTY MID SELECT',
  'BSE:SENSEX-INDEX': 'BSE_INDEX|SENSEX',
  'BSE:BANKEX-INDEX': 'BSE_INDEX|BANKEX',
  'NSE:INDIAVIX-INDEX': 'NSE_INDEX|India VIX',
  'NSE:RELIANCE-EQ': 'NSE_EQ|INE002A01018',
  'NSE:HDFCBANK-EQ': 'NSE_EQ|INE040A01034',
  'NSE:ICICIBANK-EQ': 'NSE_EQ|INE090A01021',
  'NSE:INFY-EQ': 'NSE_EQ|INE009A01021',
  'NSE:TCS-EQ': 'NSE_EQ|INE467B01029',
  'NSE:SBIN-EQ': 'NSE_EQ|INE062A01020',
  'NSE:TATAMOTORS-EQ': 'NSE_EQ|INE155A01022',
  'NSE:AXISBANK-EQ': 'NSE_EQ|INE238A01034',
  'NSE:BHARTIARTL-EQ': 'NSE_EQ|INE397D01024',
  'NSE:LT-EQ': 'NSE_EQ|INE018A01030',
  'BSE:RELIANCE-A': 'BSE_EQ|INE002A01018',
  'BSE:TCS-A': 'BSE_EQ|INE467B01029',
  'BSE:HDFCBANK-A': 'BSE_EQ|INE040A01034',
};

const UPSTOX_KEY_TO_STATIC_SYMBOL: Record<string, string> = Object.fromEntries(
  Object.entries(STATIC_SYMBOL_TO_UPSTOX_KEY).map(([sym, key]) => [key.toUpperCase(), sym]),
);

const symbolToUpstoxKey = new Map<string, string>(Object.entries(STATIC_SYMBOL_TO_UPSTOX_KEY));
const upstoxKeyToSymbol = new Map<string, string>(Object.entries(UPSTOX_KEY_TO_STATIC_SYMBOL));

export function registerUpstoxInstrumentKey(symbol: string, instrumentKey: string): void {
  const sym = symbol.trim().toUpperCase();
  const key = instrumentKey.trim();
  if (!sym || !key) return;
  symbolToUpstoxKey.set(sym, key);
  upstoxKeyToSymbol.set(key.toUpperCase(), sym);
}

export function resolveUpstoxInstrumentKey(symbol: string): string | null {
  const sym = symbol.trim().toUpperCase();
  if (!sym) return null;
  const direct = symbolToUpstoxKey.get(sym);
  if (direct) return direct;
  if (sym.includes('|')) return symbol.trim();
  return null;
}

export function resolveSymbolFromUpstoxKey(instrumentKey: string): string | null {
  const key = instrumentKey.trim().toUpperCase();
  if (!key) return null;
  return upstoxKeyToSymbol.get(key) ?? null;
}

function getUpstoxAccessToken(userId: string): string | null {
  const row = db
    .prepare(
      `SELECT access_token_enc, token_expires_at, health_status FROM broker_sessions WHERE user_id = ? AND broker = 'UPSTOX'`,
    )
    .get(userId) as
    | { access_token_enc: string | null; token_expires_at: number | null; health_status?: string }
    | undefined;

  if (row?.access_token_enc && row.health_status !== 'TOKEN_EXPIRED') {
    const isExpired = Boolean(row.token_expires_at && row.token_expires_at <= Date.now());
    if (!isExpired) {
      const decrypted = decryptSecret(row.access_token_enc);
      if (decrypted) return decrypted;
    }
  }

  const envToken = (process.env['UPSTOX_ACCESS_TOKEN'] ?? '').trim();
  if (envToken && !isEnvTokenRejected(userId, 'UPSTOX', envToken)) {
    return envToken;
  }
  return null;
}

async function upstoxFetch<T>(
  userId: string,
  url: string,
  timeoutMs = 8000,
): Promise<{ ok: true; data: T } | { ok: false; statusCode: number; error: string }> {
  const token = getUpstoxAccessToken(userId);
  if (!token) {
    const hasKey = Boolean(
      (process.env['UPSTOX_API_KEY'] || process.env['UPSTOX_CLIENT_ID'] || '').trim() &&
        (
          process.env['UPSTOX_API_SECRET'] ||
          process.env['UPSTOX_CLIENT_SECRET'] ||
          process.env['UPSTOX_SECRET_KEY'] ||
          process.env['UPSTOX_SECRET'] ||
          ''
        ).trim(),
    );
    return {
      ok: false,
      statusCode: 401,
      error: hasKey
        ? 'Upstox daily session expired or not connected. Click Auto-Generate Token or Login via Upstox OAuth.'
        : 'Upstox API credentials (UPSTOX_API_KEY & UPSTOX_API_SECRET) are not configured on this server yet. Add them in AI Studio Settings → Secrets and restart/re-publish, then click Connect Upstox.',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    };
    if (!url.includes('/v3/')) {
      headers['Api-Version'] = '2.0';
    }
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      return {
        ok: false,
        statusCode: res.status || 502,
        error: `Unexpected non-JSON response from Upstox (${res.status}).`,
      };
    }

    if (!res.ok || json['status'] === 'error') {
      const errors = Array.isArray(json['errors'])
        ? (json['errors'] as Array<{ message?: string; errorCode?: string }>)
        : [];
      const errCode = errors[0]?.errorCode || '';
      const rawMsg =
        errors[0]?.message ||
        (typeof json['message'] === 'string' ? json['message'] : '') ||
        `Upstox API error (${res.status})`;
      const isAuthErr =
        res.status === 401 ||
        errCode === 'UDAPI100050' ||
        /invalid token/i.test(rawMsg);
      const statusCode = isAuthErr ? 401 : res.status >= 400 ? res.status : 502;
      if (isAuthErr) {
        markBrokerSessionExpired(userId, 'UPSTOX', token);
      }
      return {
        ok: false,
        statusCode,
        error: isAuthErr
          ? `${rawMsg} — Upstox tokens expire at 03:30 IST daily. Use Auto-Generate Token or OAuth Login.`
          : rawMsg,
      };
    }

    return { ok: true, data: json as T };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      statusCode: 504,
      error: isAbort
        ? 'Upstox market data request timed out.'
        : err instanceof Error
          ? err.message
          : 'Upstox network error.',
    };
  } finally {
    clearTimeout(timer);
  }
}

function formatIsoDateIst(offsetDays = 0): string {
  const istMs = Date.now() + 5.5 * 60 * 60 * 1000 + offsetDays * 86_400_000;
  const d = new Date(istMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatCanonicalOptionSymbol(
  exchange: Exchange,
  underlying: string,
  expiryIso: string,
  strike: number,
  optionType: 'CE' | 'PE',
): string {
  // Compact, unambiguous, StrikeX-native format e.g. NSE:NIFTY26043024500CE
  const compactExp = expiryIso.replace(/-/g, '').slice(2); // YYMMDD
  const strikeStr = Number.isInteger(strike) ? String(strike) : String(strike);
  return `${exchange}:${underlying.toUpperCase()}${compactExp}${strikeStr}${optionType}`;
}

interface UpstoxContractRecord {
  expiry?: string;
  instrument_key?: string;
  trading_symbol?: string;
  strike_price?: number;
  instrument_type?: string;
  lot_size?: number;
  freeze_quantity?: number;
  tick_size?: number;
  exchange?: string;
}

const contractExpiryCache = new Map<
  string,
  { fetchedAt: number; expiries: string[]; contractsByKey: Map<string, UpstoxContractRecord> }
>();
const contractLoadInFlight = new Map<
  string,
  Promise<
    | { ok: true; expiries: string[]; contractsByKey: Map<string, UpstoxContractRecord> }
    | { ok: false; statusCode: number; error: string }
  >
>();

async function loadUpstoxOptionContracts(
  userId: string,
  underlying: string,
  indexKey: string,
): Promise<
  | { ok: true; expiries: string[]; contractsByKey: Map<string, UpstoxContractRecord> }
  | { ok: false; statusCode: number; error: string }
> {
  const uKey = underlying.toUpperCase();
  const cached = contractExpiryCache.get(uKey);
  if (cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000 && cached.expiries.length > 0) {
    return { ok: true, expiries: cached.expiries, contractsByKey: cached.contractsByKey };
  }

  const pendingKey = `${userId}:${uKey}`;
  const inFlight = contractLoadInFlight.get(pendingKey);
  if (inFlight) return inFlight;

  const task = (async (): Promise<
    | { ok: true; expiries: string[]; contractsByKey: Map<string, UpstoxContractRecord> }
    | { ok: false; statusCode: number; error: string }
  > => {
    const res = await upstoxFetch<{ data?: UpstoxContractRecord[] }>(
      userId,
      `${UPSTOX_API_BASE}/option/contract?instrument_key=${encodeURIComponent(indexKey)}`,
      9000,
    );
    if (!res.ok) {
      return res;
    }
    if (!Array.isArray(res.data.data) || res.data.data.length === 0) {
      return {
        ok: false,
        statusCode: 502,
        error: `Upstox returned no active option contracts for ${uKey}.`,
      };
    }

    const cfg = UNDERLYINGS[uKey];
    const expirySet = new Set<string>();
    const contractsByKey = new Map<string, UpstoxContractRecord>();
    for (const c of res.data.data) {
      const exp = typeof c.expiry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.expiry) ? c.expiry : '';
      if (exp) expirySet.add(exp);
      if (typeof c.instrument_key === 'string' && c.instrument_key) {
        contractsByKey.set(c.instrument_key.toUpperCase(), c);
        const optType =
          c.instrument_type === 'CE' || c.instrument_type === 'PE' ? c.instrument_type : null;
        const strike = Number(c.strike_price ?? 0);
        if (cfg && exp && optType && strike > 0) {
          const canonical = formatCanonicalOptionSymbol(cfg.exchange, uKey, exp, strike, optType);
          registerUpstoxInstrumentKey(canonical, c.instrument_key);
        }
      }
    }

    const expiries = Array.from(expirySet).sort();
    if (expiries.length > 0) {
      updateUnderlyingExpiries(uKey, expiries);
      contractExpiryCache.set(uKey, {
        fetchedAt: Date.now(),
        expiries,
        contractsByKey,
      });
    }
    return { ok: true, expiries, contractsByKey };
  })();

  contractLoadInFlight.set(pendingKey, task);
  try {
    return await task;
  } finally {
    contractLoadInFlight.delete(pendingKey);
  }
}

function parseOptionSymbolParts(symbol: string): {
  underlying: string;
  strike: number;
  optionType: 'CE' | 'PE';
  expiryIso?: string;
} | null {
  const sym = symbol.trim().toUpperCase();
  const body = sym.includes(':') ? sym.slice(sym.indexOf(':') + 1) : sym;
  const optMatch = body.match(/(CE|PE)$/);
  if (!optMatch) return null;
  const optionType = optMatch[1] as 'CE' | 'PE';

  const underlyingCandidates = ['MIDCPNIFTY', 'BANKNIFTY', 'FINNIFTY', 'SENSEX', 'BANKEX', 'NIFTY'];
  const underlying = underlyingCandidates.find((u) => body.startsWith(u));
  if (!underlying) return null;

  const rest = body.slice(underlying.length, -2); // expiry + strike
  // Canonical StrikeX/Upstox format: YYMMDD + strike (e.g., 26121725950)
  const yymmdd = rest.match(/^(\d{2})(\d{2})(\d{2})(\d+(?:\.\d+)?)$/);
  if (yymmdd) {
    const expiryIso = `20${yymmdd[1]}-${yymmdd[2]}-${yymmdd[3]}`;
    const strike = Number(yymmdd[4]);
    if (strike > 0) return { underlying, strike, optionType, expiryIso };
  }

  // Fyers monthly (YYMMM + strike) or weekly (YYMDD + strike) format
  const fyersMonthly = rest.match(/^\d{2}(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d+(?:\.\d+)?)$/);
  if (fyersMonthly) {
    const strike = Number(fyersMonthly[1]);
    if (strike > 0) return { underlying, strike, optionType };
  }
  const fyersWeekly = rest.match(/^\d{2}[1-9OND]\d{2}(\d+(?:\.\d+)?)$/);
  if (fyersWeekly) {
    const strike = Number(fyersWeekly[1]);
    if (strike > 0) return { underlying, strike, optionType };
  }

  return null;
}

export async function resolveUpstoxInstrumentKeyAsync(
  userId: string,
  symbol: string,
): Promise<string | null> {
  const sym = symbol.trim().toUpperCase();
  const direct = resolveUpstoxInstrumentKey(sym);
  if (direct) return direct;

  const parsed = parseOptionSymbolParts(sym);
  if (!parsed) return null;
  const cfg = UNDERLYINGS[parsed.underlying];
  const indexKey = cfg ? STATIC_SYMBOL_TO_UPSTOX_KEY[cfg.spotSymbol] : undefined;
  if (!indexKey) return null;

  const loaded = await loadUpstoxOptionContracts(userId, parsed.underlying, indexKey);
  if (!loaded.ok) return null;

  const afterLoad = resolveUpstoxInstrumentKey(sym);
  if (afterLoad) return afterLoad;

  // Match by exact expiry (if known) or nearest active expiry with same strike + CE/PE
  const targetExpiry =
    parsed.expiryIso && loaded.expiries.includes(parsed.expiryIso)
      ? parsed.expiryIso
      : loaded.expiries[0];
  for (const c of loaded.contractsByKey.values()) {
    if (
      c.instrument_key &&
      c.instrument_type === parsed.optionType &&
      Number(c.strike_price) === parsed.strike &&
      (!targetExpiry || c.expiry === targetExpiry)
    ) {
      registerUpstoxInstrumentKey(sym, c.instrument_key);
      return c.instrument_key;
    }
  }
  return null;
}

interface UpstoxChainLeg {
  instrument_key?: string;
  market_data?: {
    ltp?: number;
    volume?: number;
    oi?: number;
    close_price?: number;
    bid_price?: number;
    bid_qty?: number;
    ask_price?: number;
    ask_qty?: number;
    prev_oi?: number;
  };
  option_greeks?: {
    vega?: number;
    theta?: number;
    gamma?: number;
    delta?: number;
    iv?: number;
  };
}

interface UpstoxChainStrike {
  expiry?: string;
  pcr?: number;
  strike_price?: number;
  underlying_key?: string;
  underlying_spot_price?: number;
  call_options?: UpstoxChainLeg;
  put_options?: UpstoxChainLeg;
}

export async function fetchUpstoxLiveOptionChain(
  userId: string,
  underlyingRaw: string,
  requestedExpiry?: string,
): Promise<
  | { ok: true; chain: OptionChainResponse; meta: LiveOptionChainMeta }
  | { ok: false; statusCode: number; error: string }
> {
  const underlying = underlyingRaw.toUpperCase();
  const cfg = UNDERLYINGS[underlying];
  if (!cfg) {
    return {
      ok: false,
      statusCode: 400,
      error: `Unsupported underlying "${underlying}".`,
    };
  }
  if (cfg.exchange === 'MCX') {
    return {
      ok: false,
      statusCode: 400,
      error: `Upstox Option Chain supports NSE & BSE indices. Switch to Fyers for ${underlying} (MCX) options.`,
    };
  }

  const indexKey = STATIC_SYMBOL_TO_UPSTOX_KEY[cfg.spotSymbol];
  if (!indexKey) {
    return {
      ok: false,
      statusCode: 400,
      error: `No Upstox index instrument key configured for ${underlying}.`,
    };
  }

  const contractMeta = await loadUpstoxOptionContracts(userId, underlying, indexKey);
  if (!contractMeta.ok) {
    return contractMeta;
  }
  const expiries = contractMeta.expiries;
  const selectedExpiry =
    requestedExpiry && expiries.includes(requestedExpiry)
      ? requestedExpiry
      : requestedExpiry && /^\d{4}-\d{2}-\d{2}$/.test(requestedExpiry)
        ? requestedExpiry
        : expiries[0];

  if (!selectedExpiry) {
    return {
      ok: false,
      statusCode: 502,
      error: `Unable to load active Upstox option expiries for ${underlying}.`,
    };
  }

  const chainRes = await upstoxFetch<{ data?: UpstoxChainStrike[] }>(
    userId,
    `${UPSTOX_API_BASE}/option/chain?instrument_key=${encodeURIComponent(indexKey)}&expiry_date=${encodeURIComponent(selectedExpiry)}`,
    9000,
  );
  if (!chainRes.ok) {
    return chainRes;
  }

  const strikes = Array.isArray(chainRes.data.data) ? chainRes.data.data : [];
  if (strikes.length === 0) {
    return {
      ok: false,
      statusCode: 502,
      error: `Upstox returned an empty option chain for ${underlying} (${selectedExpiry}).`,
    };
  }

  let spotLtp = Number(strikes[0]?.underlying_spot_price ?? 0);
  const contractsByKey = contractMeta?.contractsByKey ?? new Map<string, UpstoxContractRecord>();

  // Infer lotSize & freezeQty from live Upstox contract metadata if available
  let liveLotSize = cfg.lotSize;
  let liveFreezeQty = cfg.freezeQty;
  for (const s of strikes) {
    const ck = s.call_options?.instrument_key?.toUpperCase();
    const rec = ck ? contractsByKey.get(ck) : undefined;
    if (rec?.lot_size && rec.lot_size > 0) liveLotSize = rec.lot_size;
    if (rec?.freeze_quantity && rec.freeze_quantity > 0) liveFreezeQty = rec.freeze_quantity;
    if (rec) break;
  }

  // Sort all strikes ascending and slice a clean window around ATM (±18 strikes)
  const sortedStrikes = [...strikes]
    .filter((s) => Number(s.strike_price ?? 0) > 0)
    .sort((a, b) => Number(a.strike_price) - Number(b.strike_price));

  if (sortedStrikes.length === 0) {
    return {
      ok: false,
      statusCode: 502,
      error: `Upstox returned no valid option strikes for ${underlying} (${selectedExpiry}).`,
    };
  }

  if (!(spotLtp > 0)) {
    spotLtp = Number(sortedStrikes[Math.floor(sortedStrikes.length / 2)].strike_price ?? 0);
  }

  let atmStrike = sortedStrikes[0]?.strike_price ?? 0;
  let bestDiff = Infinity;
  for (const s of sortedStrikes) {
    const sp = Number(s.strike_price ?? 0);
    const diff = Math.abs(sp - spotLtp);
    if (diff < bestDiff) {
      bestDiff = diff;
      atmStrike = sp;
    }
  }

  const rawAtmIdx = sortedStrikes.findIndex((s) => Number(s.strike_price) === atmStrike);
  const atmIdx = rawAtmIdx >= 0 ? rawAtmIdx : Math.floor(sortedStrikes.length / 2);
  const windowHalf = 18;
  const startIdx = Math.max(0, atmIdx - windowHalf);
  const endIdx = Math.min(sortedStrikes.length, atmIdx + windowHalf + 1);
  const sliced = sortedStrikes.slice(startIdx, endIdx);

  const discoveredInstruments: Instrument[] = [];
  const rows: OptionChainRow[] = [];
  let totalCallOi = 0;
  let totalPutOi = 0;

  const parseLeg = (
    leg: UpstoxChainLeg | undefined,
    strike: number,
    optType: 'CE' | 'PE',
  ): OptionChainRow['ce'] => {
    const instKey = leg?.instrument_key?.trim() || '';
    const contractRec = instKey ? contractsByKey.get(instKey.toUpperCase()) : undefined;
    const symbol = formatCanonicalOptionSymbol(cfg.exchange, underlying, selectedExpiry, strike, optType);
    if (instKey) {
      registerUpstoxInstrumentKey(symbol, instKey);
    }

    const md = leg?.market_data;
    const gr = leg?.option_greeks;
    const ltp = Number(md?.ltp ?? 0);
    const prevClose = Number(md?.close_price ?? 0);
    const changePct =
      prevClose > 0 && ltp > 0 ? Number((((ltp - prevClose) / prevClose) * 100).toFixed(2)) : 0;
    const bid = Number(md?.bid_price ?? 0) || ltp;
    const ask = Number(md?.ask_price ?? 0) || ltp;
    const oi = Math.round(Number(md?.oi ?? 0));
    const prevOi = Math.round(Number(md?.prev_oi ?? 0));
    const oiChange = prevOi > 0 ? oi - prevOi : 0;
    const volume = Math.round(Number(md?.volume ?? 0));
    const lotSize = contractRec?.lot_size && contractRec.lot_size > 0 ? contractRec.lot_size : liveLotSize;
    const freezeQty =
      contractRec?.freeze_quantity && contractRec.freeze_quantity > 0
        ? contractRec.freeze_quantity
        : liveFreezeQty;
    const tickRaw = contractRec?.tick_size ? Number(contractRec.tick_size) : 0.05;
    const tickSize = tickRaw >= 1 ? Number((tickRaw / 100).toFixed(2)) : tickRaw > 0 ? tickRaw : 0.05;

    discoveredInstruments.push({
      symbol,
      displayName: contractRec?.trading_symbol || `${underlying} ${selectedExpiry} ${strike} ${optType}`,
      underlying,
      exchange: cfg.exchange,
      segment: 'FO',
      instrumentType: optType,
      lotSize,
      tickSize,
      freezeQty,
      expiry: selectedExpiry,
      strike,
      optionType: optType,
      basePrice: ltp > 0 ? ltp : 0.05,
    });

    return {
      symbol,
      ltp: Number(ltp.toFixed(2)),
      changePct,
      bid: Number(bid.toFixed(2)),
      ask: Number(ask.toFixed(2)),
      oi,
      oiChange,
      volume,
      iv: Number(Number(gr?.iv ?? 0).toFixed(2)),
      delta: Number(Number(gr?.delta ?? 0).toFixed(4)),
      gamma: Number(Number(gr?.gamma ?? 0).toFixed(5)),
      theta: Number(Number(gr?.theta ?? 0).toFixed(2)),
      vega: Number(Number(gr?.vega ?? 0).toFixed(2)),
    };
  };

  for (const s of sliced) {
    const strike = Number(s.strike_price ?? 0);
    const ce = parseLeg(s.call_options, strike, 'CE');
    const pe = parseLeg(s.put_options, strike, 'PE');
    totalCallOi += ce.oi;
    totalPutOi += pe.oi;
    rows.push({
      strike,
      isAtm: strike === atmStrike,
      ce,
      pe,
    });
  }

  if (discoveredInstruments.length > 0) {
    upsertInstruments(discoveredInstruments);
  }

  // Calculate Max Pain across all returned strikes
  let maxPain = atmStrike;
  let minPayout = Infinity;
  for (const cand of rows) {
    let payout = 0;
    for (const r of rows) {
      if (cand.strike > r.strike) payout += (cand.strike - r.strike) * r.ce.oi;
      if (cand.strike < r.strike) payout += (r.strike - cand.strike) * r.pe.oi;
    }
    if (payout < minPayout) {
      minPayout = payout;
      maxPain = cand.strike;
    }
  }

  const pcr = totalCallOi > 0 ? Number((totalPutOi / totalCallOi).toFixed(2)) : 0;

  // Optionally enrich spot change & India VIX from live Upstox quotes
  let spotChange: number | undefined;
  let spotChangePct: number | undefined;
  let vixMeta: LiveOptionChainMeta['vix'];
  try {
    const idxQuotes = await fetchUpstoxLiveQuotes(userId, [cfg.spotSymbol, 'NSE:INDIAVIX-INDEX']);
    const spotQ = idxQuotes.get(cfg.spotSymbol);
    if (spotQ) {
      if (spotQ.ltp && spotQ.ltp > 0) spotLtp = spotQ.ltp;
      spotChange = spotQ.change;
      spotChangePct = spotQ.changePct;
    }
    const vixQ = idxQuotes.get('NSE:INDIAVIX-INDEX');
    if (vixQ && vixQ.ltp && vixQ.ltp > 0) {
      vixMeta = {
        ltp: vixQ.ltp,
        change: vixQ.change ?? 0,
        changePct: vixQ.changePct ?? 0,
      };
    }
  } catch {
    // Non-fatal; option chain already carries live spotLtp
  }

  return {
    ok: true,
    chain: {
      underlying,
      spotSymbol: cfg.spotSymbol,
      spotLtp: Number(spotLtp.toFixed(2)),
      expiry: selectedExpiry,
      expiries: expiries.length > 0 ? expiries : [selectedExpiry],
      lotSize: liveLotSize,
      freezeQty: liveFreezeQty,
      pcr,
      maxPain,
      feedSource: 'UPSTOX_LIVE',
      rows,
    },
    meta: {
      spotChange,
      spotChangePct,
      vix: vixMeta,
    },
  };
}

interface UpstoxQuoteDepthEntry {
  quantity?: number;
  price?: number;
  orders?: number;
}

interface UpstoxFullQuoteEntry {
  instrument_token?: string;
  symbol?: string;
  last_price?: number;
  net_change?: number;
  volume?: number;
  average_price?: number;
  oi?: number;
  total_buy_quantity?: number;
  total_sell_quantity?: number;
  lower_circuit_limit?: number;
  upper_circuit_limit?: number;
  timestamp?: string;
  ohlc?: {
    open?: number;
    high?: number;
    low?: number;
    close?: number;
  };
  depth?: {
    buy?: UpstoxQuoteDepthEntry[];
    sell?: UpstoxQuoteDepthEntry[];
  };
}

interface UpstoxLtpV3Entry {
  instrument_token?: string;
  last_price?: number;
  volume?: number;
  ltq?: number;
  cp?: number;
}

function parseDepthSide(raw: UpstoxQuoteDepthEntry[] | undefined): DepthLevel[] {
  if (!Array.isArray(raw)) return [];
  const levels: DepthLevel[] = [];
  for (const lvl of raw) {
    const price = Number(lvl.price ?? 0);
    const qty = Math.round(Number(lvl.quantity ?? 0));
    const orders = Math.round(Number(lvl.orders ?? 0));
    if (price > 0) {
      levels.push({ price: Number(price.toFixed(2)), qty, orders });
    }
  }
  return levels.slice(0, 5);
}

/**
 * Fetches live market quotes (full depth via v2 with binary batch isolation + v3 LTP fallback)
 * for all provided StrikeX symbols that resolve to active Upstox instrument keys.
 */
export async function fetchUpstoxLiveQuotes(
  userId: string,
  symbols: string[],
): Promise<Map<string, Partial<QuoteTick>>> {
  const out = new Map<string, Partial<QuoteTick>>();
  const now = Date.now();
  const cleaned = Array.from(
    new Set(
      symbols
        .map((s) => s.trim().toUpperCase())
        .filter((s) => {
          if (!s || s.startsWith('MCX:') || LEGACY_FAKE_EXPIRY_RE.test(s)) return false;
          const blockedUntil = invalidUpstoxSymbols.get(s);
          if (blockedUntil && blockedUntil > now) return false;
          if (blockedUntil) invalidUpstoxSymbols.delete(s);
          return true;
        }),
    ),
  );
  if (cleaned.length === 0) return out;

  // Prioritize index benchmarks first
  cleaned.sort((a, b) => (a.endsWith('-INDEX') ? 0 : 1) - (b.endsWith('-INDEX') ? 0 : 1));

  const resolvedPairs = await Promise.all(
    cleaned.map(async (sym) => {
      const direct = resolveUpstoxInstrumentKey(sym);
      if (direct) return { sym, key: direct };
      const asyncKey = await resolveUpstoxInstrumentKeyAsync(userId, sym);
      if (!asyncKey) {
        invalidUpstoxSymbols.set(sym, Date.now() + INVALID_SYMBOL_CACHE_MS);
      }
      return { sym, key: asyncKey };
    }),
  );

  const keyToRequestedSym = new Map<string, string>();
  const keysToFetch: string[] = [];
  for (const { sym, key } of resolvedPairs) {
    if (!key) continue;
    const upperKey = key.toUpperCase();
    if (!keyToRequestedSym.has(upperKey)) {
      keyToRequestedSym.set(upperKey, sym);
      keysToFetch.push(key);
    }
  }

  if (keysToFetch.length === 0) return out;

  const resolveCanonicalFromEntry = (
    respKey: string,
    instrumentToken: string | undefined,
    singleBatchKey?: string,
  ): string | null => {
    const tokenKey = (instrumentToken || '').toUpperCase();
    const rkUpper = respKey.toUpperCase();
    const rkPipe = respKey.replace(':', '|').toUpperCase();
    return (
      (tokenKey ? keyToRequestedSym.get(tokenKey) : undefined) ||
      keyToRequestedSym.get(rkUpper) ||
      keyToRequestedSym.get(rkPipe) ||
      (tokenKey ? resolveSymbolFromUpstoxKey(tokenKey) : undefined) ||
      resolveSymbolFromUpstoxKey(rkPipe) ||
      (singleBatchKey ? keyToRequestedSym.get(singleBatchKey.toUpperCase()) : undefined) ||
      null
    );
  };

  const ingestFullQuoteData = (
    data: Record<string, UpstoxFullQuoteEntry>,
    batchKeys: string[],
  ): number => {
    const entries = Object.entries(data);
    const singleKey = batchKeys.length === 1 && entries.length === 1 ? batchKeys[0] : undefined;
    const ts = Date.now();
    let ingested = 0;
    for (const [respKey, entry] of entries) {
      const canonicalSym = resolveCanonicalFromEntry(respKey, entry.instrument_token, singleKey);
      if (!canonicalSym) continue;
      const ltp = Number(entry.last_price ?? 0);
      if (!(ltp > 0)) continue;

      const ohlc = entry.ohlc;
      const open = Number(ohlc?.open ?? 0) || ltp;
      const high = Number(ohlc?.high ?? 0) || ltp;
      const low = Number(ohlc?.low ?? 0) || ltp;
      const prevClose = Number(ohlc?.close ?? 0) || ltp;
      const change =
        entry.net_change !== undefined && Number.isFinite(Number(entry.net_change))
          ? Number(entry.net_change)
          : Number((ltp - prevClose).toFixed(2));
      const changePct =
        prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;

      const bids = parseDepthSide(entry.depth?.buy);
      const asks = parseDepthSide(entry.depth?.sell);
      const bid = bids[0]?.price ?? ltp;
      const ask = asks[0]?.price ?? ltp;

      out.set(canonicalSym, {
        symbol: canonicalSym,
        ltp: Number(ltp.toFixed(2)),
        open: Number(open.toFixed(2)),
        high: Number(high.toFixed(2)),
        low: Number(low.toFixed(2)),
        prevClose: Number(prevClose.toFixed(2)),
        change: Number(change.toFixed(2)),
        changePct,
        volume: Math.round(Number(entry.volume ?? 0)),
        oi: Math.round(Number(entry.oi ?? 0)),
        vwap: Number(entry.average_price ?? 0) > 0 ? Number(Number(entry.average_price).toFixed(2)) : ltp,
        bid,
        ask,
        bids,
        asks,
        totalBuyQty:
          entry.total_buy_quantity !== undefined ? Math.round(Number(entry.total_buy_quantity)) : undefined,
        totalSellQty:
          entry.total_sell_quantity !== undefined ? Math.round(Number(entry.total_sell_quantity)) : undefined,
        upperCircuit:
          Number(entry.upper_circuit_limit ?? 0) > 0 ? Number(entry.upper_circuit_limit) : undefined,
        lowerCircuit:
          Number(entry.lower_circuit_limit ?? 0) > 0 ? Number(entry.lower_circuit_limit) : undefined,
        timestamp: ts,
        feedSource: 'UPSTOX_LIVE',
      });
      ingested++;
    }
    return ingested;
  };

  const fetchLtpV3Fallback = async (batchKeys: string[]): Promise<boolean> => {
    const res = await upstoxFetch<{ data?: Record<string, UpstoxLtpV3Entry> }>(
      userId,
      `${UPSTOX_API_V3_BASE}/market-quote/ltp?instrument_key=${encodeURIComponent(batchKeys.join(','))}`,
      6000,
    );
    if (!res.ok || !res.data.data || typeof res.data.data !== 'object') {
      return false;
    }
    const entries = Object.entries(res.data.data);
    const singleKey = batchKeys.length === 1 && entries.length === 1 ? batchKeys[0] : undefined;
    const ts = Date.now();
    let ingested = 0;
    for (const [respKey, entry] of entries) {
      const canonicalSym = resolveCanonicalFromEntry(respKey, entry.instrument_token, singleKey);
      if (!canonicalSym) continue;
      const ltp = Number(entry.last_price ?? 0);
      if (!(ltp > 0)) continue;
      const prevClose = Number(entry.cp ?? 0) || ltp;
      const change = Number((ltp - prevClose).toFixed(2));
      const changePct = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
      out.set(canonicalSym, {
        symbol: canonicalSym,
        ltp: Number(ltp.toFixed(2)),
        prevClose: Number(prevClose.toFixed(2)),
        change,
        changePct,
        volume: Math.round(Number(entry.volume ?? 0)),
        bid: ltp,
        ask: ltp,
        timestamp: ts,
        feedSource: 'UPSTOX_LIVE',
      });
      ingested++;
    }
    return ingested > 0;
  };

  let lastFatalError: string | null = null;
  let authFailed = false;

  const fetchBatchWithIsolation = async (batchKeys: string[], depth = 0): Promise<void> => {
    if (batchKeys.length === 0 || authFailed) return;
    const res = await upstoxFetch<{ data?: Record<string, UpstoxFullQuoteEntry> }>(
      userId,
      `${UPSTOX_API_BASE}/market-quote/quotes?instrument_key=${encodeURIComponent(batchKeys.join(','))}`,
      7000,
    );

    if (res.ok && res.data.data && typeof res.data.data === 'object') {
      const ingested = ingestFullQuoteData(res.data.data, batchKeys);
      if (ingested === 0) {
        await fetchLtpV3Fallback(batchKeys);
      }
      return;
    }

    if (!res.ok) {
      if (res.statusCode === 401) {
        authFailed = true;
        lastFatalError = res.error;
        return;
      }
      if (res.statusCode === 429) {
        lastFatalError = res.error;
        return;
      }
      // Try v3 LTP fallback before bisecting if single key or batch full-quote rejected
      if (batchKeys.length === 1) {
        const ltpOk = await fetchLtpV3Fallback(batchKeys);
        if (ltpOk) return;
        const failedSym = keyToRequestedSym.get(batchKeys[0].toUpperCase());
        if (failedSym) {
          invalidUpstoxSymbols.set(failedSym, Date.now() + INVALID_SYMBOL_CACHE_MS);
        }
        lastFatalError = res.error;
        return;
      }
      if (depth < 6) {
        const mid = Math.ceil(batchKeys.length / 2);
        await fetchBatchWithIsolation(batchKeys.slice(0, mid), depth + 1);
        await fetchBatchWithIsolation(batchKeys.slice(mid), depth + 1);
        return;
      }
      const ltpOk = await fetchLtpV3Fallback(batchKeys);
      if (!ltpOk) {
        lastFatalError = res.error;
      }
    }
  };

  // Upstox allows up to 500 keys per call; chunk safely at 45
  const batchSize = 45;
  for (let i = 0; i < keysToFetch.length; i += batchSize) {
    if (authFailed) break;
    const chunk = keysToFetch.slice(i, i + batchSize);
    await fetchBatchWithIsolation(chunk);
  }

  if (out.size === 0 && lastFatalError) {
    throw new Error(lastFatalError);
  }

  return out;
}

export async function fetchUpstoxLiveDepth(
  userId: string,
  symbol: string,
): Promise<LiveDepthResult | null> {
  const sym = symbol.trim().toUpperCase();
  const quotes = await fetchUpstoxLiveQuotes(userId, [sym]);
  const q = quotes.get(sym);
  if (!q) return null;
  return {
    ltp: q.ltp,
    open: q.open,
    high: q.high,
    low: q.low,
    prevClose: q.prevClose,
    change: q.change,
    changePct: q.changePct,
    volume: q.volume,
    oi: q.oi,
    vwap: q.vwap,
    totalBuyQty: q.totalBuyQty,
    totalSellQty: q.totalSellQty,
    upperCircuit: q.upperCircuit,
    lowerCircuit: q.lowerCircuit,
    bids: q.bids ?? [],
    asks: q.asks ?? [],
  };
}

function parseUpstoxCandleTuple(tuple: unknown[]): CandleBar | null {
  if (!Array.isArray(tuple) || tuple.length < 6) return null;
  const rawTs = tuple[0];
  let timeSec = 0;
  if (typeof rawTs === 'string') {
    const ms = Date.parse(rawTs);
    if (Number.isFinite(ms)) timeSec = Math.floor(ms / 1000);
  } else if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    timeSec = rawTs > 1e12 ? Math.floor(rawTs / 1000) : Math.floor(rawTs);
  }
  const open = Number(tuple[1]);
  const high = Number(tuple[2]);
  const low = Number(tuple[3]);
  const close = Number(tuple[4]);
  const volume = Math.max(0, Math.round(Number(tuple[5] ?? 0)));
  if (!timeSec || !(open > 0) || !(high > 0) || !(low > 0) || !(close > 0)) return null;
  return {
    time: timeSec,
    open: Number(open.toFixed(2)),
    high: Number(high.toFixed(2)),
    low: Number(low.toFixed(2)),
    close: Number(close.toFixed(2)),
    volume,
  };
}

function aggregateCandles(bars: CandleBar[], bucketMinutes: number): CandleBar[] {
  if (bucketMinutes <= 1) return bars;
  const bucketSec = bucketMinutes * 60;
  const grouped = new Map<number, CandleBar>();
  for (const bar of bars) {
    const bucket = Math.floor(bar.time / bucketSec) * bucketSec;
    const existing = grouped.get(bucket);
    if (!existing) {
      grouped.set(bucket, { ...bar, time: bucket });
    } else {
      existing.high = Math.max(existing.high, bar.high);
      existing.low = Math.min(existing.low, bar.low);
      existing.close = bar.close;
      existing.volume += bar.volume;
    }
  }
  return Array.from(grouped.values()).sort((a, b) => a.time - b.time);
}

function attachSessionVwap(bars: CandleBar[]): CandleBar[] {
  let lastDay = '';
  let cumPv = 0;
  let cumVol = 0;
  return bars.map((bar) => {
    const dayStr = new Date((bar.time + 19800) * 1000).toISOString().slice(0, 10);
    if (dayStr !== lastDay) {
      lastDay = dayStr;
      cumPv = 0;
      cumVol = 0;
    }
    const typical = (bar.high + bar.low + bar.close) / 3;
    const volWeight = bar.volume > 0 ? bar.volume : 1;
    cumPv += typical * volWeight;
    cumVol += volWeight;
    return {
      ...bar,
      vwap: Number((cumPv / cumVol).toFixed(2)),
    };
  });
}

export async function fetchUpstoxLiveHistory(
  userId: string,
  symbol: string,
  resolution: '1' | '3' | '5' | '15' | 'D',
): Promise<
  | { ok: true; candles: CandleBar[] }
  | { ok: false; statusCode: number; error: string }
> {
  const sym = symbol.trim().toUpperCase();
  if (sym.startsWith('MCX:')) {
    return {
      ok: false,
      statusCode: 400,
      error: `${sym} is an MCX futures symbol. Connect Fyers for MCX commodity charts, or select an NSE/BSE index or option.`,
    };
  }
  const instrumentKey = await resolveUpstoxInstrumentKeyAsync(userId, sym);
  if (!instrumentKey) {
    return {
      ok: false,
      statusCode: 404,
      error: `Instrument key for ${sym} is not available in Upstox. Select an active NSE/BSE index or option contract.`,
    };
  }

  const cacheKey = `${userId}::${sym}::${resolution}`;
  const cached = upstoxHistoryCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, candles: cached.candles };
  }
  const existing = upstoxHistoryInFlight.get(cacheKey);
  if (existing) return existing;

  const task = (async (): Promise<
    { ok: true; candles: CandleBar[] } | { ok: false; statusCode: number; error: string }
  > => {
    const encodedKey = encodeURIComponent(instrumentKey);
    const toDate = formatIsoDateIst(0);

    const fetchWithV3ThenV2 = async (v3Url: string, v2Url: string, timeoutMs: number) => {
      const v3Res = await upstoxFetch<{ data?: { candles?: unknown[][] } }>(userId, v3Url, timeoutMs);
      if (v3Res.ok || v3Res.statusCode === 401 || v3Res.statusCode === 429) {
        return v3Res;
      }
      const v2Res = await upstoxFetch<{ data?: { candles?: unknown[][] } }>(userId, v2Url, timeoutMs);
      return v2Res.ok ? v2Res : v3Res;
    };

    if (resolution === 'D') {
      const fromDate = formatIsoDateIst(-180);
      const res = await fetchWithV3ThenV2(
        `${UPSTOX_API_V3_BASE}/historical-candle/${encodedKey}/days/1/${toDate}/${fromDate}`,
        `${UPSTOX_API_BASE}/historical-candle/${encodedKey}/day/${toDate}/${fromDate}`,
        9000,
      );
      if (!res.ok) return res;
      const raw = Array.isArray(res.data.data?.candles) ? res.data.data.candles : [];
      const parsed = raw
        .map(parseUpstoxCandleTuple)
        .filter((b): b is CandleBar => Boolean(b))
        .sort((a, b) => a.time - b.time);
      if (parsed.length === 0) {
        return { ok: false, statusCode: 404, error: `No Upstox daily candles available for ${sym}.` };
      }
      const finalBars = attachSessionVwap(parsed);
      upstoxHistoryCache.set(cacheKey, { expiresAt: Date.now() + HISTORY_CACHE_TTL_MS, candles: finalBars });
      return { ok: true, candles: finalBars };
    }

    // Intraday (1m, 3m, 5m, 15m): combine recent historical 1m candles + today's intraday 1m candles via Upstox v3
    const fromDate = formatIsoDateIst(-7);
    const [histRes, intraRes] = await Promise.all([
      fetchWithV3ThenV2(
        `${UPSTOX_API_V3_BASE}/historical-candle/${encodedKey}/minutes/1/${toDate}/${fromDate}`,
        `${UPSTOX_API_BASE}/historical-candle/${encodedKey}/1minute/${toDate}/${fromDate}`,
        9000,
      ),
      fetchWithV3ThenV2(
        `${UPSTOX_API_V3_BASE}/historical-candle/intraday/${encodedKey}/minutes/1`,
        `${UPSTOX_API_BASE}/historical-candle/intraday/${encodedKey}/1minute`,
        7000,
      ),
    ]);

    if (histRes.ok === false && histRes.statusCode === 401) return histRes;
    if (intraRes.ok === false && intraRes.statusCode === 401) return intraRes;

    if (!histRes.ok && !intraRes.ok) {
      return intraRes;
    }

    const merged = new Map<number, CandleBar>();
    const ingestList = (list: unknown[][] | undefined) => {
      if (!Array.isArray(list)) return;
      for (const tuple of list) {
        const bar = parseUpstoxCandleTuple(tuple);
        if (bar) merged.set(bar.time, bar);
      }
    };
    if (histRes.ok) ingestList(histRes.data.data?.candles);
    if (intraRes.ok) ingestList(intraRes.data.data?.candles);

    const sorted1m = Array.from(merged.values()).sort((a, b) => a.time - b.time);
    if (sorted1m.length === 0) {
      return { ok: false, statusCode: 404, error: `No Upstox intraday candles available for ${sym}.` };
    }

    const bucketMinutes = Number.parseInt(resolution, 10) || 1;
    const aggregated = aggregateCandles(sorted1m, bucketMinutes);
    const finalBars = attachSessionVwap(aggregated.slice(-500));
    upstoxHistoryCache.set(cacheKey, { expiresAt: Date.now() + HISTORY_CACHE_TTL_MS, candles: finalBars });
    return { ok: true, candles: finalBars };
  })();

  upstoxHistoryInFlight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    upstoxHistoryInFlight.delete(cacheKey);
  }
}
