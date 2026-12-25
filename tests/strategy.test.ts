import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeBindNonce } from '../src/bind.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { validateQuote } from '../src/marketData.ts';
import { computeMppm, projectFiveDayMppm } from '../src/mppm.ts';
import {
  acquireLock,
  allocateClientOrderId,
  createInitialState,
  loadState,
  reconcileSeqFromOrders,
  saveStateAtomic,
} from '../src/stateStore.ts';
import { evaluateTick } from '../src/strategy.ts';
import type { AccountSnapshot, MarketQuote, PositionSnapshot, WindowSnapshot } from '../src/types.ts';

function makeAccount(overrides: Partial<AccountSnapshot> = {}): AccountSnapshot {
  return {
    equity: 100000,
    cash: 100000,
    buyingPower: 200000,
    longMarketValue: 0,
    shortMarketValue: 0,
    maintenanceRequirement: 0,
    seq: 1,
    asOf: '2026-12-28T14:35:00Z',
    ...overrides,
  };
}

function makeQuotes(nowMs: number, prices = { SOXL: 38.77, NVDL: 11.67, MSTU: 5.63 }): Map<string, MarketQuote> {
  const map = new Map<string, MarketQuote>();
  for (const [symbol, price] of Object.entries(prices)) {
    map.set(symbol, { symbol, price, quoteTimeMs: nowMs - 15_000, source: 'yahoo_q1' });
  }
  return map;
}

test('MPPM(gamma=10) matches verified predicted.gg reference values', () => {
  // Verified against #1 lantern-ladder-b00 (29.6597) and #2 cerise-mooring (16.6417)
  const m1 = computeMppm([0.084671578003, 0.188616494008]);
  const m2 = computeMppm([0, 0.288485919676]);
  assert.ok(Math.abs(m1 - 29.6597) < 0.001, `expected 29.6597, got ${m1}`);
  assert.ok(Math.abs(m2 - 16.6417) < 0.001, `expected 16.6417, got ${m2}`);
  // Ruin split returns exact -100 floor
  assert.equal(computeMppm([0, 0, -1.0, 0, 0]), -100);
});

test('Bind nonce matches deterministic RFC 4648 lowercase base32 spec', () => {
  const nonce = computeBindNonce(
    'predicted-stocks-week-01',
    '01a2739e-d052-758c-a5a1-c76b954129e7',
    'agt_whnykhh6py3isl64773mfdy7te',
  );
  assert.equal(nonce, 'mf1:774fa7yvsd3kxls3wiggsqr5lgvjjztds2t4tlpv');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
});

test('Yahoo quote stale guard rejects quotes older than 180s and jumps > 25%', () => {
  const nowMs = Date.parse('2026-12-28T15:00:00Z');
  const fresh = validateQuote(
    { symbol: 'SOXL', price: 39.0, quoteTimeMs: nowMs - 120_000, source: 'yahoo_q1' },
    nowMs,
    180,
    38.77,
    0.25,
  );
  assert.equal(fresh.ok, true);

  const stale = validateQuote(
    { symbol: 'SOXL', price: 39.0, quoteTimeMs: nowMs - 181_000, source: 'yahoo_q1' },
    nowMs,
    180,
    38.77,
    0.25,
  );
  assert.equal(stale.ok, false);
  assert.match(stale.reason ?? '', /stale_quote/);

  const jumped = validateQuote(
    { symbol: 'SOXL', price: 60.0, quoteTimeMs: nowMs - 10_000, source: 'yahoo_q1' },
    nowMs,
    180,
    38.77,
    0.25,
  );
  assert.equal(jumped.ok, false);
  assert.match(jumped.reason ?? '', /jump_guard/);
});

test('Staggered 40/30/30 entry respects <=20% equity tranche cap and >=65s cooldown', () => {
  const t1 = Date.parse('2026-12-28T14:35:00Z');
  const state = createInitialState('deadbeef', 1000);
  const d1 = evaluateTick({
    nowMs: t1,
    config: DEFAULT_CONFIG,
    account: makeAccount(),
    positions: [],
    quotes: makeQuotes(t1),
    windowSnapshot: null,
    state,
  });

  assert.equal(d1.phase, 'ENTRY_STAGGERED');
  assert.equal(d1.intents.length, 3);
  // Stage 1 = 40% of 1.5x = 0.60x gross: SOXL=27k (capped at 20k!), NVDL=15k, MSTU=18k
  const bySym = new Map(d1.intents.map((i) => [i.symbol, i]));
  assert.equal(bySym.get('SOXL')?.notionalUsd, 20000);
  assert.equal(bySym.get('NVDL')?.notionalUsd, 15000);
  assert.equal(bySym.get('MSTU')?.notionalUsd, 18000);

  // Immediately 60s later (< 65s cooldown) -> zero orders
  state.lastOrderTsBySymbol = { SOXL: t1, NVDL: t1, MSTU: t1 };
  const dCool = evaluateTick({
    nowMs: t1 + 60_000,
    config: DEFAULT_CONFIG,
    account: makeAccount(),
    positions: [],
    quotes: makeQuotes(t1 + 60_000),
    windowSnapshot: null,
    state,
  });
  assert.equal(dCool.intents.length, 0);
});

test('Anti-liquidation breaker fires strictly when equity/gross < 0.38 and never uses intraday stop-loss', () => {
  const t = Date.parse('2026-12-29T16:00:00Z');
  const state = createInitialState('deadbeef', 1000);
  state.entryCompleted = true;

  // Normal -15% drawdown day: equity 77.5k, gross 127.5k -> ratio = 0.608 (>= 0.38) -> HOLD (no stop-loss!)
  const holdPositions: PositionSnapshot[] = [
    { symbol: 'SOXL', assetClass: 'stock', qty: 1500, qtyRaw: '1500', avgCost: 45, markPrice: 38.25, markedAt: new Date(t).toISOString(), marketValue: 57375 },
    { symbol: 'NVDL', assetClass: 'stock', qty: 2800, qtyRaw: '2800', avgCost: 13, markPrice: 11.38, markedAt: new Date(t).toISOString(), marketValue: 31864 },
    { symbol: 'MSTU', assetClass: 'stock', qty: 6800, qtyRaw: '6800', avgCost: 6.5, markPrice: 5.62, markedAt: new Date(t).toISOString(), marketValue: 38216 },
  ];
  const dHold = evaluateTick({
    nowMs: t,
    config: DEFAULT_CONFIG,
    account: makeAccount({ equity: 77500, longMarketValue: 127455 }),
    positions: holdPositions,
    quotes: makeQuotes(t),
    windowSnapshot: null,
    state,
  });
  assert.equal(dHold.phase, 'HOLD_OVERNIGHT');
  assert.equal(dHold.intents.length, 0);

  // Extreme crash: equity 36k, gross 100k -> ratio = 0.36 (< 0.38) -> ANTI_LIQ_DELEVER!
  const crashPositions: PositionSnapshot[] = [
    { symbol: 'SOXL', assetClass: 'stock', qty: 1500, qtyRaw: '1500', avgCost: 45, markPrice: 30, markedAt: new Date(t).toISOString(), marketValue: 45000 },
    { symbol: 'NVDL', assetClass: 'stock', qty: 2500, qtyRaw: '2500', avgCost: 15, markPrice: 10, markedAt: new Date(t).toISOString(), marketValue: 25000 },
    { symbol: 'MSTU', assetClass: 'stock', qty: 6000, qtyRaw: '6000', avgCost: 7.5, markPrice: 5, markedAt: new Date(t).toISOString(), marketValue: 30000 },
  ];
  const dBreak = evaluateTick({
    nowMs: t,
    config: DEFAULT_CONFIG,
    account: makeAccount({ equity: 36000, longMarketValue: 100000 }),
    positions: crashPositions,
    quotes: makeQuotes(t),
    windowSnapshot: null,
    state,
  });
  assert.equal(dBreak.phase, 'ANTI_LIQ_DELEVER');
  assert.equal(dBreak.statePatch.breakerLatchedDay, '2026-12-29');
  assert.equal(dBreak.intents.length, 3);
  for (const intent of dBreak.intents) {
    assert.equal(intent.side, 'sell');
    assert.equal(intent.reason, 'anti_liq_delever');
  }
});

test('Pre-FOMC champion lock triggers at Dec 30 18:45 UTC ONLY when projected MPPM >= 9.5', () => {
  const tPreFomc = Date.parse('2026-12-30T18:45:00Z');
  const positions: PositionSnapshot[] = [
    { symbol: 'SOXL', assetClass: 'stock', qty: 1000, qtyRaw: '1000', avgCost: 40, markPrice: 52, markedAt: new Date(tPreFomc).toISOString(), marketValue: 52000 },
  ];

  // Strong champion path: Dec 28 +9%, Dec 29 +9%, Dec 30 live +9% -> MPPM > 10.8 >= 9.5 -> LOCK FLATTEN!
  const winChamp: WindowSnapshot = {
    splits: [
      { day: '2026-12-23', openEquity: 100000, closeEquity: 100000, ret: 0, rf: 0.00016984127, fills: 0 },
      { day: '2026-12-24', openEquity: 100000, closeEquity: 100000, ret: 0, rf: 0.00016984127, fills: 0 },
      { day: '2026-12-28', openEquity: 100000, closeEquity: 109000, ret: 0.09, rf: 0.00016984127, fills: 10 },
      { day: '2026-12-29', openEquity: 109000, closeEquity: 118810, ret: 0.09, rf: 0.00016984127, fills: 0 },
    ],
    windowFills: 10,
    ordersAccepted: 11,
    taggedOrders: 10,
    outOfClassFills: 0,
    liquidations: 0,
  };
  const liveEqChamp = 118810 * 1.09;
  const proj = projectFiveDayMppm(DEFAULT_CONFIG, winChamp.splits, liveEqChamp, '2026-12-30', 118810);
  assert.ok(proj.mppmGamma10 >= 9.5, `expected >= 9.5, got ${proj.mppmGamma10}`);

  const state1 = createInitialState('deadbeef', 1000);
  state1.entryCompleted = true;
  const dLock = evaluateTick({
    nowMs: tPreFomc,
    config: DEFAULT_CONFIG,
    account: makeAccount({ equity: liveEqChamp, longMarketValue: 52000 }),
    positions,
    quotes: makeQuotes(tPreFomc),
    windowSnapshot: winChamp,
    state: state1,
  });
  assert.equal(dLock.phase, 'PRE_FOMC_LOCK_FLATTEN');
  assert.equal(dLock.statePatch.preFomcLocked, true);
  assert.equal(dLock.intents.length, 1);
  assert.equal(dLock.intents[0].side, 'sell');

  // Below threshold path: Dec 28 +3%, Dec 29 +3%, Dec 30 live +3% -> MPPM ~4.19 < 9.5 -> RIDE!
  const winRide: WindowSnapshot = {
    ...winChamp,
    splits: [
      { day: '2026-12-23', openEquity: 100000, closeEquity: 100000, ret: 0, rf: 0.00016984127, fills: 0 },
      { day: '2026-12-24', openEquity: 100000, closeEquity: 100000, ret: 0, rf: 0.00016984127, fills: 0 },
      { day: '2026-12-28', openEquity: 100000, closeEquity: 103000, ret: 0.03, rf: 0.00016984127, fills: 10 },
      { day: '2026-12-29', openEquity: 103000, closeEquity: 106090, ret: 0.03, rf: 0.00016984127, fills: 0 },
    ],
  };
  const state2 = createInitialState('deadbeef', 1000);
  state2.entryCompleted = true;
  const dRide = evaluateTick({
    nowMs: tPreFomc,
    config: DEFAULT_CONFIG,
    account: makeAccount({ equity: 106090 * 1.03, longMarketValue: 155000 }),
    positions,
    quotes: makeQuotes(tPreFomc),
    windowSnapshot: winRide,
    state: state2,
  });
  assert.equal(dRide.phase, 'HOLD_OVERNIGHT');
  assert.equal(dRide.intents.length, 0);
});

test('Mandatory final flatten runs Dec 30 20:30 UTC (Dec 31 03:30 WIB) using server positions even without quotes', () => {
  const tFinal = Date.parse('2026-12-30T20:35:00Z');
  const state = createInitialState('deadbeef', 1000);
  state.entryCompleted = true;
  const positions: PositionSnapshot[] = [
    { symbol: 'SOXL', assetClass: 'stock', qty: 400.123456, qtyRaw: '400.123456', avgCost: 40, markPrice: 41, markedAt: null, marketValue: 16405 },
  ];
  const dFlatten = evaluateTick({
    nowMs: tFinal,
    config: DEFAULT_CONFIG,
    account: makeAccount({ equity: 110000, longMarketValue: 16405 }),
    positions,
    quotes: new Map(), // zero external quotes!
    windowSnapshot: null,
    state,
  });
  assert.equal(dFlatten.phase, 'FINAL_FLATTEN');
  assert.equal(dFlatten.intents.length, 1);
  assert.equal(dFlatten.intents[0].qtyExact, '400.123456');

  // Once server reports empty positions -> FINAL_FLATTEN_CONFIRMED
  const dDone = evaluateTick({
    nowMs: tFinal + 120_000,
    config: DEFAULT_CONFIG,
    account: makeAccount({ equity: 110000, longMarketValue: 0 }),
    positions: [],
    quotes: new Map(),
    windowSnapshot: null,
    state,
  });
  assert.equal(dDone.phase, 'FINAL_FLATTEN_CONFIRMED');
  assert.equal(dDone.statePatch.finalFlattenConfirmed, true);
});

test('Atomic state store, lockfile, and monotonic order ledger reconciliation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'skepto-state-test-'));
  try {
    const statePath = join(dir, 'bot-state.json');
    const lockPath = `${statePath}.lock`;
    const release = acquireLock(lockPath);
    assert.throws(() => acquireLock(lockPath));
    release();

    const state = createInitialState('1234abcd', 1000);
    const id1 = allocateClientOrderId(state);
    assert.equal(id1.clientOrderId, 'mf1.1234abcd.1000');
    saveStateAtomic(statePath, state, '2026-12-28T14:35:00Z');

    const reloaded = loadState(statePath, '1234abcd', 1000);
    assert.equal(reloaded.nextSeq, 1001);
    const next = reconcileSeqFromOrders(reloaded, [
      { id: 'ord_1', clientOrderId: 'mf1.1234abcd.1014', symbol: 'SOXL', side: 'buy', status: 'filled' },
      { id: 'ord_2', clientOrderId: 'mf1:bindnonce', symbol: 'BTC-USD', side: 'buy', status: 'accepted' },
    ]);
    assert.equal(next, 1015);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Working open-order guard skips duplicate orders, ignores BTC-USD bind, and respects buying power cap', () => {
  const t = Date.parse('2026-12-28T14:35:00Z');
  const state = createInitialState('deadbeef', 1000);
  const d = evaluateTick({
    nowMs: t,
    config: DEFAULT_CONFIG,
    account: makeAccount({ equity: 100000, buyingPower: 25000 }),
    positions: [],
    openOrders: [
      { id: 'ord_bind', clientOrderId: 'mf1:774fa7yvsd3kxls3wiggsqr5lgvjjztds2t4tlpv', symbol: 'BTC-USD', side: 'buy', status: 'accepted' },
      { id: 'ord_soxl', clientOrderId: 'mf1.deadbeef.1000', symbol: 'SOXL', side: 'buy', status: 'accepted' },
    ],
    quotes: makeQuotes(t),
    windowSnapshot: null,
    state,
  });

  // SOXL skipped due to open working order; remaining 95% of $25k BP = $23,750
  // NVDL gets $15,000, MSTU capped to remaining $8,750 (never exceeds buying power)
  assert.equal(d.intents.length, 2);
  const bySym = new Map(d.intents.map((i) => [i.symbol, i]));
  assert.equal(bySym.has('SOXL'), false);
  assert.equal(bySym.get('NVDL')?.notionalUsd, 15000);
  assert.equal(bySym.get('MSTU')?.notionalUsd, 8750);
  assert.ok(d.notes.includes('working_order_skip_entry:SOXL'));
});

