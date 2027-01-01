import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { classifyQuotaFailure } from './quota_scheduler.mjs';

function parseRemainingFraction(bucket) {
  const raw = bucket?.remaining?.case === 'remainingFraction'
    ? bucket.remaining.value
    : (bucket?.remainingFraction ?? bucket?.remaining_fraction);
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : null;
}

// Normalizes `agy usage --json` output into the internal quotaGroups shape
// expected by ui.mjs, quota_export.mjs, and quota_history.mjs.
// Returns null if the payload cannot be trusted as a usage response.
export function normalizeCliQuotaGroups(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (typeof payload.status === 'string' && payload.status.toUpperCase() !== 'SUCCESS') return null;
  const groups = payload?.command?.data?.groups;
  if (!Array.isArray(groups)) return null;
  const out = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const rawName = typeof group.displayName === 'string' ? group.displayName : group.name;
    const displayName = typeof rawName === 'string' ? rawName.trim() : '';
    if (!displayName) continue;
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
    const buckets = [];
    for (const bucket of rawBuckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      const windowName = typeof bucket.window === 'string' ? bucket.window : '';
      const remainingFraction = parseRemainingFraction(bucket);
      if (!windowName || remainingFraction === null) continue;
      const resetTime = typeof bucket.resetTime === 'string'
        ? bucket.resetTime
        : (typeof bucket.reset_time === 'string' ? bucket.reset_time : undefined);
      const bucketName = typeof bucket.displayName === 'string'
        ? bucket.displayName
        : (typeof bucket.display_name === 'string'
          ? bucket.display_name
          : (typeof bucket.name === 'string' ? bucket.name : undefined));
      buckets.push({
        ...(typeof bucket.id === 'string' && bucket.id ? { id: bucket.id } : {}),
        ...(bucketName ? { displayName: bucketName } : {}),
        window: windowName,
        remainingFraction,
        ...(resetTime ? { resetTime } : {}),
      });
    }
    if (buckets.length === 0) continue;
    out.push({
      displayName,
      ...(typeof group.description === 'string' && group.description ? { description: group.description } : {}),
      buckets,
    });
  }
  if (groups.length > 0 && out.length === 0) return null;
  return out;
}

// Expose only bounded diagnostic codes: CLI output can contain account information.
function cliFailure({ err, stderr, body } = {}) {
  const message = String(stderr || err?.message || body?.error?.message || body?.message || '');
  const kind = classifyQuotaFailure({ error: { message, code: err?.code }, body });
  let reason = 'cli_failed';
  if (err?.code === 'ENOENT') reason = 'cli_missing';
  else if (err?.killed || err?.code === 'ETIMEDOUT') reason = 'cli_timeout';
  else if (/unauthenticated|not (?:logged|signed) in|login required|authentication required|please (?:log|sign) in|\b401\b/i.test(message)) reason = 'cli_auth';
  return { ok: false, kind, reason };
}

export function loadQuotaFromCli({ env = process.env, timeout = 30_000, execFileImpl = execFile,
  platform = process.platform, existsSyncImpl = existsSync, selectedPath = '' } = {}) {
  return new Promise(resolve => {
    const windows = platform === 'win32';
    const path = windows ? win32 : posix;
    const read = name => env[name] ?? (windows ? env[Object.keys(env).find(k => k.toUpperCase() === name)] : undefined);
    const custom = read('AGY_CLI_PATH')?.trim();
    const invalidPath = { ok: false, kind: 'transient', reason: 'cli_path' };
    const candidates = [];
    if (custom) {
      if (!path.isAbsolute(custom) || /[\x00-\x1f]/.test(custom) ||
          (windows && !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(custom))) return resolve(invalidPath);
    } else {
      const home = read(windows ? 'USERPROFILE' : 'HOME') || homedir();
      if (windows) {
        const local = read('LOCALAPPDATA');
        if (local && path.isAbsolute(local)) candidates.push(path.join(local, 'agy', 'bin', 'agy.exe'));
        if (path.isAbsolute(home)) candidates.push(path.join(home, '.gemini', 'bin', 'agy.exe'));
      } else {
        if (path.isAbsolute(home)) candidates.push(path.join(home, '.local/bin/agy'), path.join(home, '.gemini/bin/agy'));
        if (platform === 'darwin') candidates.push('/opt/homebrew/bin/agy');
        candidates.push('/usr/local/bin/agy');
      }
    }
    const run = file => {
      const callback = (err, stdout, stderr) => {
        if (err) {
          if (custom && ['ENOENT', 'EACCES', 'ENOTDIR', 'EPERM'].includes(err.code)) return resolve(invalidPath);
          if (err.code === 'ENOENT') {
            while (candidates.length) {
              const next = candidates.shift();
              if (existsSyncImpl(next)) return run(next);
            }
          }
          resolve(cliFailure({ err, stderr }));
          return;
        }
        try {
          const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim();
          const data = text ? JSON.parse(text) : null;
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            resolve({ ok: false, kind: 'transient', reason: 'cli_output' });
            return;
          }
          if (typeof data.status === 'string' && data.status.toUpperCase() !== 'SUCCESS') {
            resolve(cliFailure({ body: data }));
            return;
          }
          const quotaGroups = normalizeCliQuotaGroups(data);
          if (quotaGroups === null) {
            resolve({ ok: false, kind: 'transient', reason: 'cli_output' });
            return;
          }
          resolve({ ok: true, quotaGroups });
        } catch {
          resolve({ ok: false, kind: 'transient', reason: 'cli_output' });
        }
      };
      try {
        execFileImpl(file, ['usage', '--json'],
          { encoding: 'utf-8', env, windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 },
          callback);
      } catch (err) { callback(err, '', ''); }
    };
    run(custom || selectedPath || 'agy');
  });
}
