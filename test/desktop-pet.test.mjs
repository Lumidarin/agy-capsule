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
import { createDesktopPet, desktopPetTurnState } from '../agy-capsule/sidecars/agy_capsule/desktop_pet.mjs';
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
