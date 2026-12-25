// Deterministic decision engine for Skepto Champion Week (predicted-stocks-week-01).
// Pure function: takes server snapshots + fresh quotes + persisted state + clock -> OrderIntents.

import { projectFiveDayMppm } from './mppm.ts';
import type {
  AccountSnapshot,
  BotState,
  MarketQuote,
  OpenOrderSnapshot,
  OrderIntent,
  PositionSnapshot,
  SessionWindow,
  StrategyConfig,
  TickDecision,
  WindowSnapshot,
} from './types.ts';

export interface EvaluateTickInput {
  readonly nowMs: number;
  readonly config: StrategyConfig;
  readonly account: AccountSnapshot;
  readonly positions: readonly PositionSnapshot[];
  readonly openOrders?: readonly OpenOrderSnapshot[];
  readonly quotes: ReadonlyMap<string, MarketQuote>;
  readonly windowSnapshot: WindowSnapshot | null;
  readonly state: BotState;
}

const WORKING_STATUSES = new Set(['new', 'accepted', 'pending', 'partially_filled', 'open']);

function getWorkingStockSymbols(openOrders: readonly OpenOrderSnapshot[] | undefined): Set<string> {
  const active = new Set<string>();
  if (!openOrders) return active;
  for (const o of openOrders) {
    if (o.symbol === 'BTC-USD' || o.clientOrderId.startsWith('mf1:')) continue;
    if (WORKING_STATUSES.has(o.status.toLowerCase())) {
      active.add(o.symbol);
    }
  }
  return active;
}

function findActiveSession(config: StrategyConfig, nowMs: number): SessionWindow | null {
  for (const s of config.sessions) {
    const openMs = Date.parse(s.marketOpenUtc);
    const closeMs = Date.parse(s.marketCloseUtc);
    if (nowMs >= openMs && nowMs < closeMs) {
      return s;
    }
  }
  return null;
}

function resolveDay1StageFrac(config: StrategyConfig, nowMs: number): number {
  let frac = 0;
  for (const stage of config.entryStagesDay1) {
    if (nowMs >= Date.parse(stage.startsAtUtc)) {
      frac = stage.cumulativeFrac;
    }
  }
  return frac;
}

function isCoolingDown(
  state: BotState,
  symbol: string,
  nowMs: number,
  cooldownSec: number,
): boolean {
  const lastTs = state.lastOrderTsBySymbol[symbol];
  if (lastTs === undefined) return false;
  return nowMs - lastTs < cooldownSec * 1000;
}

function buildFlattenIntents(
  positions: readonly PositionSnapshot[],
  account: AccountSnapshot,
  state: BotState,
  config: StrategyConfig,
  nowMs: number,
  urgentFullClose: boolean,
  workingSymbols: ReadonlySet<string>,
  reason: string,
  notes: string[],
): OrderIntent[] {
  const intents: OrderIntent[] = [];
  const maxSliceNotional = account.equity * config.maxTrancheEquityFrac;

  for (const pos of positions) {
    if (pos.assetClass !== 'stock') continue;
    if (Math.abs(pos.qty) <= 0) continue;

    if (!urgentFullClose && workingSymbols.has(pos.symbol)) {
      notes.push(`working_order_skip_flatten:${pos.symbol}`);
      continue;
    }

    if (!urgentFullClose && isCoolingDown(state, pos.symbol, nowMs, config.perSymbolCooldownSec)) {
      notes.push(`cooldown_skip_flatten:${pos.symbol}`);
      continue;
    }

    const side: 'buy' | 'sell' = pos.qty > 0 ? 'sell' : 'buy';
    const absQty = Math.abs(pos.qty);
    const estPrice = pos.markPrice ?? pos.avgCost;
    const estNotional = pos.marketValue !== null ? Math.abs(pos.marketValue) : absQty * estPrice;

    // On urgent final close or when remaining position <= 1.15x max tranche, close exact server qty
    // to leave zero dust and zero reliance on external quotes.
    if (urgentFullClose || estNotional <= maxSliceNotional * 1.15 || estPrice <= 0) {
      intents.push({
        symbol: pos.symbol,
        side,
        notionalUsd: null,
        qtyExact: pos.qty > 0 ? pos.qtyRaw : pos.qtyRaw.replace(/^-/, ''),
        qtyApprox: absQty,
        reason,
      });
    } else {
      const sliceQty = Math.min(absQty, maxSliceNotional / estPrice);
      intents.push({
        symbol: pos.symbol,
        side,
        notionalUsd: null,
        qtyExact: sliceQty.toFixed(6),
        qtyApprox: sliceQty,
        reason: `${reason}_slice`,
      });
    }
  }
  return intents;
}

export function evaluateTick(input: EvaluateTickInput): TickDecision {
  const { nowMs, config, account, positions, openOrders, quotes, windowSnapshot, state } = input;
  const notes: string[] = [];
  const workingSymbols = getWorkingStockSymbols(openOrders);

  const stockPositions = positions.filter(
    (p) => p.assetClass === 'stock' && Math.abs(p.qty) > 0,
  );
  const posBySymbol = new Map<string, PositionSnapshot>();
  for (const p of stockPositions) {
    posBySymbol.set(p.symbol, p);
  }

  // Compute server-truth gross market value (fallback to qty * mark/quote if account fields are 0)
  let computedGross = Math.abs(account.longMarketValue) + Math.abs(account.shortMarketValue);
  if (computedGross === 0 && stockPositions.length > 0) {
    for (const p of stockPositions) {
      const px = p.markPrice ?? quotes.get(p.symbol)?.price ?? p.avgCost;
      computedGross += Math.abs(p.qty * px);
    }
  }
  const grossLeverage = account.equity > 0 ? computedGross / account.equity : 0;
  const marginEquityRatio = computedGross > 0 ? account.equity / computedGross : null;

  const session = findActiveSession(config, nowMs);
  if (!session) {
    notes.push('outside_regular_nyse_session');
    return {
      phase: 'MARKET_CLOSED',
      sessionDay: null,
      grossMarketValue: computedGross,
      grossLeverage,
      marginEquityRatio,
      projectedMppm10: null,
      intents: [],
      notes,
      statePatch: {},
    };
  }

  // Project live 5-day MPPM(gamma=10) whenever window snapshot or session open equity is available.
  const fallbackOpenEq = state.sessionOpenEquityByDay[session.day] ?? account.equity;
  const projection = projectFiveDayMppm(
    config,
    windowSnapshot?.splits ?? [],
    account.equity,
    session.day,
    fallbackOpenEq,
  );
  const projectedMppm10 = projection.mppmGamma10;

  // 1) Mandatory final flatten window on Wed Dec 30 (20:30 - 20:59:30 UTC / Dec 31 03:30 - 03:59:30 WIB).
  const finalStartMs = Date.parse(config.finalFlattenStartUtc);
  const finalUrgentMs = Date.parse(config.finalFlattenUrgentUtc);
  if (session.isFinalSession && nowMs >= finalStartMs) {
    if (stockPositions.length === 0) {
      notes.push('server_confirmed_flat_final');
      return {
        phase: 'FINAL_FLATTEN_CONFIRMED',
        sessionDay: session.day,
        grossMarketValue: computedGross,
        grossLeverage,
        marginEquityRatio,
        projectedMppm10,
        intents: [],
        notes,
        statePatch: { finalFlattenConfirmed: true },
      };
    }
    const urgent = nowMs >= finalUrgentMs;
    const intents = buildFlattenIntents(
      stockPositions,
      account,
      state,
      config,
      nowMs,
      urgent,
      workingSymbols,
      'final_flatten',
      notes,
    );
    return {
      phase: 'FINAL_FLATTEN',
      sessionDay: session.day,
      grossMarketValue: computedGross,
      grossLeverage,
      marginEquityRatio,
      projectedMppm10,
      intents,
      notes,
      statePatch: { finalFlattenConfirmed: false },
    };
  }

  // 2) Pre-FOMC Champion Lock on Wed Dec 30 >= 18:45 UTC (Dec 31 01:45 WIB), ONLY if projected MPPM >= 9.5.
  const preFomcMs = Date.parse(config.preFomcCheckUtc);
  if (session.isFinalSession && nowMs >= preFomcMs) {
    const shouldLock = state.preFomcLocked || projectedMppm10 >= config.preFomcMppmThreshold;
    if (shouldLock) {
      notes.push(
        `pre_fomc_champion_lock:mppm=${projectedMppm10.toFixed(3)}>=${config.preFomcMppmThreshold}`,
      );
      if (stockPositions.length === 0) {
        return {
          phase: 'PRE_FOMC_LOCK_FLATTEN',
          sessionDay: session.day,
          grossMarketValue: computedGross,
          grossLeverage,
          marginEquityRatio,
          projectedMppm10,
          intents: [],
          notes: [...notes, 'server_confirmed_flat_pre_fomc'],
          statePatch: { preFomcLocked: true, finalFlattenConfirmed: true },
        };
      }
      const intents = buildFlattenIntents(
        stockPositions,
        account,
        state,
        config,
        nowMs,
        false,
        workingSymbols,
        'pre_fomc_lock_flatten',
        notes,
      );
      return {
        phase: 'PRE_FOMC_LOCK_FLATTEN',
        sessionDay: session.day,
        grossMarketValue: computedGross,
        grossLeverage,
        marginEquityRatio,
        projectedMppm10,
        intents,
        notes,
        statePatch: { preFomcLocked: true },
      };
    } else {
      notes.push(
        `pre_fomc_ride:mppm=${projectedMppm10.toFixed(3)}<${config.preFomcMppmThreshold}`,
      );
    }
  }

  // 3) Hard Anti-Liquidation Circuit Breaker (ONLY intraday risk guard; NO stop-loss).
  // Triggers when equity / gross < 0.38; de-levers proportionally down to 1.0x gross until ratio >= 0.48.
  const breakerTriggeredNow =
    marginEquityRatio !== null && marginEquityRatio < config.antiLiqTriggerRatio;
  const breakerStillActive =
    state.breakerLatchedDay === session.day &&
    marginEquityRatio !== null &&
    marginEquityRatio < config.antiLiqRecoverRatio;

  if (breakerTriggeredNow || breakerStillActive) {
    notes.push(
      `anti_liq_breaker:ratio=${marginEquityRatio !== null ? marginEquityRatio.toFixed(4) : 'n/a'}`,
    );
    const intents: OrderIntent[] = [];
    const maxSliceNotional = account.equity * config.maxTrancheEquityFrac;

    for (const alloc of config.basket) {
      const pos = posBySymbol.get(alloc.symbol);
      if (!pos || pos.qty <= 0) continue;
      if (workingSymbols.has(alloc.symbol)) {
        notes.push(`working_order_skip_breaker:${alloc.symbol}`);
        continue;
      }
      if (isCoolingDown(state, alloc.symbol, nowMs, config.perSymbolCooldownSec)) {
        notes.push(`cooldown_skip_breaker:${alloc.symbol}`);
        continue;
      }
      const px = pos.markPrice ?? quotes.get(alloc.symbol)?.price ?? pos.avgCost;
      if (px <= 0) continue;
      const currentNotional = pos.marketValue ?? pos.qty * px;
      const safeTargetNotional = account.equity * config.antiLiqTargetGross * alloc.weight;
      const excessNotional = currentNotional - safeTargetNotional;
      if (excessNotional < config.minOrderNotionalUsd) continue;

      const sellNotional = Math.min(excessNotional, maxSliceNotional);
      const sellQty = Math.min(pos.qty, sellNotional / px);
      if (sellQty <= 0) continue;
      intents.push({
        symbol: alloc.symbol,
        side: 'sell',
        notionalUsd: null,
        qtyExact: sellQty >= pos.qty * 0.995 ? pos.qtyRaw : sellQty.toFixed(6),
        qtyApprox: sellQty,
        reason: 'anti_liq_delever',
      });
    }

    return {
      phase: 'ANTI_LIQ_DELEVER',
      sessionDay: session.day,
      grossMarketValue: computedGross,
      grossLeverage,
      marginEquityRatio,
      projectedMppm10,
      intents,
      notes,
      statePatch: { breakerLatchedDay: session.day },
    };
  }

  // Wait out first 5 minutes after market open (14:30-14:35 UTC) to avoid opening auction spreads.
  if (nowMs < Date.parse(session.tradeStartUtc)) {
    notes.push('opening_auction_buffer');
    return {
      phase: 'OPENING_BUFFER',
      sessionDay: session.day,
      grossMarketValue: computedGross,
      grossLeverage,
      marginEquityRatio,
      projectedMppm10,
      intents: [],
      notes,
      statePatch: {},
    };
  }

  // Do not re-lever on a day where the anti-liquidation breaker already fired.
  if (state.breakerLatchedDay === session.day) {
    notes.push('breaker_latched_no_relever_today');
    return {
      phase: 'HOLD_OVERNIGHT',
      sessionDay: session.day,
      grossMarketValue: computedGross,
      grossLeverage,
      marginEquityRatio,
      projectedMppm10,
      intents: [],
      notes,
      statePatch: {},
    };
  }

  // 4) Entry & Hold-Overnight logic (NO profit lock on Dec 28-29, NO intraday stop).
  const isDay1 = session.day === config.sessions[0].day;
  const stageFrac = isDay1 ? resolveDay1StageFrac(config, nowMs) : 1.0;

  // Once full 1.5x entry is completed, strictly hold overnight without churning or averaging down.
  if (state.entryCompleted) {
    notes.push('entry_complete_holding_overnight');
    return {
      phase: 'HOLD_OVERNIGHT',
      sessionDay: session.day,
      grossMarketValue: computedGross,
      grossLeverage,
      marginEquityRatio,
      projectedMppm10,
      intents: [],
      notes,
      statePatch: {},
    };
  }

  const intents: OrderIntent[] = [];
  const maxSliceNotional = account.equity * config.maxTrancheEquityFrac;
  let remainingBuyingPower = Math.max(0, account.buyingPower * 0.95);
  let allTargetsSatisfied = stageFrac >= 1.0;

  for (const alloc of config.basket) {
    const targetNotional = account.equity * config.targetGrossLeverage * stageFrac * alloc.weight;
    const pos = posBySymbol.get(alloc.symbol);
    const quote = quotes.get(alloc.symbol);

    // Require fresh Yahoo/fallback quote for entry sizing; skip only this symbol if stale.
    const price = quote?.price ?? pos?.markPrice ?? null;
    if (price === null || price <= 0) {
      notes.push(`missing_or_stale_quote:${alloc.symbol}`);
      allTargetsSatisfied = false;
      continue;
    }

    const currentNotional = pos ? (pos.marketValue ?? pos.qty * price) : 0;
    const deficit = targetNotional - currentNotional;

    if (deficit <= Math.max(config.minOrderNotionalUsd, targetNotional * config.entryTopupToleranceFrac)) {
      continue;
    }

    allTargetsSatisfied = false;
    if (workingSymbols.has(alloc.symbol)) {
      notes.push(`working_order_skip_entry:${alloc.symbol}`);
      continue;
    }
    if (isCoolingDown(state, alloc.symbol, nowMs, config.perSymbolCooldownSec)) {
      notes.push(`cooldown_skip_entry:${alloc.symbol}`);
      continue;
    }

    const orderNotional = Math.min(deficit, maxSliceNotional, remainingBuyingPower);
    if (orderNotional < config.minOrderNotionalUsd) {
      if (remainingBuyingPower < config.minOrderNotionalUsd) {
        notes.push(`buying_power_exhausted:${alloc.symbol}`);
      }
      continue;
    }

    remainingBuyingPower -= orderNotional;
    intents.push({
      symbol: alloc.symbol,
      side: 'buy',
      notionalUsd: Number(orderNotional.toFixed(2)),
      qtyExact: null,
      qtyApprox: orderNotional / price,
      reason: isDay1 ? `entry_stage_${Math.round(stageFrac * 100)}` : 'entry_topup',
    });
  }

  const markEntryComplete =
    allTargetsSatisfied && stageFrac >= 1.0 && intents.length === 0 && grossLeverage >= config.targetGrossLeverage * 0.85;

  return {
    phase: markEntryComplete ? 'HOLD_OVERNIGHT' : 'ENTRY_STAGGERED',
    sessionDay: session.day,
    grossMarketValue: computedGross,
    grossLeverage,
    marginEquityRatio,
    projectedMppm10,
    intents,
    notes,
    statePatch: markEntryComplete ? { entryCompleted: true } : {},
  };
}
