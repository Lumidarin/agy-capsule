import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { createDesktopPet, desktopPetTurnState } from '../agy-capsule/sidecars/agy_capsule/desktop_pet.mjs';
import { isLookupToolCall, isUserPromptToolCall, readConversationSnapshot } from '../agy-capsule/sidecars/agy_capsule/conversation_db.mjs';
import { DEFAULT_SETTINGS, normalizeSettings } from '../agy-capsule/sidecars/agy_capsule/settings.mjs';

test('desktop pet is opt-in and uses recorded state before the active-step fallback', () => {
  assert.equal(DEFAULT_SETTINGS.showDesktopPet, false);
  assert.equal(normalizeSettings({ showDesktopPet: 'true' }).showDesktopPet, false);
  assert.equal(desktopPetTurnState('', null), 'idle');
  assert.equal(desktopPetTurnState('selected', null), 'unknown');
  assert.equal(desktopPetTurnState('selected', { turnSpeed: { hasActiveStep: true } }), 'running');
  assert.equal(desktopPetTurnState('selected', {
    turnMetrics: { state: 'queued' }, turnSpeed: { hasActiveStep: true },
  }), 'queued');
});

test('pet distinguishes live generation, model preparation and inter-step waits', () => {
  const phase = (queue, state = 'running') => desktopPetTurnState('selected', { turnQueue: queue, turnMetrics: { state } });
  assert.equal(phase({ hasPendingPlanner: true }), 'thinking');
  assert.equal(phase({ hasStreamingPlanner: true }), 'streaming');
  assert.equal(phase({ waitingSinceMs: 100, turnTerminal: false }, 'unknown'), 'waiting');
  assert.equal(phase({ waitingSinceMs: 100 }, 'completed'), 'completed');
  assert.equal(desktopPetTurnState('selected', { petPhase: 'streaming' }), 'streaming');
});

test('pet targets the displayed project, tracks its new chat, and closes with the sidecar', async t => {
  const first = '11111111-1111-1111-1111-111111111111';
  const second = '22222222-2222-2222-2222-222222222222';
  const created = '33333333-3333-3333-3333-333333333333';
  const states = new Map([[first, 'running'], [second, 'failed'], [created, 'queued']]);
  let showDesktopPet = false;
  const context = { conversationId: first, projectId: 'project-a' };
  const child = new EventEmitter();
  const received = [];
  child.stdin = new Writable({ write(data, encoding, cb) { received.push(JSON.parse(String(data))); cb(); } });
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let launches = 0;
  const sends = [], opens = [];
  let resolveCreation;
  const pendingCreation = new Promise(resolve => { resolveCreation = resolve; });
  const pet = createDesktopPet({
    getPrefs: () => ({ showDesktopPet, settingsLanguage: 'zh-CN' }),
    getContext: () => context,
    getTurn: id => ({ turnMetrics: { state: states.get(id) } }),
    newConversation: (...args) => { sends.push(args); return pendingCreation; },
    openConversation: async (...args) => { opens.push(args); return true; },
    disable: () => { showDesktopPet = false; },
    spawnChild: (file, args, opts) => {
      launches++;
      assert.match(file, /powershell\.exe$/i);
      assert.deepEqual(opts.stdio, ['pipe', 'pipe', 'pipe']);
      assert.equal(Object.keys(opts.env).some(key => key.startsWith('ANTIGRAVITY_')), false);
      return child;
    },
    systemRoot: 'C:/Windows',
  });
  t.after(() => { pet.stop(); child.stdout.end(); child.stderr.end(); });
  pet.sync();
  assert.equal(launches, 0);
  showDesktopPet = true;
  pet.sync();
  pet.sync();
  assert.equal(launches, 1);
  assert.deepEqual(received, [{ state: 'running', projectId: 'project-a', canOpen: true, pinned: false, title: '', language: 'zh-CN' }]);
  function action(data) { child.stdout.write(JSON.stringify(data) + '\n'); }
  context.projectId = 'project-b';
  action({ action: 'send', projectId: 'project-a', message: 'wrong project' });
  assert.equal(sends.length, 0);
  assert.ok(received.some(msg => msg.result === 'projectChanged'));
  action({ action: 'send', projectId: 'project-b', message: ' --model example\n中文' });
  action({ action: 'send', projectId: 'project-b', message: 'double click' });
  assert.deepEqual(sends, [['--model example\n中文', 'project-b']]);
  context.conversationId = second;
  resolveCreation({ conversation_id: created });
  await setImmediate();
  assert.equal(received.at(-2).result, 'sent');
  assert.equal(received.at(-1).state, 'queued');
  assert.equal(received.at(-1).pinned, true);
  assert.equal(received.at(-1).title, '--model example', 'the bubble shows the first line of the started prompt');
  states.set(created, 'completed');
  pet.sync();
  assert.equal(received.at(-1).state, 'completed');
  action({ action: 'open' });
  await setImmediate();
  assert.deepEqual(opens, [[created, first]]);
  action({ action: 'follow' });
  assert.equal(received.at(-1).state, 'failed');
  action({ action: 'hide' });
  assert.equal(showDesktopPet, false);
  assert.equal(child.stdin.writableEnded, true);
  action({ action: 'send', projectId: 'project-b', message: 'window closed' });
  assert.equal(sends.length, 1);
});

const petAssetsScript = fileURLToPath(new URL('../agy-capsule/sidecars/agy_capsule/pet-assets.ps1', import.meta.url));

function makeSolidPng(width, height, rgba = [0, 0, 0, 255]) {
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) {
    row[1 + x * 4] = rgba[0];
    row[2 + x * 4] = rgba[1];
    row[3 + x * 4] = rgba[2];
    row[4 + x * 4] = rgba[3];
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function runPetAssetsProbe(psBody, envExtra = {}) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `. '${petAssetsScript.replaceAll("'", "''")}'`,
    psBody,
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Sta', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    env: { ...process.env, ...envExtra },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  return JSON.parse(res.stdout.trim());
}

test('Windows desktop pet resolves user overrides safely and falls back on missing or invalid files', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'agy pet #1 [test] '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const builtin = join(root, 'builtin');
  const custom = join(root, '.gemini', 'config', 'agy-capsule', 'desktop-pet');
  mkdirSync(builtin, { recursive: true });

  const validAtlas = makeSolidPng(1536, 2288, [64, 128, 255, 255]);
  const wrongSizeAtlas = makeSolidPng(64, 64, [255, 0, 0, 255]);
  const frameIdle = makeSolidPng(16, 16, [10, 20, 30, 255]);
  const frameCustom = makeSolidPng(32, 32, [40, 50, 60, 255]);

  writeFileSync(join(builtin, 'gemini-argon-v2.png'), validAtlas);
  writeFileSync(join(builtin, 'idle.png'), frameIdle);
  writeFileSync(join(builtin, 'failed.png'), frameIdle);

  const probe = () => runPetAssetsProbe(`
    $customDir = Get-CustomDesktopPetDirectory
    $res = Resolve-DesktopPetAssets -BuiltinDir '${builtin.replaceAll("'", "''")}' -CustomDir $customDir
    # Probe while the same process still holds the decoded image.
    if ($res.Atlas) {
      $stream = [IO.File]::Open($res.AtlasPath, 'Open', 'ReadWrite', 'None')
      $stream.Dispose()
    }
    $failedFrames = @()
    foreach ($d in $res.FrameDirs) {
      $failedFrames = @(Read-StateFrames $d 'failed')
      if ($failedFrames.Count -gt 0) { break }
    }
    $runningFrames = @()
    foreach ($d in $res.FrameDirs) {
      $runningFrames = @(Read-StateFrames $d 'running')
      if ($runningFrames.Count -gt 0) { break }
    }
    [pscustomobject]@{
      customDir = $customDir
      mode = $res.Mode
      atlasPath = $res.AtlasPath
      atlasW = if ($res.Atlas) { $res.Atlas.PixelWidth } else { 0 }
      atlasH = if ($res.Atlas) { $res.Atlas.PixelHeight } else { 0 }
      failedCount = $failedFrames.Count
      failedW = if ($failedFrames.Count -gt 0) { $failedFrames[0].PixelWidth } else { 0 }
      runningCount = $runningFrames.Count
      runningW = if ($runningFrames.Count -gt 0) { $runningFrames[0].PixelWidth } else { 0 }
      approvalCount = $res.ApprovalFrames.Count
      approvalW = if ($res.ApprovalFrames.Count -gt 0) { $res.ApprovalFrames[0].PixelWidth } else { 0 }
    } | ConvertTo-Json -Compress
  `, { USERPROFILE: root });

  // 1. No custom directory -> built-in Pets v2 atlas (also verifies path with '#', spaces, and brackets).
  const rDefault = probe();
  assert.equal(rDefault.customDir, custom);
  assert.equal(rDefault.mode, 'atlas');
  assert.equal(rDefault.atlasPath, join(builtin, 'gemini-argon-v2.png'));
  assert.equal(rDefault.atlasW, 1536);
  assert.equal(rDefault.atlasH, 2288);

  // 2. Empty custom directory -> built-in atlas.
  mkdirSync(custom, { recursive: true });
  assert.equal(probe().atlasPath, join(builtin, 'gemini-argon-v2.png'));

  // 3. Corrupt or wrong-sized custom atlas -> safely falls back to built-in atlas.
  writeFileSync(join(custom, 'atlas.png'), wrongSizeAtlas);
  writeFileSync(join(custom, 'gemini-argon-v2.png'), Buffer.from('not a png'));
  const rBadAtlas = probe();
  assert.equal(rBadAtlas.mode, 'atlas');
  assert.equal(rBadAtlas.atlasPath, join(builtin, 'gemini-argon-v2.png'));

  // 4. Valid custom gemini-argon-v2.png overrides built-in when atlas.png is invalid.
  writeFileSync(join(custom, 'gemini-argon-v2.png'), validAtlas);
  const rCustomLegacyName = probe();
  assert.equal(rCustomLegacyName.mode, 'atlas');
  assert.equal(rCustomLegacyName.atlasPath, join(custom, 'gemini-argon-v2.png'));

  // 5. Valid custom atlas.png takes priority over custom gemini-argon-v2.png, and stays unlocked on disk.
  writeFileSync(join(custom, 'atlas.png'), validAtlas);
  const rCustomAtlas = probe();
  assert.equal(rCustomAtlas.mode, 'atlas');
  assert.equal(rCustomAtlas.atlasPath, join(custom, 'atlas.png'));
  assert.equal(rCustomAtlas.approvalCount, 0);

  // 5b. Optional approval-*.png overrides load alongside atlas.png without locking files, while corrupt approval.png is ignored.
  writeFileSync(join(custom, 'approval.png'), Buffer.from('corrupt'));
  assert.equal(probe().approvalCount, 0);
  unlinkSync(join(custom, 'approval.png'));
  writeFileSync(join(custom, 'approval-01.png'), frameCustom);
  writeFileSync(join(custom, 'approval-02.png'), frameCustom);
  const rApprovalOverride = probe();
  assert.equal(rApprovalOverride.mode, 'atlas');
  assert.equal(rApprovalOverride.approvalCount, 2);
  assert.equal(rApprovalOverride.approvalW, 32);

  // 5c. Custom approval-*.png alone keeps the built-in Pets v2 atlas (does not trigger legacy frame mode).
  unlinkSync(join(custom, 'atlas.png'));
  unlinkSync(join(custom, 'gemini-argon-v2.png'));
  const rApprovalWithBuiltin = probe();
  assert.equal(rApprovalWithBuiltin.mode, 'atlas');
  assert.equal(rApprovalWithBuiltin.atlasPath, join(builtin, 'gemini-argon-v2.png'));
  assert.equal(rApprovalWithBuiltin.approvalCount, 2);
  unlinkSync(join(custom, 'approval-01.png'));
  unlinkSync(join(custom, 'approval-02.png'));

  // 6. Corrupt custom legacy frame alone must NOT disable the built-in Pets v2 atlas.
  writeFileSync(join(custom, 'idle.png'), Buffer.from('corrupt'));
  const rCorruptFrame = probe();
  assert.equal(rCorruptFrame.mode, 'atlas');
  assert.equal(rCorruptFrame.atlasPath, join(builtin, 'gemini-argon-v2.png'));

  // 7. Valid custom legacy frames override built-in Pets v2 atlas, and missing states fall back to custom idle.png.
  writeFileSync(join(custom, 'idle.png'), frameCustom);
  writeFileSync(join(custom, 'running-01.png'), frameCustom);
  writeFileSync(join(custom, 'running-02.png'), frameCustom);
  const rCustomFrames = probe();
  assert.equal(rCustomFrames.mode, 'frames');
  assert.equal(rCustomFrames.atlasPath, null);
  assert.equal(rCustomFrames.runningCount, 2);
  assert.equal(rCustomFrames.runningW, 32);
  assert.equal(rCustomFrames.failedCount, 1);
  assert.equal(rCustomFrames.failedW, 32, 'missing custom state must fall back to custom idle.png rather than built-in failed.png');

  // 8. Custom frames without custom idle.png still fall back cleanly to built-in frames for missing states.
  unlinkSync(join(custom, 'idle.png'));
  const rPartialCustomFrames = probe();
  assert.equal(rPartialCustomFrames.mode, 'frames');
  assert.equal(rPartialCustomFrames.runningCount, 2);
  assert.equal(rPartialCustomFrames.runningW, 32);
  assert.equal(rPartialCustomFrames.failedCount, 1);
  assert.equal(rPartialCustomFrames.failedW, 16);
});

function pbVarint(value) {
  let n = BigInt(value);
  const out = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    out.push(byte);
  } while (n > 0n);
  return Buffer.from(out);
}
function pbBytes(field, buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([pbVarint((field << 3) | 2), pbVarint(data.length), data]);
}
function pbInt(field, value) {
  return Buffer.concat([pbVarint((field << 3) | 0), pbVarint(value)]);
}
function pbTimestamp(epochMs) {
  const sec = Math.floor(epochMs / 1000);
  const nanos = Math.round((epochMs % 1000) * 1e6);
  return Buffer.concat([pbInt(1, sec), ...(nanos ? [pbInt(2, nanos)] : [])]);
}
function pbToolCall(name, argsObj) {
  return Buffer.concat([pbBytes(2, name), pbBytes(3, JSON.stringify(argsObj))]);
}
function pbStepMeta({ createdAtMs = 1_700_000_000_000, completedAtMs = 0, toolCall = null } = {}) {
  return Buffer.concat([
    pbBytes(1, pbTimestamp(createdAtMs)),
    ...(completedAtMs ? [pbBytes(8, pbTimestamp(completedAtMs))] : []),
    ...(toolCall ? [pbBytes(4, toolCall)] : []),
  ]);
}
function pbPlannerPayload({ reply = '', thinking = '', toolCalls = [] } = {}) {
  const pr = Buffer.concat([
    ...(reply ? [pbBytes(1, reply)] : []),
    ...(thinking ? [pbBytes(3, thinking)] : []),
    ...toolCalls.map(tc => pbBytes(7, tc)),
  ]);
  return pbBytes(20, pr);
}

test('lookup and user-prompt tool classifiers handle read-only, compound, and JSON boundaries safely', () => {
  assert.equal(isLookupToolCall('read_file', '{}'), true);
  assert.equal(isLookupToolCall('grep_search', '{}'), true);
  assert.equal(isLookupToolCall('search_web', '{}'), true);
  assert.equal(isLookupToolCall('invoke_subagent', JSON.stringify({ TypeName: 'research' })), true);
  assert.equal(isLookupToolCall('invoke_subagent', JSON.stringify({ TypeName: 'self' })), false);
  assert.equal(isLookupToolCall('call_mcp_tool', JSON.stringify({ ToolName: 'read_text' })), true);
  assert.equal(isLookupToolCall('call_mcp_tool', JSON.stringify({ ToolName: 'click' })), false);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'git status' })), true);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'rg foo src/' })), true);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'git status && npm run build' })), false);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'cat script.sh | sh' })), false);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'ls\nnpm run build' })), false);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'ls > out.txt' })), false);
  assert.equal(isLookupToolCall('edit_file', '{}'), false);

  assert.equal(isUserPromptToolCall('ask_question', '{}'), true);
  assert.equal(isUserPromptToolCall('notify_user', JSON.stringify({ BlockedOnUser: true })), true);
  assert.equal(isUserPromptToolCall('notify_user', JSON.stringify({ BlockedOnUser: false })), false);
  assert.equal(isUserPromptToolCall('write_file', JSON.stringify({ ArtifactMetadata: { RequestFeedback: true } })), true);
  assert.equal(isUserPromptToolCall('edit_file', JSON.stringify({ Target: 'foo', Replacement: '"RequestFeedback": true' })), false);
});

test('SQLite snapshot and desktopPetTurnState distinguish lookup thinking, planner thinking, and approval waits', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pet-states-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const makeDb = (name, steps, executors = []) => {
    const dbPath = join(dir, `${name}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
        CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      `);
      const ins = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
      for (const s of steps) ins.run(s.idx, s.type, s.status, s.meta || Buffer.alloc(0), s.payload || null);
      const insEx = db.prepare('INSERT INTO executor_metadata (idx, data) VALUES (?, ?)');
      executors.forEach((ex, i) => insEx.run(i, Buffer.concat([pbInt(1, ex.reason), pbInt(3, ex.lastStepIndex)])));
    } finally {
      db.close();
    }
    return dbPath;
  };

  const t0 = 1_700_000_000_000;
  const userStep = { idx: 0, type: 14, status: 3, meta: pbStepMeta({ createdAtMs: t0, completedAtMs: t0 + 10 }) };

  // 1. Active read_file tool -> thinking
  const dbLookup = makeDb('lookup', [
    userStep,
    { idx: 1, type: 132, status: 2, meta: pbStepMeta({ createdAtMs: t0 + 50, toolCall: pbToolCall('read_file', { Path: 'a.js' }) }) },
  ]);
  const sLookup = readConversationSnapshot(dbLookup, true);
  assert.equal(sLookup.turnQueue.hasActiveLookupTool, true);
  assert.equal(desktopPetTurnState('c1', sLookup, t0 + 100), 'thinking');

  // 2. Parallel read_file + edit_file -> running (mixed write work is not pure lookup)
  const dbMixed = makeDb('mixed', [
    userStep,
    { idx: 1, type: 132, status: 2, meta: pbStepMeta({ createdAtMs: t0 + 50, toolCall: pbToolCall('read_file', { Path: 'a.js' }) }) },
    { idx: 2, type: 132, status: 2, meta: pbStepMeta({ createdAtMs: t0 + 60, toolCall: pbToolCall('edit_file', { Path: 'b.js' }) }) },
  ]);
  const sMixed = readConversationSnapshot(dbMixed, true);
  assert.equal(sMixed.turnQueue.hasActiveLookupTool, false);
  assert.equal(desktopPetTurnState('c1', sMixed, t0 + 100), 'running');

  // 3. Streaming planner with thinking only vs reply text -> thinking vs streaming
  const dbThinkStream = makeDb('think-stream', [
    userStep,
    { idx: 1, type: 15, status: 8, meta: pbStepMeta({ createdAtMs: t0 + 50 }), payload: pbPlannerPayload({ thinking: 'analyzing...' }) },
  ]);
  assert.equal(desktopPetTurnState('c1', readConversationSnapshot(dbThinkStream, true), t0 + 100), 'thinking');

  const dbReplyStream = makeDb('reply-stream', [
    userStep,
    { idx: 1, type: 15, status: 8, meta: pbStepMeta({ createdAtMs: t0 + 50 }), payload: pbPlannerPayload({ thinking: 'done', reply: 'Hello' }) },
  ]);
  assert.equal(desktopPetTurnState('c1', readConversationSnapshot(dbReplyStream, true), t0 + 100), 'streaming');

  // 4. Explicit status=9 waiting-for-user step -> approval
  const dbStatus9 = makeDb('status9', [
    userStep,
    { idx: 1, type: 132, status: 9, meta: pbStepMeta({ createdAtMs: t0 + 50, toolCall: pbToolCall('read_file', { Path: 'outside.txt' }) }) },
  ]);
  const sStatus9 = readConversationSnapshot(dbStatus9, true);
  assert.equal(sStatus9.turnQueue.hasApprovalWait, true);
  assert.equal(desktopPetTurnState('c1', sStatus9, t0 + 100), 'approval');

  // 5. Buffered ask_question in completed PLANNER_RESPONSE (step not flushed yet) -> instant approval
  const dbAsk = makeDb('ask-buffered', [
    userStep,
    { idx: 1, type: 15, status: 3, meta: pbStepMeta({ createdAtMs: t0 + 50, completedAtMs: t0 + 200 }), payload: pbPlannerPayload({ toolCalls: [pbToolCall('ask_question', { questions: [] })] }) },
  ]);
  const sAsk = readConversationSnapshot(dbAsk, true);
  assert.equal(sAsk.turnQueue.hasApprovalWait, true);
  assert.equal(desktopPetTurnState('c1', sAsk, t0 + 250), 'approval');

  // 6. Pending non-prompt tool call stalled > 2.5s (e.g. command permission dialog) -> waiting then approval
  const dbStall = makeDb('stall-tool', [
    userStep,
    { idx: 1, type: 15, status: 3, meta: pbStepMeta({ createdAtMs: t0 + 50, completedAtMs: t0 + 200 }), payload: pbPlannerPayload({ toolCalls: [pbToolCall('run_command', { CommandLine: 'npm test' })] }) },
  ]);
  const sStall = readConversationSnapshot(dbStall, true);
  assert.equal(sStall.turnQueue.hasApprovalWait, false);
  assert.equal(sStall.turnQueue.pendingToolSinceMs, t0 + 200);
  assert.equal(desktopPetTurnState('c1', sStall, t0 + 1000), 'waiting');
  assert.equal(desktopPetTurnState('c1', sStall, t0 + 3000), 'approval');

  // 7. Terminated turn never falsely reports approval
  const dbDone = makeDb('done', [
    userStep,
    { idx: 1, type: 15, status: 3, meta: pbStepMeta({ createdAtMs: t0 + 50, completedAtMs: t0 + 200 }), payload: pbPlannerPayload({ toolCalls: [pbToolCall('ask_question', {})] }) },
  ], [{ reason: 4, lastStepIndex: 1 }]);
  assert.equal(desktopPetTurnState('c1', readConversationSnapshot(dbDone, true), t0 + 5000), 'completed');
});
