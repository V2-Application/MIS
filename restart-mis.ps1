# ============================================================
#  Restart V2 MIS so code changes take effect.
#  Double-click restart-mis.bat, or run Task Scheduler \DFS\MIS-Restart, or:
#    powershell -ExecutionPolicy Bypass -File restart-mis.ps1            (all services)
#    powershell -ExecutionPolicy Bypass -File restart-mis.ps1 -NoBuild   (skip frontend build)
#
#  1. stops the MIS app (3101), the frontend (5174), and any old ml-engine
#     left on 8188 from before the Node -> Python merge
#  2. rebuilds frontend\dist (the frontend serves the BUILT files)
#  3. starts the MIS app (ml-engine, Python, on 127.0.0.1:3101 - it is the
#     whole backend since 02-Dec-2026; mis-service/Node is gone) and the
#     frontend (vite preview), each in its own console window, then checks them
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
    Where-Object { $_.CommandLine -like "*MIS_APPLICATION*" -and $_.CommandLine -match 'npm|vite|node|uvicorn' } |
    ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F | Out-Null }
Start-Sleep -Seconds 3
# A killed process can hold its port for a few seconds; starting the app before :3101 is free makes
# it exit at once ("address already in use") and the check below then reports FAIL.
foreach ($i in 1..30) {
    if (-not (Get-NetTCPConnection -State Listen -LocalPort 3101 -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Seconds 1
}

# Python packages: install requirements.txt into the live venv when it changed (same stamp as the deploy
# workflow). Done HERE, with the app stopped, because Windows locks a running app's package files.
$req   = Join-Path $ROOT 'ml-engine\requirements.txt'
$py    = Join-Path $ROOT 'ml-engine\venv\Scripts\python.exe'
$stamp = Join-Path $ROOT 'ml-engine\venv\.requirements.sha256'
$reqHash = (Get-FileHash $req -Algorithm SHA256).Hash
if (-not (Test-Path $stamp) -or (Get-Content $stamp -Raw).Trim() -ne $reqHash) {
    Write-Host "`n[1b] requirements.txt changed - installing Python packages..." -ForegroundColor Cyan
    & $py -m pip install --disable-pip-version-check -q -r $req
    if ($LASTEXITCODE -eq 0) {
        Set-Content -Path $stamp -Value $reqHash -Encoding ascii
        Write-Host "  packages installed"
    } else {
        Write-Host "  !! pip install FAILED - see above. The app will start on whatever is installed." -ForegroundColor Red
    }
}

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
$svc = Join-Path $ROOT 'ml-engine'
$fe  = Join-Path $ROOT 'frontend'
# One process: in-flight dumps, the Dump Scheduler and its run guard live in memory, so never add workers.
# --no-proxy-headers: else uvicorn takes the browser's X-Forwarded-For as the peer and the local-only
# guard refuses every LAN user. The app reads X-Forwarded-For itself.
Start-Process cmd.exe -ArgumentList '/k', "title MIS app && cd /d `"$svc`" && venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 3101 --timeout-keep-alive 75 --no-proxy-headers"
Start-Sleep -Seconds 2
Start-Process cmd.exe -ArgumentList '/k', "title MIS frontend && cd /d `"$fe`" && npx vite preview"
Write-Host "  opened two windows: 'MIS app' and 'MIS frontend' - leave them open."

$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
# HTTPS on the LAN address (03-Dec-2026): vite preview serves https when deploy\tls\make-lan-cert.py
# has made the certificate (frontend\vite.config.js). -k: this check only asks "is it up".
$tlsDir = if ($env:MIS_TLS_DIR) { $env:MIS_TLS_DIR } else { 'C:\ProgramData\V2MIS\tls' }
$feScheme = if ((Test-Path (Join-Path $tlsDir 'mis-lan.crt')) -and (Test-Path (Join-Path $tlsDir 'mis-lan.key'))) { 'https' } else { 'http' }
$checks = @(
    @{ Name = 'MIS app (3101)';     Url = 'http://127.0.0.1:3101/health' },
    @{ Name = 'Frontend (5174)';    Url = "$($feScheme)://127.0.0.1:5174/" }
)
Write-Host "  checking each service (up to 3 min each)..."
foreach ($c in $checks) {
    Write-Host ("  ...  {0}" -f $c.Name) -ForegroundColor DarkGray
    $up = $false
    foreach ($i in 1..60) {
        $code = & $curl -s -k -o NUL -w '%{http_code}' --max-time 5 $c.Url
        if ($code -match '^2') { $up = $true; break }
        Start-Sleep -Seconds 3
    }
    if ($up) { Write-Host ("  OK   {0}" -f $c.Name) -ForegroundColor Green }
    else     { Write-Host ("  FAIL {0} - look at its console window" -f $c.Name) -ForegroundColor Red }
}

Write-Host "`nDone. Open $($feScheme)://localhost:5174 (LAN: $($feScheme)://192.168.149.119:5174) and refresh with Ctrl+F5." -ForegroundColor Green
if ($NoPause) {
    Write-Host "This window closes in 20 seconds."
    Start-Sleep -Seconds 20
} else {
    Read-Host "Press Enter to close"
}
