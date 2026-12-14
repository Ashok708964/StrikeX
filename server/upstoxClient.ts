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

// Canonical StrikeX symbol <-> Upstox v2 instrument_key
const STATIC_SYMBOL_TO_UPSTOX_KEY: Record<string, string> = {
  'NSE:NIFTY50-INDEX': 'NSE_INDEX|Nifty 50',
  'NSE:NIFTYBANK-INDEX': 'NSE_INDEX|Nifty Bank',
  'NSE:FINNIFTY-INDEX': 'NSE_INDEX|Nifty Fin Service',
  'NSE:MIDCPNIFTY-INDEX': 'NSE_INDEX|NIFTY MID SELECT',
  'BSE:SENSEX-INDEX': 'BSE_INDEX|SENSEX',
  'BSE:BANKEX-INDEX': 'BSE_INDEX|BANKEX',
  'NSE:INDIAVIX-INDEX': 'NSE_INDEX|India VIX',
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
      `SELECT access_token_enc, token_expires_at FROM broker_sessions WHERE user_id = ? AND broker = 'UPSTOX'`,
    )
    .get(userId) as { access_token_enc: string | null; token_expires_at: number | null } | undefined;

  if (row?.access_token_enc) {
    if (row.token_expires_at && row.token_expires_at <= Date.now()) {
      return null;
    }
    const decrypted = decryptSecret(row.access_token_enc);
    if (decrypted) return decrypted;
  }

  const envToken = (process.env['UPSTOX_ACCESS_TOKEN'] ?? '').trim();
  return envToken || null;
}

async function upstoxFetch<T>(
  userId: string,
  url: string,
  timeoutMs = 8000,
): Promise<{ ok: true; data: T } | { ok: false; statusCode: number; error: string }> {
  const token = getUpstoxAccessToken(userId);
  if (!token) {
    return {
      ok: false,
      statusCode: 503,
      error: 'Upstox is not connected. Complete Upstox daily login to stream live data.',
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'Api-Version': '2.0',
        Authorization: `Bearer ${token}`,
      },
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
      const errMsg =
        errors[0]?.message ||
        (typeof json['message'] === 'string' ? json['message'] : '') ||
        `Upstox API error (${res.status})`;
      const statusCode = res.status === 401 ? 401 : res.status >= 400 ? res.status : 502;
      return { ok: false, statusCode, error: errMsg };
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

  const expirySet = new Set<string>();
  const contractsByKey = new Map<string, UpstoxContractRecord>();
  for (const c of res.data.data) {
    if (typeof c.expiry === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(c.expiry)) {
      expirySet.add(c.expiry);
    }
    if (typeof c.instrument_key === 'string' && c.instrument_key) {
      contractsByKey.set(c.instrument_key.toUpperCase(), c);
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

  // Sort all strikes ascending and slice a clean window around ATM (±20 strikes)
  const sortedStrikes = [...strikes]
    .filter((s) => Number(s.strike_price ?? 0) > 0)
    .sort((a, b) => Number(a.strike_price) - Number(b.strike_price));

  if (!(spotLtp > 0) && sortedStrikes.length > 0) {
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

  const atmIdx = sortedStrikes.findIndex((s) => Number(s.strike_price) === atmStrike);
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
 * Fetches live full market quotes (including 5-level depth) from Upstox API v2
 * for all provided StrikeX symbols that have a known Upstox instrument_key.
 */
export async function fetchUpstoxLiveQuotes(
  userId: string,
  symbols: string[],
): Promise<Map<string, Partial<QuoteTick>>> {
  const out = new Map<string, Partial<QuoteTick>>();
  const keyToRequestedSym = new Map<string, string>();
  const keysToFetch: string[] = [];

  for (const rawSym of symbols) {
    const sym = rawSym.trim().toUpperCase();
    const key = resolveUpstoxInstrumentKey(sym);
    if (!key) continue;
    const upperKey = key.toUpperCase();
    if (!keyToRequestedSym.has(upperKey)) {
      keyToRequestedSym.set(upperKey, sym);
      keysToFetch.push(key);
    }
  }

  if (keysToFetch.length === 0) return out;

  // Upstox allows up to 500 keys per call; chunk safely at 60
  const batchSize = 60;
  for (let i = 0; i < keysToFetch.length; i += batchSize) {
    const chunk = keysToFetch.slice(i, i + batchSize);
    const res = await upstoxFetch<{ data?: Record<string, UpstoxFullQuoteEntry> }>(
      userId,
      `${UPSTOX_API_BASE}/market-quote/quotes?instrument_key=${encodeURIComponent(chunk.join(','))}`,
      7000,
    );
    if (!res.ok || !res.data.data || typeof res.data.data !== 'object') continue;

    for (const [respKey, entry] of Object.entries(res.data.data)) {
      const tokenKey = (entry.instrument_token || respKey).toUpperCase();
      const canonicalSym =
        keyToRequestedSym.get(tokenKey) ||
        keyToRequestedSym.get(respKey.replace(':', '|').toUpperCase()) ||
        resolveSymbolFromUpstoxKey(tokenKey);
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
        timestamp: Date.now(),
        feedSource: 'UPSTOX_LIVE',
      });
    }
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
  const instrumentKey = resolveUpstoxInstrumentKey(sym);
  if (!instrumentKey) {
    return {
      ok: false,
      statusCode: 404,
      error: `Instrument key for ${sym} not loaded yet. Open the live Option Chain for this underlying first.`,
    };
  }

  const encodedKey = encodeURIComponent(instrumentKey);
  const toDate = formatIsoDateIst(0);

  if (resolution === 'D') {
    const fromDate = formatIsoDateIst(-180);
    const res = await upstoxFetch<{ data?: { candles?: unknown[][] } }>(
      userId,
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
    return { ok: true, candles: attachSessionVwap(parsed) };
  }

  // Intraday (1m, 3m, 5m, 15m): combine recent historical 1minute candles + live today's intraday 1minute candles
  const fromDate = formatIsoDateIst(-7);
  const [histRes, intraRes] = await Promise.all([
    upstoxFetch<{ data?: { candles?: unknown[][] } }>(
      userId,
      `${UPSTOX_API_BASE}/historical-candle/${encodedKey}/1minute/${toDate}/${fromDate}`,
      9000,
    ),
    upstoxFetch<{ data?: { candles?: unknown[][] } }>(
      userId,
      `${UPSTOX_API_BASE}/historical-candle/intraday/${encodedKey}/1minute`,
      7000,
    ),
  ]);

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
  const bounded = aggregated.slice(-500);
  return { ok: true, candles: attachSessionVwap(bounded) };
}
