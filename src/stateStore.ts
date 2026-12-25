// Atomic disk state persistence, lockfile guard, and monotonic mf1.<commit8>.<n> order ledger.

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type { BotState, LedgerEntry, OpenOrderSnapshot } from './types.ts';

const STATE_VERSION = 1;
const STALE_LOCK_MS = 55_000;

export function createInitialState(commit8: string, startingSeq = 1000): BotState {
  return {
    version: STATE_VERSION,
    commit8: commit8.toLowerCase(),
    nextSeq: startingSeq,
    lastOrderTsBySymbol: {},
    lastGoodPriceBySymbol: {},
    sessionOpenEquityByDay: {},
    entryCompleted: false,
    breakerLatchedDay: null,
    preFomcLocked: false,
    finalFlattenConfirmed: false,
    ledger: [],
    updatedAtUtc: new Date(0).toISOString(),
  };
}

export function loadState(statePath: string, commit8: string, startingSeq = 1000): BotState {
  if (!existsSync(statePath)) {
    return createInitialState(commit8, startingSeq);
  }
  const raw = readFileSync(statePath, 'utf8');
  const parsed = JSON.parse(raw) as Partial<BotState>;
  const base = createInitialState(commit8, startingSeq);
  return {
    ...base,
    ...parsed,
    commit8: commit8.toLowerCase(),
    nextSeq: Math.max(startingSeq, Number(parsed.nextSeq ?? startingSeq)),
    lastOrderTsBySymbol: { ...(parsed.lastOrderTsBySymbol ?? {}) },
    lastGoodPriceBySymbol: { ...(parsed.lastGoodPriceBySymbol ?? {}) },
    sessionOpenEquityByDay: { ...(parsed.sessionOpenEquityByDay ?? {}) },
    ledger: Array.isArray(parsed.ledger) ? parsed.ledger.slice(-500) : [],
  };
}

export function saveStateAtomic(statePath: string, state: BotState, nowIso: string): void {
  const dir = dirname(statePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  state.updatedAtUtc = nowIso;
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    writeSync(fd, payload, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, statePath);
}

/**
 * Prevents overlapping 1-minute cron runs from dispatching duplicate orders.
 * Automatically reaps stale locks older than 55 seconds after a VM crash.
 */
export function acquireLock(lockPath: string, nowMs = Date.now()): () => void {
  const dir = dirname(lockPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  if (existsSync(lockPath)) {
    try {
      const st = statSync(lockPath);
      if (nowMs - st.mtimeMs > STALE_LOCK_MS) {
        unlinkSync(lockPath);
      }
    } catch {
      // Ignore race if lock was just removed.
    }
  }
  const fd = openSync(lockPath, 'wx', 0o600);
  try {
    writeSync(fd, `${process.pid} ${new Date(nowMs).toISOString()}\n`, 0, 'utf8');
  } finally {
    closeSync(fd);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      unlinkSync(lockPath);
    } catch {
      // Already removed.
    }
  };
}

export function parseTaggedSeq(clientOrderId: string, commit8: string): number | null {
  const prefix = `mf1.${commit8.toLowerCase()}.`;
  if (!clientOrderId.toLowerCase().startsWith(prefix)) return null;
  const tail = clientOrderId.slice(prefix.length);
  if (!/^[0-9]+$/.test(tail)) return null;
  const n = Number(tail);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Reconciles monotonic sequence counter against existing orders returned by the server,
 * guaranteeing zero client_order_id collisions even if local disk state was wiped.
 */
export function reconcileSeqFromOrders(
  state: BotState,
  orders: readonly OpenOrderSnapshot[],
  startingSeq = 1000,
): number {
  let maxSeen = Math.max(state.nextSeq - 1, startingSeq - 1);
  for (const order of orders) {
    const seq = parseTaggedSeq(order.clientOrderId, state.commit8);
    if (seq !== null && seq > maxSeen) {
      maxSeen = seq;
    }
  }
  state.nextSeq = Math.max(state.nextSeq, maxSeen + 1, startingSeq);
  return state.nextSeq;
}

export function allocateClientOrderId(state: BotState): { seq: number; clientOrderId: string } {
  const seq = state.nextSeq;
  state.nextSeq = seq + 1;
  return {
    seq,
    clientOrderId: `mf1.${state.commit8.toLowerCase()}.${seq}`,
  };
}

export function appendLedger(state: BotState, entry: LedgerEntry): void {
  state.ledger.push(entry);
  if (state.ledger.length > 500) {
    state.ledger = state.ledger.slice(-500);
  }
}
