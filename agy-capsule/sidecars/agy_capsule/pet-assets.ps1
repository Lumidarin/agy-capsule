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
    # Load from an in-memory buffer so paths containing '#', '%', etc. work and the file is never locked.
    $bytes = [System.IO.File]::ReadAllBytes($file)
    $stream = [System.IO.MemoryStream]::new($bytes, $false)
    try {
        $image = [System.Windows.Media.Imaging.BitmapImage]::new()
        $image.BeginInit()
        $image.CacheOption = [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
        $image.StreamSource = $stream
        $image.EndInit()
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

function Read-FrameList([string[]]$paths) {
    foreach ($path in $paths) {
        if ([string]::IsNullOrWhiteSpace($path)) { continue }
        try { Read-Frame $path } catch { }
    }
}

function Read-StateFrames([string]$dir, [string]$state) {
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
    if ($state -ne 'idle') {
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
    if ($hasCustomDir) {
        foreach ($name in @('atlas.png', 'gemini-argon-v2.png')) {
            $hit = Read-PetsV2Atlas (Join-Path $CustomDir $name)
            if ($hit) {
                return @{
                    Mode = 'atlas'
                    Atlas = $hit.Image
                    AtlasPath = $hit.Path
                    FrameDirs = @($CustomDir, $BuiltinDir)
                }
            }
        }
        if (Test-HasCustomFrameSprites $CustomDir) {
            # Custom legacy frame sprites intentionally override the built-in Pets v2 atlas.
            return @{
                Mode = 'frames'
                Atlas = $null
                AtlasPath = $null
                FrameDirs = @($CustomDir, $BuiltinDir)
            }
        }
    }
    $builtinAtlas = Read-PetsV2Atlas (Join-Path $BuiltinDir 'gemini-argon-v2.png')
    if ($builtinAtlas) {
        return @{
            Mode = 'atlas'
            Atlas = $builtinAtlas.Image
            AtlasPath = $builtinAtlas.Path
            FrameDirs = @($BuiltinDir)
        }
    }
    return @{
        Mode = 'frames'
        Atlas = $null
        AtlasPath = $null
        FrameDirs = @($BuiltinDir)
    }
}
