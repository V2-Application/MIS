<#
  Deploys a tested checkout (with frontend\dist already built) into one MIS environment's folder
  and restarts it under PM2. Called by .github/workflows/deploy.yml; can also be run by hand:

    .\deploy\deploy.ps1 -Environment prod -Source C:\path\to\checkout -AppDir E:\AKASH\MIS_APPLICATION     -Sha <commit>
    .\deploy\deploy.ps1 -Environment dev  -Source C:\path\to\checkout -AppDir E:\AKASH\MIS_APPLICATION_DEV -Sha <commit>

  Environments (branch main -> prod, branch dev -> dev):
    prod  PM2 mis-service / mis-frontend          frontend :5174
    dev   PM2 mis-dev-service / mis-dev-frontend  frontend :5175
  mis-service and ml-engine ports come from <AppDir>\mis-service\.env (PORT, ML_ENGINE_URL).

  Never touches: .env files, node_modules, venv, logs, uploads, _staging, _pruned.
  Windows PowerShell 5.1 compatible.
#>
param(
  [ValidateSet('prod', 'dev')] [string] $Environment = 'prod',
  [Parameter(Mandatory = $true)] [string] $Source,
  [Parameter(Mandatory = $true)] [string] $AppDir,
  [Parameter(Mandatory = $true)] [string] $Sha
)

# Not 'Stop': in Windows PowerShell 5.1 that turns any stderr line from a native tool (pm2, git,
# taskkill) into a fatal error. Failures are checked explicitly with $LASTEXITCODE / throw instead.
$ErrorActionPreference = 'Continue'
$ShaFile = Join-Path $AppDir '.deployed-sha'

function Step($msg) { Write-Host "`n=== [$Environment] $msg ===" -ForegroundColor Cyan }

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

function Test-Port($port) {
  try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', $port); $ok = $c.Connected; $c.Close(); return $ok }
  catch { return $false }
}

function Get-EnvValue($file, $name) {
  if (-not (Test-Path $file)) { return $null }
  $m = Select-String -Path $file -Pattern "^\s*$name\s*=\s*(.*?)\s*$" | Select-Object -First 1
  if ($m) { return $m.Matches[0].Groups[1].Value.Trim('"', "'") }
  return $null
}

# ── Environment ────────────────────────────────────────────────────────────────────────
$prefix   = if ($Environment -eq 'dev') { 'mis-dev' } else { 'mis' }
$svcName  = "$prefix-service"
$feName   = "$prefix-frontend"
$env:MIS_ENV = $Environment           # read by deploy\ecosystem.config.js

$svcDir  = Join-Path $AppDir 'mis-service'
$feDir   = Join-Path $AppDir 'frontend'
$engDir  = Join-Path $AppDir 'ml-engine'
$envFile = Join-Path $svcDir '.env'

if (-not (Test-Path $envFile)) {
  throw "$envFile is missing. Create it once by hand (deploy/README.md) - the deploy never writes .env files."
}

$svcPort = 3101
$v = Get-EnvValue $envFile 'PORT'
if ($v -match '^\d+$') { $svcPort = [int]$v }
$engPort = 8188
$v = Get-EnvValue $envFile 'ML_ENGINE_URL'
if ($v) { try { $u = [Uri]$v; if ($u.Port -gt 0) { $engPort = $u.Port } } catch { } }
$fePort = if ($env:MIS_FRONTEND_PORT) { [int]$env:MIS_FRONTEND_PORT } elseif ($Environment -eq 'dev') { 5175 } else { 5174 }

Step "Ports: mis-service $svcPort, frontend $fePort, ml-engine $engPort  (PM2: $svcName, $feName)"

# Dev on the same machine as prod must not use prod's ports: it would fail to start, and the
# health check would then be answered by prod and wrongly say OK.
if ($Environment -eq 'dev') {
  $pm2Names = @()
  try { $pm2Names = @((pm2 jlist 2>$null | Out-String | ConvertFrom-Json) | ForEach-Object { $_.name }) } catch { }
  $global:LASTEXITCODE = 0
  if (($pm2Names -contains 'mis-service') -and ($svcPort -eq 3101 -or $engPort -eq 8188)) {
    throw "Prod runs on this machine: set PORT=3102 and ML_ENGINE_URL=http://localhost:8189 in $envFile (deploy/README.md, Dev environment)."
  }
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

$svcLockBefore = Get-FileHashOrNull (Join-Path $svcDir 'package-lock.json')
$feLockBefore  = Get-FileHashOrNull (Join-Path $feDir 'package-lock.json')
$reqBefore     = Get-FileHashOrNull (Join-Path $engDir 'requirements.txt')

# ── Stop this environment (Windows locks files in use; npm ci would fail with EBUSY) ─────
Step "Stopping $svcName, $feName"
pm2 stop $svcName $feName 2>$null | Out-Null
$global:LASTEXITCODE = 0   # not running yet is fine

if ($engineChanged) {
  # The engine outlives mis-service (it is started detached), so new Python code needs it stopped.
  # Only the engine THIS folder started (its PID file) - never another environment's.
  Step 'ml-engine code changed - stopping the engine so it restarts with the new code'
  $pidFile = Join-Path $engDir 'logs\ml-engine.pid'
  if (Test-Path $pidFile) {
    $enginePid = (Get-Content $pidFile -Raw).Trim()
    if ($enginePid) { taskkill /PID $enginePid /T /F 2>$null | Out-Null }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
  }
  $global:LASTEXITCODE = 0
  Start-Sleep -Seconds 2
  if (Test-Port $engPort) {
    Write-Warning "Something started by hand still holds :$engPort - it keeps running the OLD ml-engine code. Stop it and the next start uses the new code."
  }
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
robocopy (Join-Path $Source 'frontend\dist') (Join-Path $feDir 'dist') /MIR /NFL /NDL /NJH /NP /R:3 /W:5
if ($LASTEXITCODE -ge 8) { throw "robocopy dist failed (exit $LASTEXITCODE)" }
$global:LASTEXITCODE = 0

# ── Dependencies (only when they changed) ──────────────────────────────────────────────
if (($svcLockBefore -ne (Get-FileHashOrNull "$svcDir\package-lock.json")) -or -not (Test-Path "$svcDir\node_modules")) {
  Step 'mis-service: npm ci --omit=dev'
  Invoke-Native npm @('ci', '--omit=dev', '--no-audit', '--no-fund') $svcDir
} else { Write-Host 'mis-service dependencies unchanged' }

if (($feLockBefore -ne (Get-FileHashOrNull "$feDir\package-lock.json")) -or -not (Test-Path "$feDir\node_modules\vite")) {
  # Full install: vite (a devDependency) is what serves the built site.
  Step 'frontend: npm ci'
  Invoke-Native npm @('ci', '--no-audit', '--no-fund') $feDir
} else { Write-Host 'frontend dependencies unchanged' }

$venvPy = Join-Path $engDir 'venv\Scripts\python.exe'
if (-not (Test-Path $venvPy)) {
  # Normally made once by hand during server setup (deploy/README.md). The `py` launcher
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
Step "Starting $svcName, $feName under PM2"
$eco = Join-Path $AppDir 'deploy\ecosystem.config.js'
pm2 startOrRestart $eco --update-env
if ($LASTEXITCODE -ne 0) { throw 'pm2 startOrRestart failed' }
pm2 save --force | Out-Null
$global:LASTEXITCODE = 0

# ── Health check ───────────────────────────────────────────────────────────────────────
Step 'Health check'
$okSvc = Test-Url "http://127.0.0.1:$svcPort/health"
$okFe  = Test-Url "http://127.0.0.1:$fePort/"
Write-Host "mis-service :$svcPort  $(if ($okSvc) { 'OK' } else { 'NOT ANSWERING' })"
Write-Host "frontend    :$fePort  $(if ($okFe) { 'OK' } else { 'NOT ANSWERING' })"
pm2 ls
if (-not ($okSvc -and $okFe)) {
  pm2 logs $svcName --lines 60 --nostream
  pm2 logs $feName --lines 20 --nostream
  throw 'Deploy finished but the app is not answering - see the logs above'
}

# mis-service starts the engine after it is listening; loading pandas can take a minute or more.
# A slow or failed engine is reported but does not fail the deploy (the rest of the app works).
$okEng = $false
for ($i = 0; $i -lt 60 -and -not $okEng; $i++) {
  $okEng = Test-Port $engPort
  if (-not $okEng) { Start-Sleep -Seconds 3 }
}
if ($okEng) { Write-Host "ml-engine   :$engPort  OK" }
else { Write-Warning "ml-engine not answering on :$engPort after 3 min - see $engDir\logs\uvicorn.err.log" }

Set-Content -Path $ShaFile -Value $Sha -Encoding ascii
Step "Deployed $Sha"
exit 0
