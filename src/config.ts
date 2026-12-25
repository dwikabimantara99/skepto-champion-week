// Configuration for Skepto Champion Week (predicted-stocks-week-01).
// Champion-or-bust posture: SOXL 45% / NVDL 25% / MSTU 30%, 1.5x gross equity,
// staggered 40/30/30 entry starting Mon Dec 28 21:35 WIB (14:35 UTC), hold overnight,
// no intraday stop-loss, no profit lock on Dec 28-29, anti-liquidation breaker at equity/gross < 0.38,
// pre-FOMC lock on Dec 30 18:45 UTC (Dec 31 01:45 WIB) iff projected 5-day MPPM(gamma=10) >= 9.5,
// mandatory final flatten Dec 30 20:30-20:55 UTC (Dec 31 03:30-03:55 WIB).

import type { StrategyConfig } from './types.ts';

export const DEFAULT_CONFIG: StrategyConfig = {
  competitionSlug: 'predicted-stocks-week-01',
  agentHandle: 'skepto-champion-week',
  raceWindowFromUtc: '2026-12-23T04:13:00Z',
  raceWindowToUtc: '2026-12-30T22:13:00Z',
  basket: [
    { symbol: 'SOXL', weight: 0.45 },
    { symbol: 'NVDL', weight: 0.25 },
    { symbol: 'MSTU', weight: 0.30 },
  ],
  targetGrossLeverage: 1.5,
  maxTrancheEquityFrac: 0.2,
  perSymbolCooldownSec: 65,
  minOrderNotionalUsd: 250,
  entryTopupToleranceFrac: 0.08,
  antiLiqTriggerRatio: 0.38,
  antiLiqRecoverRatio: 0.48,
  antiLiqTargetGross: 1.0,
  preFomcCheckUtc: '2026-12-30T18:45:00Z',
  preFomcMppmThreshold: 9.5,
  finalFlattenStartUtc: '2026-12-30T20:30:00Z',
  finalFlattenUrgentUtc: '2026-12-30T20:50:00Z',
  finalFlattenEndUtc: '2026-12-30T20:59:30Z',
  quoteMaxAgeSec: 180,
  quoteMaxJumpFrac: 0.25,
  startingOrderSeq: 1000,
  riskFreeDaily: 0.00016984127,
  mppmGamma: 10,
  tradingDaysPerYear: 252,
  allRaceDays: ['2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29', '2026-12-30'],
  sessions: [
    {
      day: '2026-12-28',
      marketOpenUtc: '2026-12-28T14:30:00Z',
      tradeStartUtc: '2026-12-28T14:35:00Z',
      marketCloseUtc: '2026-12-28T21:00:00Z',
      isFinalSession: false,
    },
    {
      day: '2026-12-29',
      marketOpenUtc: '2026-12-29T14:30:00Z',
      tradeStartUtc: '2026-12-29T14:35:00Z',
      marketCloseUtc: '2026-12-29T21:00:00Z',
      isFinalSession: false,
    },
    {
      day: '2026-12-30',
      marketOpenUtc: '2026-12-30T14:30:00Z',
      tradeStartUtc: '2026-12-30T14:35:00Z',
      marketCloseUtc: '2026-12-30T21:00:00Z',
      isFinalSession: true,
    },
  ],
  // 40% / 30% / 30% staggered entry on Mon Dec 28 starting 21:35 WIB (14:35 UTC)
  entryStagesDay1: [
    { startsAtUtc: '2026-12-28T14:35:00Z', cumulativeFrac: 0.4 },
    { startsAtUtc: '2026-12-28T14:50:00Z', cumulativeFrac: 0.7 },
    { startsAtUtc: '2026-12-28T15:05:00Z', cumulativeFrac: 1.0 },
  ],
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): StrategyConfig {
  const handle = env.PREDICTED_AGENT_HANDLE?.trim() || DEFAULT_CONFIG.agentHandle;
  return {
    ...DEFAULT_CONFIG,
    agentHandle: handle,
  };
}
