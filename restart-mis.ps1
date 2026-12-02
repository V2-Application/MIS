# ============================================================
#  Restart V2 MIS so code changes take effect.
#  Double-click restart-mis.bat, or run Task Scheduler \DFS\MIS-Restart, or:
#    powershell -ExecutionPolicy Bypass -File restart-mis.ps1            (all services)
#    powershell -ExecutionPolicy Bypass -File restart-mis.ps1 -NoBuild   (skip frontend build)
#
#  1. stops ml-engine (8188), mis-service (3101) and the frontend (5174)
#     - the ml-engine too: mis-service reuses an engine that is already
#       running, so a Python change is only picked up once it is stopped
#  2. rebuilds frontend\dist (the frontend serves the BUILT files)
#  3. starts mis-service (which starts ml-engine) and the frontend
#     (vite preview), each in its own console window, then checks them
#
#  Self-elevates, like restart-dfs.ps1, so it can stop services that were
#  started elevated.
# ============================================================
param([switch]$NoBuild, [switch]$NoPause)   # -NoPause: close by itself (used by the \DFS\MIS-Restart task)

$ROOT = Split-Path -Parent $MyInvocation.MyCommand.Path

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$($MyInvocation.MyCommand.Path)`"")
    if ($NoBuild) { $a += '-NoBuild' }
    if ($NoPause) { $a += '-NoPause' }
    Start-Process powershell -Verb RunAs -ArgumentList $a
    exit
}

# Fresh PATH so node/npm/python are found even in an old shell.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')

Write-Host "`n[1/3] Stopping MIS services..." -ForegroundColor Cyan
foreach ($port in 8188, 3101, 5174) {
    $pids = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
    if (-not $pids.Count) { Write-Host "  :$port was not running" -ForegroundColor DarkGray }
    foreach ($p in $pids) {
        if ($p -gt 10) {
            # Kill the whole tree (cmd -> npm -> node / python).
            & taskkill.exe /PID $p /T /F | Out-Null
            Write-Host "  :$port stopped (pid $p)"
        }
    }
}
# Also close the console windows this script opened last time (titled "MIS ...").
Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" |
    Where-Object { $_.CommandLine -like "*MIS_APPLICATION*" -and $_.CommandLine -match 'npm|vite|node' } |
    ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F | Out-Null }
Start-Sleep -Seconds 3

if (-not $NoBuild) {
    Write-Host "`n[2/3] Building frontend..." -ForegroundColor Cyan
    Push-Location (Join-Path $ROOT 'frontend')
    npm run build
    $ok = ($LASTEXITCODE -eq 0)
    Pop-Location
    if (-not $ok) { Write-Host "  !! frontend build FAILED - the old build will be served. Fix the error above." -ForegroundColor Red }
} else {
    Write-Host "`n[2/3] Skipping frontend build (-NoBuild)" -ForegroundColor DarkGray
}

Write-Host "`n[3/3] Starting services..." -ForegroundColor Cyan
$svc = Join-Path $ROOT 'mis-service'
$fe  = Join-Path $ROOT 'frontend'
Start-Process cmd.exe -ArgumentList '/k', "title MIS mis-service && cd /d `"$svc`" && npm start"
Start-Sleep -Seconds 2
Start-Process cmd.exe -ArgumentList '/k', "title MIS frontend && cd /d `"$fe`" && npx vite preview"
Write-Host "  opened two windows: 'MIS mis-service' and 'MIS frontend' - leave them open."

$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
$checks = @(
    @{ Name = 'MIS service (3101)'; Url = 'http://127.0.0.1:3101/health' },
    @{ Name = 'ML engine (8188)';   Url = 'http://127.0.0.1:8188/docs' },
    @{ Name = 'Frontend (5174)';    Url = 'http://127.0.0.1:5174/' }
)
Write-Host "  checking each service (up to 3 min each)..."
foreach ($c in $checks) {
    Write-Host ("  ...  {0}" -f $c.Name) -ForegroundColor DarkGray
    $up = $false
    foreach ($i in 1..60) {
        $code = & $curl -s -o NUL -w '%{http_code}' --max-time 5 $c.Url
        if ($code -match '^2') { $up = $true; break }
        Start-Sleep -Seconds 3
    }
    if ($up) { Write-Host ("  OK   {0}" -f $c.Name) -ForegroundColor Green }
    else     { Write-Host ("  FAIL {0} - look at its console window / ml-engine\logs" -f $c.Name) -ForegroundColor Red }
}

Write-Host "`nDone. Open http://localhost:5174 and refresh with Ctrl+F5." -ForegroundColor Green
if ($NoPause) {
    Write-Host "This window closes in 20 seconds."
    Start-Sleep -Seconds 20
} else {
    Read-Host "Press Enter to close"
}
