# TAS工具.bat 呼叫：在背景（不跳視窗）啟動 tas-server 和 tas 的 Vite，等兩邊都能連，開瀏覽器，
# 按任意鍵後把自己啟動的程序關掉。已經在跑的（埠有人回應）就直接用，結束時不去動它。
param([switch]$Stop, [switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$logs = Join-Path $repo 'runs\tas'
New-Item -ItemType Directory -Force $logs | Out-Null
$node = (Get-Command node -ErrorAction Stop).Source
$apiPort = 8791; $webPort = 8790
$started = @()

if ($Stop) { # 不互動的關閉：把聽著這兩個埠的程序停掉
  foreach ($port in $apiPort, $webPort) {
    Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force; Write-Host "已停止埠 $port 的程序 $($_.OwningProcess)" }
  }
  return
}

function Test-Up($url) { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 $url | Out-Null; $true } catch { $false } }
function Start-Hidden($name, $dir, $arguments) {
  # 輸出寫進 runs\tas\<name>.log（每次啟動覆寫，不會越積越大）
  $log = Join-Path $logs "$name.log"
  $p = Start-Process -FilePath $node -ArgumentList $arguments -WorkingDirectory $dir -WindowStyle Hidden `
    -RedirectStandardOutput $log -RedirectStandardError "$log.err" -PassThru
  Write-Host "已啟動 $name（PID $($p.Id)），記錄在 $log"
  return $p
}
function Wait-Up($url, $what, $seconds) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) { if (Test-Up $url) { return }; Start-Sleep -Milliseconds 700 }
  throw "$what 在 $seconds 秒內沒有起來，看 $logs 裡的記錄"
}

if (Test-Up "http://127.0.0.1:$apiPort/api/info") { Write-Host '物理伺服器已經在跑，沿用。' }
else {
  Write-Host '啟動物理伺服器（要先建好比賽，約 20 秒）…'
  $started += Start-Hidden 'tas-server' (Join-Path $repo 'external\KartSim\kart-ai-lab') @('--import', './src/bootstrap.mjs', '../../../tools/tas-server.mjs')
  Wait-Up "http://127.0.0.1:$apiPort/api/info" '物理伺服器' 180
}
if (Test-Up "http://127.0.0.1:$webPort/") { Write-Host '網頁伺服器已經在跑，沿用。' }
else {
  Write-Host '啟動網頁伺服器…'
  $vite = Join-Path $repo 'external\KartSim\client\node_modules\vite\bin\vite.js'
  $started += Start-Hidden 'tas-vite' (Join-Path $repo 'tas') @($vite, '--config', 'vite.config.mjs')
  Wait-Up "http://127.0.0.1:$webPort/" '網頁伺服器' 60
}
if (-not $NoBrowser) { Start-Process "http://127.0.0.1:$webPort/" }
Write-Host ''
Write-Host "TAS 工具已開啟：http://127.0.0.1:$webPort/"
Write-Host '按任意鍵結束 TAS 工具（不要直接關視窗，背景的伺服器才會一起關掉）。'
if ([Console]::IsInputRedirected) { Write-Host '不是互動視窗：伺服器留在背景，用 launch.ps1 -Stop 關閉。'; return }
[void][Console]::ReadKey($true)
foreach ($p in $started) { try { Stop-Process -Id $p.Id -Force } catch { } }
Write-Host '已關閉。'
