# kartsim-upgrade.ps1 -- turn a checkout's external\KartSim into the version the official trainer uses (issue #26).
#
# The target is not one upstream commit: it is the trainer's build copy of KartSim, upstream ca6a07c plus the trainer's own patches
# (<trainer>\kart-train\webclone\upstream\*.patch, among them the obstacle phase rules that upstream does not have). Upstream origin/main
# is deliberately NOT the target (it changes wall impulse and drift grip; wait for the trainer to follow it).
#
# What it does to <Checkout>\external\KartSim, and nothing else:
#   client\src     replaced by <Trainer>\kart-train\webclone\KartSim-src\client\src (byte for byte). The replaced folder stays beside it
#                  once as client\src.<BackupAs>. client\package.json and tsconfig.json are the same in both versions and are not touched.
#   server-go\internal\data\economy\{vehicle-directory,track-directory}.json
#                  replaced from -Economy when given (upstream ca6a07c: `git show ca6a07c:server-go/internal/data/economy/<name>` in a KartSim
#                  clone); the replaced files stay beside them as <name>.<BackupAs>. Without -Economy they are left alone and it says so.
#   client\kartsim-upgrade.json   marker: upstream commit, source folder and its tree digest, the patch names and hashes, the economy
#                  hashes, what was replaced, date. Outside client\src, so it does not move the game stamp of tools\tas-catalog.mjs.
# Never touched: kart-ai-lab (upstream deleted it, the tools depend on the old one), mirror, node_modules, server-go\admin-ui, every
# downloaded resource, and the .git of a clone.
#
# Safe to repeat: when the tree already equals the source nothing is written (the marker keeps its date). It refuses when the target
# path, one of its parents, or anything inside client\src or the source is a junction or symbolic link (a copy would write through it
# into someone else's folder), and when a source patch is not in the source files. A failed copy puts the old folder back.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\kartsim-upgrade.ps1 -Checkout <root> -Trainer <trainer root>
#        [-Economy <folder with the two json files>] [-BackupAs c964a6e7] [-Upstream ca6a07c]
#   -Check     only say what would change (writes nothing); exit code 1 when something would, 0 when it is up to date
#   -Restore   put the kept client\src.<name> (and the economy files) back; the upgraded folder stays as client\src.undone
# Stop whatever runs from the checkout (Vite, Node tools, the tool exe) first: a folder that is open cannot be renamed.
# Run it on the computer that holds the files (the secondary). ASCII only: Windows PowerShell 5.1 reads a file without BOM as ANSI.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Checkout,
  [Parameter(Mandatory)][string]$Trainer,
  [string]$Economy,
  [string]$BackupAs,
  [string]$Upstream = 'ca6a07c',
  [switch]$Check,
  [switch]$Restore
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
$sha = [Security.Cryptography.SHA256]::Create()
$utf8 = New-Object Text.UTF8Encoding $false
function Say([string]$text) { Write-Host $text }
function Hex([byte[]]$bytes) { ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant() }
function FileHash([string]$file) { Hex $sha.ComputeHash([IO.File]::ReadAllBytes($file)) }
function Full([string]$path) { [IO.Path]::GetFullPath($path).TrimEnd('\') }
function IsLink([string]$path) {
  $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
  return ($null -ne $item) -and (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)
}
function AssertNoLink([string]$path) {
  for ($p = Full $path; $p; $p = Split-Path -Parent $p) {
    if (IsLink $p) { throw "$p is a junction or symbolic link: refusing to write through it" }
  }
}

# relative path (/) -> sha256 of every file under root; throws on a junction or symbolic link inside (never walks into one)
function TreeMap([string]$root) {
  $root = Full $root
  $map = @{}
  $stack = New-Object Collections.Stack
  $stack.Push($root)
  while ($stack.Count -gt 0) {
    foreach ($entry in (New-Object IO.DirectoryInfo ($stack.Pop())).EnumerateFileSystemInfos()) {
      if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "$($entry.FullName) is a junction or symbolic link" }
      if ($entry.Attributes -band [IO.FileAttributes]::Directory) { $stack.Push($entry.FullName); continue }
      $map[$entry.FullName.Substring($root.Length + 1).Replace('\', '/')] = FileHash $entry.FullName
    }
  }
  return $map
}
function Digest($map) {
  $keys = [string[]]@($map.Keys)
  [Array]::Sort($keys, [StringComparer]::Ordinal)
  return Hex $sha.ComputeHash($utf8.GetBytes((($keys | ForEach-Object { "$_ $($map[$_])" }) -join "`n")))
}
function Compare-Maps($old, $new) {
  $added = @($new.Keys | Where-Object { -not $old.ContainsKey($_) } | Sort-Object)
  $removed = @($old.Keys | Where-Object { -not $new.ContainsKey($_) } | Sort-Object)
  $changed = @($new.Keys | Where-Object { $old.ContainsKey($_) -and $old[$_] -ne $new[$_] } | Sort-Object)
  return @{ added = $added; removed = $removed; changed = $changed }
}
function Robocopy-Tree([string]$from, [string]$to) {
  & robocopy $from $to /E /XJ /R:2 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy $from -> $to failed (exit $LASTEXITCODE)" }
}

$ks = Join-Path (Full $Checkout) 'external\KartSim'
$client = Join-Path $ks 'client'
$src = Join-Path $client 'src'
$marker = Join-Path $client 'kartsim-upgrade.json'
$econDir = Join-Path $ks 'server-go\internal\data\economy'
$econNames = 'vehicle-directory.json', 'track-directory.json'
if (-not (Test-Path -LiteralPath $ks)) { throw "$ks does not exist: -Checkout must be the project folder" }
foreach ($path in $client, $src, $econDir) { AssertNoLink $path } # a path that does not exist yet passes; its existing parents are checked

# ---------------------------------------------------------------- restore
if ($Restore) {
  if (-not (Test-Path -LiteralPath $marker)) { throw "$marker is missing: nothing to put back" }
  $info = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $info.previous) { throw 'the marker records no kept folder: client\src had none before the upgrade' }
  $kept = Join-Path $client $info.previous.backup
  $undone = Join-Path $client 'src.undone'
  if (-not (Test-Path -LiteralPath $kept)) { throw "the kept folder $kept is not there" }
  if (Test-Path -LiteralPath $undone) { throw "$undone exists already: remove it first (it is an earlier upgraded copy)" }
  if ($Check) { Say "would put $kept back as client\src (the upgraded one becomes client\src.undone)"; exit 1 }
  Rename-Item -LiteralPath $src -NewName 'src.undone'
  Rename-Item -LiteralPath $kept -NewName 'src'
  foreach ($name in $econNames) {
    $backup = Join-Path $econDir "$name.$($info.previous.name)"
    if (Test-Path -LiteralPath $backup) { Copy-Item -LiteralPath $backup -Destination (Join-Path $econDir $name) -Force; Say "restored $name" }
  }
  Move-Item -LiteralPath $marker -Destination "$marker.undone" -Force
  Say "client\src is back to the version kept as $($info.previous.backup); the upgraded folder is client\src.undone"
  exit 0
}

# ---------------------------------------------------------------- the target
$trainerSrc = Join-Path (Full $Trainer) 'kart-train\webclone\KartSim-src\client\src'
$patchDir = Join-Path (Full $Trainer) 'kart-train\webclone\upstream'
$trainerMark = Join-Path (Full $Trainer) 'kart-train\webclone\KartSim-src\.kartshare-upstream'
foreach ($need in 'driving\orientation-integration.ts', 'world\static-track-surface.ts', 'generated\library.js') {
  if (-not (Test-Path -LiteralPath (Join-Path $trainerSrc $need))) { throw "$trainerSrc has no ${need} (not a KartSim client source)" }
}
$newMap = TreeMap $trainerSrc
$newDigest = Digest $newMap

# every patch must be in the source: its added lines (at least 12 characters, to skip braces) are looked up in the file it changes
$patches = @()
foreach ($patch in Get-ChildItem -LiteralPath $patchDir -Filter '*.patch' | Sort-Object Name) {
  $file = $null; $want = 0; $found = 0; $lines = @{}
  foreach ($line in [IO.File]::ReadAllLines($patch.FullName)) {
    if ($line.StartsWith('+++ ')) {
      $file = $line.Substring(4).Trim() -replace '^b/client/src/', ''
      $target = Join-Path $trainerSrc $file
      $lines = @{}
      if (Test-Path -LiteralPath $target) { foreach ($l in [IO.File]::ReadAllLines($target)) { $lines[$l.Trim()] = $true } }
    } elseif ($file -and $line.StartsWith('+') -and $line.Trim().Length -gt 12) {
      $want++
      if ($lines.ContainsKey($line.Substring(1).Trim())) { $found++ }
    }
  }
  if ($want -gt 0 -and $found -eq 0) { throw "$($patch.Name): none of its $want added lines is in ${trainerSrc} (the trainer copy does not carry this patch)" }
  $patches += [ordered]@{ name = $patch.Name; sha256 = FileHash $patch.FullName; addedLinesFound = "$found/$want" }
}

$econHash = $null
if ($Economy) {
  $econHash = [ordered]@{}
  foreach ($name in $econNames) {
    $file = Join-Path (Full $Economy) $name
    if (-not (Test-Path -LiteralPath $file)) { throw "$file is missing" }
    $econHash[$name] = FileHash $file
  }
}

$core = [ordered]@{
  what = 'client/src is the trainer build copy of KartSim: upstream plus the trainer patches (issue #26)'
  upstream = $Upstream
  source = $trainerSrc
  sourceTree = $newDigest
  files = $newMap.Count
  trainerMark = $(if (Test-Path -LiteralPath $trainerMark) { (Get-Content -LiteralPath $trainerMark -Raw).Trim() } else { $null })
  patches = $patches
  economy = $econHash
  kept = 'kart-ai-lab (old version), mirror, node_modules, server-go\admin-ui, downloaded resources'
}
$signature = Hex $sha.ComputeHash($utf8.GetBytes(($core | ConvertTo-Json -Depth 6 -Compress)))
$oldInfo = $null
if (Test-Path -LiteralPath $marker) { $oldInfo = Get-Content -LiteralPath $marker -Raw -Encoding UTF8 | ConvertFrom-Json }

# ---------------------------------------------------------------- the plan: what differs now
$oldMap = @{}
if (Test-Path -LiteralPath $src) { $oldMap = TreeMap $src }
$oldDigest = if ($oldMap.Count) { Digest $oldMap } else { '' }
$srcDiff = Compare-Maps $oldMap $newMap
$srcPending = $oldDigest -ne $newDigest
$econPending = @()
if ($econHash) { foreach ($name in $econNames) { $dest = Join-Path $econDir $name; if (-not (Test-Path -LiteralPath $dest) -or (FileHash $dest) -ne $econHash[$name]) { $econPending += $name } } }
else { Say 'economy: no -Economy given, vehicle-directory.json and track-directory.json stay as they are' }
$markerPending = (-not $oldInfo) -or ($oldInfo.signature -ne $signature)

Say "source  $trainerSrc  ($($newMap.Count) files, tree $($newDigest.Substring(0, 12)))"
foreach ($p in $patches) { Say ("patch   {0}  added lines found {1}" -f $p.name, $p.addedLinesFound) }
if ($srcPending) {
  Say ("client\src: {0} files changed, {1} added, {2} removed ({3} -> {4} files)" -f $srcDiff.changed.Count, $srcDiff.added.Count, $srcDiff.removed.Count, $oldMap.Count, $newMap.Count)
  foreach ($kind in 'changed', 'added', 'removed') { foreach ($f in $srcDiff[$kind]) { Say ("  {0,-8} {1}" -f $kind, $f) } }
} else { Say 'client\src: already equal to the source' }
foreach ($name in $econPending) { Say "economy: $name differs and would be replaced" }
if ($econHash -and -not $econPending.Count) { Say 'economy: already equal' }
if ($markerPending -and -not $srcPending -and -not $econPending.Count) { Say 'marker: missing or out of date' }
foreach ($keep in 'kart-ai-lab', 'mirror', 'client\node_modules') { Say ("kept    {0}: {1}" -f $keep, $(if (Test-Path -LiteralPath (Join-Path $ks $keep)) { 'present, untouched' } else { 'NOT PRESENT (the tools need it)' })) }
$pending = $srcPending -or $econPending.Count -gt 0 -or $markerPending
if ($Check) { Say $(if ($pending) { 'would change (see above)' } else { 'up to date' }); exit $(if ($pending) { 1 } else { 0 }) }
if (-not $pending) { Say 'nothing to do'; exit 0 }

# ---------------------------------------------------------------- do it
# keepName: the suffix of what is kept beside the replaced files (client\src.<keepName>, <economy file>.<keepName>)
$keepName = if ($BackupAs) { $BackupAs } elseif ($srcPending -and $oldDigest) { "pre-$($oldDigest.Substring(0, 8))" } elseif ($oldInfo -and $oldInfo.previous) { $oldInfo.previous.name } else { 'pre-upgrade' }
$previous = if ($oldInfo) { $oldInfo.previous } else { $null }
if ($srcPending) {
  if (-not (Test-Path -LiteralPath $client)) { New-Item -ItemType Directory -Force $client | Out-Null }
  $had = Test-Path -LiteralPath $src
  if ($had) {
    if (Test-Path -LiteralPath "$src.$keepName") { throw "$src.$keepName exists already: the version it keeps would be lost; give another -BackupAs or remove it" }
    Rename-Item -LiteralPath $src -NewName "src.$keepName"
  }
  try {
    Robocopy-Tree $trainerSrc $src
    $copied = Digest (TreeMap $src)
    if ($copied -ne $newDigest) { throw "the copy is not equal to the source (tree $($copied.Substring(0, 12)))" }
  } catch {
    if (Test-Path -LiteralPath $src) { AssertNoLink $src; Remove-Item -LiteralPath $src -Recurse -Force }
    if ($had) { Rename-Item -LiteralPath "$src.$keepName" -NewName 'src' }
    throw
  }
  if ($had) { $previous = [ordered]@{ name = $keepName; backup = "src.$keepName"; tree = $oldDigest } }
  Say ("client\src replaced{0}" -f $(if ($had) { "; the old one is kept as client\src.$keepName" } else { ' (there was none)' }))
}
foreach ($name in $econPending) {
  $dest = Join-Path $econDir $name
  New-Item -ItemType Directory -Force $econDir | Out-Null
  if ((Test-Path -LiteralPath $dest) -and -not (Test-Path -LiteralPath "$dest.$keepName")) { Copy-Item -LiteralPath $dest -Destination "$dest.$keepName"; Say "economy: $name kept as $name.$keepName" }
  Copy-Item -LiteralPath (Join-Path (Full $Economy) $name) -Destination $dest -Force
  Say "economy: $name replaced"
}
if ($markerPending) {
  $info = [ordered]@{ signature = $signature; at = (Get-Date).ToString('s'); previous = $previous }
  foreach ($k in $core.Keys) { $info[$k] = $core[$k] }
  $tmp = "$marker.tmp"
  [IO.File]::WriteAllText($tmp, (($info | ConvertTo-Json -Depth 6) + "`n"), $utf8)
  Move-Item -LiteralPath $tmp -Destination $marker -Force
  Say "marker written: $marker"
}
Say 'done'
exit 0
