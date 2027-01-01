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
import { createSqliteSnapshotCache } from '../agy-capsule/sidecars/agy_capsule/sqlite_cache.mjs';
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
  assert.equal(phase({ hasStreamingPlanner: true, hasThinkingPlanner: true }), 'thinking');
  assert.equal(phase({ hasActiveTool: true, hasActiveLookupTool: true }), 'thinking');
  assert.equal(phase({ hasActiveTool: true, hasActiveLookupTool: false }), 'running');
  assert.equal(phase({ hasApprovalWait: true }), 'approval');
  assert.equal(phase({ waitingSinceMs: 100, turnTerminal: false }, 'unknown'), 'waiting');
  assert.equal(phase({ waitingSinceMs: 100 }, 'completed'), 'completed');
  assert.equal(desktopPetTurnState('selected', { petPhase: 'streaming' }), 'streaming');
  assert.equal(desktopPetTurnState('selected', { petPhase: 'approval' }), 'approval');
  assert.equal(desktopPetTurnState('selected', { petPhase: 'running' }), 'running');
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
  resolveCreation({ response: { newConversation: { prompt: '--model example\n中文', conversationId: created } } });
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
const petAtlasScript = fileURLToPath(new URL('../agy-capsule/sidecars/agy_capsule/pet-atlas.ps1', import.meta.url));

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

test('the bundled motion atlas covers every Windows action at a shared resting pose', { skip: process.platform !== 'win32' }, t => {
  const custom = mkdtempSync(join(tmpdir(), 'agy override '));
  t.after(() => rmSync(custom, { recursive: true, force: true }));
  writeFileSync(join(custom, 'idle.png'), makeSolidPng(16, 16));
  const result = runPetAssetsProbe(`
    $dir = Join-Path (Split-Path -Parent $env:PET_SCRIPT) 'pet-assets'
    $pack = Resolve-DesktopPetAssets $dir
    $custom = Resolve-DesktopPetAssets $dir $env:PET_OVERRIDE
    [pscustomobject]@{
      mode = $pack.Mode
      actions = @($pack.Clips.Keys | Sort-Object)
      start = @($pack.Clips.Values | ForEach-Object { $_.frames[0] } | Sort-Object -Unique)
      customMode = $custom.Mode
    } | ConvertTo-Json -Compress
  `, { PET_SCRIPT: petAssetsScript, PET_OVERRIDE: custom });
  assert.deepEqual(result, { mode: 'motion', actions: [0, 3, 4, 5, 6, 7, 8], start: [0], customMode: 'frames' });
});

test('Windows pet joins clips at rest, releases held poses and preserves the phase of shared actions', { skip: process.platform !== 'win32' }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy motion '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'motion.png'), makeSolidPng(1536, 416));
  const clips = {
    idle: { frames: [0, 1] }, wave: { frames: [0, 2] },
    typing: { frames: [0, 3, 4, 0, 5] }, reading: { frames: [0, 6] },
    stretch: { frames: [0, 7] }, waiting: { frames: [0, 8, 9, 10, 11], loop: [2, 3] },
    failed: { frames: [0, 12, 13, 14], loop: [2, 2] },
  };
  writeFileSync(join(dir, 'motion.json'), JSON.stringify(clips));
  const result = runPetAssetsProbe(`
    Add-Type -AssemblyName PresentationFramework
    $petAssets = Resolve-DesktopPetAssets $env:PET_TEST_DIR $env:PET_TEST_DIR
    $win = [Windows.Window]::new()
    $face = [Windows.Controls.Grid]::new()
    $sprite = [Windows.Controls.Image]::new()
    $placeholder = [Windows.Controls.Border]::new()
    . '${petAtlasScript.replaceAll("'", "''")}'
    $atlasTimer.Stop()
    $petClock = @{ElapsedMilliseconds=0}
    $view = @{state='idle'}
    function Show-TestFrame($state, $animate=$true) {
        $view.state = $state
        Update-AtlasPet $animate
        $petClock.ElapsedMilliseconds += 42
        $rect = $sprite.Source.SourceRect
        $rect.X / 192 + 8 * $rect.Y / 208
    }
    $frames = foreach ($state in @(
        'idle','idle','idle',
        'running','streaming','thinking','thinking',
        'queued','queued','waiting','interrupted','waiting','running','running',
        'streaming','failed','failed','failed','failed','failed',
        'completed','completed','completed','completed','completed','completed','completed'
    )) { Show-TestFrame $state }
    $still = Show-TestFrame failed $false
    $hover = foreach ($target in @(11,11,11,11,0,0,11,0)) {
        Update-PetMotion $target $petClock.ElapsedMilliseconds $true
        $petClock.ElapsedMilliseconds += 42
        $petClips[$script:petRow].frames[$script:petCol]
    }
    $petClips[8] = @{ frames=@(0,1,2,3,4); loop=@(2,3) }
    $focus = foreach ($state in @('thinking','thinking','thinking','thinking','running','running','running')) {
        Show-TestFrame $state
    }
    $petClips = $null
    $script:petRow = -1
    $petFrames = @{}
    $petClock.ElapsedMilliseconds = 2000
    $null = Show-TestFrame running
    $petClock.ElapsedMilliseconds += 120
    $null = Show-TestFrame streaming
    $null = Show-TestFrame running
    @{ frames=$frames; focus=$focus; hover=$hover; still=$still; v2Column=$script:petCol } | ConvertTo-Json -Compress
  `, { PET_TEST_DIR: dir });
  assert.deepEqual(result.frames, [
    0, 2, 0,
    3, 4, 0, 6,
    0, 8, 9, 10, 9, 11, 0,
    3, 4, 0, 12, 13, 13,
    14, 0, 7, 0, 6, 0, 1,
  ]);
  assert.equal(result.still, 13);
  assert.deepEqual(result.hover, [0, 8, 9, 9, 11, 0, 8, 0]);
  assert.deepEqual(result.focus, [1, 2, 3, 2, 4, 0, 3]);
  assert.equal(result.v2Column, 1);
  writeFileSync(join(dir, 'motion.json'), JSON.stringify({ ...clips, failed: { frames: [0, 1], loop: [1, 1] } }));
  writeFileSync(join(dir, 'idle.png'), makeSolidPng(16, 16));
  assert.equal(runPetAssetsProbe(`
    (Resolve-DesktopPetAssets $env:PET_TEST_DIR $env:PET_TEST_DIR).Mode | ConvertTo-Json
  `, { PET_TEST_DIR: dir }), 'frames', 'missing release must fall back to the existing sprites');
});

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
  unlinkSync(join(custom, 'atlas.png'));
  unlinkSync(join(custom, 'gemini-argon-v2.png'));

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

test('Windows desktop pet enables Per-Monitor DPI awareness before WPF and decouples shadows from text', { skip: process.platform !== 'win32' }, () => {
  const scriptPath = fileURLToPath(new URL('../agy-capsule/sidecars/agy_capsule/desktop_pet.ps1', import.meta.url));
  const atlasScriptPath = fileURLToPath(new URL('../agy-capsule/sidecars/agy_capsule/pet-atlas.ps1', import.meta.url));
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const ps = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const probeScript = `
    $ErrorActionPreference = 'Stop'
    $path = '${scriptPath.replaceAll("'", "''")}'
    $atlasPath = '${atlasScriptPath.replaceAll("'", "''")}'
    $errs = $null; $toks = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$toks, [ref]$errs)
    $errsAtlas = $null; $toksAtlas = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($atlasPath, [ref]$toksAtlas, [ref]$errsAtlas)
    $src = Get-Content -LiteralPath $path -Raw -Encoding UTF8
    $atlasSrc = Get-Content -LiteralPath $atlasPath -Raw -Encoding UTF8
    $dpiIdx = $src.IndexOf('[AgyPetDpi]::Enable()')
    $wpfIdx = $src.IndexOf('PresentationFramework')
    # Extract XAML template and verify it loads in WPF and no DropShadowEffect wraps text or buttons.
    $m = [regex]::Match($src, '(?s)\\$xamlTemplate = @''\\r?\\n(.*?)\\r?\\n''@')
    if (-not $m.Success) { throw 'Failed to locate $xamlTemplate in desktop_pet.ps1' }
    $xamlText = $m.Groups[1].Value
    foreach ($k in @('SURFACE','TEXT','SUB','PLACEHOLDER','LINE','HOVER','FIELD','SEND_BG','SEND_DISABLED','SEND_FG','MENU_BG')) {
      $xamlText = $xamlText.Replace('@@' + $k + '@@', '#FFFFFF')
    }
    $xamlText = $xamlText.Replace('@@SHADOW@@', '0.2')
    [xml]$doc = $xamlText
    $ns = [System.Xml.XmlNamespaceManager]::new($doc.NameTable)
    $ns.AddNamespace('x', 'http://schemas.microsoft.com/winfx/2006/xaml/presentation')
    $shadowedText = $doc.SelectNodes('//*[@Effect]//*[self::x:TextBlock or self::x:TextBox or self::x:Path]', $ns).Count
    Add-Type -AssemblyName PresentationFramework
    $win = [System.Windows.Markup.XamlReader]::Load([System.Xml.XmlNodeReader]::new($doc))
    $namesOk = ($null -ne $win.FindName('Bubble')) -and ($null -ne $win.FindName('Toolbar')) -and ($null -ne $win.FindName('Composer')) -and ($null -ne $win.FindName('NoticeBar'))
    [pscustomobject]@{
      parseErrors = $errs.Count
      atlasParseErrors = $errsAtlas.Count
      dpiBeforeWpf = ($dpiIdx -ge 0 -and $wpfIdx -gt $dpiIdx)
      hasPixelSnap = $atlasSrc.Contains('Sync-AtlasPixelSize')
      shadowedText = $shadowedText
      namesOk = $namesOk
    } | ConvertTo-Json -Compress
  `;
  const res = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Sta', '-Command', probeScript], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(out.parseErrors, 0);
  assert.equal(out.atlasParseErrors, 0);
  assert.equal(out.dpiBeforeWpf, true);
  assert.equal(out.hasPixelSnap, true);
  assert.equal(out.shadowedText, 0, 'DropShadowEffect must sit on sibling background borders rather than wrapping text/icons');
  assert.equal(out.namesOk, true);
});

test('Windows desktop pet enables click-through for fullscreen/game windows and suppresses hover while passing through', { skip: process.platform !== 'win32' }, () => {
  const scriptPath = fileURLToPath(new URL('../agy-capsule/sidecars/agy_capsule/desktop_pet.ps1', import.meta.url));
  const atlasScriptPath = fileURLToPath(new URL('../agy-capsule/sidecars/agy_capsule/pet-atlas.ps1', import.meta.url));
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const ps = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const probeScript = `
    $ErrorActionPreference = 'Stop'
    $src = Get-Content -LiteralPath '${scriptPath.replaceAll("'", "''")}' -Raw -Encoding UTF8
    $ms = [regex]::Matches($src, '(?s)Add-Type -TypeDefinition @''\\r?\\n(.*?)\\r?\\n''@')
    $nativeBlock = ($ms | ForEach-Object { $_.Groups[1].Value } | Where-Object { $_ -like '*public static class AgyPetNative*' } | Select-Object -First 1)
    if (-not $nativeBlock) { throw 'Failed to locate AgyPetNative C# block' }
    Add-Type -AssemblyName PresentationFramework
    Add-Type -TypeDefinition $nativeBlock

    $mon = New-Object AgyPetNative+RECT; $mon.Left = 0; $mon.Top = 0; $mon.Right = 2560; $mon.Bottom = 1600
    $work = New-Object AgyPetNative+RECT; $work.Left = 0; $work.Top = 0; $work.Right = 2560; $work.Bottom = 1540
    $rFull = New-Object AgyPetNative+RECT; $rFull.Left = 0; $rFull.Top = 0; $rFull.Right = 2560; $rFull.Bottom = 1600
    $leftMon = New-Object AgyPetNative+RECT; $leftMon.Left = -1920; $leftMon.Bottom = 1080
    $spanning = New-Object AgyPetNative+RECT; $spanning.Left = -1920; $spanning.Right = 2560; $spanning.Bottom = 1600
    $rMax = New-Object AgyPetNative+RECT; $rMax.Left = 0; $rMax.Top = 0; $rMax.Right = 2560; $rMax.Bottom = 1540
    $petR = New-Object AgyPetNative+RECT; $petR.Left = 2200; $petR.Top = 1300; $petR.Right = 2400; $petR.Bottom = 1500
    $clipFull = New-Object AgyPetNative+RECT; $clipFull.Left = 0; $clipFull.Top = 0; $clipFull.Right = 2560; $clipFull.Bottom = 1600
    $clipCenter = New-Object AgyPetNative+RECT; $clipCenter.Left = 1280; $clipCenter.Top = 800; $clipCenter.Right = 1281; $clipCenter.Bottom = 801
    $clipOtherMon = New-Object AgyPetNative+RECT; $clipOtherMon.Left = 2560; $clipOtherMon.Top = 0; $clipOtherMon.Right = 4480; $clipOtherMon.Bottom = 1080
    $clipSameWin = New-Object AgyPetNative+RECT; $clipSameWin.Left = 320; $clipSameWin.Top = 200; $clipSameWin.Right = 2240; $clipSameWin.Bottom = 1280

    # Verify real WPF layered topmost window toggles WS_EX_TRANSPARENT | WS_EX_NOACTIVATE while keeping WS_EX_LAYERED & WS_EX_TOPMOST.
    $w = [Windows.Window]::new()
    $w.WindowStyle = 'None'
    $w.AllowsTransparency = $true
    $w.Background = [Windows.Media.Brushes]::Transparent
    $w.Topmost = $true
    $w.ShowInTaskbar = $false
    $w.ShowActivated = $false
    $w.Opacity = 0
    $w.Width = 2; $w.Height = 2; $w.Left = -30000; $w.Top = -30000
    $w.Show()
    $hwnd = [Windows.Interop.WindowInteropHelper]::new($w).Handle
    $exBefore = [AgyPetNative]::GetExStyle($hwnd)
    $onOk = [AgyPetNative]::SetClickThrough($hwnd, $true)
    $exOn = [AgyPetNative]::GetExStyle($hwnd)
    $offOk = [AgyPetNative]::SetClickThrough($hwnd, $false)
    $exOff = [AgyPetNative]::GetExStyle($hwnd)
    $w.Close()

    $atlasSrc = Get-Content -LiteralPath '${atlasScriptPath.replaceAll("'", "''")}' -Raw -Encoding UTF8

    [pscustomobject]@{
      borderlessGame = [AgyPetNative]::IsRectCoveringMonitor($rFull, $mon, $work, $false, 2)
      spansPetMonitor = [AgyPetNative]::IsRectCoveringMonitor($spanning, $leftMon, $leftMon, $false, 5)
      otherMonitorOnly = [AgyPetNative]::IsRectCoveringMonitor($rFull, $leftMon, $leftMon, $false, 3)
      normalMaximized = [AgyPetNative]::IsRectCoveringMonitor($rMax, $mon, $work, $true, 5)
      autoHideNormalMax = [AgyPetNative]::IsRectCoveringMonitor($rFull, $mon, $mon, $true, 5)
      autoHideBorderless = [AgyPetNative]::IsRectCoveringMonitor($rFull, $mon, $mon, $false, 5)
      autoHideQunsBusy = [AgyPetNative]::IsRectCoveringMonitor($rFull, $mon, $mon, $true, 2)
      shellProgman = [AgyPetNative]::IsShellWindowClass('Progman')
      shellGame = [AgyPetNative]::IsShellWindowClass('UnityWndClass')
      cursorHiddenSameMon = [AgyPetNative]::IsCursorHidden(0, $true, $false)
      cursorHiddenOnPetMon = [AgyPetNative]::IsCursorHidden(0, $false, $true)
      cursorHiddenOtherMon = [AgyPetNative]::IsCursorHidden(0, $false, $false)
      cursorShowing = [AgyPetNative]::IsCursorHidden(1, $true, $true)
      cursorTouchSuppressed = [AgyPetNative]::IsCursorHidden(2, $true, $true)
      clipUnconfined = [AgyPetNative]::IsCursorClipped($clipFull, 2560, 1600, $petR, $true)
      clipCenterLockSameMon = [AgyPetNative]::IsCursorClipped($clipCenter, 2560, 1600, $petR, $true)
      clipCenterLockOtherMon = [AgyPetNative]::IsCursorClipped($clipCenter, 4480, 1600, $petR, $false)
      clipOtherMonitor = [AgyPetNative]::IsCursorClipped($clipOtherMon, 4480, 1600, $petR, $false)
      clipSameMonitorWin = [AgyPetNative]::IsCursorClipped($clipSameWin, 2560, 1600, $petR, $true)
      onOk = $onOk
      offOk = $offOk
      hasLayeredOn = (($exOn -band 0x80000) -ne 0)
      hasTopmostOn = (($exOn -band 0x8) -ne 0)
      hasTransparentOn = (($exOn -band 0x20) -ne 0)
      hasNoActivateOn = (($exOn -band 0x8000000) -ne 0)
      hasLayeredOff = (($exOff -band 0x80000) -ne 0)
      hasTopmostOff = (($exOff -band 0x8) -ne 0)
      hasTransparentOff = (($exOff -band 0x20) -ne 0)
      hasNoActivateOff = (($exOff -band 0x8000000) -ne 0)
      exRestored = ($exOff -eq $exBefore)
      atlasChecksClickThrough = $atlasSrc.Contains('-not $script:clickThrough')
    } | ConvertTo-Json -Compress
  `;
  const encoded = Buffer.from(probeScript, 'utf16le').toString('base64');
  const res = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Sta', '-EncodedCommand', encoded], { encoding: 'utf8', timeout: 25_000 });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const out = JSON.parse(res.stdout.trim().split(/\r?\n/).at(-1));
  assert.deepEqual(out, {
    borderlessGame: true,
    spansPetMonitor: true,
    otherMonitorOnly: false,
    normalMaximized: false,
    autoHideNormalMax: false,
    autoHideBorderless: true,
    autoHideQunsBusy: true,
    shellProgman: true,
    shellGame: false,
    cursorHiddenSameMon: true,
    cursorHiddenOnPetMon: true,
    cursorHiddenOtherMon: false,
    cursorShowing: false,
    cursorTouchSuppressed: false,
    clipUnconfined: false,
    clipCenterLockSameMon: true,
    clipCenterLockOtherMon: false,
    clipOtherMonitor: false,
    clipSameMonitorWin: true,
    onOk: true,
    offOk: false,
    hasLayeredOn: true,
    hasTopmostOn: true,
    hasTransparentOn: true,
    hasNoActivateOn: true,
    hasLayeredOff: true,
    hasTopmostOff: true,
    hasTransparentOff: false,
    hasNoActivateOff: false,
    exRestored: true,
    atlasChecksClickThrough: true,
  });
});

test('Windows pet resolves approval overrides on built-in/custom v2.0 motion atlases and frames fallback', { skip: process.platform !== 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'agy approval motion '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const builtin = join(root, 'builtin');
  const custom = join(root, 'custom');
  mkdirSync(builtin, { recursive: true });
  mkdirSync(custom, { recursive: true });

  const clips = {
    idle: { frames: [0, 1] },
    typing: { frames: [0, 2, 3] },
    waiting: { frames: [0, 4, 5, 6], loop: [2, 2] },
    reading: { frames: [0, 7] },
  };
  writeFileSync(join(builtin, 'motion.png'), makeSolidPng(1536, 416));
  writeFileSync(join(builtin, 'motion.json'), JSON.stringify(clips));
  writeFileSync(join(builtin, 'idle.png'), makeSolidPng(16, 16));
  writeFileSync(join(builtin, 'queued.png'), makeSolidPng(16, 16));

  // 1. Built-in motion atlas without custom approval.png -> approval reuses waiting (row 6).
  const noOverride = runPetAssetsProbe(`
    Add-Type -AssemblyName PresentationFramework
    $petAssets = Resolve-DesktopPetAssets $env:PET_BUILTIN $env:PET_CUSTOM
    $win = [Windows.Window]::new()
    $face = [Windows.Controls.Grid]::new()
    $sprite = [Windows.Controls.Image]::new()
    $placeholder = [Windows.Controls.Border]::new()
    . '${petAtlasScript.replaceAll("'", "''")}'
    $atlasTimer.Stop()
    $petClock = @{ElapsedMilliseconds=0}
    $view = @{state='approval'}
    Update-AtlasPet $true
    $petClock.ElapsedMilliseconds += 42
    Update-AtlasPet $true
    [pscustomobject]@{
      mode = $petAssets.Mode
      approvalCount = $petAssets.ApprovalFrames.Count
      row = $script:petRow
      frame = $petClips[$script:petRow].frames[$script:petCol]
    } | ConvertTo-Json -Compress
  `, { PET_BUILTIN: builtin, PET_CUSTOM: custom });
  assert.deepEqual(noOverride, { mode: 'motion', approvalCount: 0, row: 6, frame: 4 });

  // 2. Built-in motion atlas + approval.png only in custom dir -> stays in motion mode, plays custom approval, then returns cleanly to motion typing.
  writeFileSync(join(custom, 'approval-01.png'), makeSolidPng(48, 48, [244, 114, 182, 255]));
  writeFileSync(join(custom, 'approval-02.png'), makeSolidPng(64, 64, [244, 114, 182, 255]));
  const builtinMotionWithApproval = runPetAssetsProbe(`
    Add-Type -AssemblyName PresentationFramework
    $petAssets = Resolve-DesktopPetAssets $env:PET_BUILTIN $env:PET_CUSTOM
    $win = [Windows.Window]::new()
    $face = [Windows.Controls.Grid]::new()
    $sprite = [Windows.Controls.Image]::new()
    $placeholder = [Windows.Controls.Border]::new()
    . '${petAtlasScript.replaceAll("'", "''")}'
    $atlasTimer.Stop()
    $petClock = @{ElapsedMilliseconds=0}
    $view = @{state='approval'}
    Update-AtlasPet $true
    $w1 = $sprite.Source.PixelWidth
    $petClock.ElapsedMilliseconds += 150
    Update-AtlasPet $true
    $w2 = $sprite.Source.PixelWidth
    $view.state = 'running'
    Update-AtlasPet $true
    $afterRow = $script:petRow
    $afterRect = $sprite.Source.SourceRect
    [pscustomobject]@{
      mode = $petAssets.Mode
      atlasPath = $petAssets.AtlasPath
      approvalCount = $petAssets.ApprovalFrames.Count
      w1 = $w1
      w2 = $w2
      afterRow = $afterRow
      afterCell = $afterRect.X / 192 + 8 * $afterRect.Y / 208
    } | ConvertTo-Json -Compress
  `, { PET_BUILTIN: builtin, PET_CUSTOM: custom });
  assert.equal(builtinMotionWithApproval.mode, 'motion');
  assert.equal(builtinMotionWithApproval.atlasPath, join(builtin, 'motion.png'));
  assert.equal(builtinMotionWithApproval.approvalCount, 2);
  assert.equal(builtinMotionWithApproval.w1, 48);
  assert.equal(builtinMotionWithApproval.w2, 64);
  assert.equal(builtinMotionWithApproval.afterRow, 7);
  assert.equal(builtinMotionWithApproval.afterCell, 0);

  // 3. Custom motion atlas + custom approval overrides -> both motion and ApprovalFrames are returned.
  writeFileSync(join(custom, 'motion.png'), makeSolidPng(1536, 416));
  writeFileSync(join(custom, 'motion.json'), JSON.stringify(clips));
  const customMotionWithApproval = runPetAssetsProbe(`
    $res = Resolve-DesktopPetAssets $env:PET_BUILTIN $env:PET_CUSTOM
    [pscustomobject]@{ mode = $res.Mode; atlasPath = $res.AtlasPath; approvalCount = $res.ApprovalFrames.Count } | ConvertTo-Json -Compress
  `, { PET_BUILTIN: builtin, PET_CUSTOM: custom });
  assert.equal(customMotionWithApproval.mode, 'motion');
  assert.equal(customMotionWithApproval.atlasPath, join(custom, 'motion.png'));
  assert.equal(customMotionWithApproval.approvalCount, 2);

  // 4. Legacy frames-only fallback (no motion or Pets v2 atlas) with only custom approval frames still resolves ApprovalFrames.
  unlinkSync(join(custom, 'motion.png'));
  unlinkSync(join(custom, 'motion.json'));
  unlinkSync(join(builtin, 'motion.png'));
  unlinkSync(join(builtin, 'motion.json'));
  const framesFallback = runPetAssetsProbe(`
    $res = Resolve-DesktopPetAssets $env:PET_BUILTIN $env:PET_CUSTOM
    $idle = @()
    foreach ($d in $res.FrameDirs) { $idle = @(Read-StateFrames $d 'idle'); if ($idle.Count -gt 0) { break } }
    [pscustomobject]@{
      mode = $res.Mode
      approvalCount = $res.ApprovalFrames.Count
      approvalW = $res.ApprovalFrames[0].PixelWidth
      idleW = $idle[0].PixelWidth
    } | ConvertTo-Json -Compress
  `, { PET_BUILTIN: builtin, PET_CUSTOM: custom });
  assert.deepEqual(framesFallback, { mode: 'frames', approvalCount: 2, approvalW: 48, idleW: 16 });
});

test('lookup and user-prompt tool classifiers handle read-only, compound, and JSON boundaries safely', () => {
  assert.equal(isLookupToolCall('read_file'), true);
  assert.equal(isLookupToolCall('grep_search'), true);
  assert.equal(isLookupToolCall('search_web'), true);
  assert.equal(isLookupToolCall('write_file'), false);
  assert.equal(isLookupToolCall('invoke_subagent', JSON.stringify({ TypeName: 'research' })), true);
  assert.equal(isLookupToolCall('invoke_subagent', JSON.stringify({ TypeName: 'browser' })), true);
  assert.equal(isLookupToolCall('invoke_subagent', JSON.stringify({ TypeName: 'self' })), false);
  assert.equal(isLookupToolCall('call_mcp_tool', JSON.stringify({ ToolName: 'read_text' })), true);
  assert.equal(isLookupToolCall('call_mcp_tool', JSON.stringify({ ToolName: 'click' })), false);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'rg needle src/' })), true);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'git status' })), true);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'rg needle && rm -rf /' })), false);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'ls > out.txt' })), false);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'ls $(id)' })), false);
  assert.equal(isLookupToolCall('run_command', JSON.stringify({ CommandLine: 'npm test' })), false);

  assert.equal(isUserPromptToolCall('ask_question', '{}'), true);
  assert.equal(isUserPromptToolCall('notify_user', JSON.stringify({ BlockedOnUser: true })), true);
  assert.equal(isUserPromptToolCall('notify_user', JSON.stringify({ BlockedOnUser: false })), false);
  assert.equal(isUserPromptToolCall('write_file', JSON.stringify({ ArtifactMetadata: { RequestFeedback: true } })), true);
  assert.equal(isUserPromptToolCall('write_file', JSON.stringify({ Content: '"RequestFeedback": true' })), false);
  assert.equal(isUserPromptToolCall('edit_file', JSON.stringify({ RequestFeedback: true })), true);
  assert.equal(isUserPromptToolCall('run_command', JSON.stringify({ CommandLine: 'echo hi' })), false);
});

test('SQLite pet-phase reads are opt-in and trigger approval only on explicit user-wait signals', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pet-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'conv.db');

  const varint = n => {
    const out = [];
    let v = BigInt(n);
    while (v >= 0x80n) { out.push(Number((v & 0x7fn) | 0x80n)); v >>= 7n; }
    out.push(Number(v));
    return Buffer.from(out);
  };
  const pbBytes = (fno, buf) => Buffer.concat([varint((fno << 3) | 2), varint(buf.length), buf]);
  const pbStr = (fno, str) => pbBytes(fno, Buffer.from(str, 'utf8'));
  const pbVar = (fno, val) => Buffer.concat([varint(fno << 3), varint(val)]);
  const pbTs = sec => pbVar(1, sec);
  const pbToolCall = (name, args = '{}') => Buffer.concat([pbStr(2, name), pbStr(3, args)]);
  const pbPlannerPayload = ({ response = '', thinking = '', toolCalls = [] }) => {
    const parts = [];
    if (response) parts.push(pbStr(1, response));
    if (thinking) parts.push(pbStr(3, thinking));
    for (const tc of toolCalls) parts.push(pbBytes(7, pbToolCall(tc.name, tc.args)));
    return pbBytes(20, Buffer.concat(parts));
  };

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
  `);
  const insertStep = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
  const clearSteps = db.prepare('DELETE FROM steps');

  const userMeta = pbBytes(1, pbTs(1000));
  const cache = createSqliteSnapshotCache(readConversationSnapshot);

  // 1. Active lookup tool is skipped when includePetPhase=false (default) and detected when includePetPhase=true.
  insertStep.run(0, 14, 3, userMeta, null);
  insertStep.run(1, 21, 8, Buffer.concat([pbBytes(1, pbTs(1001)), pbBytes(4, pbToolCall('read_file'))]), null);
  const snapOff = cache.read(dbPath, true, false);
  assert.equal(snapOff.turnQueue.hasActiveLookupTool, false, 'pet-only tool classification must be skipped when disabled');
  const snapOn = cache.read(dbPath, true, true);
  assert.equal(snapOn.turnQueue.hasActiveLookupTool, true);
  assert.equal(desktopPetTurnState('conv', snapOn), 'thinking');

  // 2. Streaming planner with thinking-only vs visible reply (only read when includePetPhase=true).
  clearSteps.run();
  insertStep.run(0, 14, 3, userMeta, null);
  insertStep.run(1, 15, 8, pbBytes(1, pbTs(1001)), pbPlannerPayload({ thinking: 'reasoning...' }));
  assert.equal(readConversationSnapshot(dbPath, true, false).turnQueue.hasThinkingPlanner, false);
  assert.equal(desktopPetTurnState('conv', readConversationSnapshot(dbPath, true, true)), 'thinking');

  clearSteps.run();
  insertStep.run(0, 14, 3, userMeta, null);
  insertStep.run(1, 15, 8, pbBytes(1, pbTs(1001)), pbPlannerPayload({ thinking: 'reasoning...', response: 'Answer:' }));
  assert.equal(desktopPetTurnState('conv', readConversationSnapshot(dbPath, true, true)), 'streaming');

  // 3. Buffered ask_question triggers approval immediately; plain read_file/run_command tool calls stay waiting (no timeout false positive).
  clearSteps.run();
  insertStep.run(0, 14, 3, userMeta, null);
  insertStep.run(1, 15, 3, Buffer.concat([pbBytes(1, pbTs(1001)), pbBytes(8, pbTs(1002))]),
    pbPlannerPayload({ toolCalls: [{ name: 'ask_question', args: '{"questions":[]}' }] }));
  assert.equal(readConversationSnapshot(dbPath, true, false).turnQueue.hasApprovalWait, false);
  assert.equal(desktopPetTurnState('conv', readConversationSnapshot(dbPath, true, true)), 'approval');

  clearSteps.run();
  insertStep.run(0, 14, 3, userMeta, null);
  insertStep.run(1, 15, 3, Buffer.concat([pbBytes(1, pbTs(1001)), pbBytes(8, pbTs(1002))]),
    pbPlannerPayload({ toolCalls: [{ name: 'read_file', args: '{"Path":"/a"}' }] }));
  const pendingRead = readConversationSnapshot(dbPath, true, true);
  assert.equal(pendingRead.turnQueue.hasApprovalWait, false);
  assert.equal(desktopPetTurnState('conv', pendingRead), 'waiting');

  // 4. Explicit status=9 step triggers approval even when includePetPhase=false (no extra SQLite reads needed).
  clearSteps.run();
  insertStep.run(0, 14, 3, userMeta, null);
  insertStep.run(1, 21, 9, Buffer.concat([pbBytes(1, pbTs(1001)), pbBytes(4, pbToolCall('run_command'))]), null);
  assert.equal(desktopPetTurnState('conv', readConversationSnapshot(dbPath, true, false)), 'approval');
  db.close();
});
