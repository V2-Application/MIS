# ============================================================
#  Restart V2 MIS in the background - no console windows.
#  The app runs under PM2 (PM2_HOME C:\pm2, processes mis-service + mis-frontend), the same
#  processes deploy\deploy.ps1 starts and Task Scheduler \MIS APPLICATION\MIS Start at Boot resurrects.
#
#  Task Scheduler \MIS APPLICATION\MIS Restart, double-click restart-mis.bat, or:
#    powershell -ExecutionPolicy Bypass -File restart-mis.ps1            (rebuild frontend\dist, then restart)
#    powershell -ExecutionPolicy Bypass -File restart-mis.ps1 -NoBuild   (restart only, keep the old build)
#
#  15-Dec-2026: the frontend is rebuilt on EVERY run. Before, it was rebuilt only with -Build, and the
#  Task Scheduler task (and the .bat) ran without it - so a frontend edit stayed invisible on :5174
#  after a "restart" (vite preview serves frontend\dist as built). A failed build keeps the old dist.
#
#  A normal code change needs none of this: push to main and the runner deploys and restarts.
#  Use it after editing ml-engine\.env on the server.
#
#  Until 07-Dec-2026 this script started the app itself in two cmd windows ("MIS app" on :3101 and
#  "MIS frontend"). With PM2 also running the app that made a SECOND backend, and with the Dump
#  Scheduler on, every dump ran twice. It now only drives PM2, and closes those windows if left open.
# ============================================================
param([switch]$Build, [switch]$NoPause, [switch]$NoBuild)   # -Build: accepted for old callers (it is the default now)
$Build = -not $NoBuild

$ROOT = Split-Path -Parent $MyInvocation.MyCommand.Path

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$($MyInvocation.MyCommand.Path)`"")
    if ($NoBuild) { $a += '-NoBuild' }
    if ($NoPause) { $a += '-NoPause' }
    Start-Process powershell -Verb RunAs -ArgumentList $a
    exit
}

$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not $env:PM2_HOME) { $env:PM2_HOME = 'C:\pm2' }
$pm2 = (Get-Command pm2 -ErrorAction SilentlyContinue).Source
if (-not $pm2) {
    $cand = Join-Path $env:APPDATA 'npm\pm2.cmd'
    if (Test-Path $cand) { $pm2 = $cand }
}

# NO PM2 ON THIS MACHINE (07-Dec-2026): a PC without PM2 (a dev / LAN box, not the deploy server) used to
# have its two app windows closed in step 1 and then fail at `& $pm2` - leaving the app down. Here the
# script keeps the windowed mode instead: stop what holds the ports, start the same two windows. Only
# one backend either way (PM2 is absent), so the double-dump problem PM2 mode fixes cannot happen.
if (-not $pm2) {
    Write-Host "`nPM2 is not installed here - restarting in two windows ('MIS app', 'MIS frontend')." -ForegroundColor Yellow
    foreach ($port in 3101, 5174) {
        Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty OwningProcess -Unique | Where-Object { $_ -gt 10 } |
            ForEach-Object { & taskkill.exe /PID $_ /T /F | Out-Null; Write-Host "  :$port stopped (pid $_)" }
    }
    Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" |
        Where-Object { $_.CommandLine -like "*$ROOT*" -and $_.CommandLine -match 'uvicorn|vite' } |
        ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F | Out-Null }
    foreach ($i in 1..30) {
        if (-not (Get-NetTCPConnection -State Listen -LocalPort 3101 -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Seconds 1
    }
    if ($Build) {
        Write-Host "`nBuilding frontend..." -ForegroundColor Cyan
        Push-Location (Join-Path $ROOT 'frontend'); npm run build; $ok = ($LASTEXITCODE -eq 0); Pop-Location
        if (-not $ok) { Write-Host "  !! frontend build FAILED - the old build stays." -ForegroundColor Red }
    }
    $svc = Join-Path $ROOT 'ml-engine'
    $fe  = Join-Path $ROOT 'frontend'
    Start-Process cmd.exe -ArgumentList '/k', "title MIS app && cd /d `"$svc`" && venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 3101 --timeout-keep-alive 75 --no-proxy-headers"
    Start-Sleep -Seconds 2
    Start-Process cmd.exe -ArgumentList '/k', "title MIS frontend && cd /d `"$fe`" && npx vite preview"
    $windowed = $true
}

# 1. Close windowed copies left by the old version of this script (never PM2's own processes).
if (-not $windowed) {
Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" |
    Where-Object { $_.CommandLine -like "*$ROOT*" -and $_.CommandLine -match 'uvicorn|vite' } |
    ForEach-Object {
        Write-Host "  closing old window (pid $($_.ProcessId))"
        & taskkill.exe /PID $_.ProcessId /T /F | Out-Null
    }

# 2. Frontend build (always, unless -NoBuild).
if ($Build) {
    Write-Host "`nBuilding frontend..." -ForegroundColor Cyan
    Push-Location (Join-Path $ROOT 'frontend')
    npm run build
    $ok = ($LASTEXITCODE -eq 0)
    Pop-Location
    if (-not $ok) { Write-Host "  !! frontend build FAILED - the old build stays." -ForegroundColor Red }
}

# 3. Restart under PM2, or start it if PM2 does not know the processes yet.
Write-Host "`nRestarting mis-service and mis-frontend under PM2 ($env:PM2_HOME)..." -ForegroundColor Cyan
& $pm2 restart mis-service mis-frontend
if ($LASTEXITCODE -ne 0) {
    Write-Host "  not in PM2 yet - starting from deploy\ecosystem.config.js"
    Push-Location $ROOT
    & $pm2 start deploy\ecosystem.config.js
    & $pm2 save --force | Out-Null
    Pop-Location
}
}   # end PM2 mode

# 4. Check both answer. The service port comes from ml-engine\.env, as in deploy\ecosystem.config.js.
$svcPort = 3101
$envFile = Join-Path $ROOT 'ml-engine\.env'
if (Test-Path $envFile) {
    $m = Select-String -Path $envFile -Pattern '^\s*PORT\s*=\s*(\d+)' | Select-Object -First 1
    if ($m) { $svcPort = [int]$m.Matches[0].Groups[1].Value }
}
$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
$tlsDir = if ($env:MIS_TLS_DIR) { $env:MIS_TLS_DIR } else { 'C:\ProgramData\V2MIS\tls' }
$feScheme = if ((Test-Path (Join-Path $tlsDir 'mis-lan.crt')) -and (Test-Path (Join-Path $tlsDir 'mis-lan.key'))) { 'https' } else { 'http' }
$checks = @(
    @{ Name = "MIS app ($svcPort)"; Url = "http://127.0.0.1:$svcPort/health" },
    @{ Name = 'Frontend (5174)';    Url = "$($feScheme)://127.0.0.1:5174/" }
)
foreach ($c in $checks) {
    $up = $false
    foreach ($i in 1..60) {
        $code = & $curl -s -k -o NUL -w '%{http_code}' --max-time 5 $c.Url
        if ($code -match '^2') { $up = $true; break }
        Start-Sleep -Seconds 3
    }
    if ($up) { Write-Host ("  OK   {0}" -f $c.Name) -ForegroundColor Green }
    else     { Write-Host ("  FAIL {0} - see: {1}" -f $c.Name, $(if ($windowed) { 'its console window' } else { 'pm2 logs mis-service' })) -ForegroundColor Red }
}

if ($windowed) { Write-Host "`nDone. Leave the 'MIS app' and 'MIS frontend' windows open." -ForegroundColor Green }
else { Write-Host "`nDone. Logs: $env:PM2_HOME\logs\mis-service-*.log" -ForegroundColor Green }
if (-not $NoPause) { Read-Host "Press Enter to close" }
