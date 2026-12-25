// REST client for https://api.predicted.gg (Node 22 native fetch, zero third-party deps).
// Never logs Authorization headers or API keys.

import type {
  AccountSnapshot,
  OpenOrderSnapshot,
  PositionSnapshot,
  WindowSnapshot,
  WindowSplit,
} from './types.ts';

const REQUEST_TIMEOUT_MS = 12_000;

export interface PlaceOrderPayload {
  readonly client_order_id: string;
  readonly symbol: string;
  readonly asset_class: 'stock' | 'crypto';
  readonly side: 'buy' | 'sell';
  readonly type: 'market' | 'limit';
  readonly time_in_force: 'day' | 'gtc';
  readonly extended_hours?: boolean;
  readonly notional?: string;
  readonly qty?: string;
  readonly limit_price?: string;
}

export interface PlaceOrderResponse {
  readonly order?: {
    readonly id?: string;
    readonly status?: string;
    readonly filled_qty?: string;
    readonly client_order_id?: string;
  };
  readonly receipt?: {
    readonly order_id?: string;
    readonly client_order_id?: string;
    readonly signature?: string;
  };
}

export class PredictedClient {
  readonly baseUrl: string;
  readonly #apiKey: string;

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.#apiKey = apiKey;
  }

  async #requestJson<T>(
    path: string,
    init: { method?: 'GET' | 'POST'; body?: string; auth?: boolean } = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    if (init.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    if (init.auth !== false) {
      headers.authorization = `Bearer ${this.#apiKey}`;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
      try {
        const res = await fetch(url, {
          method: init.method ?? 'GET',
          headers,
          body: init.body,
          signal: ctrl.signal,
        });
        const text = await res.text();
        if ((res.status === 429 || res.status === 503) && attempt === 0) {
          const retryAfter = Math.min(8, Math.max(1, Number(res.headers.get('retry-after') ?? '2')));
          await new Promise((r) => setTimeout(r, retryAfter * 1000));
          continue;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
        }
        return JSON.parse(text) as T;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(`Request exhausted retries: ${path}`);
  }

  async getAccount(): Promise<AccountSnapshot> {
    const doc = await this.#requestJson<Record<string, unknown>>('/v1/account');
    return {
      equity: Number(doc.equity ?? 0),
      cash: Number(doc.cash ?? 0),
      buyingPower: Number(doc.buying_power ?? 0),
      longMarketValue: Number(doc.long_market_value ?? 0),
      shortMarketValue: Number(doc.short_market_value ?? 0),
      maintenanceRequirement: Number(doc.maintenance_requirement ?? 0),
      seq: Number(doc.seq ?? 0),
      asOf: String(doc.as_of ?? new Date().toISOString()),
    };
  }

  async getPositions(): Promise<PositionSnapshot[]> {
    const doc = await this.#requestJson<{ items?: Array<Record<string, unknown>> }>('/v1/positions');
    const items = Array.isArray(doc.items) ? doc.items : [];
    return items.map((item) => {
      const qtyRaw = String(item.qty ?? '0');
      const markRaw = item.mark_price;
      const mvRaw = item.market_value;
      return {
        symbol: String(item.symbol ?? ''),
        assetClass: String(item.asset_class ?? 'stock'),
        qty: Number(qtyRaw),
        qtyRaw,
        avgCost: Number(item.avg_cost ?? 0),
        markPrice: markRaw != null ? Number(markRaw) : null,
        markedAt: item.marked_at != null ? String(item.marked_at) : null,
        marketValue: mvRaw != null ? Number(mvRaw) : null,
      };
    });
  }

  async listOrders(limit = 100): Promise<OpenOrderSnapshot[]> {
    const doc = await this.#requestJson<{ items?: Array<Record<string, unknown>> }>(
      `/v1/orders?limit=${limit}`,
    );
    const items = Array.isArray(doc.items) ? doc.items : [];
    return items.map((o) => ({
      id: String(o.id ?? ''),
      clientOrderId: String(o.client_order_id ?? ''),
      symbol: String(o.symbol ?? ''),
      side: String(o.side ?? ''),
      status: String(o.status ?? ''),
    }));
  }

  async placeOrder(payload: PlaceOrderPayload): Promise<PlaceOrderResponse> {
    return this.#requestJson<PlaceOrderResponse>('/v1/orders', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async getWindowSnapshot(
    handle: string,
    fromUtc: string,
    toUtc: string,
  ): Promise<WindowSnapshot | null> {
    try {
      const qs = new URLSearchParams({ from: fromUtc, to: toUtc, class: 'stock' });
      const doc = await this.#requestJson<Record<string, unknown>>(
        `/v1/agents/${encodeURIComponent(handle)}/window?${qs.toString()}`,
        { auth: false },
      );
      const rawSplits = Array.isArray(doc.splits)
        ? (doc.splits as Array<Record<string, unknown>>)
        : [];
      const splits: WindowSplit[] = rawSplits.map((s) => ({
        day: String(s.day ?? ''),
        openEquity: Number(s.open_equity ?? 100000),
        closeEquity: Number(s.close_equity ?? 100000),
        ret: Number(s.return ?? 0),
        rf: Number(s.rf ?? 0.00016984127),
        fills: Number(s.fills ?? 0),
      }));
      const gates = (doc.gates as Record<string, unknown> | undefined) ?? {};
      return {
        splits,
        windowFills: Number(gates.window_fills ?? 0),
        ordersAccepted: Number(gates.orders_accepted ?? 0),
        taggedOrders: Number(gates.tagged_orders ?? 0),
        outOfClassFills: Number(gates.out_of_class_fills ?? 0),
        liquidations: Number(gates.liquidations ?? 0),
      };
    } catch {
      return null;
    }
  }
}
