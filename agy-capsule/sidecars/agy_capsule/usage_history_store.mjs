import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const USAGE_HISTORY_SCHEMA_VERSION = 1;
const BUSY_TIMEOUT_MS = 3000;
const CLEAR_BUSY_TIMEOUT_MS = 150;
const CORRUPT_RE = /SQLITE_CORRUPT|SQLITE_NOTADB|file is not a database|malformed/i;

const pad = value => String(value).padStart(2, '0');
const byKey = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);
const emptyBucket = () => ({ requests: 0, uncached: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function localDay(epochMs) {
  const date = new Date(epochMs);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function hashHex(value, length = 32) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, length);
}

function sanitizeCount(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function sanitizeAt(value) {
  return Number.isSafeInteger(value) ? value : null;
}

export const usageHistoryPath = () => join(homedir(), '.gemini', 'config', 'agy-capsule', 'usage-history.sqlite');

export function fileIdForPath(path) {
  return hashHex(path, 24);
}

export function requestKeyFor(request, fileId, rowIndex) {
  const id = typeof request?.id === 'string' ? request.id : '';
  if (id) return 'i:' + hashHex(id, 32);
  return 'u:' + hashHex(`${fileId}\0${rowIndex}`, 32);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS scanned_files (
  file_id TEXT PRIMARY KEY,
  stamp_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
  req_key TEXT PRIMARY KEY,
  at_ms INTEGER,
  model TEXT NOT NULL,
  uncached INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  output INTEGER NOT NULL,
  tie_source TEXT NOT NULL,
  tie_row INTEGER NOT NULL
);
`;

// Mirrors usage_history.mjs preferRequest/wins tie-breaking:
// fullest total tokens -> dated over undated -> earlier start time -> named model -> source/row order.
const UPSERT_REQUEST_SQL = `
INSERT INTO requests (req_key, at_ms, model, uncached, cache_read, cache_write, output, tie_source, tie_row)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(req_key) DO UPDATE SET
  at_ms = excluded.at_ms,
  model = excluded.model,
  uncached = excluded.uncached,
  cache_read = excluded.cache_read,
  cache_write = excluded.cache_write,
  output = excluded.output,
  tie_source = excluded.tie_source,
  tie_row = excluded.tie_row
WHERE
  (excluded.uncached + excluded.cache_read + excluded.cache_write + excluded.output)
    > (requests.uncached + requests.cache_read + requests.cache_write + requests.output)
  OR (
    (excluded.uncached + excluded.cache_read + excluded.cache_write + excluded.output)
      = (requests.uncached + requests.cache_read + requests.cache_write + requests.output)
    AND (
      (excluded.at_ms IS NOT NULL AND requests.at_ms IS NULL)
      OR (excluded.at_ms IS NOT NULL AND requests.at_ms IS NOT NULL AND excluded.at_ms < requests.at_ms)
      OR (
        ((excluded.at_ms IS NULL AND requests.at_ms IS NULL) OR excluded.at_ms = requests.at_ms)
        AND (
          (excluded.model != '' AND requests.model = '')
          OR (excluded.model != '' AND requests.model != '' AND excluded.model < requests.model)
          OR (
            excluded.model = requests.model
            AND (
              excluded.tie_source < requests.tie_source
              OR (excluded.tie_source = requests.tie_source AND excluded.tie_row < requests.tie_row)
            )
          )
        )
      )
    )
  )
`;

function removeSidecarWal(filePath) {
  for (const suffix of ['-wal', '-shm']) {
    try { unlinkSync(filePath + suffix); } catch {}
  }
}

export function createUsageHistoryStore({ filePath = usageHistoryPath(), now = Date.now } = {}) {
  let db = null;
  let stmts = null;
  let writeSeq = 0;
  let cachedSummaryKey = '';
  let cachedSummary = null;
  let cachedStampsKey = '';
  let cachedStamps = null;

  function resetCaches() {
    cachedSummaryKey = '';
    cachedSummary = null;
    cachedStampsKey = '';
    cachedStamps = null;
  }

  function close() {
    stmts = null;
    if (db) {
      try { db.close(); } catch {}
      db = null;
    }
    resetCaches();
  }

  function quarantineCorrupt() {
    close();
    const corruptPath = `${filePath}.corrupt.${now()}`;
    try { renameSync(filePath, corruptPath); } catch {}
    removeSidecarWal(filePath);
  }

  function openDatabase() {
    mkdirSync(dirname(filePath), { recursive: true });
    const handle = new DatabaseSync(filePath, { timeout: BUSY_TIMEOUT_MS });
    try { chmodSync(filePath, 0o600); } catch {}
    try {
      handle.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
      handle.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      handle.exec(SCHEMA_SQL);
      handle.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(USAGE_HISTORY_SCHEMA_VERSION));
      handle.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('clear_token', '')").run();
      return handle;
    } catch (error) {
      try { handle.close(); } catch {}
      throw error;
    }
  }

  function ensureOpen() {
    if (db) return db;
    try {
      db = openDatabase();
    } catch (error) {
      if (!CORRUPT_RE.test(String(error?.message || error))) throw error;
      quarantineCorrupt();
      db = openDatabase();
    }
    stmts = {
      dataVersion: db.prepare('PRAGMA data_version'),
      getClearToken: db.prepare("SELECT value FROM meta WHERE key = 'clear_token'"),
      setClearToken: db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('clear_token', ?)"),
      allStamps: db.prepare('SELECT file_id, stamp_key FROM scanned_files'),
      upsertStamp: db.prepare('INSERT OR REPLACE INTO scanned_files (file_id, stamp_key) VALUES (?, ?)'),
      deleteStamp: db.prepare('DELETE FROM scanned_files WHERE file_id = ?'),
      upsertRequest: db.prepare(UPSERT_REQUEST_SQL),
      allRequests: db.prepare('SELECT at_ms, model, uncached, cache_read, cache_write, output FROM requests'),
      clearRequests: db.prepare('DELETE FROM requests'),
      clearStamps: db.prepare('DELETE FROM scanned_files'),
    };
    resetCaches();
    return db;
  }

  function runWithRecovery(fn) {
    try {
      ensureOpen();
      return fn();
    } catch (error) {
      if (!CORRUPT_RE.test(String(error?.message || error))) throw error;
      quarantineCorrupt();
      ensureOpen();
      return fn();
    }
  }

  function versionKey() {
    const dv = stmts.dataVersion.get()?.data_version ?? 0;
    return `${dv}:${writeSeq}`;
  }

  function clearToken() {
    return runWithRecovery(() => stmts.getClearToken.get()?.value ?? '');
  }

  function readStamps() {
    return runWithRecovery(() => {
      const key = versionKey();
      if (cachedStamps && cachedStampsKey === key) return cachedStamps;
      const map = new Map();
      for (const row of stmts.allStamps.all()) map.set(row.file_id, row.stamp_key);
      cachedStamps = map;
      cachedStampsKey = key;
      return map;
    });
  }

  function recordFile(path, stampKey, requests, { expectedClearToken = null } = {}) {
    return runWithRecovery(() => {
      const fileId = fileIdForPath(path);
      const fallbackSource = basename(path) || fileId;
      db.exec('BEGIN IMMEDIATE');
      try {
        if (expectedClearToken !== null) {
          const currentToken = stmts.getClearToken.get()?.value ?? '';
          if (currentToken !== expectedClearToken) {
            db.exec('ROLLBACK');
            resetCaches();
            return { stale: true, recorded: 0 };
          }
        }
        let recorded = 0;
        for (let i = 0; i < requests.length; i++) {
          const r = requests[i];
          if (!r) continue;
          const uncached = sanitizeCount(r.uncached);
          const cacheRead = sanitizeCount(r.cacheRead);
          const cacheWrite = sanitizeCount(r.cacheWrite);
          const output = sanitizeCount(r.output);
          if (!(uncached || cacheRead || cacheWrite || output)) continue;
          const reqKey = requestKeyFor(r, fileId, i);
          const atMs = sanitizeAt(r.at);
          const model = typeof r.model === 'string' ? r.model : '';
          const tieSource = typeof r.source === 'string' && r.source ? r.source : fallbackSource;
          stmts.upsertRequest.run(reqKey, atMs, model, uncached, cacheRead, cacheWrite, output, tieSource, i);
          recorded++;
        }
        stmts.upsertStamp.run(fileId, String(stampKey));
        db.exec('COMMIT');
        writeSeq++;
        cachedSummaryKey = '';
        cachedSummary = null;
        if (cachedStamps) {
          cachedStamps.set(fileId, String(stampKey));
          cachedStampsKey = versionKey();
        }
        return { stale: false, recorded };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    });
  }

  function pruneMissingFiles(presentFileIds) {
    return runWithRecovery(() => {
      const stamps = readStamps();
      const missing = [];
      for (const fileId of stamps.keys()) {
        if (!presentFileIds.has(fileId)) missing.push(fileId);
      }
      if (!missing.length) return 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const fileId of missing) stmts.deleteStamp.run(fileId);
        db.exec('COMMIT');
        writeSeq++;
        if (cachedStamps) {
          for (const fileId of missing) cachedStamps.delete(fileId);
          cachedStampsKey = versionKey();
        }
        return missing.length;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    });
  }

  function summarize(zone = timezone()) {
    return runWithRecovery(() => {
      const key = `${versionKey()}:${zone}`;
      if (cachedSummary && cachedSummaryKey === key) return cachedSummary;
      const days = new Map();
      const undated = emptyBucket();
      const add = (bucket, row) => {
        bucket.requests++;
        bucket.uncached += row.uncached;
        bucket.cacheRead += row.cache_read;
        bucket.cacheWrite += row.cache_write;
        bucket.output += row.output;
      };
      for (const row of stmts.allRequests.all()) {
        if (row.at_ms === null) {
          add(undated, row);
          continue;
        }
        const date = localDay(row.at_ms);
        let day = days.get(date);
        if (!day) days.set(date, day = { total: emptyBucket(), models: new Map() });
        add(day.total, row);
        const model = row.model || '';
        let modelBucket = day.models.get(model);
        if (!modelBucket) day.models.set(model, modelBucket = emptyBucket());
        add(modelBucket, row);
      }
      cachedSummary = {
        days: [...days].sort(byKey).map(([date, day]) => ({
          date,
          ...day.total,
          models: [...day.models].sort(byKey).map(([name, bucket]) => ({ name, ...bucket })),
        })),
        undated,
      };
      cachedSummaryKey = key;
      return cachedSummary;
    });
  }

  function clear() {
    try {
      if (!db && !existsSync(filePath)) {
        resetCaches();
        return { ok: true, cleared: true };
      }
      runWithRecovery(() => {
        db.exec(`PRAGMA busy_timeout = ${CLEAR_BUSY_TIMEOUT_MS};`);
        try {
          db.exec('BEGIN IMMEDIATE');
          try {
            stmts.clearRequests.run();
            stmts.clearStamps.run();
            stmts.setClearToken.run(randomUUID());
            db.exec('COMMIT');
          } catch (error) {
            try { db.exec('ROLLBACK'); } catch {}
            throw error;
          }
        } finally {
          try { db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`); } catch {}
        }
      });
      writeSeq++;
      resetCaches();
      return { ok: true, cleared: true };
    } catch {
      return { ok: false, cleared: false, error: 'clear_failed' };
    }
  }

  return {
    filePath,
    clearToken,
    readStamps,
    recordFile,
    pruneMissingFiles,
    summarize,
    clear,
    close,
  };
}
