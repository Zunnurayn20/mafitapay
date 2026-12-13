$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$root = Split-Path -Parent $PSScriptRoot
$resDir = Join-Path $root 'android\app\src\main\res'
$logoPath = Join-Path $root 'public\mafitapay-logo.png'
$logo = [System.Drawing.Image]::FromFile($logoPath)
$background = [System.Drawing.Color]::FromArgb(255, 12, 9, 7)
$goldBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 209, 166, 109))
$greenBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 61, 210, 126))
$tagBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 178, 169, 157))

function Draw-Wordmark($graphics, [float]$centerX, [float]$top, [float]$scale, [bool]$tagline) {
    $font = New-Object System.Drawing.Font('Segoe UI', (24 * $scale), [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $tagFont = New-Object System.Drawing.Font('Segoe UI', (10 * $scale), [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
    $first = 'Mafita'
    $second = 'Pay'
    $firstSize = $graphics.MeasureString($first, $font)
    $secondSize = $graphics.MeasureString($second, $font)
    $x = $centerX - (($firstSize.Width + $secondSize.Width) / 2)
    $graphics.DrawString($first, $font, $goldBrush, $x, $top)
    $graphics.DrawString($second, $font, $greenBrush, ($x + $firstSize.Width - (1 * $scale)), $top)
    if ($tagline) {
        $line = 'Wallet  |  Bills  |  Crypto  |  Stocks'
        $lineSize = $graphics.MeasureString($line, $tagFont)
        $graphics.DrawString($line, $tagFont, $tagBrush, ($centerX - $lineSize.Width / 2), ($top + $font.Height + (4 * $scale)))
    }
    $font.Dispose()
    $tagFont.Dispose()
}

function Save-Splash([int]$width, [int]$height, [string]$path) {
    $bitmap = New-Object System.Drawing.Bitmap($width, $height)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear($background)
    $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $shortSide = [Math]::Min($width, $height)
    $scale = $shortSide / 320.0
    $logoSide = $shortSide * 0.28
    $wordHeight = 24 * $scale + 10 * $scale + 4 * $scale
    $gap = 14 * $scale
    $totalHeight = $logoSide + $gap + $wordHeight
    $logoX = ($width - $logoSide) / 2
    $logoY = ($height - $totalHeight) / 2
    $graphics.DrawImage($logo, $logoX, $logoY, $logoSide, $logoSide)
    Draw-Wordmark $graphics ($width / 2) ($logoY + $logoSide + $gap) $scale $true
    $graphics.Dispose()
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
}

$splashTargets = @(
    @{ Folder = 'drawable'; Width = 480; Height = 320 },
    @{ Folder = 'drawable-port-mdpi'; Width = 320; Height = 480 },
    @{ Folder = 'drawable-port-hdpi'; Width = 480; Height = 800 },
    @{ Folder = 'drawable-port-xhdpi'; Width = 720; Height = 1280 },
    @{ Folder = 'drawable-port-xxhdpi'; Width = 960; Height = 1600 },
    @{ Folder = 'drawable-port-xxxhdpi'; Width = 1280; Height = 1920 },
    @{ Folder = 'drawable-land-mdpi'; Width = 480; Height = 320 },
    @{ Folder = 'drawable-land-hdpi'; Width = 800; Height = 480 },
    @{ Folder = 'drawable-land-xhdpi'; Width = 1280; Height = 720 },
    @{ Folder = 'drawable-land-xxhdpi'; Width = 1600; Height = 960 },
    @{ Folder = 'drawable-land-xxxhdpi'; Width = 1920; Height = 1280 }
)

foreach ($target in $splashTargets) {
    $folder = Join-Path $resDir $target.Folder
    New-Item -ItemType Directory -Force -Path $folder | Out-Null
    Save-Splash $target.Width $target.Height (Join-Path $folder 'splash.png')
}

$brandingFolder = Join-Path $resDir 'drawable-nodpi'
New-Item -ItemType Directory -Force -Path $brandingFolder | Out-Null
$branding = New-Object System.Drawing.Bitmap(900, 180)
$brandingGraphics = [System.Drawing.Graphics]::FromImage($branding)
$brandingGraphics.Clear([System.Drawing.Color]::Transparent)
$brandingGraphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
Draw-Wordmark $brandingGraphics 450 20 2.3 $true
$brandingGraphics.Dispose()
$branding.Save((Join-Path $brandingFolder 'splash_branding.png'), [System.Drawing.Imaging.ImageFormat]::Png)
$branding.Dispose()

$logo.Dispose()
$goldBrush.Dispose()
$greenBrush.Dispose()
$tagBrush.Dispose()
Write-Output 'Generated MafitaPay native splash artwork.'
