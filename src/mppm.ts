// Annualized Manipulation-Proof Performance Measure (Goetzmann, Ingersoll, Spiegel, Welch 2007)
// Exact formula used by predicted-stocks-week-01 scorer (gamma = 10, 252 NYSE trading days/year).

import type { StrategyConfig, WindowSplit } from './types.ts';

export function computeMppm(
  returns: readonly number[],
  rfDaily = 0.00016984127,
  gamma = 10,
  periodsPerYear = 252,
): number {
  if (returns.length === 0) return 0;
  let sumG = 0;
  for (const r of returns) {
    if (!Number.isFinite(r) || 1 + r <= 0) {
      return -100;
    }
    sumG += Math.pow((1 + r) / (1 + rfDaily), 1 - gamma);
  }
  return (periodsPerYear / (1 - gamma)) * Math.log(sumG / returns.length);
}

export interface MppmProjection {
  readonly mppmGamma10: number;
  readonly dailyReturns: readonly number[];
  readonly currentDayOpenEquity: number;
}

/**
 * Projects full 5-day MPPM(gamma=10) assuming all remaining future splits after `currentDay` are 0
 * and `currentDay` closes right now at `liveEquity`.
 */
export function projectFiveDayMppm(
  config: StrategyConfig,
  splits: readonly WindowSplit[],
  liveEquity: number,
  currentDay: string,
  fallbackOpenEquity: number,
): MppmProjection {
  const splitByDay = new Map<string, WindowSplit>();
  for (const s of splits) {
    splitByDay.set(s.day, s);
  }

  let runningCloseEquity = 100000;
  let currentDayOpenEquity = fallbackOpenEquity > 0 ? fallbackOpenEquity : 100000;
  const dailyReturns: number[] = [];

  for (const day of config.allRaceDays) {
    const split = splitByDay.get(day);
    if (day < currentDay) {
      if (split) {
        dailyReturns.push(split.ret);
        if (split.closeEquity > 0) runningCloseEquity = split.closeEquity;
      } else {
        dailyReturns.push(0);
      }
    } else if (day === currentDay) {
      if (split && split.openEquity > 0) {
        currentDayOpenEquity = split.openEquity;
      } else if (runningCloseEquity > 0) {
        currentDayOpenEquity = runningCloseEquity;
      }
      const liveRet = currentDayOpenEquity > 0 ? liveEquity / currentDayOpenEquity - 1 : 0;
      dailyReturns.push(liveRet);
    } else {
      // Any future split after currentDay is assumed flat (0%) for conservative lock projection.
      dailyReturns.push(0);
    }
  }

  const mppmGamma10 = computeMppm(
    dailyReturns,
    config.riskFreeDaily,
    config.mppmGamma,
    config.tradingDaysPerYear,
  );

  return {
    mppmGamma10,
    dailyReturns,
    currentDayOpenEquity,
  };
}
