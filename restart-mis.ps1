# ============================================================
#  Restart V2 MIS in the background - no console windows.
#  The app runs under PM2 (PM2_HOME C:\pm2, processes mis-service + mis-frontend), the same
#  processes deploy\deploy.ps1 starts and Task Scheduler \MIS APPLICATION\MIS Start at Boot resurrects.
#
#  Task Scheduler \MIS APPLICATION\MIS Restart, double-click restart-mis.bat, or:
#    powershell -ExecutionPolicy Bypass -File restart-mis.ps1            (restart only)
#    powershell -ExecutionPolicy Bypass -File restart-mis.ps1 -Build     (rebuild frontend\dist first)
#
#  A normal code change needs none of this: push to main and the runner deploys and restarts.
#  Use it after editing ml-engine\.env on the server.
#
#  Until 07-Dec-2026 this script started the app itself in two cmd windows ("MIS app" on :3101 and
#  "MIS frontend"). With PM2 also running the app that made a SECOND backend, and with the Dump
#  Scheduler on, every dump ran twice. It now only drives PM2, and closes those windows if left open.
# ============================================================
param([switch]$Build, [switch]$NoPause, [switch]$NoBuild)   # -NoBuild: accepted for old callers (it is the default)

$ROOT = Split-Path -Parent $MyInvocation.MyCommand.Path

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$($MyInvocation.MyCommand.Path)`"")
    if ($Build)   { $a += '-Build' }
    if ($NoPause) { $a += '-NoPause' }
    Start-Process powershell -Verb RunAs -ArgumentList $a
    exit
}

$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not $env:PM2_HOME) { $env:PM2_HOME = 'C:\pm2' }
$pm2 = (Get-Command pm2 -ErrorAction SilentlyContinue).Source
if (-not $pm2) { $pm2 = Join-Path $env:APPDATA 'npm\pm2.cmd' }

# 1. Close windowed copies left by the old version of this script (never PM2's own processes).
Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" |
    Where-Object { $_.CommandLine -like "*$ROOT*" -and $_.CommandLine -match 'uvicorn|vite' } |
    ForEach-Object {
        Write-Host "  closing old window (pid $($_.ProcessId))"
        & taskkill.exe /PID $_.ProcessId /T /F | Out-Null
    }

# 2. Optional frontend build (the deploy builds it; only needed after a hand edit on the server).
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
    else     { Write-Host ("  FAIL {0} - see: pm2 logs mis-service" -f $c.Name) -ForegroundColor Red }
}

Write-Host "`nDone. Logs: $env:PM2_HOME\logs\mis-service-*.log" -ForegroundColor Green
if (-not $NoPause) { Read-Host "Press Enter to close" }
