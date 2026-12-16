import type {
  CandleBar,
  DepthLevel,
  OptionChainResponse,
  QuoteTick,
} from '../shared/types.ts';
import {
  fetchFyersLiveDepth,
  fetchFyersLiveHistory,
  fetchFyersLiveQuotes,
  type LiveOptionChainMeta,
} from './fyersClient.ts';
import {
  fetchUpstoxLiveDepth,
  fetchUpstoxLiveHistory,
  fetchUpstoxLiveQuotes,
} from './upstoxClient.ts';

export type LiveFeedProvider = 'FYERS' | 'UPSTOX';

type TickListener = (ticks: QuoteTick[]) => void;

export interface UserLiveFeedState {
  status: 'LIVE' | 'DEGRADED' | 'TOKEN_EXPIRED' | 'DISCONNECTED';
  provider: LiveFeedProvider | null;
  lastTickAt: number;
  lastError: string | null;
}

class MarketEngine {
  private quotes = new Map<string, QuoteTick>();
  private candleCache = new Map<string, CandleBar[]>();
  private listeners = new Set<TickListener>();
  private userFeedStates = new Map<string, UserLiveFeedState>();
  private lastDepthFetchAt = new Map<string, number>();

  /**
   * Kept as a no-op for compatibility; all market ticks come exclusively from live broker feeds.
   */
  start(): void {
    // Live-only mode: no simulated tick timer.
  }

  stop(): void {
    // Live-only mode: no simulated tick timer.
  }

  subscribeTicks(listener: TickListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getUserFeedState(userId: string): UserLiveFeedState {
    return (
      this.userFeedStates.get(userId) ?? {
        status: 'DISCONNECTED',
        provider: null,
        lastTickAt: 0,
        lastError: null,
      }
    );
  }

  setUserFeedState(userId: string, next: UserLiveFeedState): boolean {
    const prev = this.userFeedStates.get(userId);
    const changed =
      !prev ||
      prev.status !== next.status ||
      prev.provider !== next.provider ||
      prev.lastError !== next.lastError;
    this.userFeedStates.set(userId, next);
    return changed;
  }

  clearUserFeedState(userId: string, provider: LiveFeedProvider | null = null, connected = false): void {
    this.userFeedStates.set(userId, {
      status: connected ? 'LIVE' : 'DISCONNECTED',
      provider,
      lastTickAt: this.getUserFeedState(userId).lastTickAt,
      lastError: null,
    });
  }

  /**
   * Pulls live broker quotes and 5-level depth (Fyers or Upstox) for a connected user's
   * subscribed symbols, upserting every symbol into the authoritative live quote store
   * and broadcasting to WS clients.
   */
  async overlayBrokerLiveFeed(
    userId: string,
    provider: LiveFeedProvider,
    symbols: string[],
    activeLadderSymbol?: string,
    options?: { depthIntervalMs?: number },
  ): Promise<QuoteTick[]> {
    const now = Date.now();
    const feedTag: QuoteTick['feedSource'] = provider === 'UPSTOX' ? 'UPSTOX_LIVE' : 'FYERS_LIVE';
    let liveQuotes: Map<string, Partial<QuoteTick>>;
    try {
      liveQuotes =
        provider === 'UPSTOX'
          ? await fetchUpstoxLiveQuotes(userId, symbols)
          : await fetchFyersLiveQuotes(userId, symbols);
    } catch (err) {
      const msg = err instanceof Error ? err.message : `${provider} live feed error`;
      const isExpired = /expired|revoked|unauthoriz|invalid token|udapi100050|401|-16|-17/i.test(msg);
      this.setUserFeedState(userId, {
        status: isExpired ? 'TOKEN_EXPIRED' : 'DEGRADED',
        provider,
        lastTickAt: this.getUserFeedState(userId).lastTickAt,
        lastError: msg,
      });
      throw err;
    }
    const updatedMap = new Map<string, QuoteTick>();

    for (const [rawSym, patch] of liveQuotes.entries()) {
      const sym = rawSym.toUpperCase();
      if (!patch.ltp || patch.ltp <= 0) continue;
      const existing = this.quotes.get(sym);
      const ltp = patch.ltp;
      const bid = patch.bid && patch.bid > 0 ? patch.bid : ltp;
      const ask = patch.ask && patch.ask > 0 ? patch.ask : ltp;
      const nextTick: QuoteTick = {
        symbol: sym,
        ltp,
        open: patch.open ?? existing?.open ?? ltp,
        high: patch.high ?? existing?.high ?? ltp,
        low: patch.low ?? existing?.low ?? ltp,
        prevClose: patch.prevClose ?? existing?.prevClose ?? ltp,
        change: patch.change ?? existing?.change ?? 0,
        changePct: patch.changePct ?? existing?.changePct ?? 0,
        volume: patch.volume ?? existing?.volume ?? 0,
        oi: patch.oi ?? existing?.oi ?? 0,
        oiChange: existing?.oiChange ?? 0,
        vwap: patch.vwap ?? existing?.vwap ?? ltp,
        bid,
        ask,
        bids: patch.bids && patch.bids.length > 0 ? patch.bids : (existing?.bids ?? []),
        asks: patch.asks && patch.asks.length > 0 ? patch.asks : (existing?.asks ?? []),
        totalBuyQty: patch.totalBuyQty ?? existing?.totalBuyQty,
        totalSellQty: patch.totalSellQty ?? existing?.totalSellQty,
        upperCircuit: patch.upperCircuit ?? existing?.upperCircuit,
        lowerCircuit: patch.lowerCircuit ?? existing?.lowerCircuit,
        iv: existing?.iv,
        delta: existing?.delta,
        gamma: existing?.gamma,
        theta: existing?.theta,
        vega: existing?.vega,
        timestamp: patch.timestamp ?? now,
        feedSource: feedTag,
      };
      this.quotes.set(sym, nextTick);
      this.appendToLiveCandle(sym, nextTick.ltp, 0);
      updatedMap.set(sym, { ...nextTick });
    }

    const ladderSym = activeLadderSymbol?.trim().toUpperCase();
    const depthMinInterval = options?.depthIntervalMs ?? 0;
    const depthKey = `${userId}:${ladderSym ?? ''}`;
    const lastDepthAt = this.lastDepthFetchAt.get(depthKey) ?? 0;
    const shouldFetchDepth =
      Boolean(ladderSym && !ladderSym.endsWith('-INDEX')) &&
      (provider === 'FYERS' || (updatedMap.get(ladderSym!)?.bids.length ?? 0) === 0) &&
      (depthMinInterval <= 0 || now - lastDepthAt >= depthMinInterval);

    if (shouldFetchDepth && ladderSym) {
      this.lastDepthFetchAt.set(depthKey, now);
      const depthTick = await this.fetchLiveDepthTick(userId, ladderSym, provider).catch(() => null);
      if (depthTick) {
        updatedMap.set(ladderSym, depthTick);
      }
    }

    const updated = Array.from(updatedMap.values());
    if (updated.length > 0) {
      this.setUserFeedState(userId, {
        status: 'LIVE',
        provider,
        lastTickAt: now,
        lastError: null,
      });
      for (const listener of this.listeners) {
        listener(updated);
      }
    } else if (symbols.length > 0) {
      const prev = this.getUserFeedState(userId);
      if (prev.status !== 'TOKEN_EXPIRED') {
        this.setUserFeedState(userId, {
          status: 'DEGRADED',
          provider,
          lastTickAt: prev.lastTickAt,
          lastError: `${provider} returned no active live quotes for the subscribed symbols.`,
        });
      }
    }
    return updated;
  }

  async overlayFyersLiveFeed(
    userId: string,
    symbols: string[],
    activeLadderSymbol?: string,
  ): Promise<QuoteTick[]> {
    return this.overlayBrokerLiveFeed(userId, 'FYERS', symbols, activeLadderSymbol);
  }

  private async fetchLiveDepthTick(
    userId: string,
    symbol: string,
    provider: LiveFeedProvider = 'FYERS',
  ): Promise<QuoteTick | null> {
    const sym = symbol.trim().toUpperCase();
    const feedTag: QuoteTick['feedSource'] = provider === 'UPSTOX' ? 'UPSTOX_LIVE' : 'FYERS_LIVE';
    const depth =
      provider === 'UPSTOX'
        ? await fetchUpstoxLiveDepth(userId, sym)
        : await fetchFyersLiveDepth(userId, sym);
    if (!depth) return null;
    const existing = this.quotes.get(sym);
    const ltp = depth.ltp ?? existing?.ltp ?? depth.bids[0]?.price ?? depth.asks[0]?.price ?? 0;
    if (ltp <= 0 && depth.bids.length === 0 && depth.asks.length === 0) return null;

    const bids = depth.bids.length > 0 ? depth.bids : (existing?.bids ?? []);
    const asks = depth.asks.length > 0 ? depth.asks : (existing?.asks ?? []);
    const nextTick: QuoteTick = {
      symbol: sym,
      ltp,
      open: depth.open ?? existing?.open ?? ltp,
      high: depth.high ?? existing?.high ?? ltp,
      low: depth.low ?? existing?.low ?? ltp,
      prevClose: depth.prevClose ?? existing?.prevClose ?? ltp,
      change: depth.change ?? existing?.change ?? 0,
      changePct: depth.changePct ?? existing?.changePct ?? 0,
      volume: depth.volume ?? existing?.volume ?? 0,
      oi: depth.oi ?? existing?.oi ?? 0,
      oiChange: existing?.oiChange ?? 0,
      vwap: depth.vwap ?? existing?.vwap ?? ltp,
      bid: bids[0]?.price ?? existing?.bid ?? ltp,
      ask: asks[0]?.price ?? existing?.ask ?? ltp,
      bids,
      asks,
      totalBuyQty: depth.totalBuyQty ?? existing?.totalBuyQty,
      totalSellQty: depth.totalSellQty ?? existing?.totalSellQty,
      upperCircuit: depth.upperCircuit ?? existing?.upperCircuit,
      lowerCircuit: depth.lowerCircuit ?? existing?.lowerCircuit,
      iv: existing?.iv,
      delta: existing?.delta,
      gamma: existing?.gamma,
      theta: existing?.theta,
      vega: existing?.vega,
      timestamp: Date.now(),
      feedSource: feedTag,
    };
    this.quotes.set(sym, nextTick);
    if (ltp > 0) this.appendToLiveCandle(sym, ltp, 0);
    return { ...nextTick };
  }

  async fetchAndIngestLiveDepth(
    userId: string,
    symbol: string,
    provider: LiveFeedProvider = 'FYERS',
  ): Promise<QuoteTick | null> {
    const tick = await this.fetchLiveDepthTick(userId, symbol, provider);
    if (tick) {
      for (const listener of this.listeners) {
        listener([tick]);
      }
    }
    return tick;
  }

  /**
   * Ingests live Broker Option Chain quotes (spot, VIX, and all CE/PE strikes) into the quote cache
   * as authoritative live quotes and pushes updates to connected WebSocket listeners.
   */
  ingestLiveOptionChain(chain: OptionChainResponse, meta?: LiveOptionChainMeta): void {
    const now = Date.now();
    const updated: QuoteTick[] = [];
    const feedTag: QuoteTick['feedSource'] =
      chain.feedSource === 'UPSTOX_LIVE' ? 'UPSTOX_LIVE' : 'FYERS_LIVE';
    const isLiveSource = (src?: QuoteTick['feedSource']) =>
      src === 'FYERS_LIVE' || src === 'UPSTOX_LIVE';

    if (chain.spotSymbol && chain.spotLtp > 0) {
      const existingSpot = this.quotes.get(chain.spotSymbol);
      const change = meta?.spotChange ?? existingSpot?.change ?? 0;
      const changePct = meta?.spotChangePct ?? existingSpot?.changePct ?? 0;
      const prevClose = Number((chain.spotLtp - change).toFixed(2)) || chain.spotLtp;
      const spotTick: QuoteTick = {
        symbol: chain.spotSymbol,
        ltp: chain.spotLtp,
        open: isLiveSource(existingSpot?.feedSource) ? existingSpot!.open : prevClose,
        high: isLiveSource(existingSpot?.feedSource)
          ? Math.max(existingSpot!.high, chain.spotLtp)
          : chain.spotLtp,
        low: isLiveSource(existingSpot?.feedSource)
          ? Math.min(existingSpot!.low, chain.spotLtp)
          : chain.spotLtp,
        prevClose,
        change: Number(change.toFixed(2)),
        changePct: Number(changePct.toFixed(2)),
        volume: isLiveSource(existingSpot?.feedSource) ? existingSpot!.volume : 0,
        oi: 0,
        oiChange: 0,
        vwap: chain.spotLtp,
        bid: chain.spotLtp,
        ask: chain.spotLtp,
        bids: [],
        asks: [],
        timestamp: now,
        feedSource: feedTag,
      };
      this.quotes.set(chain.spotSymbol, spotTick);
      this.appendToLiveCandle(chain.spotSymbol, chain.spotLtp, 0);
      updated.push({ ...spotTick });
    }

    if (meta?.vix && meta.vix.ltp > 0) {
      const vixSym = 'NSE:INDIAVIX-INDEX';
      const prevClose = Number((meta.vix.ltp - meta.vix.change).toFixed(2)) || meta.vix.ltp;
      const vixTick: QuoteTick = {
        symbol: vixSym,
        ltp: meta.vix.ltp,
        open: prevClose,
        high: meta.vix.ltp,
        low: meta.vix.ltp,
        prevClose,
        change: Number(meta.vix.change.toFixed(2)),
        changePct: Number(meta.vix.changePct.toFixed(2)),
        volume: 0,
        oi: 0,
        oiChange: 0,
        vwap: meta.vix.ltp,
        bid: meta.vix.ltp,
        ask: meta.vix.ltp,
        bids: [],
        asks: [],
        timestamp: now,
        feedSource: feedTag,
      };
      this.quotes.set(vixSym, vixTick);
      updated.push({ ...vixTick });
    }

    for (const row of chain.rows) {
      for (const leg of [row.ce, row.pe]) {
        if (!leg.symbol) continue;
        const sym = leg.symbol.toUpperCase();
        const existing = this.quotes.get(sym);
        const ltp = leg.ltp;
        const prevClose =
          leg.changePct !== 0 && ltp > 0
            ? Number((ltp / (1 + leg.changePct / 100)).toFixed(2))
            : isLiveSource(existing?.feedSource)
              ? existing!.prevClose
              : ltp;
        const change = Number((ltp - prevClose).toFixed(2));
        // Preserve real 5-level exchange depth only — never fabricate placeholder quantities
        const bids: DepthLevel[] = existing?.bids ?? [];
        const asks: DepthLevel[] = existing?.asks ?? [];

        const tick: QuoteTick = {
          symbol: sym,
          ltp,
          open: isLiveSource(existing?.feedSource) ? existing!.open : prevClose,
          high: isLiveSource(existing?.feedSource) ? Math.max(existing!.high, ltp) : ltp,
          low:
            isLiveSource(existing?.feedSource) && existing!.low > 0
              ? Math.min(existing!.low, ltp)
              : ltp,
          prevClose,
          change,
          changePct: leg.changePct,
          volume: leg.volume,
          oi: leg.oi,
          oiChange: leg.oiChange,
          vwap: isLiveSource(existing?.feedSource) ? existing!.vwap : ltp,
          bid: leg.bid,
          ask: leg.ask,
          bids,
          asks,
          totalBuyQty: existing?.totalBuyQty,
          totalSellQty: existing?.totalSellQty,
          upperCircuit: existing?.upperCircuit,
          lowerCircuit: existing?.lowerCircuit,
          iv: leg.iv,
          delta: leg.delta,
          gamma: leg.gamma,
          theta: leg.theta,
          vega: leg.vega,
          timestamp: now,
          feedSource: feedTag,
        };
        this.quotes.set(sym, tick);
        if (ltp > 0) this.appendToLiveCandle(sym, ltp, 0);
        updated.push({ ...tick });
      }
    }

    if (updated.length > 0) {
      for (const listener of this.listeners) {
        listener(updated);
      }
    }
  }

  getQuote(symbol: string): QuoteTick | undefined {
    const q = this.quotes.get(symbol.toUpperCase());
    return q ? { ...q } : undefined;
  }

  getQuotes(symbols: string[]): QuoteTick[] {
    const out: QuoteTick[] = [];
    for (const s of symbols) {
      const q = this.quotes.get(s.toUpperCase());
      if (q) out.push({ ...q });
    }
    return out;
  }

  private getBucketSeconds(tf: '1m' | '3m' | '5m' | '15m' | '1D'): number {
    switch (tf) {
      case '1m':
        return 60;
      case '3m':
        return 180;
      case '5m':
        return 300;
      case '15m':
        return 900;
      case '1D':
        return 86400;
    }
  }

  private appendToLiveCandle(symbol: string, ltp: number, volDelta: number): void {
    const sym = symbol.toUpperCase();
    const timeframes: Array<'1m' | '3m' | '5m' | '15m' | '1D'> = ['1m', '3m', '5m', '15m', '1D'];
    for (const tf of timeframes) {
      const key = `${sym}::${tf}`;
      const bars = this.candleCache.get(key);
      if (!bars || bars.length === 0) continue;
      const bucketSec = this.getBucketSeconds(tf);
      const nowBucket = Math.floor(Date.now() / (bucketSec * 1000)) * bucketSec;
      const last = bars[bars.length - 1];
      if (last.time === nowBucket) {
        last.high = Math.max(last.high, ltp);
        last.low = Math.min(last.low, ltp);
        last.close = ltp;
        last.volume += volDelta;
      } else if (nowBucket > last.time) {
        bars.push({
          time: nowBucket,
          open: last.close,
          high: Math.max(last.close, ltp),
          low: Math.min(last.close, ltp),
          close: ltp,
          volume: volDelta,
          vwap: last.vwap ?? ltp,
        });
        if (bars.length > 1000) bars.shift();
      }
    }
  }

  async getCandles(
    symbol: string,
    timeframe: '1m' | '3m' | '5m' | '15m' | '1D',
    liveUserId?: string,
    provider: LiveFeedProvider = 'FYERS',
  ): Promise<
    | { ok: true; candles: CandleBar[]; feedSource: 'FYERS_LIVE' | 'UPSTOX_LIVE' }
    | { ok: false; statusCode: number; error: string }
  > {
    const sym = symbol.toUpperCase();
    if (!liveUserId) {
      return {
        ok: false,
        statusCode: 503,
        error: 'Live broker is not connected. Connect Fyers or Upstox to load live charts.',
      };
    }

    const resMap: Record<typeof timeframe, '1' | '3' | '5' | '15' | 'D'> = {
      '1m': '1',
      '3m': '3',
      '5m': '5',
      '15m': '15',
      '1D': 'D',
    };
    const live =
      provider === 'UPSTOX'
        ? await fetchUpstoxLiveHistory(liveUserId, sym, resMap[timeframe])
        : await fetchFyersLiveHistory(liveUserId, sym, resMap[timeframe]);
    if (!live.ok) {
      return live;
    }

    const istDayStr = (sec: number): string =>
      new Date((sec + 19800) * 1000).toISOString().slice(0, 10);

    const candles = live.candles.map((b) => ({ ...b }));
    const liveQuote = this.quotes.get(sym);
    if (liveQuote && liveQuote.ltp > 0 && candles.length > 0) {
      const bucketSec = this.getBucketSeconds(timeframe);
      const last = candles[candles.length - 1];
      if (timeframe === '1D') {
        const quoteSec = Math.floor(liveQuote.timestamp / 1000);
        if (istDayStr(last.time) === istDayStr(quoteSec)) {
          last.high = Math.max(last.high, liveQuote.ltp, liveQuote.high || liveQuote.ltp);
          last.low = Math.min(last.low, liveQuote.ltp, liveQuote.low || liveQuote.ltp);
          last.close = liveQuote.ltp;
        }
      } else {
        const curBucket = Math.floor(liveQuote.timestamp / (bucketSec * 1000)) * bucketSec;
        if (curBucket === last.time) {
          last.high = Math.max(last.high, liveQuote.ltp);
          last.low = Math.min(last.low, liveQuote.ltp);
          last.close = liveQuote.ltp;
        } else if (curBucket > last.time && liveQuote.timestamp - last.time * 1000 < 4 * 60 * 60 * 1000) {
          candles.push({
            time: curBucket,
            open: last.close,
            high: Math.max(last.close, liveQuote.ltp),
            low: Math.min(last.close, liveQuote.ltp),
            close: liveQuote.ltp,
            volume: 0,
            vwap: liveQuote.vwap > 0 ? liveQuote.vwap : last.vwap,
          });
        }
      }
    }

    const key = `${sym}::${timeframe}`;
    this.candleCache.set(key, candles);
    return {
      ok: true,
      candles,
      feedSource: provider === 'UPSTOX' ? 'UPSTOX_LIVE' : 'FYERS_LIVE',
    };
  }
}

export const marketEngine = new MarketEngine();
