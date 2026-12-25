// Stateless 1-minute cron entrypoint for Skepto Champion Week (predicted-stocks-week-01).
// Reconciles server account/positions/orders -> fetches Yahoo Finance quotes (180s stale guard)
// -> evaluates deterministic strategy -> dispatches <= 1 tagged market order per symbol -> saves state atomically.
//
// Required env vars (keep in VM local .env, NEVER commit):
//   CT_API_KEY              predicted.gg agent Bearer key
//   RACE_COMMIT8            first 8 hex chars of frozen submitted git commit SHA
// Optional env vars:
//   PREDICTED_API_URL       default "https://api.predicted.gg"
//   PREDICTED_AGENT_HANDLE  default "skepto-champion-week"
//   STATE_FILE              default "./state/bot-state.json"
//   DRY_RUN                 set "1" to run full cycle without placing orders

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.ts';
import { fetchFreshQuote } from './marketData.ts';
import { PredictedClient } from './predictedClient.ts';
import type { PlaceOrderPayload } from './predictedClient.ts';
import {
  acquireLock,
  allocateClientOrderId,
  appendLedger,
  loadState,
  reconcileSeqFromOrders,
  saveStateAtomic,
} from './stateStore.ts';
import { evaluateTick } from './strategy.ts';
import type { MarketQuote, PositionSnapshot } from './types.ts';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;

function requiredEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

export async function runTick(): Promise<void> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const config = loadConfig(process.env);
  const baseUrl =
    process.env.PREDICTED_API_URL?.trim() ||
    process.env.CT_API_URL?.trim() ||
    'https://api.predicted.gg';
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 lowercase hex characters');
  }
  const dryRun = process.env.DRY_RUN === '1';
  const statePath = resolve(process.env.STATE_FILE?.trim() || './state/bot-state.json');
  const lockPath = `${statePath}.lock`;

  const releaseLock = acquireLock(lockPath, nowMs);
  try {
    const state = loadState(statePath, commit8, config.startingOrderSeq);
    const client = new PredictedClient(baseUrl, apiKey);

    // 1) Reconcile live truth from server
    const [account, positions, recentOrders, windowSnapshot] = await Promise.all([
      client.getAccount(),
      client.getPositions(),
      client.listOrders(100),
      client.getWindowSnapshot(
        config.agentHandle,
        config.raceWindowFromUtc,
        config.raceWindowToUtc,
      ),
    ]);

    reconcileSeqFromOrders(state, recentOrders, config.startingOrderSeq);

    // Track first observed equity of each active session day as fallback open equity
    const posBySymbol = new Map<string, PositionSnapshot>();
    for (const p of positions) {
      if (p.assetClass === 'stock') posBySymbol.set(p.symbol, p);
    }

    // 2) Fetch external Yahoo Finance quotes with 180s stale guard
    const quotes = new Map<string, MarketQuote>();
    const quoteWarnings: string[] = [];
    const quoteResults = await Promise.all(
      config.basket.map(async (alloc) => {
        const res = await fetchFreshQuote(
          alloc.symbol,
          nowMs,
          config.quoteMaxAgeSec,
          state.lastGoodPriceBySymbol[alloc.symbol],
          config.quoteMaxJumpFrac,
          posBySymbol.get(alloc.symbol),
        );
        return { symbol: alloc.symbol, res };
      }),
    );

    for (const { symbol, res } of quoteResults) {
      if (res.ok && res.quote) {
        quotes.set(symbol, res.quote);
        state.lastGoodPriceBySymbol[symbol] = res.quote.price;
      } else if (res.reason) {
        quoteWarnings.push(res.reason);
      }
    }

    // 3) Evaluate deterministic strategy decision
    const decision = evaluateTick({
      nowMs,
      config,
      account,
      positions,
      openOrders: recentOrders,
      quotes,
      windowSnapshot,
      state,
    });

    if (decision.sessionDay && state.sessionOpenEquityByDay[decision.sessionDay] === undefined) {
      const splitMatch = windowSnapshot?.splits.find((s) => s.day === decision.sessionDay);
      state.sessionOpenEquityByDay[decision.sessionDay] =
        splitMatch && splitMatch.openEquity > 0 ? splitMatch.openEquity : account.equity;
    }

    // Apply state latches from strategy
    if (decision.statePatch.entryCompleted !== undefined) {
      state.entryCompleted = decision.statePatch.entryCompleted;
    }
    if (decision.statePatch.breakerLatchedDay !== undefined) {
      state.breakerLatchedDay = decision.statePatch.breakerLatchedDay;
    }
    if (decision.statePatch.preFomcLocked !== undefined) {
      state.preFomcLocked = decision.statePatch.preFomcLocked;
    }
    if (decision.statePatch.finalFlattenConfirmed !== undefined) {
      state.finalFlattenConfirmed = decision.statePatch.finalFlattenConfirmed;
    }

    // 4) Execute order intents (<= 1 per symbol per tick, regular hours market order)
    const executed: Array<Record<string, unknown>> = [];
    for (const intent of decision.intents) {
      if (dryRun) {
        executed.push({
          dryRun: true,
          symbol: intent.symbol,
          side: intent.side,
          notionalUsd: intent.notionalUsd,
          qtyExact: intent.qtyExact,
          reason: intent.reason,
        });
        continue;
      }

      const { seq, clientOrderId } = allocateClientOrderId(state);
      const payload: PlaceOrderPayload =
        intent.side === 'buy' && intent.notionalUsd !== null
          ? {
              client_order_id: clientOrderId,
              symbol: intent.symbol,
              asset_class: 'stock',
              side: 'buy',
              type: 'market',
              time_in_force: 'day',
              extended_hours: false,
              notional: intent.notionalUsd.toFixed(2),
            }
          : {
              client_order_id: clientOrderId,
              symbol: intent.symbol,
              asset_class: 'stock',
              side: intent.side,
              type: 'market',
              time_in_force: 'day',
              extended_hours: false,
              qty: intent.qtyExact ?? '0',
            };

      // Persist incremented sequence & cooldown timestamp before dispatch to survive crash safely
      state.lastOrderTsBySymbol[intent.symbol] = nowMs;
      saveStateAtomic(statePath, state, nowIso);

      try {
        const resp = await client.placeOrder(payload);
        const orderId = resp.receipt?.order_id ?? resp.order?.id ?? null;
        const status = resp.order?.status ?? 'accepted';
        appendLedger(state, {
          clientOrderId,
          seq,
          symbol: intent.symbol,
          side: intent.side,
          notional: payload.notional ?? null,
          qty: payload.qty ?? null,
          reason: intent.reason,
          timestampUtc: nowIso,
          orderId,
          status,
        });
        executed.push({
          clientOrderId,
          orderId,
          symbol: intent.symbol,
          side: intent.side,
          notional: payload.notional ?? null,
          qty: payload.qty ?? null,
          status,
          reason: intent.reason,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendLedger(state, {
          clientOrderId,
          seq,
          symbol: intent.symbol,
          side: intent.side,
          notional: payload.notional ?? null,
          qty: payload.qty ?? null,
          reason: intent.reason,
          timestampUtc: nowIso,
          orderId: null,
          status: `error:${msg.slice(0, 120)}`,
        });
        executed.push({
          clientOrderId,
          symbol: intent.symbol,
          side: intent.side,
          error: msg.slice(0, 200),
          reason: intent.reason,
        });
      }
    }

    saveStateAtomic(statePath, state, nowIso);

    const summary = {
      ts: nowIso,
      dryRun,
      phase: decision.phase,
      sessionDay: decision.sessionDay,
      equity: Number(account.equity.toFixed(2)),
      grossMarketValue: Number(decision.grossMarketValue.toFixed(2)),
      grossLeverage: Number(decision.grossLeverage.toFixed(3)),
      marginEquityRatio:
        decision.marginEquityRatio !== null ? Number(decision.marginEquityRatio.toFixed(4)) : null,
      projectedMppm10:
        decision.projectedMppm10 !== null ? Number(decision.projectedMppm10.toFixed(3)) : null,
      windowFills: windowSnapshot?.windowFills ?? null,
      taggedShare:
        windowSnapshot && windowSnapshot.ordersAccepted > 0
          ? Number((windowSnapshot.taggedOrders / windowSnapshot.ordersAccepted).toFixed(3))
          : null,
      nextSeq: state.nextSeq,
      executed,
      notes: decision.notes,
      quoteWarnings,
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } finally {
    releaseLock();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runTick().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), fatal: msg })}\n`);
    process.exit(1);
  });
}
