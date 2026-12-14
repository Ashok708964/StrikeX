import crypto from 'node:crypto';
import type {
  AlertRule,
  AlgoRule,
  BasketLeg,
  BracketGroup,
  OrderRecord,
  OrderSide,
  OrderType,
  PositionRecord,
  ProductType,
  QuoteTick,
  TradingMode,
} from '../shared/types.ts';
import {
  appendAuditLog,
  db,
  getPaperAccount,
  getSafetyLimits,
  mapAlertRow,
  mapAlgoRow,
  mapBracketRow,
  mapOrderRow,
  mapPositionRow,
} from './db.ts';
import {
  cancelLiveBrokerOrder,
  exitAllLiveBrokerPositions,
  getActiveBrokerStatus,
  modifyLiveBrokerOrder,
  placeLiveBrokerOrder,
  reconcileActiveBrokerLiveState,
  type ReconciledFillDelta,
} from './brokerRouter.ts';
import { marketEngine } from './marketEngine.ts';
import {
  estimateMarginAndCharges,
  generateIdempotentOrderTag,
  getInstrument,
  roundToTick,
  validateAndSliceOrder,
} from './symbolMaster.ts';

type UserEventBroadcaster = (userId: string, event: { type: string; payload: unknown }) => void;
let broadcaster: UserEventBroadcaster = () => {};

export function registerOrderEventBroadcaster(fn: UserEventBroadcaster): void {
  broadcaster = fn;
}

export interface SubmitOrderInput {
  userId: string;
  mode: TradingMode;
  symbol: string;
  side: OrderSide;
  orderType: OrderType;
  product: ProductType;
  qty: number;
  price: number;
  triggerPrice: number;
  source: OrderRecord['source'];
  confirmLive?: boolean;
  bracket?: {
    enabled: boolean;
    targetPoints: number;
    slPoints: number;
    trailingPoints?: number;
  };
}

export async function submitOrder(input: SubmitOrderInput): Promise<{
  ok: boolean;
  orders: OrderRecord[];
  bracket?: BracketGroup;
  errors?: string[];
  warnings?: string[];
}> {
  const limits = getSafetyLimits(input.userId);
  const killSwitchActive = input.mode === 'LIVE' ? limits.killSwitchLive : limits.killSwitchPaper;
  const sessionOrdersUsed =
    input.mode === 'LIVE' ? limits.sessionOrderCountLive : limits.sessionOrderCountPaper;

  if (input.mode === 'LIVE') {
    const broker = getActiveBrokerStatus(input.userId);
    if (!broker.connected) {
      return {
        ok: false,
        orders: [],
        errors: [`${broker.brokerName} live session is disconnected. Connect ${broker.brokerName} before submitting LIVE orders.`],
      };
    }
    if (!limits.liveModeUnlockedAt) {
      return {
        ok: false,
        orders: [],
        errors: ['LIVE mode is locked. Complete the explicit Live Mode Risk Unlock first.'],
      };
    }
    if (!input.confirmLive && input.source !== 'BRACKET' && input.source !== 'KILL_SWITCH') {
      return {
        ok: false,
        orders: [],
        errors: ['LIVE order requires explicit user confirmation review (confirmLive=true).'],
      };
    }
  }

  let quote = marketEngine.getQuote(input.symbol);
  if (!quote || !(quote.ltp > 0) || Date.now() - quote.timestamp > 5000) {
    const activeBroker = getActiveBrokerStatus(input.userId);
    if (
      activeBroker.connected &&
      (activeBroker.broker === 'FYERS' || activeBroker.broker === 'UPSTOX')
    ) {
      await marketEngine
        .overlayBrokerLiveFeed(input.userId, activeBroker.broker, [input.symbol], input.symbol)
        .catch(() => {});
      quote = marketEngine.getQuote(input.symbol);
    }
  }

  if (input.mode === 'PAPER' && (!quote || !(quote.ltp > 0))) {
    return {
      ok: false,
      orders: [],
      errors: [
        `Live market quote unavailable for ${input.symbol}. Connect Fyers or Upstox to trade paper orders on live prices.`,
      ],
    };
  }

  const preview = validateAndSliceOrder({
    mode: input.mode,
    symbol: input.symbol,
    side: input.side,
    orderType: input.orderType,
    product: input.product,
    qty: input.qty,
    price: input.price,
    triggerPrice: input.triggerPrice,
    currentLtp: quote?.ltp ?? 0,
    maxOrderValue: limits.maxOrderValue,
    killSwitchActive,
    sessionOrdersUsed,
    maxOrdersPerSession: limits.maxOrdersPerSession,
  });

  if (!preview.valid || !preview.instrument) {
    appendAuditLog({
      userId: input.userId,
      mode: input.mode,
      eventType: 'ORDER_VALIDATION_BLOCKED',
      symbol: input.symbol,
      summary: `Blocked ${input.side} ${input.qty} ${input.symbol}: ${preview.errors[0]}`,
      details: { errors: preview.errors },
    });
    return { ok: false, orders: [], errors: preview.errors, warnings: preview.warnings };
  }

  // Paper margin check
  if (input.mode === 'PAPER') {
    const acct = getPaperAccount(input.userId);
    if (preview.estimatedMargin > acct.availableCash && input.source !== 'BRACKET' && input.source !== 'KILL_SWITCH') {
      const err = `Insufficient paper margin. Required ₹${preview.estimatedMargin.toLocaleString('en-IN')}, available ₹${acct.availableCash.toLocaleString('en-IN')}.`;
      return { ok: false, orders: [], errors: [err] };
    }
  }

  const now = Date.now();
  const createdOrders: OrderRecord[] = [];
  let createdBracket: BracketGroup | undefined;

  const bracketEnabled = Boolean(
    input.bracket?.enabled && input.bracket.targetPoints > 0 && input.bracket.slPoints > 0,
  );
  const bracketId = bracketEnabled ? `brk-${crypto.randomUUID()}` : null;

  for (const slice of preview.slices) {
    const orderId = `ord-${crypto.randomUUID()}`;
    const record: OrderRecord = {
      id: orderId,
      userId: input.userId,
      mode: input.mode,
      orderTag: slice.orderTag,
      brokerOrderId: null,
      symbol: preview.instrument.symbol,
      exchange: preview.instrument.exchange,
      segment: preview.instrument.segment,
      side: input.side,
      orderType: input.orderType,
      product: input.product,
      qty: slice.qty,
      filledQty: 0,
      price: input.orderType === 'LIMIT' || input.orderType === 'SL-L' ? input.price : 0,
      triggerPrice: input.orderType === 'SL-M' || input.orderType === 'SL-L' ? input.triggerPrice : 0,
      avgFillPrice: 0,
      intentStatus: input.mode === 'LIVE' ? 'LOCAL_INTENT' : 'PAPER_SIMULATED',
      status: 'OPEN',
      bracketGroupId: bracketId,
      bracketRole: bracketId ? 'ENTRY' : null,
      sliceIndex: slice.sliceIndex,
      sliceTotal: slice.sliceTotal,
      rejectReason: null,
      source: input.source,
      createdAt: now,
      updatedAt: now,
    };

    db.prepare(
      `INSERT INTO orders (
         id, user_id, mode, order_tag, broker_order_id, symbol, exchange, segment,
         side, order_type, product, qty, filled_qty, price, trigger_price, avg_fill_price,
         intent_status, status, bracket_group_id, bracket_role, slice_index, slice_total,
         reject_reason, source, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      record.id,
      record.userId,
      record.mode,
      record.orderTag,
      record.brokerOrderId,
      record.symbol,
      record.exchange,
      record.segment,
      record.side,
      record.orderType,
      record.product,
      record.qty,
      record.price,
      record.triggerPrice,
      record.intentStatus,
      record.status,
      record.bracketGroupId,
      record.bracketRole,
      record.sliceIndex,
      record.sliceTotal,
      record.source,
      record.createdAt,
      record.updatedAt,
    );

    // Increment session order counter
    if (input.mode === 'LIVE') {
      db.prepare(
        `UPDATE safety_limits SET session_order_count_live = session_order_count_live + 1, updated_at = ? WHERE user_id = ?`,
      ).run(now, input.userId);
    } else {
      db.prepare(
        `UPDATE safety_limits SET session_order_count_paper = session_order_count_paper + 1, updated_at = ? WHERE user_id = ?`,
      ).run(now, input.userId);
    }

    appendAuditLog({
      userId: input.userId,
      mode: input.mode,
      eventType: 'ORDER_INTENT_CREATED',
      entityId: record.id,
      symbol: record.symbol,
      summary: `${input.mode} ${record.side} ${record.qty} ${record.symbol} (${record.orderType}/${record.product}) [${record.orderTag}] slice ${record.sliceIndex}/${record.sliceTotal}`,
      details: {
        price: record.price,
        triggerPrice: record.triggerPrice,
        source: record.source,
        bracketGroupId: bracketId,
      },
    });

    if (input.mode === 'LIVE') {
      const liveRes = await placeLiveBrokerOrder(input.userId, record);
      record.brokerOrderId = liveRes.brokerOrderId ?? null;
      record.intentStatus = liveRes.intentStatus;
      record.status = liveRes.status;
      record.rejectReason = liveRes.rejectReason ?? null;
      record.updatedAt = Date.now();

      db.prepare(
        `UPDATE orders
         SET broker_order_id = ?, intent_status = ?, status = ?, reject_reason = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        record.brokerOrderId,
        record.intentStatus,
        record.status,
        record.rejectReason,
        record.updatedAt,
        record.id,
      );

      appendAuditLog({
        userId: input.userId,
        mode: 'LIVE',
        eventType:
          record.intentStatus === 'BROKER_CONFIRMED'
            ? 'LIVE_ORDER_BROKER_CONFIRMED'
            : record.intentStatus === 'AMBIGUOUS_RECONCILING'
              ? 'LIVE_ORDER_AMBIGUOUS'
              : 'LIVE_ORDER_REJECTED',
        entityId: record.id,
        symbol: record.symbol,
        summary: `Broker response for ${record.orderTag}: ${record.intentStatus} (${record.brokerOrderId || record.rejectReason || 'pending'})`,
      });
    }

    createdOrders.push(record);
  }

  // Create linked Bracket/OCO group anchored to the entry order (first slice or total qty)
  if (bracketId && createdOrders.length > 0 && input.bracket) {
    const refPrice = preview.estimatedPrice;
    const tick = preview.instrument.tickSize;
    const targetPrice =
      input.side === 'BUY'
        ? roundToTick(refPrice + input.bracket.targetPoints, tick)
        : roundToTick(Math.max(tick, refPrice - input.bracket.targetPoints), tick);
    const stopLossPrice =
      input.side === 'BUY'
        ? roundToTick(Math.max(tick, refPrice - input.bracket.slPoints), tick)
        : roundToTick(refPrice + input.bracket.slPoints, tick);

    createdBracket = {
      id: bracketId,
      userId: input.userId,
      mode: input.mode,
      symbol: preview.instrument.symbol,
      side: input.side,
      product: input.product,
      totalQty: input.qty,
      filledEntryQty: 0,
      entryOrderId: createdOrders[0].id,
      targetOrderId: null,
      slOrderId: null,
      targetPrice,
      stopLossPrice,
      trailingPoints: Math.max(0, input.bracket.trailingPoints ?? 0),
      bestPriceSeen: refPrice,
      status: 'ARMED',
      createdAt: now,
      updatedAt: now,
    };

    db.prepare(
      `INSERT INTO bracket_groups (
         id, user_id, mode, symbol, side, product, total_qty, filled_entry_qty,
         entry_order_id, target_order_id, sl_order_id, target_price, stop_loss_price,
         trailing_points, best_price_seen, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, ?, ?, ?, ?, 'ARMED', ?, ?)`,
    ).run(
      createdBracket.id,
      createdBracket.userId,
      createdBracket.mode,
      createdBracket.symbol,
      createdBracket.side,
      createdBracket.product,
      createdBracket.totalQty,
      createdBracket.entryOrderId,
      createdBracket.targetPrice,
      createdBracket.stopLossPrice,
      createdBracket.trailingPoints,
      createdBracket.bestPriceSeen,
      now,
      now,
    );

    appendAuditLog({
      userId: input.userId,
      mode: input.mode,
      eventType: 'BRACKET_OCO_ARMED',
      entityId: bracketId,
      symbol: preview.instrument.symbol,
      summary: `Armed OCO Bracket for ${input.side} ${input.qty} ${preview.instrument.symbol} (Target ₹${targetPrice}, SL ₹${stopLossPrice}${createdBracket.trailingPoints > 0 ? `, Trail ${createdBracket.trailingPoints}` : ''})`,
    });
  }

  // Immediately evaluate Paper fills against live Fyers quote
  if (input.mode === 'PAPER' && quote && quote.ltp > 0) {
    for (const ord of createdOrders) {
      await evaluatePaperOrderAgainstQuote(ord, quote);
    }
  }

  // Schedule prompt live broker reconciliation after LIVE order routing so fills/positions/funds sync immediately
  if (input.mode === 'LIVE') {
    scheduleLiveReconcile(input.userId, 750);
  }

  broadcaster(input.userId, { type: 'STATE_SYNC', payload: { reason: 'ORDER_SUBMITTED' } });

  return {
    ok: true,
    orders: createdOrders.map((o) => {
      const fresh = db.prepare(`SELECT * FROM orders WHERE id = ?`).get(o.id) as Record<string, unknown> | undefined;
      return fresh ? mapOrderRow(fresh) : o;
    }),
    bracket: createdBracket,
    warnings: preview.warnings,
  };
}

const pendingReconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleLiveReconcile(userId: string, delayMs = 750): void {
  const existing = pendingReconcileTimers.get(userId);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingReconcileTimers.delete(userId);
    void reconcileLiveBrokerAndSync(userId, { silent: true });
  }, delayMs);
  pendingReconcileTimers.set(userId, timer);
}

export async function reconcileLiveBrokerAndSync(
  userId: string,
  options: { silent?: boolean } = {},
): Promise<Awaited<ReturnType<typeof reconcileActiveBrokerLiveState>>> {
  const result = await reconcileActiveBrokerLiveState(userId, undefined, options);
  if (result.ok && result.fillDeltas && result.fillDeltas.length > 0) {
    await applyLiveReconciledFillDeltas(userId, result.fillDeltas);
  }
  if (result.ok) {
    broadcaster(userId, { type: 'STATE_SYNC', payload: { reason: 'LIVE_RECONCILED' } });
  }
  return result;
}

export async function applyLiveReconciledFillDeltas(
  userId: string,
  deltas: ReconciledFillDelta[],
): Promise<void> {
  for (const d of deltas) {
    if (d.deltaQty <= 0) continue;
    await handleBracketFillEvent(userId, d.bracketGroupId, d.bracketRole, d.deltaQty, d.fillPrice);
    broadcaster(userId, {
      type: 'ORDER_FILL',
      payload: {
        mode: 'LIVE',
        orderId: d.orderId,
        symbol: d.symbol,
        side: d.bracketRole === 'ENTRY' ? 'FILL' : d.bracketRole,
        fillQty: d.deltaQty,
        execPrice: d.fillPrice,
        status: 'FILLED',
      },
    });
  }
}

async function evaluatePaperOrderAgainstQuote(order: OrderRecord, quote: QuoteTick): Promise<void> {
  if (order.mode !== 'PAPER') return;
  if (!quote || !(quote.ltp > 0)) return;
  if (order.status !== 'OPEN' && order.status !== 'PARTIALLY_FILLED') return;
  const remaining = order.qty - order.filledQty;
  if (remaining <= 0) return;

  const inst = getInstrument(order.symbol);
  if (!inst) return;
  const acct = getPaperAccount(order.userId);

  let shouldFill = false;
  let baseExecPrice = quote.ltp;

  if (order.orderType === 'MARKET') {
    shouldFill = true;
    baseExecPrice = order.side === 'BUY' ? quote.ask || quote.ltp : quote.bid || quote.ltp;
  } else if (order.orderType === 'LIMIT') {
    if (order.side === 'BUY' && (quote.ask || quote.ltp) <= order.price) {
      shouldFill = true;
      baseExecPrice = Math.min(order.price, quote.ask || quote.ltp);
    } else if (order.side === 'SELL' && (quote.bid || quote.ltp) >= order.price) {
      shouldFill = true;
      baseExecPrice = Math.max(order.price, quote.bid || quote.ltp);
    }
  } else if (order.orderType === 'SL-M') {
    if (order.side === 'BUY' && quote.ltp >= order.triggerPrice) {
      shouldFill = true;
      baseExecPrice = quote.ask || quote.ltp;
    } else if (order.side === 'SELL' && quote.ltp <= order.triggerPrice) {
      shouldFill = true;
      baseExecPrice = quote.bid || quote.ltp;
    }
  } else if (order.orderType === 'SL-L') {
    if (order.side === 'BUY' && quote.ltp >= order.triggerPrice && (quote.ask || quote.ltp) <= order.price) {
      shouldFill = true;
      baseExecPrice = Math.min(order.price, quote.ask || quote.ltp);
    } else if (order.side === 'SELL' && quote.ltp <= order.triggerPrice && (quote.bid || quote.ltp) >= order.price) {
      shouldFill = true;
      baseExecPrice = Math.max(order.price, quote.bid || quote.ltp);
    }
  }

  if (!shouldFill) return;

  // Simulate realistic partial fills if enabled and qty > 3 lots (and order has not yet filled completely)
  let fillQty = remaining;
  if (
    acct.enablePartialFills &&
    order.source !== 'KILL_SWITCH' &&
    remaining >= inst.lotSize * 4
  ) {
    const depthSide = order.side === 'BUY' ? quote.asks : quote.bids;
    const l1Qty = depthSide[0]?.qty ?? remaining;
    const capped = Math.floor(Math.max(inst.lotSize * 2, Math.min(remaining, l1Qty * 0.6)) / inst.lotSize) * inst.lotSize;
    if (capped > 0 && capped < remaining) {
      fillQty = capped;
    }
  }

  // Slippage simulation (only on Market / SL-M orders)
  const slippageFactor =
    order.orderType === 'MARKET' || order.orderType === 'SL-M' ? acct.slippageBps / 10_000 : 0;
  const slipAmt =
    order.side === 'BUY'
      ? roundToTick(baseExecPrice * slippageFactor, inst.tickSize)
      : -roundToTick(baseExecPrice * slippageFactor, inst.tickSize);
  const execPrice = roundToTick(Math.max(inst.tickSize, baseExecPrice + slipAmt), inst.tickSize);
  const actualSlippage = Number(Math.abs(execPrice - baseExecPrice).toFixed(2));

  const { charges } = estimateMarginAndCharges({
    instrument: inst,
    side: order.side,
    product: order.product,
    qty: fillQty,
    price: execPrice,
  });

  const now = Date.now();
  const prevFilled = order.filledQty;
  const newFilled = prevFilled + fillQty;
  const newAvg =
    newFilled > 0
      ? Number(((order.avgFillPrice * prevFilled + execPrice * fillQty) / newFilled).toFixed(2))
      : execPrice;
  const newStatus = newFilled >= order.qty ? 'FILLED' : 'PARTIALLY_FILLED';

  db.prepare(
    `UPDATE orders SET filled_qty = ?, avg_fill_price = ?, status = ?, updated_at = ? WHERE id = ?`,
  ).run(newFilled, newAvg, newStatus, now, order.id);

  const tradeId = `trd-${crypto.randomUUID()}`;
  db.prepare(
    `INSERT INTO trades (id, user_id, mode, order_id, broker_trade_id, symbol, exchange, side, product, qty, price, slippage, charges, executed_at)
     VALUES (?, ?, 'PAPER', ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    tradeId,
    order.userId,
    order.id,
    order.symbol,
    order.exchange,
    order.side,
    order.product,
    fillQty,
    execPrice,
    actualSlippage,
    charges,
    now,
  );

  // Update Paper Position & Realized P&L
  applyPaperFillToPosition({
    userId: order.userId,
    symbol: order.symbol,
    exchange: order.exchange,
    segment: order.segment,
    product: order.product,
    side: order.side,
    qty: fillQty,
    price: execPrice,
    ltp: quote.ltp,
    charges,
  });

  appendAuditLog({
    userId: order.userId,
    mode: 'PAPER',
    eventType: newStatus === 'FILLED' ? 'PAPER_ORDER_FILLED' : 'PAPER_ORDER_PARTIAL_FILL',
    entityId: order.id,
    symbol: order.symbol,
    summary: `Paper ${newStatus}: ${order.side} ${fillQty}/${order.qty} ${order.symbol} @ ₹${execPrice.toFixed(2)} (slippage ₹${actualSlippage.toFixed(2)})`,
    details: { tradeId, avgFillPrice: newAvg, charges },
  });

  // Update Linked Bracket/OCO State Machine on partial or full fill!
  if (order.bracketGroupId) {
    await handleBracketFillEvent(order.userId, order.bracketGroupId, order.bracketRole, fillQty, execPrice);
  }

  broadcaster(order.userId, {
    type: 'ORDER_FILL',
    payload: {
      mode: 'PAPER',
      orderId: order.id,
      symbol: order.symbol,
      side: order.side,
      fillQty,
      execPrice,
      status: newStatus,
    },
  });
}

function applyPaperFillToPosition(params: {
  userId: string;
  symbol: string;
  exchange: OrderRecord['exchange'];
  segment: OrderRecord['segment'];
  product: ProductType;
  side: OrderSide;
  qty: number;
  price: number;
  ltp: number;
  charges: number;
}): void {
  const now = Date.now();
  const inst = getInstrument(params.symbol);
  const existingRow = db
    .prepare(`SELECT * FROM positions WHERE user_id = ? AND mode = 'PAPER' AND symbol = ? AND product = ?`)
    .get(params.userId, params.symbol, params.product) as Record<string, unknown> | undefined;

  let netQty = existingRow ? Number(existingRow.net_qty) : 0;
  let buyQty = existingRow ? Number(existingRow.buy_qty) : 0;
  let sellQty = existingRow ? Number(existingRow.sell_qty) : 0;
  let avgPrice = existingRow ? Number(existingRow.avg_price) : 0;
  let realizedPnl = existingRow ? Number(existingRow.realized_pnl) : 0;

  const signedQty = params.side === 'BUY' ? params.qty : -params.qty;
  if (params.side === 'BUY') buyQty += params.qty;
  else sellQty += params.qty;

  let deltaRealized = 0;

  if (netQty === 0 || Math.sign(netQty) === Math.sign(signedQty)) {
    // Adding to position or opening fresh
    const totalAbs = Math.abs(netQty) + params.qty;
    avgPrice =
      totalAbs > 0
        ? Number(((avgPrice * Math.abs(netQty) + params.price * params.qty) / totalAbs).toFixed(2))
        : params.price;
    netQty += signedQty;
  } else {
    // Reducing / closing / flipping existing position
    const closeQty = Math.min(Math.abs(netQty), params.qty);
    if (netQty > 0) {
      deltaRealized = (params.price - avgPrice) * closeQty;
    } else {
      deltaRealized = (avgPrice - params.price) * closeQty;
    }
    realizedPnl = Number((realizedPnl + deltaRealized).toFixed(2));
    const remainingFlip = params.qty - closeQty;
    if (remainingFlip > 0) {
      netQty = Math.sign(signedQty) * remainingFlip;
      avgPrice = params.price;
    } else {
      netQty += signedQty;
      if (netQty === 0) avgPrice = 0;
    }
  }

  const unrealizedPnl =
    netQty === 0
      ? 0
      : Number(((params.ltp - avgPrice) * netQty).toFixed(2));
  const dayMtm = Number((realizedPnl + unrealizedPnl).toFixed(2));
  const marginUsed =
    netQty === 0 || !inst
      ? 0
      : estimateMarginAndCharges({
          instrument: inst,
          side: netQty > 0 ? 'BUY' : 'SELL',
          product: params.product,
          qty: Math.abs(netQty),
          price: avgPrice || params.ltp,
        }).margin;

  db.prepare(
    `INSERT INTO positions (
       id, user_id, mode, symbol, exchange, segment, product, net_qty, buy_qty, sell_qty,
       avg_price, ltp, realized_pnl, unrealized_pnl, day_mtm, margin_used, state_source, updated_at
     ) VALUES (?, ?, 'PAPER', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PAPER_SIMULATED', ?)
     ON CONFLICT(user_id, mode, symbol, product) DO UPDATE SET
       net_qty = excluded.net_qty,
       buy_qty = excluded.buy_qty,
       sell_qty = excluded.sell_qty,
       avg_price = excluded.avg_price,
       ltp = excluded.ltp,
       realized_pnl = excluded.realized_pnl,
       unrealized_pnl = excluded.unrealized_pnl,
       day_mtm = excluded.day_mtm,
       margin_used = excluded.margin_used,
       updated_at = excluded.updated_at`,
  ).run(
    existingRow ? String(existingRow.id) : `pos-${crypto.randomUUID()}`,
    params.userId,
    params.symbol,
    params.exchange,
    params.segment,
    params.product,
    netQty,
    buyQty,
    sellQty,
    avgPrice,
    params.ltp,
    realizedPnl,
    unrealizedPnl,
    dayMtm,
    marginUsed,
    now,
  );

  recomputePaperAccountTotals(params.userId, params.charges);
}

export function recomputePaperAccountTotals(userId: string, deductCharges = 0): void {
  const acct = getPaperAccount(userId);
  const posRows = db
    .prepare(`SELECT realized_pnl, unrealized_pnl, margin_used FROM positions WHERE user_id = ? AND mode = 'PAPER'`)
    .all(userId) as Array<{ realized_pnl: number; unrealized_pnl: number; margin_used: number }>;

  let totalRealized = 0;
  let totalUnrealized = 0;
  let totalMargin = 0;
  for (const r of posRows) {
    totalRealized += Number(r.realized_pnl);
    totalUnrealized += Number(r.unrealized_pnl);
    totalMargin += Number(r.margin_used);
  }

  // Track cumulative trade charges
  const chargeSum = db
    .prepare(`SELECT COALESCE(SUM(charges), 0) as c FROM trades WHERE user_id = ? AND mode = 'PAPER'`)
    .get(userId) as { c: number };
  const totalCharges = Number(chargeSum.c || 0) + (deductCharges < 0 ? 0 : 0);

  const netRealized = Number((totalRealized - totalCharges).toFixed(2));
  const availableCash = Number(
    Math.max(0, acct.startingCapital + netRealized + totalUnrealized - totalMargin).toFixed(2),
  );

  db.prepare(
    `UPDATE paper_accounts
     SET available_cash = ?, used_margin = ?, realized_pnl = ?, unrealized_pnl = ?, updated_at = ?
     WHERE user_id = ?`,
  ).run(availableCash, Number(totalMargin.toFixed(2)), netRealized, Number(totalUnrealized.toFixed(2)), Date.now(), userId);
}

/**
 * Broker-independent Bracket/OCO orchestration with partial-fill support.
 * Uses standard LIMIT (target) + SL-M (stop-loss) orders — never deprecated broker BO products.
 */
async function handleBracketFillEvent(
  userId: string,
  bracketGroupId: string,
  role: OrderRecord['bracketRole'],
  fillQty: number,
  fillPrice: number,
): Promise<void> {
  const row = db
    .prepare(`SELECT * FROM bracket_groups WHERE id = ? AND user_id = ?`)
    .get(bracketGroupId, userId) as Record<string, unknown> | undefined;
  if (!row) return;
  const brk = mapBracketRow(row);
  const now = Date.now();
  const exitSide: OrderSide = brk.side === 'BUY' ? 'SELL' : 'BUY';

  if (role === 'ENTRY') {
    const nextFilledEntry = Math.min(brk.totalQty, brk.filledEntryQty + fillQty);
    const inst = getInstrument(brk.symbol);
    if (!inst) return;

    let targetOrderId = brk.targetOrderId;
    let slOrderId = brk.slOrderId;

    // Arm or scale Target (LIMIT) & Stop-Loss (SL-M) legs to exact filled entry quantity
    if (!targetOrderId) {
      targetOrderId = await createBracketExitOrder({
        userId,
        mode: brk.mode,
        bracketGroupId: brk.id,
        role: 'TARGET',
        symbol: brk.symbol,
        side: exitSide,
        orderType: 'LIMIT',
        product: brk.product,
        qty: nextFilledEntry,
        price: brk.targetPrice,
        triggerPrice: 0,
      });
    } else {
      await scaleOrderQuantity(userId, targetOrderId, nextFilledEntry);
    }

    if (!slOrderId) {
      slOrderId = await createBracketExitOrder({
        userId,
        mode: brk.mode,
        bracketGroupId: brk.id,
        role: 'STOPLOSS',
        symbol: brk.symbol,
        side: exitSide,
        orderType: 'SL-M',
        product: brk.product,
        qty: nextFilledEntry,
        price: 0,
        triggerPrice: brk.stopLossPrice,
      });
    } else {
      await scaleOrderQuantity(userId, slOrderId, nextFilledEntry);
    }

    db.prepare(
      `UPDATE bracket_groups
       SET filled_entry_qty = ?, target_order_id = ?, sl_order_id = ?, best_price_seen = ?, status = 'ACTIVE', updated_at = ?
       WHERE id = ?`,
    ).run(nextFilledEntry, targetOrderId, slOrderId, fillPrice, now, brk.id);

    appendAuditLog({
      userId,
      mode: brk.mode,
      eventType: 'BRACKET_OCO_EXITS_SYNCED',
      entityId: brk.id,
      symbol: brk.symbol,
      summary: `Synced OCO exits for ${nextFilledEntry}/${brk.totalQty} filled qty (Target ₹${brk.targetPrice}, SL ₹${brk.stopLossPrice})`,
    });
  } else if (role === 'TARGET' || role === 'STOPLOSS') {
    // OCO behavior: reduce or cancel the sibling leg!
    const siblingId = role === 'TARGET' ? brk.slOrderId : brk.targetOrderId;
    const filledOrderRow = db
      .prepare(`SELECT * FROM orders WHERE id = ?`)
      .get(role === 'TARGET' ? brk.targetOrderId : brk.slOrderId) as Record<string, unknown> | undefined;
    const remainingExit = filledOrderRow
      ? Number(filledOrderRow.qty) - Number(filledOrderRow.filled_qty)
      : 0;

    if (siblingId) {
      if (remainingExit <= 0) {
        await cancelOrder(userId, siblingId, 'OCO sibling filled');
      } else {
        await scaleOrderQuantity(userId, siblingId, remainingExit);
      }
    }

    const nextStatus =
      remainingExit <= 0
        ? role === 'TARGET'
          ? 'TARGET_HIT'
          : 'SL_HIT'
        : 'PARTIAL_EXIT';

    db.prepare(`UPDATE bracket_groups SET status = ?, updated_at = ? WHERE id = ?`).run(
      nextStatus,
      now,
      brk.id,
    );

    appendAuditLog({
      userId,
      mode: brk.mode,
      eventType: `BRACKET_OCO_${nextStatus}`,
      entityId: brk.id,
      symbol: brk.symbol,
      summary: `OCO ${role} leg filled (${fillQty} @ ₹${fillPrice}); sibling leg ${remainingExit <= 0 ? 'cancelled' : `reduced to ${remainingExit}`}.`,
    });
  }
}

async function createBracketExitOrder(params: {
  userId: string;
  mode: TradingMode;
  bracketGroupId: string;
  role: 'TARGET' | 'STOPLOSS';
  symbol: string;
  side: OrderSide;
  orderType: OrderType;
  product: ProductType;
  qty: number;
  price: number;
  triggerPrice: number;
}): Promise<string> {
  const inst = getInstrument(params.symbol)!;
  const orderId = `ord-${crypto.randomUUID()}`;
  const orderTag = generateIdempotentOrderTag(params.role === 'TARGET' ? 'SXT' : 'SXS');
  const now = Date.now();
  const rec: OrderRecord = {
    id: orderId,
    userId: params.userId,
    mode: params.mode,
    orderTag,
    brokerOrderId: null,
    symbol: params.symbol,
    exchange: inst.exchange,
    segment: inst.segment,
    side: params.side,
    orderType: params.orderType,
    product: params.product,
    qty: params.qty,
    filledQty: 0,
    price: params.price,
    triggerPrice: params.triggerPrice,
    avgFillPrice: 0,
    intentStatus: params.mode === 'LIVE' ? 'LOCAL_INTENT' : 'PAPER_SIMULATED',
    status: 'OPEN',
    bracketGroupId: params.bracketGroupId,
    bracketRole: params.role,
    sliceIndex: 1,
    sliceTotal: 1,
    rejectReason: null,
    source: 'BRACKET',
    createdAt: now,
    updatedAt: now,
  };

  db.prepare(
    `INSERT INTO orders (
       id, user_id, mode, order_tag, broker_order_id, symbol, exchange, segment,
       side, order_type, product, qty, filled_qty, price, trigger_price, avg_fill_price,
       intent_status, status, bracket_group_id, bracket_role, slice_index, slice_total,
       reject_reason, source, created_at, updated_at
     ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, 'OPEN', ?, ?, 1, 1, NULL, 'BRACKET', ?, ?)`,
  ).run(
    rec.id,
    rec.userId,
    rec.mode,
    rec.orderTag,
    rec.symbol,
    rec.exchange,
    rec.segment,
    rec.side,
    rec.orderType,
    rec.product,
    rec.qty,
    rec.price,
    rec.triggerPrice,
    rec.intentStatus,
    rec.bracketGroupId,
    rec.bracketRole,
    now,
    now,
  );

  if (params.mode === 'LIVE') {
    const liveRes = await placeLiveBrokerOrder(params.userId, rec);
    db.prepare(
      `UPDATE orders SET broker_order_id = ?, intent_status = ?, status = ?, reject_reason = ?, updated_at = ? WHERE id = ?`,
    ).run(
      liveRes.brokerOrderId ?? null,
      liveRes.intentStatus,
      liveRes.status,
      liveRes.rejectReason ?? null,
      Date.now(),
      rec.id,
    );
  }
  return orderId;
}

async function scaleOrderQuantity(userId: string, orderId: string, newQty: number): Promise<void> {
  const row = db
    .prepare(`SELECT * FROM orders WHERE id = ? AND user_id = ?`)
    .get(orderId, userId) as Record<string, unknown> | undefined;
  if (!row) return;
  const ord = mapOrderRow(row);
  if (ord.status !== 'OPEN' && ord.status !== 'PARTIALLY_FILLED') return;
  if (ord.mode === 'LIVE' && ord.brokerOrderId) {
    await modifyLiveBrokerOrder(userId, ord.brokerOrderId, {
      qty: newQty,
      price: ord.price,
      triggerPrice: ord.triggerPrice,
      orderType: ord.orderType,
    });
  }
  db.prepare(`UPDATE orders SET qty = ?, updated_at = ? WHERE id = ?`).run(newQty, Date.now(), orderId);
}

export async function modifyOrder(params: {
  userId: string;
  orderId: string;
  qty?: number;
  price?: number;
  triggerPrice?: number;
}): Promise<{ ok: boolean; error?: string }> {
  const row = db
    .prepare(`SELECT * FROM orders WHERE id = ? AND user_id = ?`)
    .get(params.orderId, params.userId) as Record<string, unknown> | undefined;
  if (!row) return { ok: false, error: 'Order not found.' };
  const ord = mapOrderRow(row);
  if (ord.status !== 'OPEN' && ord.status !== 'PARTIALLY_FILLED') {
    return { ok: false, error: `Cannot modify order in ${ord.status} status.` };
  }
  const inst = getInstrument(ord.symbol);
  const nextQty = params.qty ?? ord.qty;
  const nextPrice = params.price !== undefined ? roundToTick(params.price, inst?.tickSize ?? 0.05) : ord.price;
  const nextTrigger =
    params.triggerPrice !== undefined
      ? roundToTick(params.triggerPrice, inst?.tickSize ?? 0.05)
      : ord.triggerPrice;

  if (inst && nextQty % inst.lotSize !== 0) {
    return { ok: false, error: `Quantity must be a multiple of lot size ${inst.lotSize}.` };
  }

  if (ord.mode === 'LIVE' && ord.brokerOrderId) {
    const res = await modifyLiveBrokerOrder(params.userId, ord.brokerOrderId, {
      qty: nextQty,
      price: nextPrice,
      triggerPrice: nextTrigger,
      orderType: ord.orderType,
    });
    if (!res.ok) return { ok: false, error: res.error };
  }

  db.prepare(
    `UPDATE orders SET qty = ?, price = ?, trigger_price = ?, updated_at = ? WHERE id = ?`,
  ).run(nextQty, nextPrice, nextTrigger, Date.now(), ord.id);

  appendAuditLog({
    userId: params.userId,
    mode: ord.mode,
    eventType: 'ORDER_MODIFIED',
    entityId: ord.id,
    symbol: ord.symbol,
    summary: `Modified ${ord.orderTag}: qty ${nextQty}, price ₹${nextPrice}, trigger ₹${nextTrigger}`,
  });

  if (ord.mode === 'LIVE') {
    scheduleLiveReconcile(params.userId, 600);
  }
  broadcaster(params.userId, { type: 'STATE_SYNC', payload: { reason: 'ORDER_MODIFIED' } });
  return { ok: true };
}

export async function cancelOrder(
  userId: string,
  orderId: string,
  reason = 'User cancelled',
): Promise<{ ok: boolean; error?: string }> {
  const row = db
    .prepare(`SELECT * FROM orders WHERE id = ? AND user_id = ?`)
    .get(orderId, userId) as Record<string, unknown> | undefined;
  if (!row) return { ok: false, error: 'Order not found.' };
  const ord = mapOrderRow(row);
  if (ord.status !== 'OPEN' && ord.status !== 'PARTIALLY_FILLED' && ord.status !== 'PENDING') {
    return { ok: false, error: `Order is already ${ord.status}.` };
  }

  if (ord.mode === 'LIVE' && ord.brokerOrderId) {
    const res = await cancelLiveBrokerOrder(userId, ord.brokerOrderId);
    if (!res.ok) return { ok: false, error: res.error };
  }

  db.prepare(`UPDATE orders SET status = 'CANCELLED', reject_reason = ?, updated_at = ? WHERE id = ?`).run(
    reason,
    Date.now(),
    ord.id,
  );

  appendAuditLog({
    userId,
    mode: ord.mode,
    eventType: 'ORDER_CANCELLED',
    entityId: ord.id,
    symbol: ord.symbol,
    summary: `Cancelled ${ord.orderTag} (${ord.symbol}): ${reason}`,
  });

  if (ord.mode === 'LIVE') {
    scheduleLiveReconcile(userId, 600);
  }
  broadcaster(userId, { type: 'STATE_SYNC', payload: { reason: 'ORDER_CANCELLED' } });
  return { ok: true };
}

export async function disarmBracketGroup(userId: string, bracketId: string): Promise<{ ok: boolean }> {
  const row = db
    .prepare(`SELECT * FROM bracket_groups WHERE id = ? AND user_id = ?`)
    .get(bracketId, userId) as Record<string, unknown> | undefined;
  if (!row) return { ok: false };
  const brk = mapBracketRow(row);
  if (brk.targetOrderId) await cancelOrder(userId, brk.targetOrderId, 'Bracket disarmed');
  if (brk.slOrderId) await cancelOrder(userId, brk.slOrderId, 'Bracket disarmed');
  db.prepare(`UPDATE bracket_groups SET status = 'CANCELLED', updated_at = ? WHERE id = ?`).run(
    Date.now(),
    bracketId,
  );
  appendAuditLog({
    userId,
    mode: brk.mode,
    eventType: 'BRACKET_OCO_DISARMED',
    entityId: bracketId,
    symbol: brk.symbol,
    summary: `Disarmed Bracket/OCO group for ${brk.symbol} and cancelled pending exit legs.`,
  });
  broadcaster(userId, { type: 'STATE_SYNC', payload: { reason: 'BRACKET_DISARMED' } });
  return { ok: true };
}

export async function executeBasket(params: {
  userId: string;
  mode: TradingMode;
  legs: BasketLeg[];
  confirmLive?: boolean;
}): Promise<{ ok: boolean; results: Array<{ legId: string; ok: boolean; error?: string; orderCount: number }> }> {
  const results: Array<{ legId: string; ok: boolean; error?: string; orderCount: number }> = [];
  for (const leg of params.legs) {
    const res = await submitOrder({
      userId: params.userId,
      mode: params.mode,
      symbol: leg.symbol,
      side: leg.side,
      orderType: leg.orderType,
      product: leg.product,
      qty: leg.qty,
      price: leg.price,
      triggerPrice: leg.triggerPrice,
      source: 'BASKET',
      confirmLive: params.confirmLive,
    });
    results.push({
      legId: leg.id,
      ok: res.ok,
      error: res.errors?.[0],
      orderCount: res.orders.length,
    });
    // Respect Fyers 10 req/sec limit on multi-leg baskets
    if (params.mode === 'LIVE') {
      await new Promise((r) => setTimeout(r, 140));
    }
  }
  appendAuditLog({
    userId: params.userId,
    mode: params.mode,
    eventType: 'BASKET_EXECUTED',
    summary: `Executed ${params.mode} basket of ${params.legs.length} leg(s): ${results.filter((r) => r.ok).length} succeeded.`,
    details: { results },
  });
  return { ok: results.every((r) => r.ok), results };
}

export async function triggerKillSwitch(params: {
  userId: string;
  mode: TradingMode;
  squareOffPositions: boolean;
  reason?: string;
}): Promise<{ cancelledOrders: number; squaredOffPositions: number }> {
  const now = Date.now();
  const col = params.mode === 'LIVE' ? 'kill_switch_live' : 'kill_switch_paper';
  db.prepare(`UPDATE safety_limits SET ${col} = 1, updated_at = ? WHERE user_id = ?`).run(
    now,
    params.userId,
  );

  // 1. Cancel all open/pending orders for this mode
  const openOrders = db
    .prepare(
      `SELECT * FROM orders WHERE user_id = ? AND mode = ? AND status IN ('OPEN', 'PARTIALLY_FILLED', 'PENDING')`,
    )
    .all(params.userId, params.mode) as Array<Record<string, unknown>>;

  let cancelledOrders = 0;
  for (const row of openOrders) {
    const res = await cancelOrder(params.userId, String(row.id), params.reason || 'KILL SWITCH');
    if (res.ok) cancelledOrders++;
  }

  // 2. Disarm all active brackets
  db.prepare(
    `UPDATE bracket_groups SET status = 'CANCELLED', updated_at = ? WHERE user_id = ? AND mode = ? AND status IN ('ARMED', 'ACTIVE')`,
  ).run(now, params.userId, params.mode);

  // 3. Optionally square off open positions
  let squaredOffPositions = 0;
  if (params.squareOffPositions) {
    if (params.mode === 'LIVE') {
      await exitAllLiveBrokerPositions(params.userId);
      const openPos = db
        .prepare(`SELECT COUNT(*) as c FROM positions WHERE user_id = ? AND mode = 'LIVE' AND net_qty != 0`)
        .get(params.userId) as { c: number };
      squaredOffPositions = openPos.c;
    } else {
      const openPosRows = db
        .prepare(`SELECT * FROM positions WHERE user_id = ? AND mode = 'PAPER' AND net_qty != 0`)
        .all(params.userId) as Array<Record<string, unknown>>;

      // Temporarily square off paper positions at market
      for (const r of openPosRows) {
        const pos = mapPositionRow(r);
        const quote = marketEngine.getQuote(pos.symbol);
        const inst = getInstrument(pos.symbol);
        if (!quote || !inst) continue;
        const exitSide: OrderSide = pos.netQty > 0 ? 'SELL' : 'BUY';
        const exitQty = Math.abs(pos.netQty);
        const ordId = `ord-${crypto.randomUUID()}`;
        const tag = generateIdempotentOrderTag('SXK');
        const exitOrd: OrderRecord = {
          id: ordId,
          userId: params.userId,
          mode: 'PAPER',
          orderTag: tag,
          brokerOrderId: null,
          symbol: pos.symbol,
          exchange: pos.exchange,
          segment: pos.segment,
          side: exitSide,
          orderType: 'MARKET',
          product: pos.product,
          qty: exitQty,
          filledQty: 0,
          price: 0,
          triggerPrice: 0,
          avgFillPrice: 0,
          intentStatus: 'PAPER_SIMULATED',
          status: 'OPEN',
          bracketGroupId: null,
          bracketRole: null,
          sliceIndex: 1,
          sliceTotal: 1,
          rejectReason: null,
          source: 'KILL_SWITCH',
          createdAt: now,
          updatedAt: now,
        };
        db.prepare(
          `INSERT INTO orders (
             id, user_id, mode, order_tag, broker_order_id, symbol, exchange, segment,
             side, order_type, product, qty, filled_qty, price, trigger_price, avg_fill_price,
             intent_status, status, slice_index, slice_total, source, created_at, updated_at
           ) VALUES (?, ?, 'PAPER', ?, NULL, ?, ?, ?, ?, 'MARKET', ?, ?, 0, 0, 0, 0, 'PAPER_SIMULATED', 'OPEN', 1, 1, 'KILL_SWITCH', ?, ?)`,
        ).run(
          exitOrd.id,
          exitOrd.userId,
          exitOrd.orderTag,
          exitOrd.symbol,
          exitOrd.exchange,
          exitOrd.segment,
          exitOrd.side,
          exitOrd.product,
          exitOrd.qty,
          now,
          now,
        );
        await evaluatePaperOrderAgainstQuote(exitOrd, quote);
        squaredOffPositions++;
      }
    }
  }

  appendAuditLog({
    userId: params.userId,
    mode: params.mode,
    eventType: 'KILL_SWITCH_TRIGGERED',
    summary: `KILL SWITCH activated for ${params.mode}: ${cancelledOrders} orders cancelled, ${squaredOffPositions} positions flattened. Reason: ${params.reason || 'Manual emergency stop'}.`,
    details: { squareOffPositions: params.squareOffPositions },
  });

  broadcaster(params.userId, {
    type: 'KILL_SWITCH',
    payload: { mode: params.mode, cancelledOrders, squaredOffPositions },
  });
  return { cancelledOrders, squaredOffPositions };
}

/**
 * Invoked on every market tick batch to match resting paper orders, update MTM,
 * trail bracket stop-losses, fire alerts, and trigger algo rules.
 */
export async function processMarketTickBatch(ticks: QuoteTick[]): Promise<void> {
  if (ticks.length === 0) return;
  const tickBySymbol = new Map<string, QuoteTick>();
  for (const t of ticks) tickBySymbol.set(t.symbol, t);

  // 1. Match resting PAPER open orders
  const openOrders = db
    .prepare(`SELECT * FROM orders WHERE mode = 'PAPER' AND status IN ('OPEN', 'PARTIALLY_FILLED')`)
    .all() as Array<Record<string, unknown>>;

  for (const row of openOrders) {
    const ord = mapOrderRow(row);
    const quote = tickBySymbol.get(ord.symbol);
    if (quote) {
      await evaluatePaperOrderAgainstQuote(ord, quote);
    }
  }

  // 2. Update open PAPER & LIVE positions' LTP & MTM and check daily loss auto-kill-switch
  const openPositions = db
    .prepare(`SELECT * FROM positions WHERE net_qty != 0`)
    .all() as Array<Record<string, unknown>>;

  const affectedPaperUsers = new Set<string>();
  const affectedLiveUsers = new Set<string>();
  const now = Date.now();
  for (const row of openPositions) {
    const pos = mapPositionRow(row);
    const quote = tickBySymbol.get(pos.symbol);
    if (!quote || !(quote.ltp > 0)) continue;
    const unrealized = Number(((quote.ltp - pos.avgPrice) * pos.netQty).toFixed(2));
    const dayMtm = Number((pos.realizedPnl + unrealized).toFixed(2));
    db.prepare(
      `UPDATE positions SET ltp = ?, unrealized_pnl = ?, day_mtm = ?, updated_at = ? WHERE id = ?`,
    ).run(quote.ltp, unrealized, dayMtm, now, pos.id);
    if (pos.mode === 'LIVE') affectedLiveUsers.add(pos.userId);
    else affectedPaperUsers.add(pos.userId);
  }

  for (const uid of affectedPaperUsers) {
    recomputePaperAccountTotals(uid);
    const acct = getPaperAccount(uid);
    const limits = getSafetyLimits(uid);
    const totalDayPnl = acct.realizedPnl + acct.unrealizedPnl;
    if (!limits.killSwitchPaper && limits.maxDailyLoss > 0 && totalDayPnl <= -limits.maxDailyLoss) {
      await triggerKillSwitch({
        userId: uid,
        mode: 'PAPER',
        squareOffPositions: true,
        reason: `Auto max-daily-loss guard breached (MTM ₹${totalDayPnl.toFixed(0)} <= -₹${limits.maxDailyLoss.toFixed(0)})`,
      });
    }
  }

  for (const uid of affectedLiveUsers) {
    const limits = getSafetyLimits(uid);
    if (!limits.killSwitchLive && limits.maxDailyLoss > 0) {
      const liveMtmRow = db
        .prepare(`SELECT COALESCE(SUM(day_mtm), 0) as total_mtm FROM positions WHERE user_id = ? AND mode = 'LIVE'`)
        .get(uid) as { total_mtm: number };
      const totalLiveDayPnl = Number(liveMtmRow?.total_mtm ?? 0);
      if (totalLiveDayPnl <= -limits.maxDailyLoss) {
        await triggerKillSwitch({
          userId: uid,
          mode: 'LIVE',
          squareOffPositions: true,
          reason: `Auto LIVE max-daily-loss guard breached (MTM ₹${totalLiveDayPnl.toFixed(0)} <= -₹${limits.maxDailyLoss.toFixed(0)})`,
        });
      }
    }
  }

  // 3. Evaluate Trailing Stop-Loss on active Brackets
  const activeBrackets = db
    .prepare(`SELECT * FROM bracket_groups WHERE status = 'ACTIVE' AND trailing_points > 0`)
    .all() as Array<Record<string, unknown>>;

  for (const row of activeBrackets) {
    const brk = mapBracketRow(row);
    const quote = tickBySymbol.get(brk.symbol);
    const inst = getInstrument(brk.symbol);
    if (!quote || !inst || !brk.slOrderId) continue;

    if (brk.side === 'BUY' && quote.ltp > brk.bestPriceSeen) {
      const candidateSl = roundToTick(quote.ltp - brk.trailingPoints, inst.tickSize);
      if (candidateSl > brk.stopLossPrice) {
        db.prepare(
          `UPDATE bracket_groups SET best_price_seen = ?, stop_loss_price = ?, updated_at = ? WHERE id = ?`,
        ).run(quote.ltp, candidateSl, now, brk.id);
        await modifyOrder({ userId: brk.userId, orderId: brk.slOrderId, triggerPrice: candidateSl });
      }
    } else if (brk.side === 'SELL' && quote.ltp < brk.bestPriceSeen) {
      const candidateSl = roundToTick(quote.ltp + brk.trailingPoints, inst.tickSize);
      if (candidateSl < brk.stopLossPrice) {
        db.prepare(
          `UPDATE bracket_groups SET best_price_seen = ?, stop_loss_price = ?, updated_at = ? WHERE id = ?`,
        ).run(quote.ltp, candidateSl, now, brk.id);
        await modifyOrder({ userId: brk.userId, orderId: brk.slOrderId, triggerPrice: candidateSl });
      }
    }
  }

  // 4. Evaluate Active Alerts
  const activeAlerts = db.prepare(`SELECT * FROM alerts WHERE active = 1`).all() as Array<
    Record<string, unknown>
  >;
  for (const row of activeAlerts) {
    const alert: AlertRule = mapAlertRow(row);
    let currentVal: number | null = null;
    if (alert.metric === 'MTM') {
      if (alert.mode === 'LIVE') {
        const liveMtmRow = db
          .prepare(`SELECT COALESCE(SUM(day_mtm), 0) as total_mtm FROM positions WHERE user_id = ? AND mode = 'LIVE'`)
          .get(alert.userId) as { total_mtm: number };
        currentVal = Number(liveMtmRow?.total_mtm ?? 0);
      } else {
        const acct = getPaperAccount(alert.userId);
        currentVal = acct.realizedPnl + acct.unrealizedPnl;
      }
    } else {
      const q = tickBySymbol.get(alert.symbol);
      if (!q) continue;
      currentVal = alert.metric === 'IV' ? (q.iv ?? null) : q.ltp;
    }
    if (currentVal === null) continue;
    const hit =
      alert.condition === 'ABOVE' ? currentVal >= alert.threshold : currentVal <= alert.threshold;
    if (hit) {
      db.prepare(`UPDATE alerts SET active = 0, triggered_at = ? WHERE id = ?`).run(now, alert.id);
      appendAuditLog({
        userId: alert.userId,
        mode: alert.mode,
        eventType: 'ALERT_TRIGGERED',
        entityId: alert.id,
        symbol: alert.symbol,
        summary: `Alert triggered: ${alert.symbol} ${alert.metric} ${alert.condition} ${alert.threshold} (current ${currentVal.toFixed(2)})`,
      });
      broadcaster(alert.userId, {
        type: 'ALERT_TRIGGERED',
        payload: { ...alert, active: false, triggeredAt: now, currentValue: currentVal },
      });
    }
  }

  // 5. Evaluate Active Algo Rules (Paper mode runs automatically; Live requires explicit unlock + kill-switch off)
  const activeAlgos = db.prepare(`SELECT * FROM algo_rules WHERE active = 1`).all() as Array<
    Record<string, unknown>
  >;
  for (const row of activeAlgos) {
    const rule: AlgoRule = mapAlgoRow(row);
    const quote = tickBySymbol.get(rule.symbol);
    if (!quote) continue;
    let triggered = false;
    if (rule.triggerMetric === 'LTP_ABOVE' && quote.ltp >= rule.triggerValue) triggered = true;
    if (rule.triggerMetric === 'LTP_BELOW' && quote.ltp <= rule.triggerValue) triggered = true;
    if (rule.triggerMetric === 'VWAP_CROSS_ABOVE' && quote.ltp > quote.vwap) triggered = true;
    if (rule.triggerMetric === 'VWAP_CROSS_BELOW' && quote.ltp < quote.vwap) triggered = true;

    if (triggered) {
      // One-shot disarm to prevent runaway loops
      db.prepare(
        `UPDATE algo_rules SET active = 0, triggered_count = triggered_count + 1, last_triggered_at = ? WHERE id = ?`,
      ).run(now, rule.id);

      await submitOrder({
        userId: rule.userId,
        mode: rule.mode,
        symbol: rule.symbol,
        side: rule.side,
        orderType: rule.orderType,
        product: rule.product,
        qty: rule.qty,
        price: quote.ltp,
        triggerPrice: quote.ltp,
        source: 'ALGO',
        confirmLive: rule.mode === 'LIVE',
        bracket:
          rule.targetPoints > 0 && rule.slPoints > 0
            ? { enabled: true, targetPoints: rule.targetPoints, slPoints: rule.slPoints }
            : undefined,
      });

      appendAuditLog({
        userId: rule.userId,
        mode: rule.mode,
        eventType: 'ALGO_RULE_EXECUTED',
        entityId: rule.id,
        symbol: rule.symbol,
        summary: `Algo rule "${rule.name}" fired (${rule.triggerMetric}) -> ${rule.side} ${rule.qty} ${rule.symbol}`,
      });
    }
  }
}
