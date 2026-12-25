// External market quote fetcher (Yahoo Finance v8 chart API) with strict 180s stale guard
// and jump sanity checks. Zero third-party dependencies (Node 22 native fetch).

import type { MarketQuote, PositionSnapshot, QuoteCheckResult } from './types.ts';

const YAHOO_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'] as const;
const FETCH_TIMEOUT_MS = 8000;

interface YahooChartResponse {
  chart?: {
    result?: Array<{
      meta?: {
        regularMarketPrice?: number;
        regularMarketTime?: number;
      };
      timestamp?: number[];
      indicators?: {
        quote?: Array<{
          close?: Array<number | null>;
        }>;
      };
    }>;
  };
}

export function validateQuote(
  quote: MarketQuote,
  nowMs: number,
  maxAgeSec: number,
  lastGoodPrice: number | undefined,
  maxJumpFrac: number,
): QuoteCheckResult {
  if (!Number.isFinite(quote.price) || quote.price <= 0) {
    return { ok: false, quote: null, reason: `invalid_price:${quote.symbol}` };
  }
  const ageSec = (nowMs - quote.quoteTimeMs) / 1000;
  if (!Number.isFinite(ageSec) || ageSec > maxAgeSec) {
    return {
      ok: false,
      quote: null,
      reason: `stale_quote:${quote.symbol}:age=${Math.round(ageSec)}s>max=${maxAgeSec}s`,
    };
  }
  if (ageSec < -120) {
    return { ok: false, quote: null, reason: `future_quote:${quote.symbol}` };
  }
  if (lastGoodPrice !== undefined && lastGoodPrice > 0) {
    const jump = Math.abs(quote.price - lastGoodPrice) / lastGoodPrice;
    if (jump > maxJumpFrac) {
      return {
        ok: false,
        quote: null,
        reason: `jump_guard:${quote.symbol}:jump=${(jump * 100).toFixed(1)}%`,
      };
    }
  }
  return { ok: true, quote, reason: null };
}

async function fetchFromYahooHost(host: string, symbol: string): Promise<MarketQuote | null> {
  const url = `${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1m`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        accept: 'application/json',
        'user-agent': 'Mozilla/5.0 (compatible; skepto-champion-week/1.0)',
      },
    });
    if (!res.ok) return null;
    const doc = (await res.json()) as YahooChartResponse;
    const first = doc.chart?.result?.[0];
    if (!first) return null;

    const metaPrice = first.meta?.regularMarketPrice;
    const metaTimeSec = first.meta?.regularMarketTime;
    if (
      typeof metaPrice === 'number' &&
      Number.isFinite(metaPrice) &&
      metaPrice > 0 &&
      typeof metaTimeSec === 'number' &&
      Number.isFinite(metaTimeSec) &&
      metaTimeSec > 0
    ) {
      return {
        symbol,
        price: metaPrice,
        quoteTimeMs: metaTimeSec * 1000,
        source: host.includes('query1') ? 'yahoo_q1' : 'yahoo_q2',
      };
    }

    const timestamps = first.timestamp ?? [];
    const closes = first.indicators?.quote?.[0]?.close ?? [];
    for (let i = Math.min(timestamps.length, closes.length) - 1; i >= 0; i--) {
      const c = closes[i];
      const t = timestamps[i];
      if (typeof c === 'number' && Number.isFinite(c) && c > 0 && typeof t === 'number' && t > 0) {
        return {
          symbol,
          price: c,
          quoteTimeMs: t * 1000,
          source: host.includes('query1') ? 'yahoo_q1_bar' : 'yahoo_q2_bar',
        };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchFreshQuote(
  symbol: string,
  nowMs: number,
  maxAgeSec: number,
  lastGoodPrice: number | undefined,
  maxJumpFrac: number,
  positionFallback?: PositionSnapshot,
): Promise<QuoteCheckResult> {
  let lastReason = `fetch_failed:${symbol}`;
  for (const host of YAHOO_HOSTS) {
    const q = await fetchFromYahooHost(host, symbol);
    if (!q) continue;
    const checked = validateQuote(q, nowMs, maxAgeSec, lastGoodPrice, maxJumpFrac);
    if (checked.ok) return checked;
    lastReason = checked.reason ?? lastReason;
  }

  // Fallback to server position mark_price if position is open and mark is fresh.
  if (
    positionFallback &&
    positionFallback.markPrice !== null &&
    positionFallback.markedAt !== null
  ) {
    const markedMs = Date.parse(positionFallback.markedAt);
    if (Number.isFinite(markedMs)) {
      const fallbackQuote: MarketQuote = {
        symbol,
        price: positionFallback.markPrice,
        quoteTimeMs: markedMs,
        source: 'predicted_mark',
      };
      const checked = validateQuote(fallbackQuote, nowMs, maxAgeSec, lastGoodPrice, maxJumpFrac);
      if (checked.ok) return checked;
      lastReason = checked.reason ?? lastReason;
    }
  }

  return { ok: false, quote: null, reason: lastReason };
}
