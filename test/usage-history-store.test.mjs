import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createUsageHistoryStore } from '../agy-capsule/sidecars/agy_capsule/usage_history_store.mjs';
import { createUsageHistory, summarizeUsage } from '../agy-capsule/sidecars/agy_capsule/usage_history.mjs';
import { createUsageLifecycle } from '../agy-capsule/sidecars/agy_capsule/usage_lifecycle.mjs';
import { DEFAULT_SETTINGS } from '../agy-capsule/sidecars/agy_capsule/settings.mjs';
import { createPresentation } from '../agy-capsule/sidecars/agy_capsule/ui.mjs';
import { createUsagePresentation } from '../agy-capsule/sidecars/agy_capsule/usage_ui.mjs';

const vi = value => { let n = BigInt(value); const bytes = []; while (n >= 128n) { bytes.push(Number(n & 127n) | 128); n >>= 7n; } return Buffer.from([...bytes, Number(n)]); };
const integer = (field, n) => Buffer.concat([vi(field * 8), vi(n)]);
const message = (field, data) => Buffer.concat([vi(field * 8 + 2), vi(data.length), data]);
const text = (field, value) => message(field, Buffer.from(value));
const stamp = (field, seconds) => message(field, integer(1, seconds));
const generation = ({ startedAt = 0, usage = [], names = [], steps = [] }) => Buffer.concat([
  message(1, Buffer.concat([message(4, Buffer.concat(usage)), ...(startedAt ? [message(9, stamp(4, startedAt))] : []), ...names])),
  ...steps,
]);
const noon = (month, day) => new Date(2026, month - 1, day, 12).getTime();

function tempDir(t, prefix = 'agy-uh-store-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const closers = [];
  t.after(() => {
    for (const close of closers) { try { close(); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, track: store => { closers.push(() => store.close()); return store; } };
}

function writeConversationDb(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    rows.forEach((row, i) => insert.run(i, row));
  } finally {
    db.close();
  }
}

test('usage history store preserves deleted conversations, skips unchanged files across restarts, and stays off by default', async t => {
  const { dir, track } = tempDir(t);
  const convDir = join(dir, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const storeFile = join(dir, 'usage-history.sqlite');
  const fileA = join(convDir, 'conv-a.db');
  const fileB = join(convDir, 'conv-b.db');
  writeFileSync(fileA, 'a');
  writeFileSync(fileB, 'b');

  const records = new Map([
    [fileA, [
      { at: noon(11, 10), id: 'r1:resp-a', model: 'Gemini Neon', uncached: 100, cacheRead: 400, cacheWrite: 50, output: 20 },
      { at: noon(11, 10), id: '', model: 'Gemini Neon', uncached: 30, cacheRead: 0, cacheWrite: 0, output: 10 },
    ]],
    [fileB, [
      { at: noon(11, 11), id: 'r1:resp-b', model: 'Claude Sonnet 5.5', uncached: 200, cacheRead: 800, cacheWrite: 0, output: 40 },
    ]],
  ]);
  let reads = 0;
  const readRequests = path => { reads++; return records.get(path) || []; };

  let persistent = false;
  const store = track(createUsageHistoryStore({ filePath: storeFile }));
  const history = createUsageHistory({
    directories: [convDir],
    readRequests,
    store,
    isPersistent: () => persistent,
    pause: async () => {},
  });

  // Default off: never creates SQLite file
  const offSnap = await history.read();
  assert.equal(existsSync(storeFile), false, 'disabled persistence must not create usage-history.sqlite');
  assert.equal(offSnap.days.length, 2);

  // Enable persistence: creates SQLite file and records both conversations
  persistent = true;
  reads = 0;
  const onSnap = await history.read();
  assert.equal(existsSync(storeFile), true);
  assert.equal(reads, 2);
  assert.deepEqual(onSnap.days.map(d => d.date), ['2026-11-10', '2026-11-11']);
  assert.equal(onSnap.days[0].requests, 2);
  assert.equal(onSnap.days[0].uncached, 130);
  assert.equal(onSnap.days[1].uncached, 200);

  // Rescan without changes does not duplicate no-ID rows or re-read unchanged files
  reads = 0;
  const rescan = await history.read();
  assert.equal(reads, 0);
  assert.equal(rescan.days[0].requests, 2);
  assert.equal(rescan.days[0].uncached, 130);

  // Delete conv-a.db: persisted history keeps conv-a's counts!
  rmSync(fileA);
  const afterDelete = await history.read();
  assert.deepEqual(afterDelete.days.map(d => d.date), ['2026-11-10', '2026-11-11']);
  assert.equal(afterDelete.days[0].uncached, 130);
  assert.equal(afterDelete.days[1].uncached, 200);

  // Cold restart with a brand-new store & history: still keeps deleted conv-a and skips unchanged conv-b!
  history.clear();
  const store2 = track(createUsageHistoryStore({ filePath: storeFile }));
  reads = 0;
  const history2 = createUsageHistory({
    directories: [convDir],
    readRequests,
    store: store2,
    isPersistent: () => true,
    pause: async () => {},
  });
  const afterRestart = await history2.read();
  assert.equal(reads, 0, 'unchanged conv-b should be skipped on cold restart via scanned_files');
  assert.deepEqual(afterRestart.days.map(d => d.date), ['2026-11-10', '2026-11-11']);
  assert.equal(afterRestart.days[0].uncached, 130);

  // Toggling persistence off keeps the file on disk and reverts to live .db-only view
  persistent = false;
  const reverted = await history.read();
  assert.equal(existsSync(storeFile), true);
  assert.deepEqual(reverted.days.map(d => d.date), ['2026-11-11'], 'off mode shows only live conv-b');

  // Clearing removes archived conv-a; next persistent scan re-imports surviving conv-b
  const clearRes = store2.clear();
  assert.deepEqual(clearRes, { ok: true, cleared: true });
  history2.clear();
  reads = 0;
  const afterClear = await history2.read();
  assert.equal(reads, 1, 'surviving conv-b is re-imported after clear');
  assert.deepEqual(afterClear.days.map(d => d.date), ['2026-11-11']);
});

test('usage history store matches summarizeUsage deduplication and tie-breaking regardless of insertion order', t => {
  const { dir, track } = tempDir(t);
  const reqsA = [
    { at: noon(10, 11), id: 'r1:dup', model: 'Gemini', uncached: 100, cacheRead: 0, cacheWrite: 0, output: 20, source: 'b.db' },
    { at: noon(10, 11), id: 'r1:tie', model: 'Claude', uncached: 50, cacheRead: 0, cacheWrite: 0, output: 10, source: 'a.db' },
    { at: null, id: 'r1:undated-dup', model: '', uncached: 40, cacheRead: 0, cacheWrite: 0, output: 0, source: '0.db' },
    { at: null, id: '', model: 'Gemini', uncached: 7, cacheRead: 0, cacheWrite: 0, output: 0 },
  ];
  const reqsB = [
    { at: noon(10, 11), id: 'r1:dup', model: 'Gemini', uncached: 100, cacheRead: 0, cacheWrite: 0, output: 60, source: 'a.db' },
    { at: noon(10, 10), id: 'r1:tie', model: 'Gemini', uncached: 50, cacheRead: 0, cacheWrite: 0, output: 10, source: 'z.db' },
    { at: noon(10, 9), id: 'r1:undated-dup', model: 'Gemini', uncached: 40, cacheRead: 0, cacheWrite: 0, output: 0, source: 'z.db' },
  ];
  const expected = summarizeUsage([...reqsA, ...reqsB]);

  const s1 = track(createUsageHistoryStore({ filePath: join(dir, 'order1.sqlite') }));
  const s2 = track(createUsageHistoryStore({ filePath: join(dir, 'order2.sqlite') }));

  s1.recordFile('/p/a.db', 'k1', reqsA);
  s1.recordFile('/p/b.db', 'k2', reqsB);
  s2.recordFile('/p/b.db', 'k2', reqsB);
  s2.recordFile('/p/a.db', 'k1', reqsA);

  assert.deepEqual(s1.summarize(), expected);
  assert.deepEqual(s2.summarize(), expected);
});

test('usage history store discards torn mid-read writes and prevents stale cross-process writers from undoing clear', async t => {
  const { dir, track } = tempDir(t);
  const convDir = join(dir, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const storeFile = join(dir, 'usage-history.sqlite');
  const tornDb = join(convDir, 'torn.db');
  writeFileSync(tornDb, 'v1');

  const store = track(createUsageHistoryStore({ filePath: storeFile }));
  const history = createUsageHistory({
    directories: [convDir],
    readRequests: path => {
      writeFileSync(path, 'v2-changed-mid-read');
      utimesSync(path, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
      return [{ at: noon(10, 12), id: 'r1:torn', model: 'Gemini', uncached: 999, cacheRead: 0, cacheWrite: 0, output: 0 }];
    },
    store,
    isPersistent: () => true,
    pause: async () => {},
  });

  const snap = await history.read();
  assert.equal(snap.unread, 1);
  assert.deepEqual(snap.days, [], 'torn mid-read writes must not be persisted');

  // Cross-process clear protection: writer A fetches clearToken before writer B clears
  const writerA = track(createUsageHistoryStore({ filePath: storeFile }));
  const writerB = track(createUsageHistoryStore({ filePath: storeFile }));

  writerA.recordFile('/p/old.db', 'k1', [{ at: noon(10, 12), id: 'r1:old', model: 'Gemini', uncached: 50, cacheRead: 0, cacheWrite: 0, output: 0 }]);
  assert.equal(writerB.summarize().days[0].uncached, 50, 'writerB sees writerA commits via data_version');

  const staleToken = writerA.clearToken();
  assert.deepEqual(writerB.clear(), { ok: true, cleared: true });
  const staleRes = writerA.recordFile('/p/old.db', 'k2', [{ at: noon(10, 12), id: 'r1:old', model: 'Gemini', uncached: 50, cacheRead: 0, cacheWrite: 0, output: 0 }], { expectedClearToken: staleToken });
  assert.equal(staleRes.stale, true);
  assert.deepEqual(writerB.summarize().days, [], 'stale buffered write cannot resurrect cleared archive');
});

test('usage history store quarantines corrupt SQLite files and rebuilds cleanly', t => {
  const { dir, track } = tempDir(t);
  const storeFile = join(dir, 'usage-history.sqlite');
  writeFileSync(storeFile, 'definitely-not-a-sqlite-database');

  const store = track(createUsageHistoryStore({ filePath: storeFile, now: () => 1700000000000 }));

  store.recordFile('/p/ok.db', 'k1', [{ at: noon(12, 1), id: 'r1:ok', model: 'Gemini', uncached: 123, cacheRead: 0, cacheWrite: 0, output: 7 }]);
  assert.equal(store.summarize().days[0].uncached, 123);
  const files = readdirSync(dir);
  assert.ok(files.includes('usage-history.sqlite.corrupt.1700000000000'), 'corrupt file should be quarantined with timestamp');
});

test('usage lifecycle invalidate clears cached launch snapshot and prevents stale scan commit', async () => {
  let resolveRead;
  const history = {
    cleared: 0,
    clear() { this.cleared++; },
    read() { return new Promise(resolve => { resolveRead = resolve; }); },
  };
  const lifecycle = createUsageLifecycle({ history });
  lifecycle.sync({ showUsageCapsule: true });
  lifecycle.refresh();
  assert.equal(lifecycle.launch.scanning, true);
  lifecycle.invalidate();
  assert.equal(history.cleared, 1);
  assert.equal(lifecycle.launch.scanning, false);
  resolveRead({ days: [{ date: '2026-12-01', requests: 1, uncached: 10, cacheRead: 0, cacheWrite: 0, output: 0, models: [] }], undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, unread: 0 });
  await Promise.resolve();
  assert.equal(lifecycle.launch.data, null, 'invalidated scan must not repopulate launch cache');
});

test('server wires persistUsageHistory, POST /api/usage-history clear, i18n, and survives deleted .db files', async t => {
  const { dir: home } = tempDir(t, 'agy-uh-server-');
  const convDir = join(home, '.gemini', 'antigravity', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const db1 = join(convDir, 'chat-1.db');
  const db2 = join(convDir, 'chat-2.db');
  const ts1 = Math.floor(noon(12, 10) / 1000);
  const ts2 = Math.floor(noon(12, 11) / 1000);
  writeConversationDb(db1, [
    generation({ startedAt: ts1, names: [text(21, 'Gemini Neon')], usage: [integer(2, 500), integer(3, 100), integer(6, 1), text(11, 'resp-1')] }),
  ]);
  writeConversationDb(db2, [
    generation({ startedAt: ts2, names: [text(21, 'Claude Sonnet 5.5')], usage: [integer(2, 300), integer(3, 50), integer(6, 2), text(11, 'resp-2')] }),
  ]);

  const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const { startPanel, inspectUsage, UI_HTML } = await import('../agy-capsule/sidecars/agy_capsule/server.mjs?usage-history-store-test');
  const routes = new Map();
  class SidecarApp {
    api(path, fn, method = 'POST') { routes.set(method + ' ' + path, fn); }
    page() {}
    run() {}
  }
  await startPanel(() => ({ SidecarApp }), { ANTIGRAVITY_SIDECAR_UI_TOKEN: 'fixture' });

  assert.equal(DEFAULT_SETTINGS.persistUsageHistory, false);
  assert.ok(routes.has('POST /api/usage-history'));
  assert.ok(UI_HTML.includes('data-setting-card="persistUsageHistory"'));
  assert.ok(UI_HTML.includes('data-uh-clear'));
  assert.equal(UI_HTML.includes('id="setting-usage-history-clear"'), false, 'Clear button lives in Statistics header, not Settings');

  const ui = createPresentation();
  for (const locale of ['en', 'zh-CN', 'zh-TW']) {
    for (const key of ['persistUsageHistory', 'persistUsageHistoryTip']) {
      assert.ok(ui.dictionaries[locale][key], `missing ${locale}.${key}`);
    }
  }
  const usageUi = createUsagePresentation(ui.formatTokens, ui.escapeHtml);
  const sampleData = { days: [{ date: '2026-12-10', requests: 1, uncached: 500, cacheRead: 0, cacheWrite: 0, output: 100, models: [{ name: 'Gemini Neon', requests: 1, uncached: 500, cacheRead: 0, cacheWrite: 0, output: 100 }] }], undated: { requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, unread: 0 };
  const actOff = usageUi.activityHtml(sampleData, { today: '2026-12-10', language: 'en' });
  assert.equal(actOff.includes('data-uh-clear'), false);
  const actOn = usageUi.activityHtml(sampleData, { today: '2026-12-10', language: 'en', canClear: true, confirmClear: true, clearError: true, persistent: true });
  assert.ok(actOn.includes('data-uh-clear') && actOn.includes('data-qh-confirm="true"') && actOn.includes('role="alert"'));
  assert.ok(actOn.includes('usage-history.sqlite'), 'persisted scope tooltip reflects SQLite archive');
  const modFallback = usageUi.modelsHtml(sampleData, { today: '2026-12-10', language: 'zh-CN', canClear: true, persistent: true });
  assert.ok(modFallback.includes('data-uh-clear') && modFallback.includes('清空'));

  const settingsRoute = routes.get('POST /api/settings');
  const usageHistoryRoute = routes.get('POST /api/usage-history');
  const storeFile = join(home, '.gemini', 'config', 'agy-capsule', 'usage-history.sqlite');

  // Default off: reading usage does not create usage-history.sqlite
  settingsRoute({ showUsageSidebar: true, showUsageActivity: true });
  const liveInitial = await inspectUsage();
  assert.equal(liveInitial.enabled, true);
  assert.equal(liveInitial.days.length, 2);
  assert.equal(existsSync(storeFile), false);

  // Enable persistence: creates usage-history.sqlite and preserves chat-1 after deletion
  const updated = settingsRoute({ persistUsageHistory: true });
  assert.equal(updated.persistUsageHistory, true);
  assert.deepEqual(usageHistoryRoute({}), { enabled: true });
  const persisted = await inspectUsage();
  assert.equal(existsSync(storeFile), true);
  assert.equal(persisted.days.length, 2);

  rmSync(db1);
  const afterDelete = await inspectUsage();
  assert.deepEqual(afterDelete.days.map(d => d.date), ['2026-12-10', '2026-12-11']);
  assert.equal(afterDelete.days[0].uncached, 500);

  // Turning off keeps the file on disk and reverts to surviving chat-2 only
  settingsRoute({ persistUsageHistory: false });
  const offAfterDelete = await inspectUsage();
  assert.equal(existsSync(storeFile), true);
  assert.deepEqual(offAfterDelete.days.map(d => d.date), ['2026-12-11']);

  // Turning back on restores archived chat-1
  settingsRoute({ persistUsageHistory: true });
  const backOn = await inspectUsage();
  assert.deepEqual(backOn.days.map(d => d.date), ['2026-12-10', '2026-12-11']);

  // Clear removes archived chat-1; surviving chat-2 is re-imported
  const cleared = usageHistoryRoute({ action: 'clear' });
  assert.deepEqual(cleared, { ok: true, cleared: true, enabled: true });
  const afterClear = await inspectUsage();
  assert.deepEqual(afterClear.days.map(d => d.date), ['2026-12-11']);

  // Clear failure propagates ok: false, cleared: false
  settingsRoute({ persistUsageHistory: false });
  rmSync(storeFile, { force: true });
  for (const suffix of ['-wal', '-shm']) rmSync(storeFile + suffix, { force: true });
  mkdirSync(storeFile);
  const failed = usageHistoryRoute({ action: 'clear' });
  assert.deepEqual(failed, { ok: false, cleared: false, error: 'clear_failed', enabled: false });
});
