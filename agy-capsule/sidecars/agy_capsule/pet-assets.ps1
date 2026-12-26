# Desktop pet asset resolution: prefer user-owned overrides under
# ~/.gemini/config/agy-capsule/desktop-pet/ so plugin updates never overwrite them.
Add-Type -AssemblyName PresentationCore
$script:LegacyPetStates = @('idle', 'unknown', 'queued', 'running', 'completed', 'failed', 'interrupted')
$script:LegacyPetFramePattern = '^(' + ($script:LegacyPetStates -join '|') + ')(-[0-9]{2})?\.png$'
$script:MaxPetImageBytes = 32 * 1024 * 1024

function Get-CustomDesktopPetDirectory([string]$UserProfile = $env:USERPROFILE) {
    if ([string]::IsNullOrWhiteSpace($UserProfile)) { return '' }
    return (Join-Path $UserProfile '.gemini\config\agy-capsule\desktop-pet')
}

function Read-Frame([string]$file) {
    $info = [System.IO.FileInfo]::new($file)
    if (-not $info.Exists -or $info.Length -le 0 -or $info.Length -gt $script:MaxPetImageBytes) {
        throw 'Invalid image file'
    }
    # Decode PNGs from a stream so special path characters work and the file can be replaced immediately.
    $stream = $info.OpenRead()
    try {
        $decoder = [System.Windows.Media.Imaging.PngBitmapDecoder]::new(
            $stream, [System.Windows.Media.Imaging.BitmapCreateOptions]::None,
            [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad)
        $image = $decoder.Frames[0]
        $image.Freeze()
        return $image
    } finally {
        $stream.Dispose()
    }
}

function Read-PetsV2Atlas([string]$file) {
    if ([string]::IsNullOrWhiteSpace($file) -or -not (Test-Path -LiteralPath $file -PathType Leaf)) {
        return $null
    }
    try {
        $sheet = Read-Frame $file
        if ($sheet.PixelWidth -eq 1536 -and $sheet.PixelHeight -eq 2288) {
            return @{ Path = $file; Image = $sheet }
        }
    } catch { }
    return $null
}

# Continuous clips use the same 8-column grid as Pets v2, with a variable number of rows.
function Read-PetMotion([string]$dir) {
    $file = Join-Path $dir 'motion.json'
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return }
    try {
        $manifest = Get-Content -LiteralPath $file -Encoding UTF8 -Raw | ConvertFrom-Json -ErrorAction Stop
        $path = Join-Path $dir 'motion.png'
        $sheet = Read-Frame $path
        if ($sheet.PixelWidth -ne 1536 -or $sheet.PixelHeight % 208 -ne 0) { return }
        $count = $sheet.PixelHeight / 208 * 8
        $names = @{0='idle'; 3='wave'; 4='stretch'; 5='failed'; 6='waiting'; 7='typing'; 8='reading'}
        $clips = @{}
        foreach ($row in $names.Keys) {
            $clip = $manifest.($names[$row])
            if ($null -eq $clip) { continue }
            if ($clip.frames -isnot [array] -or $clip.frames.Count -eq 0 -or $clip.frames[0] -ne 0) { return }
            foreach ($i in $clip.frames) {
                if ($i -isnot [int] -and $i -isnot [long] -or $i -lt 0 -or $i -ge $count) { return }
            }
            # Reading can also sustain the focused pose while the model is thinking.
            if ($row -in 5,6 -or ($row -eq 8 -and $null -ne $clip.loop)) {
                if ($clip.loop -isnot [array] -or $clip.loop.Count -ne 2) { return }
                foreach ($i in $clip.loop) {
                    if ($i -isnot [int] -and $i -isnot [long]) { return }
                }
                $a, $b = $clip.loop
                if ($a -lt 1 -or $a -gt $b -or $b -ge $clip.frames.Count - 1) { return }
            } elseif ($null -ne $clip.loop) { return }
            $clips[$row] = $clip
        }
        if ($clips[0]) {
            return @{ Mode='motion'; Atlas=$sheet; AtlasPath=$path; Clips=$clips; FrameDirs=@($dir) }
        }
    } catch { }
}

function Read-FrameList([string[]]$paths) {
    foreach ($path in $paths) {
        if ([string]::IsNullOrWhiteSpace($path)) { continue }
        try { Read-Frame $path } catch { }
    }
}

function Read-ExactStateFrames([string]$dir, [string]$state) {
    if ([string]::IsNullOrWhiteSpace($dir) -or -not (Test-Path -LiteralPath $dir -PathType Container)) {
        return
    }
    $numbered = @(Get-ChildItem -LiteralPath $dir -Filter "$state-*.png" -File -ErrorAction SilentlyContinue |
        Where-Object Name -Match ('^' + [regex]::Escape($state) + '-[0-9]{2}\.png$') |
        Sort-Object Name | ForEach-Object { $_.FullName })
    if ($numbered.Count -gt 0) {
        $loaded = @(Read-FrameList $numbered)
        if ($loaded.Count -gt 0) { return $loaded }
    }
    $single = Join-Path $dir "$state.png"
    if (Test-Path -LiteralPath $single -PathType Leaf) {
        $loaded = @(Read-FrameList @($single))
        if ($loaded.Count -gt 0) { return $loaded }
    }
}

function Read-StateFrames([string]$dir, [string]$state) {
    $exact = @(Read-ExactStateFrames $dir $state)
    if ($exact.Count -gt 0) { return $exact }
    if ($state -ne 'idle' -and -not [string]::IsNullOrWhiteSpace($dir) -and (Test-Path -LiteralPath $dir -PathType Container)) {
        $idleFile = Join-Path $dir 'idle.png'
        if (Test-Path -LiteralPath $idleFile -PathType Leaf) {
            $loaded = @(Read-FrameList @($idleFile))
            if ($loaded.Count -gt 0) { return $loaded }
        }
        $idleNumbered = @(Get-ChildItem -LiteralPath $dir -Filter 'idle-*.png' -File -ErrorAction SilentlyContinue |
            Where-Object Name -Match '^idle-[0-9]{2}\.png$' |
            Sort-Object Name | ForEach-Object { $_.FullName })
        if ($idleNumbered.Count -gt 0) {
            foreach ($path in $idleNumbered) {
                $loaded = @(Read-FrameList @($path))
                if ($loaded.Count -gt 0) { return $loaded }
            }
        }
    }
}

function Test-HasCustomFrameSprites([string]$dir) {
    if ([string]::IsNullOrWhiteSpace($dir) -or -not (Test-Path -LiteralPath $dir -PathType Container)) {
        return $false
    }
    $files = @(Get-ChildItem -LiteralPath $dir -Filter '*.png' -File -ErrorAction SilentlyContinue |
        Where-Object Name -Match $script:LegacyPetFramePattern | Sort-Object Name)
    foreach ($file in $files) {
        try {
            $null = Read-Frame $file.FullName
            return $true
        } catch { }
    }
    return $false
}

function Resolve-DesktopPetAssets([string]$BuiltinDir, [string]$CustomDir = '') {
    $hasCustomDir = (-not [string]::IsNullOrWhiteSpace($CustomDir)) -and (Test-Path -LiteralPath $CustomDir -PathType Container)
    $approvalFrames = if ($hasCustomDir) { @(Read-ExactStateFrames $CustomDir 'approval') } else { @() }
    if ($hasCustomDir) {
        $motion = Read-PetMotion $CustomDir
        if ($motion) {
            $motion.ApprovalFrames = $approvalFrames
            return $motion
        }
        foreach ($name in @('atlas.png', 'gemini-argon-v2.png')) {
            $hit = Read-PetsV2Atlas (Join-Path $CustomDir $name)
            if ($hit) {
                return @{
                    Mode = 'atlas'
                    Atlas = $hit.Image
                    AtlasPath = $hit.Path
                    FrameDirs = @($CustomDir, $BuiltinDir)
                    ApprovalFrames = $approvalFrames
                }
            }
        }
        if (Test-HasCustomFrameSprites $CustomDir) {
            # Custom frame sprites take precedence over all bundled assets.
            return @{
                Mode = 'frames'
                Atlas = $null
                AtlasPath = $null
                FrameDirs = @($CustomDir, $BuiltinDir)
                ApprovalFrames = $approvalFrames
            }
        }
    }
    $motion = Read-PetMotion $BuiltinDir
    if ($motion) {
        $motion.ApprovalFrames = $approvalFrames
        return $motion
    }
    $builtinAtlas = Read-PetsV2Atlas (Join-Path $BuiltinDir 'gemini-argon-v2.png')
    if ($builtinAtlas) {
        return @{
            Mode = 'atlas'
            Atlas = $builtinAtlas.Image
            AtlasPath = $builtinAtlas.Path
            FrameDirs = @($BuiltinDir)
            ApprovalFrames = $approvalFrames
        }
    }
    return @{
        Mode = 'frames'
        Atlas = $null
        AtlasPath = $null
        FrameDirs = @($BuiltinDir)
        ApprovalFrames = $approvalFrames
    }
}
