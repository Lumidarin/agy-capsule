import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createUsageHistoryStore } from '../agy-capsule/sidecars/agy_capsule/usage_history_store.mjs';

const noon = new Date(2026, 11, 15, 12).getTime();

// Holds an active BEGIN IMMEDIATE write transaction on usage-history.sqlite until parent
// writes the resume sentinel (or kills the process with SIGKILL).
const locker = `
  import { existsSync, writeFileSync } from 'node:fs';
  import { DatabaseSync } from 'node:sqlite';
  const [dbPath, ready, resume, atMs] = process.argv.slice(1);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const db = new DatabaseSync(dbPath, { timeout: 3000 });
  db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL;');
  db.exec('BEGIN IMMEDIATE');
  db.prepare(\`
    INSERT OR REPLACE INTO requests (req_key, at_ms, model, uncached, cache_read, cache_write, output, tie_source, tie_row)
    VALUES ('i:child-lock-test', ?, 'Gemini Neon', 777, 0, 0, 23, 'child.db', 0)
  \`).run(Number(atMs));
  writeFileSync(ready, '');
  const deadline = Date.now() + 8000;
  while (!existsSync(resume)) {
    if (Date.now() >= deadline) {
      db.exec('ROLLBACK');
      db.close();
      throw new Error('Parent did not release child writer');
    }
    Atomics.wait(gate, 0, 0, 5);
  }
  db.exec('COMMIT');
  db.close();
`;

async function waitForFile(path) {
  const deadline = Date.now() + 6000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('Child writer did not acquire write lock');
    await delay(10);
  }
}

for (const crash of [false, true]) {
  test(`clear serializes with a separate process writer (killed: ${crash})`, { timeout: 15000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-uh-lock-'));
    const filePath = join(dir, 'usage-history.sqlite');
    const ready = join(dir, 'writer-ready');
    const resume = join(dir, 'writer-resume');
    const store = createUsageHistoryStore({ filePath });
    store.recordFile('/p/parent.db', 'k1', [
      { at: noon, id: 'r1:parent', model: 'Gemini Neon', uncached: 500, cacheRead: 0, cacheWrite: 0, output: 50 },
    ]);

    const child = spawn(process.execPath, ['--input-type=module', '--eval', locker,
      filePath, ready, resume, String(noon)], { windowsHide: true, stdio: 'inherit' });
    const exited = new Promise(resolve => {
      child.once('error', error => resolve({ error }));
      child.once('close', (code, signal) => resolve({ code, signal }));
    });

    try {
      await waitForFile(ready);
      const busyClear = store.clear();
      assert.deepEqual(busyClear, { ok: false, cleared: false, error: 'clear_failed' },
        'clear must fail fast without acknowledging while another process holds the write lock');
      assert.equal(store.summarize().days[0].uncached, 500, 'busy clear leaves committed data readable under WAL');

      if (crash) child.kill('SIGKILL');
      else writeFileSync(resume, '');

      const result = await exited;
      assert.ifError(result.error);
      if (crash) assert.ok(result.signal || result.code !== 0, 'writer terminated abruptly before commit');
      else assert.equal(result.code, 0);

      if (!crash) {
        assert.equal(store.summarize().days[0].uncached, 1277, 'parent sees child commit via data_version');
      }

      const retryClear = store.clear();
      assert.deepEqual(retryClear, { ok: true, cleared: true }, 'retry clears cleanly once writer finishes or crashes');
      assert.deepEqual(store.summarize().days, []);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
