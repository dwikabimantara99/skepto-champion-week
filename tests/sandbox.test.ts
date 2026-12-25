import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const MAIN_TS = resolve('main.ts');

test('main.ts copies PREDICTED.json deterministically with mode 0644 from read-only /bot dir', () => {
  const base = mkdtempSync(join(tmpdir(), 'skepto-sandbox-test-'));
  const botDir = join(base, 'bot');
  const out1 = join(base, 'out1');
  const out2 = join(base, 'out2');

  try {
    const sample = JSON.stringify(
      {
        handle: 'skepto-champion-week',
        order: { client_order_id: 'mf1:774fa7yvsd3kxls3wiggsqr5lgvjjztds2t4tlpv', symbol: 'BTC-USD' },
        receipt: { order_id: 'ord_test', signature: 'sig_test' },
      },
      null,
      2,
    ) + '\n';

    const srcFile = join(botDir, 'PREDICTED.json');
    execFileSync(process.execPath, ['-e', `require('fs').mkdirSync(${JSON.stringify(botDir)}, {recursive:true})`]);
    writeFileSync(srcFile, sample, { mode: 0o444 });
    chmodSync(srcFile, 0o444);

    // Run twice with relative CLI path "main.ts" to verify entry invocation works under both relative and absolute paths
    execFileSync(process.execPath, ['main.ts'], {
      cwd: resolve('.'),
      env: { ...process.env, MAKEFUN_BOT_DIR: botDir, MAKEFUN_OUTPUT_DIR: out1 },
    });
    execFileSync(process.execPath, [MAIN_TS], {
      cwd: tmpdir(),
      env: { ...process.env, MAKEFUN_BOT_DIR: botDir, MAKEFUN_OUTPUT_DIR: out2 },
    });

    const b1 = readFileSync(join(out1, 'PREDICTED.json'));
    const b2 = readFileSync(join(out2, 'PREDICTED.json'));
    assert.equal(Buffer.compare(b1, b2), 0, 'two sandbox runs must be byte-identical');
    assert.equal(b1.toString('utf8'), sample);

    const st = statSync(join(out1, 'PREDICTED.json'));
    // On POSIX mode & 0o777 === 0o644; on Windows readable/writable check
    if (process.platform !== 'win32') {
      assert.equal(st.mode & 0o777, 0o644);
    } else {
      assert.ok((st.mode & 0o444) === 0o444);
    }
  } finally {
    try {
      chmodSync(join(botDir, 'PREDICTED.json'), 0o644);
    } catch {
      // ignore
    }
    rmSync(base, { recursive: true, force: true });
  }
});
