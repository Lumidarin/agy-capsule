import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import {
  CLAUDE_MEM_DEFAULT_WORKER_URL,
  CLAUDE_MEM_HOSTED_MCP_URL,
  CLAUDE_MEM_HOSTED_OAUTH_REGISTER_URL,
  CLAUDE_MEM_MAX_RESPONSE_BYTES,
  CLAUDE_MEM_MCP_COMMAND,
  CLAUDE_MEM_USER_AGENT,
  buildClaudeMemMcpConfig,
  claudeMemConfigFromEnv,
  createClaudeMemClient,
  createClaudeMemSidecarBridge,
  deriveProjectId,
  extractTimelineObservationIds,
  parseContentLengthHeader,
  parseSafeJson,
  redactString,
  scrubPrivateTags,
  tryRedactSecrets,
  validateProject,
  validateWorkerUrl,
} from '../agy-capsule/sidecars/agy_capsule/claude_mem.mjs';
import { startPanel, claudeMemBridge } from '../agy-capsule/sidecars/agy_capsule/server.mjs';

function makeFakeFetch(responder) {
  const requests = [];
  const fetchFn = async (url, init = {}) => {
    const bodyText = typeof init.body === 'string' ? init.body : '';
    const record = {
      method: init.method || 'GET',
      url: String(url),
      redirect: init.redirect,
      headers: Object.fromEntries(
        Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
      ),
      bodyText,
      body: bodyText ? JSON.parse(bodyText) : undefined,
    };
    requests.push(record);
    return responder(record);
  };
  return { fetchFn, requests };
}

test('disabled by default performs zero HTTP calls, zero timers, and exposes pinned MCP presets', async () => {
  const defaultCfg = claudeMemConfigFromEnv({});
  assert.equal(defaultCfg.enabled, false);
  assert.equal(defaultCfg.allowSave, false);
  assert.equal(defaultCfg.allowRemote, false);
  assert.equal(defaultCfg.workerUrl, CLAUDE_MEM_DEFAULT_WORKER_URL);

  const { fetchFn, requests } = makeFakeFetch(() => Response.json({ ok: true }));
  const client = createClaudeMemClient({ project: 'agy-proj', token: 'super-secret-tok', fetch: fetchFn });
  assert.equal(client.enabled, false);
  assert.equal(client.allowSave, false);

  assert.equal((await client.health()).disabled, true);
  assert.equal((await client.search({ query: 'hello' })).disabled, true);
  assert.equal((await client.semanticContext({ query: 'twenty-plus-char-semantic-query' })).disabled, true);
  assert.equal((await client.timeline({ query: 'hello' })).disabled, true);
  assert.equal((await client.getObservationsBatch({ ids: [1] })).disabled, true);
  assert.equal((await client.recall({ query: 'hello' })).disabled, true);
  const saveRes = await client.saveMemory({ text: 'hello' });
  assert.equal(saveRes.disabled, true);
  assert.equal(saveRes.saved, false);
  assert.equal(requests.length, 0);

  // Token must never leak in util.inspect, JSON.stringify, or client.config
  assert.equal(inspect(client).includes('super-secret-tok'), false);
  assert.equal(JSON.stringify(client).includes('super-secret-tok'), false);
  assert.equal(JSON.stringify(client.config).includes('super-secret-tok'), false);

  // Sidecar bridge disabled by default + POST /api/claude-mem route is POST-only
  assert.equal(claudeMemBridge.client.enabled, false);
  const disabledAction = await claudeMemBridge.handleAction({ action: 'health' });
  assert.equal(disabledAction.disabled, true);

  const routes = new Map();
  class SidecarApp {
    api(path, fn, method = 'POST') { routes.set(`${method} ${path}`, fn); }
    page() {}
    run() {}
  }
  await startPanel(() => ({ SidecarApp }), { ANTIGRAVITY_SIDECAR_UI_TOKEN: 'fixture' });
  assert.ok(routes.has('POST /api/claude-mem'));
  assert.deepEqual([...routes.keys()].filter((k) => k.startsWith('GET ')), ['GET /api/context']);

  const presets = buildClaudeMemMcpConfig({ project: 'agy-proj' });
  assert.equal(CLAUDE_MEM_MCP_COMMAND, 'npx -y claude-mem@17.18.1 mcp');
  assert.equal(presets.stdio.command, 'npx');
  assert.deepEqual(presets.stdio.args, ['-y', 'claude-mem@17.18.1', 'mcp']);
  assert.equal(presets.stdio.requiresApiKey, false);
  assert.equal(presets.stdio.env.CLAUDE_MEM_PROJECT, 'agy-proj');
  assert.equal(presets.hosted.url, CLAUDE_MEM_HOSTED_MCP_URL);
  assert.equal(presets.hosted.oauthRegisterUrl, CLAUDE_MEM_HOSTED_OAUTH_REGISTER_URL);
  assert.equal(presets.hosted.requiresStaticApiKey, false);
});

test('health omits auth headers even when token is set, rejects non-dict JSON, sends clean User-Agent, and avoids browser CORS headers', async () => {
  let healthPayload = { status: 'ok' };
  const { fetchFn, requests } = makeFakeFetch(() => Response.json(healthPayload));
  const client = createClaudeMemClient({
    enabled: true,
    project: 'agy-proj',
    token: 'secret-token-xyz',
    fetch: fetchFn,
  });

  const res = await client.health();
  assert.equal(res.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:37777/api/health');
  assert.equal(requests[0].redirect, 'manual');
  assert.equal(requests[0].headers['user-agent'], CLAUDE_MEM_USER_AGENT);
  assert.equal(requests[0].headers['x-claude-mem-token'], undefined);
  assert.equal(requests[0].headers.authorization, undefined);
  assert.equal(requests[0].headers.origin, undefined);
  assert.equal(requests[0].headers.referer, undefined);
  for (const h of Object.keys(requests[0].headers)) {
    assert.equal(h.startsWith('sec-fetch-'), false);
  }

  for (const badHealth of [[], [1, 2, 3], null, 'ok', 123, { isError: true }, { ok: false }, { success: false }]) {
    healthPayload = badHealth;
    const badRes = await client.health();
    assert.equal(badRes.ok, false);
    assert.equal(badRes.refused, true);
  }
});

test('search keeps obs_type vs type distinct, rejects 200 OK isError, and filters rows by project', async () => {
  let rejectPayload = false;
  const { fetchFn, requests } = makeFakeFetch(() => {
    if (rejectPayload) {
      return Response.json({ isError: true, observations: [{ id: 9, project: 'agy-proj' }] });
    }
    return Response.json({
      observations: [
        { id: 1, project: 'agy-proj', obs_type: 'decision', type: 'observation', title: 'keep' },
        { id: 2, project: 'other-proj', obs_type: 'decision', title: 'drop-other' },
        { id: 3, project: null, title: 'drop-null' },
        { id: 4, title: 'drop-missing' },
      ],
    });
  });

  const client = createClaudeMemClient({ enabled: true, project: 'agy-proj', token: 'tok', fetch: fetchFn });
  const res = await client.search({ query: 'capsule', obsType: 'decision', kind: 'observation', limit: 5 });
  assert.equal(res.ok, true);
  assert.equal(res.data.observations.length, 1);
  assert.equal(res.data.observations[0].id, 1);
  assert.equal(res.data.observations[0].obs_type, 'decision');
  assert.equal(res.data.observations[0].type, 'observation');

  const url = new URL(requests[0].url);
  assert.equal(url.pathname, '/api/search');
  assert.equal(url.searchParams.get('format'), 'json');
  assert.equal(url.searchParams.get('obs_type'), 'decision');
  assert.equal(url.searchParams.get('type'), 'observation');
  assert.equal(url.searchParams.get('project'), 'agy-proj');

  rejectPayload = true;
  const errRes = await client.search({ query: 'capsule' });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.refused, true);
});

test('semanticContext uses Unicode code-point >=20 threshold, discloses fallback, and refuses fallback on security errors', async () => {
  let mode = 'ok';
  const { fetchFn, requests } = makeFakeFetch((req) => {
    if (req.url.includes('/api/context/semantic')) {
      if (mode === 'redirect') return new Response('', { status: 302, headers: { location: 'http://evil.invalid' } });
      if (mode === 'oversize') {
        return new Response('{}', { status: 200, headers: { 'content-length': String(CLAUDE_MEM_MAX_RESPONSE_BYTES + 1) } });
      }
      if (mode === 'unavailable') return new Response('unavailable', { status: 503 });
      return Response.json({
        context: 'Synthesized semantic summary',
        count: 3,
        observations: [
          { id: 10, project: 'agy-proj', text: 'match' },
          { id: 11, project: 'other', text: 'drop' },
        ],
      });
    }
    return Response.json({ observations: [{ id: 12, project: 'agy-proj', text: 'lexical-hit' }] });
  });

  const client = createClaudeMemClient({ enabled: true, project: 'agy-proj', fetch: fetchFn });

  // Blank short-circuit: 0 HTTP calls
  const blank = await client.semanticContext({ query: '   \n\t  ' });
  assert.equal(blank.ok, true);
  assert.equal(blank.skipped, true);
  assert.equal(requests.length, 0);

  // 19 Unicode code points made of surrogate-pair emoji (UTF-16 .length === 38, code points === 19): must fall back to /api/search
  const nineteenCodePoints = '🚀'.repeat(19);
  assert.equal(nineteenCodePoints.length, 38);
  const shortRes = await client.semanticContext({ query: nineteenCodePoints });
  assert.equal(shortRes.ok, true);
  assert.equal(shortRes.data.fallback, true);
  assert.equal(shortRes.data.fallbackReason, 'query_too_short');
  assert.match(shortRes.data.disclosure, /lexical \/api\/search/i);
  assert.ok(requests[0].url.includes('/api/search?format=json'));

  // 20 Unicode code points: calls POST /api/context/semantic
  const twentyCodePoints = '🚀'.repeat(20);
  const longRes = await client.semanticContext({ query: twentyCodePoints });
  assert.equal(longRes.ok, true);
  assert.equal(longRes.data.fallback, false);
  assert.equal(longRes.data.usedSemantic, true);
  assert.equal(longRes.data.context, 'Synthesized semantic summary');
  assert.equal(longRes.data.count, 3);
  assert.equal(longRes.data.observations.length, 1);
  assert.equal(requests[1].body.q, twentyCodePoints);

  // Non-security 503 failure falls back to /api/search with explicit disclosure
  mode = 'unavailable';
  const fallbackRes = await client.semanticContext({ query: 'twenty-plus-char-semantic-query' });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.data.fallback, true);
  assert.equal(fallbackRes.data.observations[0].id, 12);
  assert.match(fallbackRes.data.disclosure, /lexical \/api\/search/i);

  // Security refusals (302 redirect, >1 MiB Content-Length) must return immediately with ZERO fallback
  const beforeRedirect = requests.length;
  mode = 'redirect';
  const redirectRes = await client.semanticContext({ query: 'twenty-plus-char-semantic-query' });
  assert.equal(redirectRes.ok, false);
  assert.equal(redirectRes.securityError, true);
  assert.equal(requests.length, beforeRedirect + 1);

  const beforeOversize = requests.length;
  mode = 'oversize';
  const oversizeRes = await client.semanticContext({ query: 'twenty-plus-char-semantic-query' });
  assert.equal(oversizeRes.ok, false);
  assert.equal(oversizeRes.securityError, true);
  assert.equal(requests.length, beforeOversize + 1);
});

test('timeline enforces anchor XOR query, rejects isError before ID parsing, and ignores User Prompt headings/bold blocks & inline prose #n', async () => {
  const { fetchFn, requests } = makeFakeFetch((req) => {
    if (req.url.includes('query=err')) {
      return Response.json({
        isError: true,
        markdown: '| #999 | should not parse |',
      });
    }
    return Response.json({
      observations: [
        { id: 41, project: 'agy-proj' },
        { id: 42, project: 'wrong-proj' },
      ],
      markdown: [
        '### User Prompt #100',
        '- #101 inside multiline prompt block',
        '**User Prompt #102**',
        '- #103 inside bold prompt block',
        '### Observations',
        'Fixed issue #200 in inline prose #201.',
        '| #43 | decision |',
        '- #44: summary',
        'Observation #45 note',
        '| #42 | cross-project should remain excluded |',
      ].join('\n'),
    });
  });

  const client = createClaudeMemClient({ enabled: true, project: 'agy-proj', fetch: fetchFn });

  assert.equal((await client.timeline({})).ok, false);
  assert.equal((await client.timeline({ anchor: 1, query: 'both' })).ok, false);
  for (const badAnchor of [0, -1, 1.5, NaN, false, true, '0', '-5', 'false', 'abc', '']) {
    const badRes = await client.timeline({ anchor: badAnchor });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.refused, true);
  }
  assert.equal((await client.timeline({ anchor: '', query: 'valid' })).ok, false);
  assert.equal(requests.length, 0);

  const errRes = await client.timeline({ query: 'err' });
  assert.equal(errRes.ok, false);

  const okRes = await client.timeline({ anchor: '0041' });
  assert.equal(okRes.ok, true);
  assert.ok(requests[1].url.includes('anchor=41'));
  assert.deepEqual(okRes.data.observationIds, [41, 43, 44, 45]);
  assert.equal(okRes.data.observations.length, 1);

  assert.deepEqual(
    extractTimelineObservationIds(
      '## User Prompt #7\n- #8\n**User Prompt #9**\n- #10\nInline #11\n## Next\n| #12 | row |',
      'agy-proj',
    ).observationIds,
    [12],
  );
});

test('getObservationsBatch always sends countAccess: false, filters project, and handles missing id cleanly', async () => {
  const { fetchFn, requests } = makeFakeFetch(() =>
    Response.json({
      observations: [
        { id: 1, project: 'agy-proj' },
        { project: 'agy-proj', title: 'no-id-row' },
        { id: 2, project: 'other-proj' },
      ],
    }),
  );
  const client = createClaudeMemClient({ enabled: true, project: 'agy-proj', fetch: fetchFn });
  const res = await client.getObservationsBatch({ ids: [1, 2] });
  assert.equal(res.ok, true);
  assert.equal(res.data.observations.length, 2);
  assert.deepEqual(res.data.returnedIds, [1]);
  assert.deepEqual(requests[0].body, { ids: [1, 2], project: 'agy-proj', countAccess: false });
});

test('saveMemory is opt-in only, checks 2xx refusal flags, and enforces per-request URL/token revalidation', async () => {
  const liveCfg = {
    enabled: true,
    workerUrl: 'http://127.0.0.1:37777',
    project: 'agy-proj',
    token: 'tok-1',
    allowSave: false,
    allowRemote: false,
  };
  let serverBody = { success: true, id: 77 };
  const { fetchFn, requests } = makeFakeFetch(() => Response.json(serverBody));
  const client = createClaudeMemClient(() => ({ ...liveCfg, fetch: fetchFn }));

  const denied = await client.saveMemory({ text: 'hello world' });
  assert.equal(denied.ok, false);
  assert.equal(denied.saved, false);
  assert.equal(requests.length, 0);

  liveCfg.allowSave = true;
  liveCfg.token = 'tok-2';
  liveCfg.workerUrl = 'http://localhost:37777';
  const saved = await client.saveMemory({ text: 'Decision recorded' });
  assert.equal(saved.ok, true);
  assert.equal(saved.saved, true);
  assert.equal(requests[0].url, 'http://localhost:37777/api/memory/save');
  assert.equal(requests[0].headers['x-claude-mem-token'], 'tok-2');
  assert.equal(requests[0].headers.authorization, 'Bearer tok-2');

  for (const refusalPayload of [{ ok: false }, { success: false }, { saved: false }, { isError: true }]) {
    serverBody = refusalPayload;
    const refused = await client.saveMemory({ text: 'Server refusal' });
    assert.equal(refused.ok, false);
    assert.equal(refused.saved, false);
    assert.equal(refused.refused, true);
  }

  liveCfg.workerUrl = 'http://example.com:37777';
  const blockedRemote = await client.saveMemory({ text: 'blocked remote http' });
  assert.equal(blockedRemote.ok, false);
  assert.equal(blockedRemote.refused, true);
  assert.equal(blockedRemote.securityError, true);
});

test('URL validation and project isolation fail closed', async (t) => {
  assert.ok(validateWorkerUrl('http://127.0.0.1:37777').startsWith('http://127.0.0.1:37777'));
  assert.ok(validateWorkerUrl('http://[::1]:37777').startsWith('http://[::1]:37777'));
  assert.ok(validateWorkerUrl('http://[::ffff:127.0.0.1]:37777').startsWith('http://'));
  assert.ok(validateWorkerUrl('http://[::ffff:7f00:1]:37777').startsWith('http://'));
  assert.ok(validateWorkerUrl('https://cmem.example.com', true, true).startsWith('https://'));
  assert.throws(() => validateWorkerUrl('http://cmem.example.com'));
  assert.throws(() => validateWorkerUrl('http://cmem.example.com', true));
  assert.throws(() => validateWorkerUrl('http://user:pass@127.0.0.1:37777'));
  assert.throws(() => validateWorkerUrl('http://127.0.0.1:37777?x=1'));
  assert.throws(() => validateWorkerUrl('http://127.0.0.1:37777#frag'));
  assert.throws(() => validateWorkerUrl('http://127.0.0.1:37777\r\n'));

  const { fetchFn, requests } = makeFakeFetch(() => Response.json({ observations: [] }));
  const unconfigured = createClaudeMemClient({ enabled: true, fetch: fetchFn });
  assert.equal((await unconfigured.search({ query: 'x' })).refused, true);

  const locked = createClaudeMemClient({ enabled: true, project: 'locked-proj', fetch: fetchFn });
  assert.equal((await locked.search({ query: 'x', project: 'other-proj' })).refused, true);

  const envLocked = createClaudeMemClient({
    enabled: true,
    env: { CLAUDE_MEM_PROJECT: 'env-locked' },
    fetch: fetchFn,
  });
  assert.equal((await envLocked.search({ query: 'x', project: 'override-proj' })).refused, true);

  // Direct createClaudeMemClient without cfg.env must still enforce process.env.CLAUDE_MEM_PROJECT lock on every request
  const prevEnvProject = process.env.CLAUDE_MEM_PROJECT;
  t.after(() => {
    if (prevEnvProject === undefined) delete process.env.CLAUDE_MEM_PROJECT;
    else process.env.CLAUDE_MEM_PROJECT = prevEnvProject;
  });
  process.env.CLAUDE_MEM_PROJECT = 'proc-locked';
  const directDefaultEnv = createClaudeMemClient({ enabled: true, project: 'other-proj', fetch: fetchFn });
  assert.equal((await directDefaultEnv.search({ query: 'x' })).refused, true);
  assert.equal(requests.length, 0);

  const directMatchingEnv = createClaudeMemClient({ enabled: true, fetch: fetchFn });
  assert.equal((await directMatchingEnv.search({ query: 'x', project: 'override-proj' })).refused, true);
  assert.equal(requests.length, 0);

  assert.throws(() => validateProject(''));
  assert.throws(() => validateProject('   '));
  assert.throws(() => validateProject('bad\nproj'));
  assert.match(deriveProjectId('/tmp/agy-capsule'), /^agy-capsule-[0-9a-f]{8}$/);
  assert.equal(requests.length, 0);

  assert.equal((await directMatchingEnv.search({ query: 'x' })).ok, true);
  assert.equal(requests.length, 1);
});

test('linear-time quote-aware <private> scrubber blocks reconstructed closers, enforces 600k scan caps, and redacts secrets', async () => {
  assert.equal(scrubPrivateTags('<private note="</private>">secret</private>public').text, 'public');
  assert.equal(scrubPrivateTags('<private attr="a/b">secret</private>visible').text, 'visible');
  assert.equal(scrubPrivateTags('<private secret="1" />visible').text, 'visible');
  assert.equal(
    scrubPrivateTags('outer <private>a </priv<private>x</private>ate> still-hidden</private> visible').text,
    'outer  visible',
  );
  assert.equal(scrubPrivateTags('keep </private> tail').text, 'keep  tail');
  assert.equal(scrubPrivateTags('before <private>unclosed to eof').text, 'before ');
  assert.equal(scrubPrivateTags('<private attr=<x>secret</private>').text, '');
  assert.equal(scrubPrivateTags('safe <private attr=<x>secret</private> after').text, 'safe  after');
  assert.equal(scrubPrivateTags('</private <private>secret</private> after').text, '</private  after');
  assert.equal(scrubPrivateTags('<private <private>inner</private>>SECRET</private>').text, '');
  assert.equal(scrubPrivateTags("<private x='1'<private>2</private>>SECRET</private>").text, '');

  const { fetchFn, requests } = makeFakeFetch(() => Response.json({ saved: true }));
  const client = createClaudeMemClient({ enabled: true, allowSave: true, project: 'agy-proj', fetch: fetchFn });

  // Empty post-redaction refuses locally with 0 HTTP calls
  const onlyPrivate = await client.saveMemory({ text: '<private>top secret</private>' });
  assert.equal(onlyPrivate.ok, false);
  assert.equal(onlyPrivate.saved, false);

  // Real un-monkeypatched oversized inputs (250k-600k chars) across text, title, and metadata keys/values
  const huge = 'a'.repeat(250_000);
  const huge600k = 'b'.repeat(600_000);
  const bigTextRes = await client.saveMemory({ text: huge600k });
  assert.equal(bigTextRes.saved, false);
  assert.equal(bigTextRes.truncated, true);

  const bigTitleRes = await client.saveMemory({ text: 'ok', title: huge });
  assert.equal(bigTitleRes.saved, false);
  assert.equal(bigTitleRes.truncated, true);

  const bigMetaKeyRes = await client.saveMemory({ text: 'ok', metadata: { [huge]: 'v' } });
  assert.equal(bigMetaKeyRes.saved, false);
  assert.equal(bigMetaKeyRes.truncated, true);

  const bigMetaValRes = await client.saveMemory({ text: 'ok', metadata: { nested: [huge] } });
  assert.equal(bigMetaValRes.saved, false);
  assert.equal(bigMetaValRes.truncated, true);

  // Pass exhaustion refuses locally with 0 HTTP calls
  const passExhaustedRes = await client.saveMemory({
    text: '<private>a</private> keep',
    _scrubOptions: { maxPasses: 1 },
  });
  // Single pass handles normal tags cleanly; test genuine pass exhaustion with nested reconstruction > maxPasses=1:
  const genuineExhausted = await client.saveMemory({
    text: 'a </priv<private>x</private>ate> <private>y</private>',
    _scrubOptions: { maxPasses: 1 },
  });
  assert.equal(passExhaustedRes.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(genuineExhausted.ok, false);
  assert.equal(genuineExhausted.passExhausted, true);
  assert.equal(requests.length, 1);

  // Secret redaction across text, title, and metadata keys & values
  const redacted = redactString(
    'bearer tok_abcdef123 sk-ant-api03-1234567890 ghp_1234567890 AIza1234567890123 AKIA123456789012 xoxb-1234567890',
  );
  for (const leak of ['tok_abcdef123', 'sk-ant-api03', 'ghp_1234567890', 'AIza1234567890123', 'AKIA123456789012', 'xoxb-1234567890']) {
    assert.equal(redacted.includes(leak), false);
  }

  const metaRes = tryRedactSecrets({
    'key-ghp_1234567890': '-----BEGIN RSA PRIVATE KEY-----\nABC\n-----END RSA PRIVATE KEY-----',
    nested: { token: 'Bearer secret_token_12345' },
  });
  assert.equal(metaRes.failed, false);
  const serializedMeta = JSON.stringify(metaRes.value);
  assert.equal(serializedMeta.includes('ghp_1234567890'), false);
  assert.equal(serializedMeta.includes('BEGIN RSA PRIVATE KEY'), false);
  assert.equal(serializedMeta.includes('secret_token_12345'), false);
});

test('Content-Length normalization, JSON depth/integer bounds, real node:http transport (proxy bypass, 302, >1 MiB, truncation, offline)', async (t) => {
  // Content-Length leading-zero normalization, sign rejection, and >20-digit rejection
  assert.deepEqual(parseContentLengthHeader('000015'), { valid: true, value: 15, securityError: false });
  assert.deepEqual(parseContentLengthHeader('00000'), { valid: true, value: 0, securityError: false });
  assert.equal(parseContentLengthHeader('+15').valid, false);
  assert.equal(parseContentLengthHeader('-1').valid, false);
  assert.equal(parseContentLengthHeader('100000000000000000000').valid, false);
  assert.equal(parseContentLengthHeader(String(CLAUDE_MEM_MAX_RESPONSE_BYTES + 1)).valid, false);

  // JSON depth <=64 & huge int <=4300 digits
  assert.equal(parseSafeJson(`{"n": ${'9'.repeat(4301)}}`).ok, false);
  assert.equal(parseSafeJson(`${'['.repeat(65)}1${']'.repeat(65)}`).ok, false);
  assert.equal(parseSafeJson(`${'['.repeat(64)}1${']'.repeat(64)}`).ok, true);

  let mode = 'ok';
  let seenHeaders = {};
  const server = http.createServer((req, res) => {
    seenHeaders = req.headers;
    if (mode === 'redirect') {
      res.writeHead(302, { Location: 'http://127.0.0.1:9' });
      res.end();
      return;
    }
    if (mode === 'truncated') {
      res.writeHead(200, { 'Content-Length': '100', 'Content-Type': 'application/json' });
      res.write('{"ok":');
      setTimeout(() => res.destroy(), 10);
      return;
    }
    if (mode === 'oversize') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pad: 'x'.repeat(CLAUDE_MEM_MAX_RESPONSE_BYTES + 100) }));
      return;
    }
    const payload = JSON.stringify({ status: 'ok' });
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': `000${Buffer.byteLength(payload, 'utf8')}`,
    });
    res.end(payload);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevHttpsProxy = process.env.HTTPS_PROXY;
  process.env.HTTP_PROXY = 'http://127.0.0.1:9';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9';

  t.after(async () => {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevHttpsProxy;
    await new Promise((resolve) => server.close(resolve));
  });

  const liveClient = createClaudeMemClient({
    enabled: true,
    workerUrl: `http://127.0.0.1:${port}`,
    project: 'agy-proj',
    token: 'tok-live',
  });

  // Leading-zero Content-Length + proxy env bypass + clean headers
  const okRes = await liveClient.health();
  assert.equal(okRes.ok, true);
  assert.equal(seenHeaders['user-agent'], CLAUDE_MEM_USER_AGENT);
  assert.equal(seenHeaders['x-claude-mem-token'], undefined);
  assert.equal(seenHeaders.authorization, undefined);
  assert.equal(seenHeaders.origin, undefined);
  assert.equal(seenHeaders.referer, undefined);

  mode = 'redirect';
  const redirRes = await liveClient.health();
  assert.equal(redirRes.ok, false);
  assert.equal(redirRes.securityError, true);
  assert.equal(redirRes.status, 302);

  mode = 'truncated';
  const truncRes = await liveClient.health();
  assert.equal(truncRes.ok, false);
  assert.equal(truncRes.securityError, true);

  mode = 'oversize';
  const bigRes = await liveClient.health();
  assert.equal(bigRes.ok, false);
  assert.equal(bigRes.securityError, true);

  // Close server -> offline graceful degradation
  await new Promise((resolve) => server.close(resolve));
  const offlineRes = await liveClient.health();
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.offline, true);
});

test('createClaudeMemSidecarBridge loads opt-in config file cleanly and isolates project lock', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cmem-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, 'claude-mem.json');
  writeFileSync(cfgPath, JSON.stringify({ enabled: true, allowSave: false, project: 'cfg-proj' }));

  const bridge = createClaudeMemSidecarBridge({
    configPath: cfgPath,
    env: { CLAUDE_MEM_PROJECT: 'env-proj' },
  });
  // Mismatched CLAUDE_MEM_PROJECT vs config file project fails closed
  const mismatch = await bridge.handleAction({ action: 'search', query: 'abc' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.refused, true);

  // Full 3-step recall (search/semantic -> timeline -> observations/batch with countAccess:false)
  const { fetchFn, requests } = makeFakeFetch((req) => {
    if (req.url.includes('/api/context/semantic')) {
      return Response.json({
        context: 'Prior capsule decision',
        count: 1,
        observations: [{ id: 101, project: 'agy-proj', obs_type: 'decision', title: 'Keep off by default' }],
      });
    }
    if (req.url.includes('/api/timeline')) {
      return Response.json({
        markdown: '### User Prompt #900\n- #901\n### Observations\n| #101 | decision |\n- #102: follow-up',
      });
    }
    if (req.url.includes('/api/observations/batch')) {
      return Response.json({
        observations: [
          { id: 101, project: 'agy-proj', title: 'Keep off by default' },
          { id: 102, project: 'agy-proj', title: 'Follow-up' },
          { id: 103, project: 'other-proj', title: 'Cross-project leak' },
        ],
      });
    }
    return Response.json({});
  });

  const recallClient = createClaudeMemClient({ enabled: true, project: 'agy-proj', fetch: fetchFn });
  const recalled = await recallClient.recall({ query: 'prior capsule decision over twenty chars' });
  assert.equal(recalled.ok, true);
  assert.equal(recalled.usedSemantic, true);
  assert.deepEqual(recalled.observationIds, [101, 102]);
  assert.equal(recalled.observations.length, 2);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].body.countAccess, false);
});
