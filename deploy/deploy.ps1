<#
  Deploys a tested checkout (with frontend\dist already built) into the live MIS app folder
  and restarts it under PM2. Called by .github/workflows/deploy.yml; can also be run by hand:

    .\deploy\deploy.ps1 -Source C:\path\to\checkout -AppDir E:\AKASH\MIS_APPLICATION -Sha <commit>

  Never touches: .env files, node_modules, venv, logs, uploads, _staging, _pruned.
  Windows PowerShell 5.1 compatible.
#>
param(
  [Parameter(Mandatory = $true)] [string] $Source,
  [Parameter(Mandatory = $true)] [string] $AppDir,
  [Parameter(Mandatory = $true)] [string] $Sha
)

# Not 'Stop': in Windows PowerShell 5.1 that turns any stderr line from a native tool (pm2, git,
# taskkill) into a fatal error. Failures are checked explicitly with $LASTEXITCODE / throw instead.
$ErrorActionPreference = 'Continue'
$ShaFile = Join-Path $AppDir '.deployed-sha'

function Step($msg) { Write-Host "`n=== $msg ===" -ForegroundColor Cyan }

function Invoke-Native {
  param([string] $Exe, [string[]] $Arguments, [string] $Dir)
  Push-Location $Dir
  try {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe $($Arguments -join ' ') failed (exit $LASTEXITCODE) in $Dir" }
  } finally { Pop-Location }
}

function Get-FileHashOrNull($p) {
  if (Test-Path $p) { (Get-FileHash $p -Algorithm SHA256).Hash } else { $null }
}

function Test-Url($url, $tries = 30) {
  for ($i = 1; $i -le $tries; $i++) {
    try {
      $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
      if ($r.StatusCode -lt 500) { return $true }
    } catch { }
    Start-Sleep -Seconds 2
  }
  return $false
}

if (-not (Test-Path $AppDir)) { New-Item -ItemType Directory -Path $AppDir -Force | Out-Null }

# ── What changed since the last deploy ─────────────────────────────────────────────────
$prevSha = $null
if (Test-Path $ShaFile) { $prevSha = (Get-Content $ShaFile -Raw).Trim() }

$changed = @(); $deleted = @()
$knownPrev = $false
if ($prevSha) {
  Push-Location $Source
  try {
    git cat-file -e "$prevSha^{commit}" 2>$null
    if ($LASTEXITCODE -eq 0) {
      $knownPrev = $true
      $changed = @(git diff --name-only $prevSha $Sha)
      $deleted = @(git diff --name-only --diff-filter=D $prevSha $Sha)
    }
  } finally { Pop-Location }
}
Step "Deploying $Sha (previous: $(if ($prevSha) { $prevSha } else { 'none' }))"
if ($knownPrev) { Write-Host "$($changed.Count) file(s) changed, $($deleted.Count) deleted" }

# First deploy, or unknown previous commit: treat everything as changed.
$engineChanged = (-not $knownPrev) -or [bool]($changed | Where-Object { $_ -like 'ml-engine/*' })

$svcLockBefore = Get-FileHashOrNull (Join-Path $AppDir 'mis-service\package-lock.json')
$feLockBefore  = Get-FileHashOrNull (Join-Path $AppDir 'frontend\package-lock.json')
$reqBefore     = Get-FileHashOrNull (Join-Path $AppDir 'ml-engine\requirements.txt')

# ── Stop the app (Windows locks files in use; npm ci would fail with EBUSY) ──────────────
Step 'Stopping MIS processes'
pm2 stop mis-service mis-frontend 2>$null | Out-Null
$global:LASTEXITCODE = 0   # not running yet is fine

if ($engineChanged) {
  # The engine outlives mis-service (it is started detached), so new Python code needs it stopped.
  Step 'ml-engine code changed - stopping the engine so it restarts with the new code'
  $pidFile = Join-Path $AppDir 'ml-engine\logs\ml-engine.pid'
  if (Test-Path $pidFile) {
    $enginePid = (Get-Content $pidFile -Raw).Trim()
    if ($enginePid) { taskkill /PID $enginePid /T /F 2>$null | Out-Null }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }
  # An engine started some other way, still holding the port.
  Get-NetTCPConnection -LocalPort 8188 -State Listen -ErrorAction SilentlyContinue |
    ForEach-Object { taskkill /PID $_.OwningProcess /T /F 2>$null | Out-Null }
  $global:LASTEXITCODE = 0
}

# ── Copy code ───────────────────────────────────────────────────────────────────────────
Step "Copying code to $AppDir"
$xd = @('.git', '.github', 'node_modules', 'venv', 'logs', 'dist', 'uploads', '_staging', '_pruned', '.vite', '__pycache__')
$xf = @('.env', '.env.*', '*.log', '.deployed-sha')
robocopy $Source $AppDir /E /NFL /NDL /NJH /NP /R:3 /W:5 /XD $xd /XF $xf
if ($LASTEXITCODE -ge 8) { throw "robocopy failed (exit $LASTEXITCODE)" }
$global:LASTEXITCODE = 0

# Files removed from the repo are removed from the server too (only those - never untracked files).
foreach ($rel in $deleted) {
  $target = Join-Path $AppDir ($rel -replace '/', '\')
  if (Test-Path $target -PathType Leaf) { Remove-Item $target -Force; Write-Host "removed $rel" }
}

# Frontend build made by the workflow. /MIR: old hashed assets are removed.
Step 'Copying frontend build'
robocopy (Join-Path $Source 'frontend\dist') (Join-Path $AppDir 'frontend\dist') /MIR /NFL /NDL /NJH /NP /R:3 /W:5
if ($LASTEXITCODE -ge 8) { throw "robocopy dist failed (exit $LASTEXITCODE)" }
$global:LASTEXITCODE = 0

# ── Dependencies (only when they changed) ──────────────────────────────────────────────
$svcDir = Join-Path $AppDir 'mis-service'
if (($svcLockBefore -ne (Get-FileHashOrNull "$svcDir\package-lock.json")) -or -not (Test-Path "$svcDir\node_modules")) {
  Step 'mis-service: npm ci --omit=dev'
  Invoke-Native npm @('ci', '--omit=dev', '--no-audit', '--no-fund') $svcDir
} else { Write-Host 'mis-service dependencies unchanged' }

$feDir = Join-Path $AppDir 'frontend'
if (($feLockBefore -ne (Get-FileHashOrNull "$feDir\package-lock.json")) -or -not (Test-Path "$feDir\node_modules\vite")) {
  # Full install: vite (a devDependency) is what serves the built site.
  Step 'frontend: npm ci'
  Invoke-Native npm @('ci', '--no-audit', '--no-fund') $feDir
} else { Write-Host 'frontend dependencies unchanged' }

$engDir = Join-Path $AppDir 'ml-engine'
$venvPy = Join-Path $engDir 'venv\Scripts\python.exe'
if (-not (Test-Path $venvPy)) {
  # Normally made once by hand during server setup (deploy/README.md step 4). The `py` launcher
  # from the Python Install Manager is an app alias that may not run under a service account.
  Step 'ml-engine: creating venv'
  if (-not (Get-Command py -ErrorAction SilentlyContinue)) {
    throw "ml-engine\venv is missing and 'py' is not available to the runner. Create it by hand: cd $engDir; py -3.12 -m venv venv"
  }
  Invoke-Native py @('-3.12', '-m', 'venv', 'venv') $engDir
  $reqBefore = $null
}
if ($reqBefore -ne (Get-FileHashOrNull "$engDir\requirements.txt")) {
  Step 'ml-engine: pip install -r requirements.txt'
  Invoke-Native $venvPy @('-m', 'pip', 'install', '--disable-pip-version-check', '-r', 'requirements.txt') $engDir
} else { Write-Host 'ml-engine dependencies unchanged' }

# ── Start ──────────────────────────────────────────────────────────────────────────────
Step 'Starting MIS under PM2'
$eco = Join-Path $AppDir 'deploy\ecosystem.config.js'
pm2 startOrRestart $eco --update-env
if ($LASTEXITCODE -ne 0) { throw 'pm2 startOrRestart failed' }
pm2 save --force | Out-Null
$global:LASTEXITCODE = 0

# ── Health check ───────────────────────────────────────────────────────────────────────
Step 'Health check'
$port = 3101
$envFile = Join-Path $svcDir '.env'
if (Test-Path $envFile) {
  $m = Select-String -Path $envFile -Pattern '^\s*PORT\s*=\s*(\d+)' | Select-Object -First 1
  if ($m) { $port = [int]$m.Matches[0].Groups[1].Value }
}
$okSvc = Test-Url "http://127.0.0.1:$port/health"
$okFe  = Test-Url 'http://127.0.0.1:5174/'
Write-Host "mis-service :$port  $(if ($okSvc) { 'OK' } else { 'NOT ANSWERING' })"
Write-Host "frontend    :5174  $(if ($okFe) { 'OK' } else { 'NOT ANSWERING' })"
pm2 ls
if (-not ($okSvc -and $okFe)) {
  pm2 logs mis-service --lines 60 --nostream
  throw 'Deploy finished but the app is not answering - see the logs above'
}

# mis-service starts the engine after it is listening; loading pandas can take a minute or more.
# A slow or failed engine is reported but does not fail the deploy (the rest of the app works).
$okEng = $false
for ($i = 0; $i -lt 60 -and -not $okEng; $i++) {
  try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', 8188); $okEng = $c.Connected; $c.Close() } catch { Start-Sleep -Seconds 3 }
}
if ($okEng) { Write-Host 'ml-engine   :8188  OK' }
else { Write-Warning "ml-engine not answering on :8188 after 3 min - see $engDir\logs\uvicorn.err.log" }

Set-Content -Path $ShaFile -Value $Sha -Encoding ascii
Step "Deployed $Sha"
exit 0
