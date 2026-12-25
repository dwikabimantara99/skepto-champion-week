// Bind-by-receipt helper for predicted-stocks-week-01 (Node 22 stdlib only).
// Computes deterministic mf1:<40-char lowercase RFC 4648 base32> bind nonce,
// places one 24/7 resting BTC-USD $1 GTC limit buy order, and writes PREDICTED.json at repo root.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PredictedClient } from './predictedClient.ts';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function encodeLowerBase32(bytes: Uint8Array): string {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

export function computeBindNonce(
  competitionSlug: string,
  makefunAccountId: string,
  predictedAgentId: string,
): string {
  const preimage = `makefun predicted bind v1\n${competitionSlug}\n${makefunAccountId}\n${predictedAgentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeLowerBase32(digest).slice(0, 40)}`;
}

function requiredEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function runBind(): Promise<void> {
  const baseUrl =
    process.env.PREDICTED_API_URL?.trim() ||
    process.env.CT_API_URL?.trim() ||
    'https://api.predicted.gg';
  const apiKey = requiredEnv('CT_API_KEY');
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-stocks-week-01';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || './PREDICTED.json');

  const nonce = computeBindNonce(slug, accountId, agentId);
  const client = new PredictedClient(baseUrl, apiKey);
  const accepted = await client.placeOrder({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  });

  if (!accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: missing order or receipt');
  }

  const doc = {
    handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 });
  process.stdout.write(`Wrote PREDICTED.json for @${handle} (nonce=${nonce}) to ${outPath}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runBind().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`bind.ts failed: ${msg}\n`);
    process.exit(1);
  });
}
