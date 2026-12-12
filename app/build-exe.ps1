# 建置 TAS 工具 exe：打包頁面（tas/dist）→ cargo build（把頁面嵌進 exe）→ 複製成專案根目錄的 TAS工具.exe。
# 建置TAS工具.bat 呼叫它。Rust 建置限 4 個執行緒，不把主機 CPU 吃滿。
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction Stop).Source

Write-Host '圖示…'
if (-not (Test-Path (Join-Path $PSScriptRoot 'icon.ico'))) { & powershell -NoProfile -File (Join-Path $repo 'tools\tas-icon.ps1') }

Write-Host '打包頁面…'
Push-Location (Join-Path $repo 'tas')
try {
  & $node ../external/KartSim/client/node_modules/vite/bin/vite.js build --config vite.config.mjs --logLevel error
  if ($LASTEXITCODE) { throw '頁面打包失敗' }
} finally { Pop-Location }

Write-Host '產生車輛常數表…'
Push-Location (Join-Path $repo 'external/KartSim/kart-ai-lab')
try {
  & $node --import ./src/bootstrap.mjs ../../../kart-core/tools/vehicle-table.mjs
  if ($LASTEXITCODE) { throw '車輛常數表產生失敗' }
} finally { Pop-Location }

Write-Host '建置 exe…'
$env:CARGO_BUILD_JOBS = '4'
cargo build --release --quiet --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml')
if ($LASTEXITCODE) { throw 'exe 建置失敗' }

$target = Join-Path $repo 'TAS工具.exe'
try { Copy-Item (Join-Path $PSScriptRoot 'target/release/kartsim-tas.exe') $target -Force }
catch { throw "無法覆寫 $target：TAS 工具還開著的話先關掉再建置一次" }
Write-Host "完成：$target"
