import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { pickCliPath, savedCliPath } from '../agy-capsule/sidecars/agy_capsule/quota_picker.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadQuotaFromCli, normalizeCliQuotaGroups } from '../agy-capsule/sidecars/agy_capsule/quota_cli.mjs';
import { buildQuotaExport } from '../agy-capsule/sidecars/agy_capsule/quota_export.mjs';
import { extractQuotaSample } from '../agy-capsule/sidecars/agy_capsule/quota_history.mjs';
import { toView } from '../agy-capsule/sidecars/agy_capsule/deck_injector.mjs';
import { buildLaunchView } from '../agy-capsule/sidecars/agy_capsule/launch_panel.mjs';
import { createPresentation } from '../agy-capsule/sidecars/agy_capsule/ui.mjs';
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
  assert.equal(missingRes.reason, 'cli_missing');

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
  assert.equal(badJsonRes.reason, 'cli_output');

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

test('missing PATH entry retries the official Windows executable without shell or RPC', async () => {
  const calls = [];
  const installed = String.raw`C:\Users\tester\AppData\Local\agy\bin\agy.exe`;
  const env = { LOCALAPPDATA: String.raw`C:\Users\tester\AppData\Local` };
  const result = await loadQuotaFromCli({
    platform: 'win32', env,
    existsSyncImpl: path => path === installed,
    execFileImpl(file, args, opts, cb) {
      calls.push(file);
      assert.deepEqual(args, ['usage', '--json']);
      assert.equal(opts.shell, undefined);
      if (file === 'agy') cb(Object.assign(new Error('not found'), { code: 'ENOENT' }));
      else cb(null, '\uFEFF' + JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [] } } }));
    },
  });
  assert.deepEqual(calls, ['agy', installed]);
  assert.deepEqual(result, { ok: true, quotaGroups: [] });
});

test('CLI fallback searches platform install locations only after ENOENT', async () => {
  for (const [platform, env, expected] of [
    ['win32', { UserProfile: 'C:\\Me', localappdata: 'C:\\Local' },
      ['agy', 'C:\\Local\\agy\\bin\\agy.exe', 'C:\\Me\\.gemini\\bin\\agy.exe']],
    ['linux', { HOME: '/me' }, ['agy', '/me/.local/bin/agy', '/me/.gemini/bin/agy', '/usr/local/bin/agy']],
    ['darwin', { HOME: '/me' }, ['agy', '/me/.local/bin/agy', '/me/.gemini/bin/agy', '/opt/homebrew/bin/agy', '/usr/local/bin/agy']],
  ]) {
    const calls = [];
    const result = await loadQuotaFromCli({ platform, env, existsSyncImpl: () => true,
      execFileImpl(file, args, opts, cb) {
        calls.push([file, opts.timeout]);
        if (file === expected.at(-1)) cb(null, '{"command":{"data":{"groups":[]}}}');
        else cb({ code: 'ENOENT' });
      },
    });
    assert.deepEqual(calls, expected.map(file => [file, 30_000]));
    assert.equal(result.ok, true);
  }
});

test('explicit CLI path is exclusive and auth failures stop discovery', async () => {
  for (const [path, expected, reason] of [
    ['工具\\agy.exe', [], 'cli_path'],
    [' D:\\我的 工具\\agy.exe ', ['D:\\我的 工具\\agy.exe'], 'cli_path'],
    ['', ['agy'], 'cli_auth'],
  ]) {
    const calls = [];
    const result = await loadQuotaFromCli({ platform: 'win32', env: { agy_cli_path: path, USERPROFILE: 'C:\\Me' },
      existsSyncImpl: () => true, execFileImpl(file, args, opts, cb) {
        calls.push(file);
        if (path) cb({ code: 'ENOENT' });
        else cb({ code: 1 }, '', 'Please sign in first');
      },
    });
    assert.deepEqual(calls, expected);
    assert.equal(result.reason, reason);
  }
});

test('missing installation and CLI failures expose bounded codes without leaking stderr', async () => {
  let attempts = 0;
  const missing = await loadQuotaFromCli({
    platform: 'win32', env: { LOCALAPPDATA: String.raw`C:\Missing` },
    existsSyncImpl: () => false,
    execFileImpl(_file, _args, _opts, cb) {
      attempts++;
      cb(Object.assign(new Error('not found'), { code: 'ENOENT' }), '', 'private account data');
    },
  });
  assert.equal(attempts, 1);
  assert.deepEqual(missing, { ok: false, kind: 'transient', reason: 'cli_missing' });
  for (const [err, stderr, reason] of [
    [new Error('failed'), 'Please sign in first', 'cli_auth'],
    [new Error('failed'), 'HTTP 401', 'cli_auth'],
    [Object.assign(new Error('timeout'), { killed: true }), '', 'cli_timeout'],
    [new Error('failed'), 'unrecognized command', 'cli_failed'],
  ]) {
    const res = await loadQuotaFromCli({ execFileImpl(_file, _args, _opts, cb) { cb(err, '', stderr); } });
    assert.deepEqual(res, { ok: false, kind: 'transient', reason });
  }
});

test('native CLI selection persists locally, ignores cancellation and rejects unrelated files', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-picker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, 'cli-path.txt');
  const file = join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  writeFileSync(file, '');
  const choose = stdout => pickCliPath({ store, dialog: async () => ({ stdout }) });
  assert.equal(await choose(file), true);
  assert.equal(await choose(''), false);
  await assert.rejects(choose(store));
  assert.equal(savedCliPath(store), file);
  let invoked;
  await loadQuotaFromCli({ env: {}, selectedPath: savedCliPath(store),
    execFileImpl(path, args, opts, cb) { invoked = path; cb(null, '{"command":{"data":{"groups":[]}}}'); },
  });
  assert.equal(invoked, file);
  rmSync(file);
  assert.equal(savedCliPath(store), '');
});

test('missing quota CLI has an actionable footer note in every locale', () => {
  const presentation = createPresentation();
  for (const language of ['en', 'zh-CN', 'zh-TW']) {
    const prefs = normalizeSettings({ language });
    const reason = 'cli_missing';
    const note = presentation.quotaStaleNote(null, prefs, false, reason);
    const labels = presentation.dictionaries[language];
    assert.doesNotMatch([note, labels.quotaSourceCli, labels.quotaSourceRpc].join(' '), /CLI|RPC/);
    assert.match(labels.quotaSourceTip, /CLI.*RPC/s);
    assert.ok(note.includes(labels.quotaSourceRpc));
    assert.match(note, /agy login/);
    assert.match(note, /Cannot fetch quota|无法获取额度|無法取得額度/);
    assert.match(note, /official command line|官方命令行|官方命令列/);
    assert.match(note, /terms of service|服务条款|服務條款/);
    const footer = toView({ prefs, quotaGroups: [], quotaCliError: reason });
    assert.match(footer.quotaHtml, /agy login/);
    for (const error of ['cli_missing', 'cli_auth', 'cli_timeout', 'cli_output', 'cli_failed']) {
      const html = toView({ prefs, quotaGroups: [], quotaCliError: error }).quotaHtml;
      assert.equal(html.split('data-quota-retry').length, 2);
      assert.equal(html.includes('data-quota-pick'), error === 'cli_missing');
      assert.ok(html.includes('>' + labels.quotaRetry + '</button>'));
      if (error === 'cli_missing') assert.match(html, /agy login.*<button.*<\/button>.*(?:Desktop direct|桌面版直)/);
    }
    assert.equal(footer.hideQuota, false);
    const launch = buildLaunchView({ prefs, quotaGroups: [], quotaCliError: reason, presentation });
    assert.equal(launch.quotaNote, undefined);
    assert.equal(presentation.quotaStaleNote(null, prefs, false), '');
  }
});

test('default CLI with no installation preserves the non-quota panel and shows a diagnosis', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-no-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !['PATH','HOME','USERPROFILE','LOCALAPPDATA','ANTIGRAVITY_EXECUTABLE_DATA_DIR','ANTIGRAVITY_LS_ADDRESS','ANTIGRAVITY_CSRF_TOKEN'].includes(key.toUpperCase())));
  Object.assign(env, { PATH: root, HOME: root, USERPROFILE: root, LOCALAPPDATA: root,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: root });
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { inspectConversation } from './agy-capsule/sidecars/agy_capsule/server.mjs';
    import { toView } from './agy-capsule/sidecars/agy_capsule/deck_injector.mjs';
    const d = await inspectConversation();
    assert.equal(d.prefs.quotaSource, 'cli');
    assert.equal(d.quotaCliError, 'cli_missing');
    assert.deepEqual(d.quotaGroups, []);
    assert.equal(d.hideQuota, false);
    assert.match(toView(d).quotaHtml, /agy login/);
    console.log('missing CLI correctly reported');
  `], { cwd: fileURLToPath(new URL('..', import.meta.url)), env, encoding: 'utf-8', timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr || String(child.error));
  assert.match(child.stdout, /missing CLI correctly reported/);
});
