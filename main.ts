// Offline deterministic sandbox entrypoint for make.fun predicted-stocks-week-01 (Node 22, stdlib only).
// Reads PREDICTED.json from the read-only repository mount (/bot) and writes a fresh 0644 copy to /output/PREDICTED.json.
// Never uses copyFileSync (which can inherit 0444 read-only mode) and never modifies /output directory permissions.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_BIND_BYTES = 16384;

function resolveBotDir(): string {
  const envDir = process.env.MAKEFUN_BOT_DIR?.trim();
  if (envDir) return envDir;
  return dirname(fileURLToPath(import.meta.url));
}

function resolveOutputDir(): string {
  const envDir = process.env.MAKEFUN_OUTPUT_DIR?.trim();
  if (envDir) return envDir;
  return '/output';
}

function validateBindPayload(raw: Buffer): void {
  if (raw.byteLength === 0 || raw.byteLength > MAX_BIND_BYTES) {
    throw new Error(`PREDICTED.json size out of bounds: ${raw.byteLength} bytes`);
  }
  const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('PREDICTED.json must be a JSON object');
  }
  if (typeof parsed.handle !== 'string' || parsed.handle.trim().length === 0) {
    throw new Error('PREDICTED.json missing required string field "handle"');
  }
  if (!parsed.order || typeof parsed.order !== 'object') {
    throw new Error('PREDICTED.json missing required object field "order"');
  }
  const order = parsed.order as Record<string, unknown>;
  if (typeof order.client_order_id !== 'string' || !order.client_order_id.startsWith('mf1:')) {
    throw new Error('PREDICTED.json order.client_order_id must carry mf1: bind nonce');
  }
  if (!parsed.receipt || typeof parsed.receipt !== 'object') {
    throw new Error('PREDICTED.json missing required object field "receipt"');
  }
}

export function copyBindReceipt(botDir = resolveBotDir(), outputDir = resolveOutputDir()): string {
  const srcPath = join(botDir, 'PREDICTED.json');
  const dstPath = join(outputDir, 'PREDICTED.json');

  const rawBytes = readFileSync(srcPath);
  validateBindPayload(rawBytes);

  if (!existsSync(outputDir)) {
    mkdirSync(outputDir, { recursive: true, mode: 0o755 });
  }

  writeFileSync(dstPath, rawBytes, { mode: 0o644 });
  chmodSync(dstPath, 0o644);
  return dstPath;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    copyBindReceipt();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`main.ts failed: ${msg}\n`);
    process.exit(1);
  }
}
