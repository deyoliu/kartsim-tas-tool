# TAS工具.exe 的圖示（#16）：本機跑跑卡丁車 KartRider.exe 內嵌的原圖示，疊上 TAS 字樣。
# 原圖有版權：產物只放本機、不進 git（app/icon.ico、tas/favicon.ico 都在 .gitignore）。
# 找不到 KartRider.exe 就什麼都不寫、結束碼 0，建置照樣成功、exe 沒有圖示。
# 樣式是擁有者 2026-12-05 從三個候選挑的「角標」：整張原圖，右下紅底白字 TAS。
#   powershell -NoProfile -File tools\tas-icon.ps1 [-Exe <KartRider.exe>]   -> app\icon.ico、tas\favicon.ico
param([string]$Exe = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Add-Type -AssemblyName System.Drawing
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class TasIconX {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern uint PrivateExtractIcons(string file, int index, int cx, int cy, IntPtr[] icons, IntPtr ids, uint n, uint flags);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr h);
}
'@

function Find-KartRider {
  if ($Exe) { if (Test-Path $Exe) { return $Exe } else { return $null } }
  $guesses = @('D:\Kartrider\KartRider.exe', 'C:\Kartrider\KartRider.exe', 'C:\Program Files (x86)\Tiancity\KartRider\KartRider.exe', 'D:\Program Files (x86)\Tiancity\KartRider\KartRider.exe')
  foreach ($g in $guesses) { if (Test-Path $g) { return $g } }
  $keys = 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
  foreach ($k in Get-ItemProperty $keys -ErrorAction SilentlyContinue) {
    if ($k.DisplayName -match 'KartRider|跑跑' -and $k.InstallLocation) { $p = Join-Path $k.InstallLocation 'KartRider.exe'; if (Test-Path $p) { return $p } }
  }
  return $null
}

# 原圖示：取最接近的原生尺寸（KartRider.exe 最大是 48 px），再高品質縮放到 size。
function Get-Art([string]$file, [int]$size) {
  $native = if ($size -le 16) { 16 } elseif ($size -le 32) { 32 } else { 48 }
  $h = New-Object IntPtr[] 1
  [void][TasIconX]::PrivateExtractIcons($file, 0, $native, $native, $h, [IntPtr]::Zero, 1, 0)
  $src = [System.Drawing.Icon]::FromHandle($h[0]).ToBitmap()
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = 'HighQualityBicubic'; $g.PixelOffsetMode = 'HighQuality'
  $g.DrawImage($src, 0, 0, $size, $size)
  $g.Dispose(); $src.Dispose(); [void][TasIconX]::DestroyIcon($h[0])
  return $bmp
}

function Add-Text($g, [string]$text, [System.Drawing.RectangleF]$box, $fill) {
  $family = New-Object System.Drawing.FontFamily 'Arial Black'
  $fmt = New-Object System.Drawing.StringFormat; $fmt.Alignment = 'Center'; $fmt.LineAlignment = 'Center'
  # 字放到盒子裡最大：先量 100 em 的寬高，再等比縮
  $probe = New-Object System.Drawing.Drawing2D.GraphicsPath
  $probe.AddString($text, $family, 1, 100, (New-Object System.Drawing.PointF 0, 0), [System.Drawing.StringFormat]::GenericTypographic)
  $b = $probe.GetBounds(); $em = 100 * [Math]::Min($box.Width / $b.Width, $box.Height / $b.Height)
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $path.AddString($text, $family, 1, $em, (New-Object System.Drawing.PointF 0, 0), [System.Drawing.StringFormat]::GenericTypographic)
  $r = $path.GetBounds()
  $m = New-Object System.Drawing.Drawing2D.Matrix; $m.Translate($box.X + ($box.Width - $r.Width) / 2 - $r.X, $box.Y + ($box.Height - $r.Height) / 2 - $r.Y); $path.Transform($m)
  $g.FillPath((New-Object System.Drawing.SolidBrush $fill), $path)
}

function New-Icon([string]$file, [int]$size) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'; $g.TextRenderingHint = 'AntiAliasGridFit'; $g.InterpolationMode = 'HighQualityBicubic'
  $s = [float]$size
  $art = Get-Art $file $size; $g.DrawImage($art, 0, 0, $size, $size); $art.Dispose()
  $bw = $s * 0.78; $bh = $s * 0.42; $bx = $s - $bw; $by = $s - $bh
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath; $rad = $bh * 0.35
  $path.AddArc($bx, $by, $rad * 2, $rad * 2, 180, 90); $path.AddArc($bx + $bw - $rad * 2, $by, $rad * 2, $rad * 2, 270, 90)
  $path.AddLine($bx + $bw, $by + $bh, $bx, $by + $bh); $path.CloseFigure()
  $g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(229, 57, 53))), $path)
  Add-Text $g 'TAS' (New-Object System.Drawing.RectangleF ($bx + $s * 0.05), ($by + $s * 0.06), ($bw - $s * 0.1), ($bh - $s * 0.1)) ([System.Drawing.Color]::White)
  $g.Dispose()
  return $bmp
}

# ICO：每個尺寸存成 PNG 項目（Vista 之後的 Windows、瀏覽器都讀得懂）
function Save-Ico([System.Drawing.Bitmap[]]$bitmaps, [string]$path) {
  $pngs = foreach ($b in $bitmaps) { $ms = New-Object System.IO.MemoryStream; $b.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png); , $ms.ToArray() }
  $fs = [System.IO.File]::Create($path); $w = New-Object System.IO.BinaryWriter $fs
  $w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$bitmaps.Count)
  $offset = 6 + 16 * $bitmaps.Count
  for ($i = 0; $i -lt $bitmaps.Count; $i++) {
    $n = $bitmaps[$i].Width; $d = if ($n -ge 256) { 0 } else { $n }
    $w.Write([byte]$d); $w.Write([byte]$d); $w.Write([byte]0); $w.Write([byte]0); $w.Write([uint16]1); $w.Write([uint16]32)
    $w.Write([uint32]$pngs[$i].Length); $w.Write([uint32]$offset); $offset += $pngs[$i].Length
  }
  foreach ($p in $pngs) { $w.Write($p) }
  $w.Close()
}

$kart = Find-KartRider
if (-not $kart) { Write-Host '找不到跑跑卡丁車的 KartRider.exe：不產生圖示，exe 照樣建置（沒有圖示）。'; exit 0 }
$sizes = 16, 24, 32, 48, 64, 128, 256

$bitmaps = foreach ($n in $sizes) { New-Icon $kart $n }
Save-Ico $bitmaps (Join-Path $root 'app\icon.ico')
Save-Ico ($bitmaps | Where-Object { $_.Width -le 48 }) (Join-Path $root 'tas\favicon.ico')
Write-Host "圖示（來源 $kart）：app\icon.ico、tas\favicon.ico"
