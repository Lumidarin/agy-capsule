import { execFile } from 'node:child_process';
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

export function loadQuotaFromCli({ env = process.env, timeout = 15_000, execFileImpl = execFile } = {}) {
  return new Promise(resolve => {
    execFileImpl(
      'agy',
      ['usage', '--json'],
      { encoding: 'utf-8', env, windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const message = String(stderr || err?.message || '');
          const kind = classifyQuotaFailure({ error: { message, code: err?.code } });
          resolve({ ok: false, kind, error: err });
          return;
        }
        try {
          const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim();
          const data = text ? JSON.parse(text) : null;
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            resolve({ ok: false, kind: 'transient' });
            return;
          }
          if (typeof data.status === 'string' && data.status.toUpperCase() !== 'SUCCESS') {
            resolve({ ok: false, kind: classifyQuotaFailure({ body: data }), body: data });
            return;
          }
          const quotaGroups = normalizeCliQuotaGroups(data);
          if (quotaGroups === null) {
            resolve({ ok: false, kind: 'transient' });
            return;
          }
          resolve({ ok: true, quotaGroups });
        } catch (error) {
          resolve({ ok: false, kind: 'transient', error });
        }
      },
    );
  });
}
