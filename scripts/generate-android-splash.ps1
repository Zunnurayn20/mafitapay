$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$resDir = Join-Path $root 'android\app\src\main\res'
$logoPath = Join-Path $root 'public\mafitapay-logo.png'
$logo = [System.Drawing.Image]::FromFile($logoPath)
$background = [System.Drawing.Color]::FromArgb(255, 12, 9, 7)

# The source logo has an almost-black opaque square behind its rounded mark.
# Blend that matte into the splash background so it doesn't show as a box.
$logoBitmap = [System.Drawing.Bitmap]::new($logo)
for ($y = 0; $y -lt $logoBitmap.Height; $y++) {
    for ($x = 0; $x -lt $logoBitmap.Width; $x++) {
        $pixel = $logoBitmap.GetPixel($x, $y)
        if ($pixel.R -le 4 -and $pixel.G -le 4 -and $pixel.B -le 4) {
            $logoBitmap.SetPixel($x, $y, $background)
        }
    }
}
$logo.Dispose()
$logo = $logoBitmap
$goldBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 209, 166, 109))
$greenBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 61, 210, 126))
$tagBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 178, 169, 157))

function Draw-Wordmark($graphics, [float]$centerX, [float]$top, [float]$scale, [bool]$tagline) {
    $font = New-Object System.Drawing.Font('Segoe UI', (19 * $scale), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $tagFont = New-Object System.Drawing.Font('Segoe UI', (9 * $scale), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
    $format = [System.Drawing.StringFormat]::GenericTypographic
    $first = 'Mafita'
    $second = 'Pay'
    $firstSize = $graphics.MeasureString($first, $font, [System.Drawing.PointF]::Empty, $format)
    $secondSize = $graphics.MeasureString($second, $font, [System.Drawing.PointF]::Empty, $format)
    $x = $centerX - (($firstSize.Width + $secondSize.Width) / 2)
    $graphics.DrawString($first, $font, $goldBrush, $x, $top, $format)
    $graphics.DrawString($second, $font, $greenBrush, ($x + $firstSize.Width), $top, $format)
    if ($tagline) {
        $line = 'Wallet  |  Bills  |  Crypto  |  Stocks'
        $lineSize = $graphics.MeasureString($line, $tagFont, [System.Drawing.PointF]::Empty, $format)
        $graphics.DrawString($line, $tagFont, $tagBrush, ($centerX - $lineSize.Width / 2), ($top + $font.Height + (4 * $scale)), $format)
    }
    $font.Dispose()
    $tagFont.Dispose()
    $format.Dispose()
}

function Save-Splash([int]$width, [int]$height, [string]$path) {
    $bitmap = New-Object System.Drawing.Bitmap($width, $height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear($background)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $shortSide = [Math]::Min($width, $height)
    $scale = $shortSide / 320.0
    # Match the web splash's 68px mark, 22px wordmark, 11px tagline, and generous spacing.
    # The source is sized in logical pixels, so a phone's center-crop does not inflate the logo.
    $logoSide = $shortSide * 0.19
    $wordHeight = 19 * $scale + 9 * $scale + 4 * $scale
    $gap = 18 * $scale
    $totalHeight = $logoSide + $gap + $wordHeight
    $logoX = ($width - $logoSide) / 2
    $logoY = ($height - $totalHeight) / 2
    $graphics.DrawImage($logo, $logoX, $logoY, $logoSide, $logoSide)
    Draw-Wordmark $graphics ($width / 2) ($logoY + $logoSide + $gap) $scale $true
    $graphics.Dispose()
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
}

# Android 12+ first shows a centered launch image rather than the full-screen
# drawable. Build a compact square composition for that system-owned splash.
function Save-SystemSplashIconFrame([string]$path, [float]$pulse) {
    $size = 432
    $bitmap = New-Object System.Drawing.Bitmap($size, $size)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear($background)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic

    # Android scales this 432dp canvas to the 288dp safe icon area. Draw the
    # exact logo at 102dp so it renders at about 68dp, matching the web splash.
    $logoSide = 102 * $pulse
    $logoX = ($size - $logoSide) / 2
    $logoY = ($size - $logoSide) / 2
    $graphics.DrawImage($logo, $logoX, $logoY, $logoSide, $logoSide)

    $graphics.Dispose()
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
}

function Save-SystemSplashIcon([string]$folder) {
    $scales = @(1.0, 1.02, 1.04, 1.06, 1.08, 1.06, 1.04, 1.02)
    $items = @()
    for ($i = 0; $i -lt $scales.Count; $i++) {
        $frameName = 'splash_icon_pulse_{0:D2}' -f ($i + 1)
        Save-SystemSplashIconFrame (Join-Path $folder ($frameName + '.png')) $scales[$i]
        $items += "    <item android:drawable=`"@drawable/$frameName`" android:duration=`"110`" />"
    }
    $animation = @"
<?xml version="1.0" encoding="utf-8"?>
<animation-list xmlns:android="http://schemas.android.com/apk/res/android" android:oneshot="false">
$($items -join "`n")
</animation-list>
"@
    Set-Content -LiteralPath (Join-Path $folder 'splash_icon_anim.xml') -Value $animation -Encoding utf8
}

function Save-AnimatedSplashFrame([int]$width, [int]$height, [string]$path, [float]$pulse) {
    $bitmap = New-Object System.Drawing.Bitmap($width, $height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear($background)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic

    $shortSide = [Math]::Min($width, $height)
    $scale = $shortSide / 320.0
    $baseLogoSide = $shortSide * 0.19
    $logoSide = $baseLogoSide * $pulse
    $wordHeight = 19 * $scale + 9 * $scale + 4 * $scale
    $gap = 18 * $scale
    $groupTop = ($height - ($baseLogoSide + $gap + $wordHeight)) / 2
    $logoX = ($width - $logoSide) / 2
    $logoY = $groupTop + (($baseLogoSide - $logoSide) / 2)

    $graphics.DrawImage($logo, $logoX, $logoY, $logoSide, $logoSide)
    Draw-Wordmark $graphics ($width / 2) ($groupTop + $baseLogoSide + $gap) $scale $true
    $graphics.Dispose()
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
}

function Save-SplashAnimation([string]$folder, [int]$width, [int]$height) {
    New-Item -ItemType Directory -Force -Path $folder | Out-Null
    $scales = @(1.0, 1.02, 1.04, 1.06, 1.08, 1.06, 1.04, 1.02)
    $items = @()
    for ($i = 0; $i -lt $scales.Count; $i++) {
        $frameName = 'splash_pulse_{0:D2}' -f ($i + 1)
        Save-AnimatedSplashFrame $width $height (Join-Path $folder ($frameName + '.png')) $scales[$i]
        $items += "    <item android:drawable=`"@drawable/$frameName`" android:duration=`"110`" />"
    }
    $animation = @"
<?xml version="1.0" encoding="utf-8"?>
<animation-list xmlns:android="http://schemas.android.com/apk/res/android" android:oneshot="false">
$($items -join "`n")
</animation-list>
"@
    Set-Content -LiteralPath (Join-Path $folder 'splash_anim.xml') -Value $animation -Encoding utf8
}

$splashTargets = @(
    @{ Folder = 'drawable'; Width = 360; Height = 780 },
    @{ Folder = 'drawable-port-mdpi'; Width = 360; Height = 780 },
    @{ Folder = 'drawable-port-hdpi'; Width = 540; Height = 1170 },
    @{ Folder = 'drawable-port-xhdpi'; Width = 720; Height = 1560 },
    @{ Folder = 'drawable-port-xxhdpi'; Width = 1080; Height = 2340 },
    @{ Folder = 'drawable-port-xxxhdpi'; Width = 1440; Height = 3120 },
    @{ Folder = 'drawable-land-mdpi'; Width = 780; Height = 360 },
    @{ Folder = 'drawable-land-hdpi'; Width = 1170; Height = 540 },
    @{ Folder = 'drawable-land-xhdpi'; Width = 1560; Height = 720 },
    @{ Folder = 'drawable-land-xxhdpi'; Width = 2340; Height = 1080 },
    @{ Folder = 'drawable-land-xxxhdpi'; Width = 3120; Height = 1440 }
)

foreach ($target in $splashTargets) {
    $folder = Join-Path $resDir $target.Folder
    New-Item -ItemType Directory -Force -Path $folder | Out-Null
    Save-Splash $target.Width $target.Height (Join-Path $folder 'splash.png')
}

$systemSplashDir = Join-Path $resDir 'drawable-nodpi'
New-Item -ItemType Directory -Force -Path $systemSplashDir | Out-Null
Save-SystemSplashIcon $systemSplashDir
Save-SplashAnimation $systemSplashDir 1080 2340
Save-SplashAnimation (Join-Path $resDir 'drawable-land-nodpi') 2340 1080

$logo.Dispose()
$goldBrush.Dispose()
$greenBrush.Dispose()
$tagBrush.Dispose()
Write-Output 'Generated MafitaPay native splash artwork and Android system splash image.'
