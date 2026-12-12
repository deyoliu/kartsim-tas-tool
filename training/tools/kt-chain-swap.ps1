# Secondary only. Replaces the chain that supervises a RUNNING stage trainer with a new chain that adopts the trainer and goes on after it with other settings
# (a running chain cannot take new arguments: it is parsed in memory). The trainer is never touched; the brute force stays on hold throughout.
# Order matters: the watchdog goes first (a watchdog that sees its chain gone would bring the brute force back), then the chain (stopped hard, so its tail does not run:
# no feed stop, no brute force restart), then the new chain and its watchdog start. The old feed and sweeper keep running until the adopted trainer ends; the new chain then replaces them.
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\kt-chain-swap.ps1 -Stage ls -From l2 -TorchThreads 6 -AsyncUpdate [-DryRun]
# Afterwards runs\kt-desert\chain.log shows "adopting <stage>", and when that trainer has ended "step kt-<next> start" with the new flags.
param([string]$Ppo = 'D:\side-project\kartrider-tas-tool\training', [string]$Out = 'kt-desert', [string]$Stage = 'ls', [string]$From = 'l2', [int]$TorchThreads = 0, [switch]$AsyncUpdate, [switch]$DryRun,
      [string]$Extra = '',  # more flags for the new chain, as one string (e.g. "-DemoFile D:\x\y.frames.json -HoursLb 4"; no spaces inside a value)
      [string]$StartKeysFile = '')  # passed on to the new chain (its L3 replays a swing start template in a share of the official starts; a path without spaces)
$ErrorActionPreference = 'Continue'
$script = Join-Path $Ppo 'tools\kt-repress-chain.ps1'
function Say($m) { "{0} {1}" -f (Get-Date -Format 'HH:mm:ss'), $m }
$procs = Get-CimInstance Win32_Process
$chains = @($procs | ? { $_.CommandLine -match 'kt-repress-chain\.ps1' -and $_.CommandLine -notmatch '-Watch' -and $_.Name -eq 'powershell.exe' })
$dogs = @($procs | ? { $_.CommandLine -match 'kt-repress-chain\.ps1' -and $_.CommandLine -match '-Watch' -and $_.Name -eq 'powershell.exe' })
$trainer = @($procs | ? { $_.Name -eq 'python.exe' -and $_.CommandLine -match 'train\.py' -and $_.CommandLine -match ('--name kt-' + $Stage + '(\s|$)') -and $_.CommandLine -notmatch 'multiprocessing' })
Say "chain pids $(($chains | % { $_.ProcessId }) -join ','), watchdog pids $(($dogs | % { $_.ProcessId }) -join ','), $Stage trainer pids $(($trainer | % { $_.ProcessId }) -join ',')"
if (-not $trainer.Count) { Say "no running $Stage trainer: nothing to adopt"; return }
if (-not (Test-Path (Join-Path $Ppo 'runs\bruteforce-hold.txt'))) { Say 'the brute force is not on hold: refusing (tools\bruteforce-pause.ps1 -Hold first)'; return }
$parse = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($script, [ref]$null, [ref]$parse)
if (@($parse | ? { $_ }).Count) { Say "parse errors in $script"; return }
if ($StartKeysFile -and -not (Test-Path $StartKeysFile)) { Say "no file $StartKeysFile"; return }
if ($DryRun) { Say 'dry run: stopping here'; return }

foreach ($p in $dogs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Say "watchdog $($p.ProcessId) stopped" }
foreach ($p in $chains) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; Say "chain $($p.ProcessId) stopped" }
$flags = "-From $From -Adopt $Stage" + $(if ($TorchThreads) { " -TorchThreads $TorchThreads" } else { '' }) + $(if ($AsyncUpdate) { ' -AsyncUpdate' } else { '' }) + $(if ($StartKeysFile) { " -StartKeysFile $StartKeysFile" } else { '' }) + $(if ($Extra) { " $Extra" } else { '' })
$base = "powershell -NoProfile -ExecutionPolicy Bypass -File $script"
$c = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "$base $flags"; CurrentDirectory = $Ppo }
Say "new chain pid $($c.ProcessId) rc $($c.ReturnValue): $flags"
$w = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "$base -Watch -ChainPid $($c.ProcessId) $flags"; CurrentDirectory = $Ppo }
Say "new watchdog pid $($w.ProcessId) rc $($w.ReturnValue)"
