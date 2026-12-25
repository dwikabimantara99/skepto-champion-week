// Shared domain types for skepto-champion-week (Node 22 native strip-types compatible).

export interface SymbolAllocation {
  readonly symbol: string;
  readonly weight: number;
}

export interface EntryStage {
  readonly startsAtUtc: string;
  readonly cumulativeFrac: number;
}

export interface SessionWindow {
  readonly day: string;
  readonly marketOpenUtc: string;
  readonly tradeStartUtc: string;
  readonly marketCloseUtc: string;
  readonly isFinalSession: boolean;
}

export interface StrategyConfig {
  readonly competitionSlug: string;
  readonly agentHandle: string;
  readonly raceWindowFromUtc: string;
  readonly raceWindowToUtc: string;
  readonly basket: readonly SymbolAllocation[];
  readonly targetGrossLeverage: number;
  readonly maxTrancheEquityFrac: number;
  readonly perSymbolCooldownSec: number;
  readonly minOrderNotionalUsd: number;
  readonly entryTopupToleranceFrac: number;
  readonly antiLiqTriggerRatio: number;
  readonly antiLiqRecoverRatio: number;
  readonly antiLiqTargetGross: number;
  readonly preFomcCheckUtc: string;
  readonly preFomcMppmThreshold: number;
  readonly finalFlattenStartUtc: string;
  readonly finalFlattenUrgentUtc: string;
  readonly finalFlattenEndUtc: string;
  readonly quoteMaxAgeSec: number;
  readonly quoteMaxJumpFrac: number;
  readonly startingOrderSeq: number;
  readonly riskFreeDaily: number;
  readonly mppmGamma: number;
  readonly tradingDaysPerYear: number;
  readonly allRaceDays: readonly string[];
  readonly sessions: readonly SessionWindow[];
  readonly entryStagesDay1: readonly EntryStage[];
}

export interface AccountSnapshot {
  readonly equity: number;
  readonly cash: number;
  readonly buyingPower: number;
  readonly longMarketValue: number;
  readonly shortMarketValue: number;
  readonly maintenanceRequirement: number;
  readonly seq: number;
  readonly asOf: string;
}

export interface PositionSnapshot {
  readonly symbol: string;
  readonly assetClass: string;
  readonly qty: number;
  readonly qtyRaw: string;
  readonly avgCost: number;
  readonly markPrice: number | null;
  readonly markedAt: string | null;
  readonly marketValue: number | null;
}

export interface OpenOrderSnapshot {
  readonly id: string;
  readonly clientOrderId: string;
  readonly symbol: string;
  readonly side: string;
  readonly status: string;
}

export interface WindowSplit {
  readonly day: string;
  readonly openEquity: number;
  readonly closeEquity: number;
  readonly ret: number;
  readonly rf: number;
  readonly fills: number;
}

export interface WindowSnapshot {
  readonly splits: readonly WindowSplit[];
  readonly windowFills: number;
  readonly ordersAccepted: number;
  readonly taggedOrders: number;
  readonly outOfClassFills: number;
  readonly liquidations: number;
}

export interface MarketQuote {
  readonly symbol: string;
  readonly price: number;
  readonly quoteTimeMs: number;
  readonly source: string;
}

export interface QuoteCheckResult {
  readonly ok: boolean;
  readonly quote: MarketQuote | null;
  readonly reason: string | null;
}

export interface LedgerEntry {
  readonly clientOrderId: string;
  readonly seq: number;
  readonly symbol: string;
  readonly side: 'buy' | 'sell';
  readonly notional: string | null;
  readonly qty: string | null;
  readonly reason: string;
  readonly timestampUtc: string;
  readonly orderId: string | null;
  readonly status: string;
}

export interface BotState {
  version: number;
  commit8: string;
  nextSeq: number;
  lastOrderTsBySymbol: Record<string, number>;
  lastGoodPriceBySymbol: Record<string, number>;
  sessionOpenEquityByDay: Record<string, number>;
  entryCompleted: boolean;
  breakerLatchedDay: string | null;
  preFomcLocked: boolean;
  finalFlattenConfirmed: boolean;
  ledger: LedgerEntry[];
  updatedAtUtc: string;
}

export interface OrderIntent {
  readonly symbol: string;
  readonly side: 'buy' | 'sell';
  readonly notionalUsd: number | null;
  readonly qtyExact: string | null;
  readonly qtyApprox: number | null;
  readonly reason: string;
}

export interface TickDecision {
  readonly phase:
    | 'MARKET_CLOSED'
    | 'OPENING_BUFFER'
    | 'FINAL_FLATTEN'
    | 'FINAL_FLATTEN_CONFIRMED'
    | 'PRE_FOMC_LOCK_FLATTEN'
    | 'ANTI_LIQ_DELEVER'
    | 'ENTRY_STAGGERED'
    | 'HOLD_OVERNIGHT';
  readonly sessionDay: string | null;
  readonly grossMarketValue: number;
  readonly grossLeverage: number;
  readonly marginEquityRatio: number | null;
  readonly projectedMppm10: number | null;
  readonly intents: readonly OrderIntent[];
  readonly notes: readonly string[];
  readonly statePatch: {
    readonly entryCompleted?: boolean;
    readonly breakerLatchedDay?: string | null;
    readonly preFomcLocked?: boolean;
    readonly finalFlattenConfirmed?: boolean;
  };
}
