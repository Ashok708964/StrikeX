import crypto from 'node:crypto';
import type {
  Exchange,
  Instrument,
  OrderPreviewResult,
  OrderSide,
  OrderType,
  ProductType,
  TradingMode,
} from '../shared/types.ts';

export interface UnderlyingConfig {
  underlying: string;
  spotSymbol: string;
  exchange: Exchange;
  spotBase: number;
  strikeStep: number;
  lotSize: number;
  freezeQty: number;
  expiries: string[];
  annualVol: number;
}

const MONTH_ABBR = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

function computeFallbackMcxFrontMonthSymbol(root: 'CRUDEOIL' | 'NATURALGAS'): string {
  const now = new Date();
  const yy = String(now.getUTCFullYear()).slice(-2);
  const mmm = MONTH_ABBR[now.getUTCMonth()] || 'DEC';
  return `MCX:${root}${yy}${mmm}FUT`;
}

export const UNDERLYINGS: Record<string, UnderlyingConfig> = {
  NIFTY: {
    underlying: 'NIFTY',
    spotSymbol: 'NSE:NIFTY50-INDEX',
    exchange: 'NSE',
    spotBase: 24520,
    strikeStep: 50,
    lotSize: 75,
    freezeQty: 1800,
    expiries: [],
    annualVol: 0.145,
  },
  BANKNIFTY: {
    underlying: 'BANKNIFTY',
    spotSymbol: 'NSE:NIFTYBANK-INDEX',
    exchange: 'NSE',
    spotBase: 52480,
    strikeStep: 100,
    lotSize: 30,
    freezeQty: 900,
    expiries: [],
    annualVol: 0.168,
  },
  SENSEX: {
    underlying: 'SENSEX',
    spotSymbol: 'BSE:SENSEX-INDEX',
    exchange: 'BSE',
    spotBase: 80540,
    strikeStep: 100,
    lotSize: 20,
    freezeQty: 1000,
    expiries: [],
    annualVol: 0.142,
  },
  BANKEX: {
    underlying: 'BANKEX',
    spotSymbol: 'BSE:BANKEX-INDEX',
    exchange: 'BSE',
    spotBase: 59820,
    strikeStep: 100,
    lotSize: 30,
    freezeQty: 900,
    expiries: [],
    annualVol: 0.165,
  },
  FINNIFTY: {
    underlying: 'FINNIFTY',
    spotSymbol: 'NSE:FINNIFTY-INDEX',
    exchange: 'NSE',
    spotBase: 24120,
    strikeStep: 50,
    lotSize: 65,
    freezeQty: 1800,
    expiries: [],
    annualVol: 0.155,
  },
  MIDCPNIFTY: {
    underlying: 'MIDCPNIFTY',
    spotSymbol: 'NSE:MIDCPNIFTY-INDEX',
    exchange: 'NSE',
    spotBase: 12860,
    strikeStep: 25,
    lotSize: 120,
    freezeQty: 2800,
    expiries: [],
    annualVol: 0.175,
  },
  CRUDEOIL: {
    underlying: 'CRUDEOIL',
    spotSymbol: computeFallbackMcxFrontMonthSymbol('CRUDEOIL'),
    exchange: 'MCX',
    spotBase: 6100,
    strikeStep: 50,
    lotSize: 100,
    freezeQty: 10000,
    expiries: [],
    annualVol: 0.32,
  },
  NATURALGAS: {
    underlying: 'NATURALGAS',
    spotSymbol: computeFallbackMcxFrontMonthSymbol('NATURALGAS'),
    exchange: 'MCX',
    spotBase: 260,
    strikeStep: 5,
    lotSize: 1250,
    freezeQty: 60000,
    expiries: [],
    annualVol: 0.45,
  },
};

let mcxResolvedAt = 0;
let mcxResolvePromise: Promise<void> | null = null;

/**
 * Resolves the exact active front-month MCX Crude Oil & Natural Gas futures from Fyers public MCX_COM.csv
 * so candles, quotes, and options-chain-v3 always target the current live contract.
 */
export async function ensureLiveMcxFrontMonthFutures(): Promise<void> {
  if (mcxResolvedAt > 0 && Date.now() - mcxResolvedAt < 6 * 60 * 60 * 1000) {
    return;
  }
  if (mcxResolvePromise) return mcxResolvePromise;

  mcxResolvePromise = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5500);
      const res = await fetch('https://public.fyers.in/sym_details/MCX_COM.csv', {
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return;
      const text = await res.text();
      const nowSec = Math.floor(Date.now() / 1000);
      const best: Record<'CRUDEOIL' | 'NATURALGAS', { symbol: string; expiryEpoch: number; desc: string; tickSize: number } | null> = {
        CRUDEOIL: null,
        NATURALGAS: null,
      };

      for (const line of text.split('\n')) {
        if (!line.includes('MCX:CRUDEOIL') && !line.includes('MCX:NATURALGAS')) continue;
        const cols = line.split(',');
        if (cols.length < 10) continue;
        const fyersSym = cols[9]?.trim().toUpperCase();
        if (!fyersSym || !fyersSym.endsWith('FUT')) continue;
        const root = /^MCX:CRUDEOIL\d{2}[A-Z]{3}FUT$/.test(fyersSym)
          ? 'CRUDEOIL'
          : /^MCX:NATURALGAS\d{2}[A-Z]{3}FUT$/.test(fyersSym)
            ? 'NATURALGAS'
            : null;
        if (!root) continue;
        const expiryEpoch = Number(cols[8] || '0');
        if (!Number.isFinite(expiryEpoch) || expiryEpoch < nowSec - 86400) continue;
        const cur = best[root];
        if (!cur || expiryEpoch < cur.expiryEpoch) {
          best[root] = {
            symbol: fyersSym,
            expiryEpoch,
            desc: cols[1]?.trim() || fyersSym,
            tickSize: Number.parseFloat(cols[4] || '0.1') || 0.1,
          };
        }
      }

      for (const root of ['CRUDEOIL', 'NATURALGAS'] as const) {
        const chosen = best[root];
        if (!chosen) continue;
        UNDERLYINGS[root].spotSymbol = chosen.symbol;
        upsertInstrument({
          symbol: chosen.symbol,
          displayName: root === 'CRUDEOIL' ? 'CRUDE OIL' : 'NATURAL GAS',
          underlying: root,
          exchange: 'MCX',
          segment: 'FO',
          instrumentType: 'FUT',
          lotSize: UNDERLYINGS[root].lotSize,
          tickSize: chosen.tickSize,
          freezeQty: UNDERLYINGS[root].freezeQty,
          basePrice: UNDERLYINGS[root].spotBase,
        });
      }
      mcxResolvedAt = Date.now();
    } catch {
      // Non-fatal: fallback computed front-month symbol remains usable
    } finally {
      mcxResolvePromise = null;
    }
  })();

  return mcxResolvePromise;
}

export function getChartUnderlyingsList(): Array<{
  label: string;
  underlying: string;
  symbol: string;
  exchange: Exchange;
}> {
  return [
    { label: 'NIFTY', underlying: 'NIFTY', symbol: UNDERLYINGS.NIFTY.spotSymbol, exchange: 'NSE' },
    { label: 'BANKNIFTY', underlying: 'BANKNIFTY', symbol: UNDERLYINGS.BANKNIFTY.spotSymbol, exchange: 'NSE' },
    { label: 'SENSEX', underlying: 'SENSEX', symbol: UNDERLYINGS.SENSEX.spotSymbol, exchange: 'BSE' },
    { label: 'BANKEX', underlying: 'BANKEX', symbol: UNDERLYINGS.BANKEX.spotSymbol, exchange: 'BSE' },
    { label: 'FINNIFTY', underlying: 'FINNIFTY', symbol: UNDERLYINGS.FINNIFTY.spotSymbol, exchange: 'NSE' },
    { label: 'MIDCAPNIFTY', underlying: 'MIDCPNIFTY', symbol: UNDERLYINGS.MIDCPNIFTY.spotSymbol, exchange: 'NSE' },
    { label: 'CRUDE OIL', underlying: 'CRUDEOIL', symbol: UNDERLYINGS.CRUDEOIL.spotSymbol, exchange: 'MCX' },
    { label: 'NATURAL GAS', underlying: 'NATURALGAS', symbol: UNDERLYINGS.NATURALGAS.spotSymbol, exchange: 'MCX' },
  ];
}

const instrumentMap = new Map<string, Instrument>();
let lastMasterSyncAt = 0;
let masterSource: 'BUILTIN' | 'FYERS_CSV' = 'BUILTIN';

export function roundToTick(price: number, tickSize = 0.05): number {
  if (!Number.isFinite(price) || price <= 0) return tickSize;
  const rounded = Math.round(price / tickSize) * tickSize;
  return Number(Math.max(tickSize, rounded).toFixed(2));
}

export function isTickAligned(price: number, tickSize = 0.05): boolean {
  const scaled = Math.round(price * 100);
  const tickScaled = Math.round(tickSize * 100);
  return tickScaled > 0 && scaled % tickScaled === 0;
}



function buildBuiltInMaster(): void {
  const baseIndices: Instrument[] = [
    {
      symbol: 'NSE:NIFTY50-INDEX',
      displayName: 'NIFTY 50',
      underlying: 'NIFTY',
      exchange: 'NSE',
      segment: 'CM',
      instrumentType: 'INDEX',
      lotSize: 1,
      tickSize: 0.05,
      freezeQty: 0,
      basePrice: 24520.45,
    },
    {
      symbol: 'NSE:NIFTYBANK-INDEX',
      displayName: 'BANK NIFTY',
      underlying: 'BANKNIFTY',
      exchange: 'NSE',
      segment: 'CM',
      instrumentType: 'INDEX',
      lotSize: 1,
      tickSize: 0.05,
      freezeQty: 0,
      basePrice: 52480.2,
    },
    {
      symbol: 'NSE:FINNIFTY-INDEX',
      displayName: 'FIN NIFTY',
      underlying: 'FINNIFTY',
      exchange: 'NSE',
      segment: 'CM',
      instrumentType: 'INDEX',
      lotSize: 1,
      tickSize: 0.05,
      freezeQty: 0,
      basePrice: 24120.75,
    },
    {
      symbol: 'NSE:MIDCPNIFTY-INDEX',
      displayName: 'MIDCP NIFTY',
      underlying: 'MIDCPNIFTY',
      exchange: 'NSE',
      segment: 'CM',
      instrumentType: 'INDEX',
      lotSize: 1,
      tickSize: 0.05,
      freezeQty: 0,
      basePrice: 12860.3,
    },
    {
      symbol: 'BSE:SENSEX-INDEX',
      displayName: 'BSE SENSEX',
      underlying: 'SENSEX',
      exchange: 'BSE',
      segment: 'CM',
      instrumentType: 'INDEX',
      lotSize: 1,
      tickSize: 0.05,
      freezeQty: 0,
      basePrice: 80540.6,
    },
    {
      symbol: 'BSE:BANKEX-INDEX',
      displayName: 'BSE BANKEX',
      underlying: 'BANKEX',
      exchange: 'BSE',
      segment: 'CM',
      instrumentType: 'INDEX',
      lotSize: 1,
      tickSize: 0.05,
      freezeQty: 0,
      basePrice: 59820.15,
    },
    {
      symbol: 'NSE:INDIAVIX-INDEX',
      displayName: 'INDIA VIX',
      underlying: 'INDIAVIX',
      exchange: 'NSE',
      segment: 'CM',
      instrumentType: 'INDEX',
      lotSize: 1,
      tickSize: 0.01,
      freezeQty: 0,
      basePrice: 13.84,
    },
    {
      symbol: UNDERLYINGS.CRUDEOIL.spotSymbol,
      displayName: 'CRUDE OIL',
      underlying: 'CRUDEOIL',
      exchange: 'MCX',
      segment: 'FO',
      instrumentType: 'FUT',
      lotSize: 100,
      tickSize: 1.0,
      freezeQty: 10000,
      basePrice: 6100,
    },
    {
      symbol: UNDERLYINGS.NATURALGAS.spotSymbol,
      displayName: 'NATURAL GAS',
      underlying: 'NATURALGAS',
      exchange: 'MCX',
      segment: 'FO',
      instrumentType: 'FUT',
      lotSize: 1250,
      tickSize: 0.1,
      freezeQty: 60000,
      basePrice: 260,
    },
  ];

  const equities: Array<[string, string, Exchange, number]> = [
    ['NSE:RELIANCE-EQ', 'RELIANCE', 'NSE', 1296.4],
    ['NSE:HDFCBANK-EQ', 'HDFC BANK', 'NSE', 1784.25],
    ['NSE:ICICIBANK-EQ', 'ICICI BANK', 'NSE', 1318.8],
    ['NSE:INFY-EQ', 'INFOSYS', 'NSE', 1912.5],
    ['NSE:TCS-EQ', 'TCS', 'NSE', 4185.6],
    ['NSE:SBIN-EQ', 'SBI', 'NSE', 846.75],
    ['NSE:TATAMOTORS-EQ', 'TATA MOTORS', 'NSE', 792.3],
    ['NSE:AXISBANK-EQ', 'AXIS BANK', 'NSE', 1164.2],
    ['NSE:BHARTIARTL-EQ', 'BHARTI AIRTEL', 'NSE', 1648.9],
    ['NSE:LT-EQ', 'L&T', 'NSE', 3715.4],
    ['BSE:RELIANCE-A', 'RELIANCE (BSE)', 'BSE', 1296.55],
    ['BSE:TCS-A', 'TCS (BSE)', 'BSE', 4186.1],
    ['BSE:HDFCBANK-A', 'HDFC BANK (BSE)', 'BSE', 1784.45],
  ];

  for (const idx of baseIndices) {
    instrumentMap.set(idx.symbol, idx);
  }

  for (const [symbol, name, exchange, price] of equities) {
    instrumentMap.set(symbol, {
      symbol,
      displayName: name,
      underlying: name,
      exchange,
      segment: 'CM',
      instrumentType: 'EQ',
      lotSize: 1,
      tickSize: 0.05,
      freezeQty: 100000,
      basePrice: price,
    });
  }

  // Live F&O option contracts and real expiries are dynamically registered from Fyers options-chain-v3 and symbol master sync.
}

buildBuiltInMaster();

export function upsertInstrument(inst: Instrument): void {
  const key = inst.symbol.toUpperCase();
  const normalized: Instrument = { ...inst, symbol: key };
  const existing = instrumentMap.get(key);
  if (existing) {
    instrumentMap.set(key, {
      ...existing,
      ...normalized,
      basePrice: normalized.basePrice > 0 ? normalized.basePrice : existing.basePrice,
    });
  } else {
    instrumentMap.set(key, normalized);
  }
}

export function upsertInstruments(list: Instrument[]): void {
  for (const inst of list) {
    upsertInstrument(inst);
  }
}

export function updateUnderlyingExpiries(underlying: string, expiries: string[]): void {
  const cfg = UNDERLYINGS[underlying.toUpperCase()];
  if (!cfg || expiries.length === 0) return;
  cfg.expiries = Array.from(new Set(expiries.filter(Boolean)));
}

export function getInstrument(symbol: string): Instrument | undefined {
  return instrumentMap.get(symbol.toUpperCase());
}

export function getAllInstruments(): Instrument[] {
  return Array.from(instrumentMap.values());
}

export function searchInstruments(query: string, limit = 40): Instrument[] {
  const q = query.trim().toUpperCase();
  const all = getAllInstruments();
  if (!q) {
    return all
      .filter(
        (i) =>
          i.instrumentType === 'INDEX' ||
          i.instrumentType === 'FUT' ||
          i.instrumentType === 'EQ' ||
          i.instrumentType === 'CE' ||
          i.instrumentType === 'PE',
      )
      .slice(0, limit);
  }
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: Instrument; score: number }> = [];
  for (const item of all) {
    const haystack = `${item.symbol} ${item.displayName} ${item.exchange} ${item.underlying}`.toUpperCase();
    if (tokens.every((t) => haystack.includes(t))) {
      let score = 10;
      if (item.symbol.startsWith(q)) score += 30;
      if (item.displayName.startsWith(q)) score += 20;
      if (item.instrumentType === 'CE' || item.instrumentType === 'PE') score += 5;
      scored.push({ item, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.item.symbol.localeCompare(b.item.symbol));
  return scored.slice(0, limit).map((s) => s.item);
}

export function getSymbolMasterInfo(): {
  count: number;
  source: 'BUILTIN' | 'FYERS_CSV';
  lastSyncAt: number;
} {
  return {
    count: instrumentMap.size,
    source: masterSource,
    lastSyncAt: lastMasterSyncAt,
  };
}

/**
 * Attempts to enrich/validate the symbol master against Fyers public CSV endpoints.
 * Falls back cleanly to the built-in NSE/BSE master if offline or rate-limited.
 */
export async function syncFyersSymbolMaster(): Promise<{
  synced: boolean;
  addedOrUpdated: number;
  total: number;
}> {
  const urls: Array<{ url: string; exchange: Exchange; segment: 'CM' | 'FO' }> = [
    { url: 'https://public.fyers.in/sym_details/NSE_CM.csv', exchange: 'NSE', segment: 'CM' },
    { url: 'https://public.fyers.in/sym_details/BSE_CM.csv', exchange: 'BSE', segment: 'CM' },
    { url: 'https://public.fyers.in/sym_details/NSE_FO.csv', exchange: 'NSE', segment: 'FO' },
    { url: 'https://public.fyers.in/sym_details/BSE_FO.csv', exchange: 'BSE', segment: 'FO' },
    { url: 'https://public.fyers.in/sym_details/MCX_COM.csv', exchange: 'MCX', segment: 'FO' },
  ];

  let count = 0;
  for (const src of urls) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(src.url, { signal: controller.signal });
      clearTimeout(timeout);
      if (!res.ok) continue;
      const text = await res.text();
      const lines = text.split('\n');
      // Parse first 600 liquid rows per segment to keep memory fast and bounded
      for (let i = 0; i < Math.min(lines.length, 600); i++) {
        const cols = lines[i].split(',');
        if (cols.length < 10) continue;
        const fyersSym = cols[9]?.trim();
        const desc = cols[1]?.trim() || fyersSym;
        const lotSize = Math.max(1, Number.parseInt(cols[3] || '1', 10) || 1);
        const tickSize = Number.parseFloat(cols[4] || '0.05') || 0.05;
        if (!fyersSym || !fyersSym.includes(':')) continue;
        if (!instrumentMap.has(fyersSym)) {
          const isCe = fyersSym.endsWith('CE');
          const isPe = fyersSym.endsWith('PE');
          const isFut = fyersSym.endsWith('FUT');
          const instrumentType = isCe
            ? 'CE'
            : isPe
              ? 'PE'
              : isFut
                ? 'FUT'
                : fyersSym.includes('INDEX')
                  ? 'INDEX'
                  : 'EQ';
          const underlying = fyersSym.split(':')[1]?.replace(/-EQ$|-A$|-INDEX$/, '') || desc;
          instrumentMap.set(fyersSym, {
            symbol: fyersSym,
            displayName: desc,
            underlying,
            exchange: src.exchange,
            segment: src.segment,
            instrumentType,
            lotSize,
            tickSize,
            freezeQty: src.segment === 'FO' ? Math.max(lotSize * 20, 900) : 100000,
            basePrice: 100,
          });
          count++;
        }
      }
    } catch {
      // Non-fatal: built-in master remains authoritative offline
    }
  }
  if (count > 0) {
    masterSource = 'FYERS_CSV';
    lastMasterSyncAt = Date.now();
  }
  return { synced: count > 0, addedOrUpdated: count, total: instrumentMap.size };
}

export function generateIdempotentOrderTag(prefix = 'SX'): string {
  // Fyers orderTag: alphanumeric up to 20 chars
  const rand = crypto.randomBytes(5).toString('hex').toUpperCase();
  return `${prefix}${Date.now().toString(36).toUpperCase().slice(-5)}${rand}`.slice(0, 18);
}

export function estimateMarginAndCharges(params: {
  instrument: Instrument;
  side: OrderSide;
  product: ProductType;
  qty: number;
  price: number;
}): { margin: number; charges: number; notional: number } {
  const { instrument, side, product, qty, price } = params;
  const notional = qty * price;
  let margin = notional;

  if (instrument.segment === 'FO') {
    if (instrument.instrumentType === 'CE' || instrument.instrumentType === 'PE') {
      if (side === 'BUY') {
        margin = notional; // Option buying requires full premium upfront
      } else {
        // Option selling SPAN + Exposure approximation (~14% of underlying contract value)
        const cfg = UNDERLYINGS[instrument.underlying];
        const spotEst = cfg?.spotBase ?? 24000;
        margin = spotEst * qty * (product === 'INTRADAY' ? 0.11 : 0.145);
      }
    } else if (instrument.instrumentType === 'FUT') {
      margin = notional * (product === 'INTRADAY' ? 0.12 : 0.16);
    }
  } else {
    // Equity cash
    margin = product === 'INTRADAY' ? notional * 0.2 : notional;
  }

  // Approximate Fyers brokerage (₹20 flat per F&O/intraday order) + STT/exchange/GST
  const brokerage = instrument.segment === 'FO' || product === 'INTRADAY' ? 20 : 0;
  const sttAndExchange = notional * (instrument.segment === 'FO' ? 0.000625 : 0.00035);
  const charges = Number((brokerage + sttAndExchange).toFixed(2));

  return {
    margin: Number(margin.toFixed(2)),
    charges,
    notional: Number(notional.toFixed(2)),
  };
}

export function validateAndSliceOrder(params: {
  mode: TradingMode;
  symbol: string;
  side: OrderSide;
  orderType: OrderType;
  product: ProductType;
  qty: number;
  price: number;
  triggerPrice: number;
  currentLtp: number;
  maxOrderValue: number;
  killSwitchActive: boolean;
  sessionOrdersUsed: number;
  maxOrdersPerSession: number;
  baseTagPrefix?: string;
}): OrderPreviewResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const instrument = getInstrument(params.symbol) ?? null;

  if (params.killSwitchActive) {
    errors.push(`Kill switch is ACTIVE for ${params.mode} mode. Reset kill switch before placing orders.`);
  }

  if (!instrument) {
    errors.push(`Unknown instrument "${params.symbol}" not found in NSE/BSE symbol master.`);
    return {
      valid: false,
      errors,
      warnings,
      instrument: null,
      slices: [],
      estimatedPrice: 0,
      estimatedValue: 0,
      estimatedMargin: 0,
      estimatedCharges: 0,
      mode: params.mode,
    };
  }

  if (instrument.instrumentType === 'INDEX') {
    errors.push(`Index "${instrument.displayName}" is non-tradable directly. Select a Future or Option contract.`);
  }

  if (!Number.isInteger(params.qty) || params.qty <= 0) {
    errors.push('Quantity must be a positive integer.');
  } else if (params.qty % instrument.lotSize !== 0) {
    errors.push(
      `Quantity ${params.qty} must be a multiple of lot size ${instrument.lotSize} for ${instrument.displayName}.`,
    );
  }

  if (instrument.segment === 'FO' && params.product === 'CNC') {
    errors.push('CNC (Delivery) product is only valid for Equity Cash (CM). Use INTRADAY or MARGIN for F&O.');
  }

  if (instrument.segment === 'CM' && params.product === 'MARGIN') {
    warnings.push('MARGIN selected on Equity Cash; Fyers maps equity delivery to CNC and intraday to INTRADAY.');
  }

  if (params.orderType === 'LIMIT' || params.orderType === 'SL-L') {
    if (!Number.isFinite(params.price) || params.price <= 0) {
      errors.push('Limit price must be greater than 0.');
    } else if (!isTickAligned(params.price, instrument.tickSize)) {
      errors.push(
        `Limit price ${params.price} is not aligned to tick size ${instrument.tickSize.toFixed(2)}.`,
      );
    }
  }

  if (params.orderType === 'SL-M' || params.orderType === 'SL-L') {
    if (!Number.isFinite(params.triggerPrice) || params.triggerPrice <= 0) {
      errors.push('Trigger price must be greater than 0 for stop-loss orders.');
    } else if (!isTickAligned(params.triggerPrice, instrument.tickSize)) {
      errors.push(
        `Trigger price ${params.triggerPrice} is not aligned to tick size ${instrument.tickSize.toFixed(2)}.`,
      );
    }
    if (params.orderType === 'SL-L') {
      if (params.side === 'BUY' && params.price < params.triggerPrice) {
        errors.push('For BUY SL-L, limit price must be >= trigger price.');
      }
      if (params.side === 'SELL' && params.price > params.triggerPrice) {
        errors.push('For SELL SL-L, limit price must be <= trigger price.');
      }
    }
  }

  const estimatedPrice =
    params.orderType === 'MARKET'
      ? params.currentLtp || instrument.basePrice
      : params.orderType === 'SL-M'
        ? params.triggerPrice || params.currentLtp
        : params.price;

  // Freeze limit slicing
  const slices: OrderPreviewResult['slices'] = [];
  if (instrument.freezeQty > 0 && params.qty > 0) {
    const maxPerSlice = Math.floor(instrument.freezeQty / instrument.lotSize) * instrument.lotSize;
    const effectiveFreeze = Math.max(instrument.lotSize, maxPerSlice);
    let remaining = params.qty;
    const rawSliceQtys: number[] = [];
    while (remaining > 0) {
      const chunk = Math.min(remaining, effectiveFreeze);
      rawSliceQtys.push(chunk);
      remaining -= chunk;
    }
    const total = rawSliceQtys.length;
    if (total > 1) {
      warnings.push(
        `Quantity ${params.qty} exceeds ${instrument.exchange} freeze limit (${instrument.freezeQty}). Auto-slicing into ${total} child orders.`,
      );
    }
    const basePrefix = params.baseTagPrefix || (params.mode === 'LIVE' ? 'SXL' : 'SXP');
    rawSliceQtys.forEach((sq, idx) => {
      slices.push({
        sliceIndex: idx + 1,
        sliceTotal: total,
        qty: sq,
        orderTag: generateIdempotentOrderTag(basePrefix),
      });
    });
  }

  if (params.sessionOrdersUsed + Math.max(1, slices.length) > params.maxOrdersPerSession) {
    errors.push(
      `Session order limit exceeded (${params.sessionOrdersUsed}/${params.maxOrdersPerSession} used; request requires ${slices.length} order(s)).`,
    );
  }

  const { margin, charges, notional } = estimateMarginAndCharges({
    instrument,
    side: params.side,
    product: params.product,
    qty: Math.max(0, params.qty),
    price: estimatedPrice,
  });

  if (notional > params.maxOrderValue) {
    errors.push(
      `Order notional ₹${notional.toLocaleString('en-IN')} exceeds per-order risk cap ₹${params.maxOrderValue.toLocaleString('en-IN')}.`,
    );
  }

  if (params.mode === 'LIVE' && params.orderType === 'MARKET' && instrument.segment === 'FO') {
    warnings.push(
      'Market order on F&O contract in LIVE mode may experience wide spreads/slippage in illiquid strikes.',
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    instrument,
    slices,
    estimatedPrice: roundToTick(estimatedPrice, instrument.tickSize),
    estimatedValue: notional,
    estimatedMargin: margin,
    estimatedCharges: Number((charges * Math.max(1, slices.length)).toFixed(2)),
    mode: params.mode,
  };
}
