import test from 'node:test';
import assert from 'node:assert/strict';
import { loadQuotaFromCli, normalizeCliQuotaGroups } from '../agy-capsule/sidecars/agy_capsule/quota_cli.mjs';
import { buildQuotaExport } from '../agy-capsule/sidecars/agy_capsule/quota_export.mjs';
import { extractQuotaSample } from '../agy-capsule/sidecars/agy_capsule/quota_history.mjs';
import { DEFAULT_SETTINGS, normalizeSettings } from '../agy-capsule/sidecars/agy_capsule/settings.mjs';

test('settings default quotaSource to cli and allow rpc', () => {
  assert.equal(DEFAULT_SETTINGS.quotaSource, 'cli');
  assert.equal(normalizeSettings({}).quotaSource, 'cli');
  assert.equal(normalizeSettings({ quotaSource: 'rpc' }).quotaSource, 'rpc');
  assert.equal(normalizeSettings({ quotaSource: 'invalid' }).quotaSource, 'cli');
});

test('normalizeCliQuotaGroups maps official agy usage --json envelope', () => {
  const payload = {
    conversation_id: '',
    status: 'SUCCESS',
    duration_seconds: 0,
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini Neon',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.7,
                reset_time: '2027-01-07T00:00:00Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    },
  };
  const groups = normalizeCliQuotaGroups(payload);
  assert.deepEqual(groups, [
    {
      displayName: 'Gemini Models',
      description: 'Models within this group: Gemini Neon',
      buckets: [
        {
          id: 'gemini-weekly',
          displayName: 'Weekly Limit Remaining',
          window: 'weekly',
          remainingFraction: 0.7,
          resetTime: '2027-01-07T00:00:00Z',
        },
        {
          id: 'gemini-5h',
          displayName: 'Five Hour Limit Remaining',
          window: '5h',
          remainingFraction: 1,
        },
      ],
    },
  ]);

  const observedAt = Date.parse('2027-01-01T04:00:00Z');
  const exported = buildQuotaExport(groups, observedAt);
  assert.equal(exported.providers.length, 1);
  assert.equal(exported.providers[0].windows.length, 2);

  const sample = extractQuotaSample(groups, observedAt);
  assert.equal(sample.pools.length, 1);
  assert.equal(sample.pools[0].buckets.length, 2);
});

test('normalizeCliQuotaGroups rejects invalid or failed payloads', () => {
  assert.equal(normalizeCliQuotaGroups(null), null);
  assert.equal(normalizeCliQuotaGroups([]), null);
  assert.equal(normalizeCliQuotaGroups({ status: 'ERROR', command: { data: { groups: [] } } }), null);
  assert.equal(normalizeCliQuotaGroups({ status: 'SUCCESS', command: { data: {} } }), null);
});

test('loadQuotaFromCli handles success, ENOENT, rate limit, and bad JSON', async () => {
  const okRes = await loadQuotaFromCli({
    execFileImpl(file, args, opts, cb) {
      assert.equal(file, 'agy');
      assert.deepEqual(args, ['usage', '--json']);
      assert.equal(opts.windowsHide, true);
      cb(null, JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [] } } }), '');
    },
  });
  assert.deepEqual(okRes, { ok: true, quotaGroups: [] });

  const missingRes = await loadQuotaFromCli({
    execFileImpl(_file, _args, _opts, cb) {
      const err = new Error('spawn agy ENOENT');
      err.code = 'ENOENT';
      cb(err, '', '');
    },
  });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.kind, 'transient');

  const rateRes = await loadQuotaFromCli({
    execFileImpl(_file, _args, _opts, cb) {
      cb(new Error('failed'), '', 'HTTP 429 too many requests');
    },
  });
  assert.equal(rateRes.ok, false);
  assert.equal(rateRes.kind, 'rate_limited');

  const badJsonRes = await loadQuotaFromCli({
    execFileImpl(_file, _args, _opts, cb) {
      cb(null, '{not json', '');
    },
  });
  assert.equal(badJsonRes.ok, false);
  assert.equal(badJsonRes.kind, 'transient');

  const statusErrRes = await loadQuotaFromCli({
    execFileImpl(_file, _args, _opts, cb) {
      cb(null, JSON.stringify({ status: 'ERROR', command: { data: { groups: [] } } }), '');
    },
  });
  assert.equal(statusErrRes.ok, false);
  assert.equal(statusErrRes.kind, 'transient');

  assert.equal(
    normalizeCliQuotaGroups({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            { name: 'Empty Bad Group', buckets: [{ window: '', remaining_fraction: 0.5 }, { window: '5h', remaining_fraction: 2 }] },
          ],
        },
      },
    }),
    null,
  );
});
