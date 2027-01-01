# Pets v2: 8 columns, 11 rows, transparent 192 x 208 cells.
$petRows = @(
    @(280,110,110,140,140,320), @(120,120,120,120,120,120,120,220),
    @(120,120,120,120,120,120,120,220), @(140,140,140,280), @(180,220,500,260,240),
    @(140,140,140,140,140,140,140,240), @(150,150,150,150,150,260),
    @(120,120,120,120,120,220), @(150,150,150,150,150,280)
)
$petFrames = @{}
$petAtlas = $null
$petClips = $petAssets.Clips
$petApprovalFrames = if ($petAssets.ApprovalFrames) { @($petAssets.ApprovalFrames) } else { @() }
$sheet = $petAssets.Atlas
if ($sheet) {
    try {
        for ($row = 0; $row -lt $sheet.PixelHeight / 208; $row++) {
            $count = if (-not $petClips -and $row -lt 9) { $petRows[$row].Count } else { 8 }
            for ($col = 0; $col -lt $count; $col++) {
                $rect = [System.Windows.Int32Rect]::new($col * 192, $row * 208, 192, 208)
                $crop = [System.Windows.Media.Imaging.CroppedBitmap]::new($sheet, $rect)
                $crop.Freeze()
                $petFrames[($row * 8 + $col)] = $crop
            }
        }
        $petAtlas = $sheet
    } catch { $petAtlas = $null }
}

$petClock = [Diagnostics.Stopwatch]::StartNew()
$script:petRow = -1
$script:petNext = 0L
$script:petCol = 0
$script:petState = ''
$script:petDragging = $false
$script:petGreeting = $true
$script:petCelebrating = $false
$atlasTimer = [System.Windows.Threading.DispatcherTimer]::new()
$atlasTimer.Interval = [TimeSpan]::FromMilliseconds(50)

function Update-PetMotion([int]$target, [double]$now, [bool]$motion) {
    $near = $target -eq 11
    if ($near) { $target = 6 }
    if (-not $petClips[$target]) {
        # Partial packs stay in character while the other clips are being made.
        if ($target -eq 3) { $script:petGreeting = $false }
        if ($target -eq 4) { $script:petCelebrating = $false; $target = 8 }
        if (-not $petClips[8] -and $script:view.state -eq 'completed') { $script:petReviewed = $true }
        if (-not $petClips[$target]) { $target = 0 }
    }
    if (-not $motion) {
        $clip = $petClips[$target]
        $still = if ($target -eq 0) { 0 } elseif ($clip.loop) { $clip.loop[0] } else { [Math]::Floor($clip.frames.Count / 2) }
        $sprite.Source = $petFrames[[int]$clip.frames[$still]]
        $script:petRow = -1
        $atlasTimer.Interval = [TimeSpan]::FromMilliseconds(250)
        return
    }
    # Refresh-Pet also calls us on status changes. Only advance once per frame.
    if ($script:petRow -ge 0 -and $now + 5 -lt $script:petNext) { return }
    $row = $script:petRow
    $clip = $petClips[$row]
    if ($clip -and $target -ne $row -and $clip.frames[$script:petCol] -eq 0) {
        # The shared pose is already on screen. Continue from it without repeating it.
        $row = $script:petRow = $target
        $script:petCol = 0
        $clip = $petClips[$target]
    }
    $next = $script:petCol + 1
    if ($row -eq 0 -and $target -ne 0 -and $script:petCol -lt $clip.frames.Count / 2) {
        # Take the shorter path back to rest when interrupted during a slow breath.
        $next = $script:petCol - 1
    }
    if ($clip.loop -and -not ($row -eq 8 -and $target -eq 8 -and $script:view.state -eq 'completed')) {
        $start, $end = $clip.loop
        # The pointer holds the chin-rest pose. A state change plays the release.
        if ($target -eq $row) {
            if ($near -and $script:petCol -eq $start) { $next = $start }
            elseif ($next -eq $end + 1) { $next = $start }
        } elseif ($row -ne 5 -and $script:petCol -lt $start) {
            # Reverse a brief hover or thinking gesture before it reaches the held pose.
            $next = $script:petCol - 1
        } elseif ($next -eq $start + 1) { $next = $end + 1 }
    }
    # Cell 0 is the common pose. Take the latest request at the next authored join.
    if (-not $clip -or $next -ge $clip.frames.Count -or ($target -ne $row -and $clip.frames[$next] -eq 0)) {
        if ($row -eq $target) {
            if ($row -eq 3) { $script:petGreeting = $false; $target = 0 }
            if ($row -eq 4) { $script:petCelebrating = $false; $target = 8 }
            if ($row -eq 8 -and $script:view.state -eq 'completed') { $script:petReviewed = $true; $target = 0 }
        }
        $script:petRow = if ($petClips[$target]) { $target } else { 0 }
        $clip = $petClips[$script:petRow]
        $next = 0
    }
    $script:petCol = $next
    $sprite.Source = $petFrames[[int]$clip.frames[$next]]
    $script:petNext += 1000.0 / 24
    if ($script:petNext -le $now) { $script:petNext = $now + 1000.0 / 24 }
    # Schedule against the clip clock so late dispatcher ticks don't accumulate drift.
    $atlasTimer.Interval = [TimeSpan]::FromMilliseconds([Math]::Max(10.0, [Math]::Ceiling($script:petNext - $now) - 5))
}

function Update-AtlasPet([bool]$motion = [System.Windows.SystemParameters]::ClientAreaAnimation) {
    $state = $script:view.state
    if ($state -ne $script:petState) {
        $script:petCelebrating = $state -eq 'completed' -and $motion
        $script:petReviewed = $false
        $script:petState = $state
    }
    $row = switch ($state) {
        'running' { 7 }
        'streaming' { 7 }
        'thinking' { 8 }
        'approval' { if ($petApprovalFrames.Count -gt 0) { 12 } else { 6 } }
        'waiting' { 6 }
        'queued' { 6 }
        'interrupted' { 6 }
        'completed' { if ($script:petCelebrating) { 4 } elseif ($script:petReviewed) { 0 } else { 8 } }
        'failed' { 5 }
        default { 0 }
    }
    if ($row -ne 0 -or -not $motion) { $script:petGreeting = $false }
    if ($script:petGreeting) {
        $row = 3
    } elseif ($motion -and (-not $script:clickThrough) -and $row -eq 0 -and $state -in 'idle','completed' -and $face.IsLoaded) {
        $cursor = [System.Windows.Forms.Cursor]::Position
        $p = $face.PointFromScreen([System.Windows.Point]::new($cursor.X, $cursor.Y))
        $dx = $p.X - $face.ActualWidth / 2; $dy = $p.Y - $face.ActualHeight / 2
        if ($script:petDragging -or ($dx*$dx + $dy*$dy -lt 125*125)) {
            # Virtual row: waiting frames 01-04, followed by a held pose.
            $row = 11
        }
    }
    $sourceRow = if ($row -eq 11) { 6 } else { $row }
    $now = $petClock.ElapsedMilliseconds
    if ($row -eq 12) {
        if ($row -ne $script:petRow -or -not $motion) {
            $script:petRow = 12; $script:petCol = 0
            $script:petNext = $now + 150
        } elseif ($motion -and $now -ge $script:petNext) {
            $script:petCol = ($script:petCol + 1) % $petApprovalFrames.Count
            $script:petNext += 150
            if ($script:petNext -le $now) { $script:petNext = $now + 150 }
        }
        $sprite.Source = $petApprovalFrames[$script:petCol]
        if ($petClips) { $atlasTimer.Interval = [TimeSpan]::FromMilliseconds($(if ($motion) { 50 } else { 250 })) }
        return
    }
    if ($petClips) {
        if ($script:petRow -eq 12) { $script:petRow = -1; $script:petNext = $now }
        Update-PetMotion $row $now $motion
        return
    }
    # Several conversation states share an action. Only a change of row restarts it.
    if ($row -ne $script:petRow -or -not $motion) {
        $script:petRow = $row; $script:petCol = 0
        $script:petNext = $now + $petRows[$sourceRow][0]
    } elseif ($motion -and $now -ge $script:petNext) {
        if ($row -eq 11 -and $script:petCol -eq 3) { return }
        $next = $script:petCol + 1
        if ($next -eq $petRows[$sourceRow].Count) {
            if ($row -eq 3) { $script:petGreeting = $false; return }
            if ($row -eq 4) { $script:petCelebrating = $false; return }
            if ($row -eq 8 -and $state -eq 'completed') { $script:petReviewed = $true; return }
            if ($row -eq 5) { return }
            $next = 0
        }
        $script:petCol = $next
        $script:petNext += $petRows[$sourceRow][$next]
        if ($script:petNext -le $now) { $script:petNext = $now + $petRows[$sourceRow][$next] }
    }
    $sprite.Source = $petFrames[($sourceRow * 8 + $script:petCol)]
}
function Sync-AtlasPixelSize {
    if (-not $petAtlas) { return }
    $dpi = [System.Windows.Media.VisualTreeHelper]::GetDpi($win)
    $sx = if ($dpi.DpiScaleX -gt 0) { $dpi.DpiScaleX } else { 1.0 }
    $sy = if ($dpi.DpiScaleY -gt 0) { $dpi.DpiScaleY } else { 1.0 }
    # At 125%-145% DPI, 144x156 DIPs maps to fractional physical sizes (e.g. 180x195 px),
    # blurring 192x208 atlas linework. Snap to 192/sx x 208/sy for a bit-exact 1:1 blit.
    if ($sx -ge 1.15 -and $sx -le 1.45 -and [Math]::Abs($sx - $sy) -lt 0.01) {
        $face.Width = 192.0 / $sx
        $face.Height = 208.0 / $sy
        $sprite.Stretch = 'Uniform'
        [System.Windows.Media.RenderOptions]::SetBitmapScalingMode($sprite, 'NearestNeighbor')
    } else {
        $face.Width = 144
        $face.Height = 156
        $sprite.Stretch = 'Uniform'
        [System.Windows.Media.RenderOptions]::SetBitmapScalingMode($sprite, 'HighQuality')
    }
}
if ($petAtlas) {
    $face.Width = 144; $face.Height = 156
    [System.Windows.Media.RenderOptions]::SetBitmapScalingMode($sprite, 'HighQuality')
    $win.Add_Loaded({ Sync-AtlasPixelSize })
    try { $win.Add_DpiChanged({ Sync-AtlasPixelSize }) } catch { }
    $placeholder.Visibility = 'Collapsed'
    $atlasTimer.Add_Tick({ Update-AtlasPet })
    $atlasTimer.Start()
}
