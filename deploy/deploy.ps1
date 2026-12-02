<#
  Deploys a tested checkout (with frontend\dist already built) into one MIS environment's folder
  and restarts it under PM2. Called by .github/workflows/deploy.yml; can also be run by hand:

    .\deploy\deploy.ps1 -Environment prod -Source C:\path\to\checkout -AppDir E:\AKASH\MIS_APPLICATION     -Sha <commit>
    .\deploy\deploy.ps1 -Environment dev  -Source C:\path\to\checkout -AppDir E:\AKASH\MIS_APPLICATION_DEV -Sha <commit>

  Environments (branch main -> prod, branch dev -> dev):
    prod  PM2 mis-service / mis-frontend          frontend :5174
    dev   PM2 mis-dev-service / mis-dev-frontend  frontend :5175
  The backend is ONE Python process (ml-engine, the web API merged in on 02-Dec-2026); its port
  comes from <AppDir>\ml-engine\.env (PORT, default 3101). PM2 name "mis-service" is kept.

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

$feDir   = Join-Path $AppDir 'frontend'
$engDir  = Join-Path $AppDir 'ml-engine'
$envFile = Join-Path $engDir '.env'

if (-not (Test-Path $envFile)) {
  throw "$envFile is missing. Create it once by hand (deploy/README.md) - the deploy never writes .env files."
}

$svcPort = 3101
$v = Get-EnvValue $envFile 'PORT'
if ($v -match '^\d+$') { $svcPort = [int]$v }
$fePort = if ($env:MIS_FRONTEND_PORT) { [int]$env:MIS_FRONTEND_PORT } elseif ($Environment -eq 'dev') { 5175 } else { 5174 }

Step "Ports: service $svcPort, frontend $fePort  (PM2: $svcName, $feName)"

# Dev on the same machine as prod must not use prod's ports: it would fail to start, and the
# health check would then be answered by prod and wrongly say OK.
if ($Environment -eq 'dev') {
  $pm2Names = @()
  try { $pm2Names = @((pm2 jlist 2>$null | Out-String | ConvertFrom-Json) | ForEach-Object { $_.name }) } catch { }
  $global:LASTEXITCODE = 0
  if (($pm2Names -contains 'mis-service') -and ($svcPort -eq 3101)) {
    throw "Prod runs on this machine: set PORT=3102 in $envFile (deploy/README.md, Dev environment)."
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

$feLockBefore  = Get-FileHashOrNull (Join-Path $feDir 'package-lock.json')

# ── Stop this environment (Windows locks files in use; npm ci would fail with EBUSY) ─────
Step "Stopping $svcName, $feName"
pm2 stop $svcName $feName 2>$null | Out-Null
$global:LASTEXITCODE = 0   # not running yet is fine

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
}
# Install when requirements.txt differs from what was last INSTALLED into this venv (stamp file),
# not from the previous copy: a requirements.txt that reached the folder some other way (a manual
# git pull, an older deploy) without a pip install is caught too.
$reqHash  = Get-FileHashOrNull "$engDir\requirements.txt"
$reqStamp = Join-Path $engDir 'venv\.requirements.sha256'
$reqDone  = if (Test-Path $reqStamp) { (Get-Content $reqStamp -Raw).Trim() } else { $null }
if ($reqHash -ne $reqDone) {
  Step 'ml-engine: pip install -r requirements.txt'
  Invoke-Native $venvPy @('-m', 'pip', 'install', '--disable-pip-version-check', '-r', 'requirements.txt') $engDir
  Set-Content -Path $reqStamp -Value $reqHash -Encoding ascii
} else { Write-Host 'ml-engine dependencies unchanged' }

# ── Start ──────────────────────────────────────────────────────────────────────────────
Step "Starting $svcName, $feName under PM2"
$eco = Join-Path $AppDir 'deploy\ecosystem.config.js'
# Re-create both processes: PM2 keeps an existing process's script, args and env on restart. The
# first deploy after the merge must turn the old Node "mis-service" into the Python one, and the
# frontend must pick up the backend port from ml-engine\.env.
pm2 delete $svcName $feName 2>$null | Out-Null
$global:LASTEXITCODE = 0

# The old Node service started the ml-engine DETACHED (PID in ml-engine\logs\ml-engine.pid), so it
# survives PM2. Left running it holds its port with the old code: no /api/auth, every login a 404.
$oldPidFile = Join-Path $engDir 'logs\ml-engine.pid'
if (Test-Path $oldPidFile) {
  $oldPid = (Get-Content $oldPidFile -Raw).Trim()
  if ($oldPid) {
    Step "Stopping the old detached ml-engine (pid $oldPid)"
    taskkill /PID $oldPid /T /F 2>$null | Out-Null
  }
  Remove-Item $oldPidFile -Force -ErrorAction SilentlyContinue
  $global:LASTEXITCODE = 0
}
# Anything still on OUR service port now is a leftover uvicorn of this app (ours is stopped):
# stop it. Anything else there is not ours to kill - fail with its name instead.
Start-Sleep -Seconds 2
foreach ($conn in @(Get-NetTCPConnection -LocalPort $svcPort -State Listen -ErrorAction SilentlyContinue)) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" -ErrorAction SilentlyContinue
  $cmd = if ($p) { $p.CommandLine } else { '' }
  if ($cmd -match 'uvicorn' -and $cmd -match 'app\.main:app') {
    Write-Host "Stopping leftover engine on :$svcPort (pid $($conn.OwningProcess)): $cmd"
    taskkill /PID $conn.OwningProcess /T /F 2>$null | Out-Null
    $global:LASTEXITCODE = 0
  } else {
    throw "Port $svcPort is in use by another program (pid $($conn.OwningProcess): $cmd). Free it or change PORT in $envFile."
  }
}

pm2 startOrRestart $eco --update-env
if ($LASTEXITCODE -ne 0) { throw 'pm2 startOrRestart failed' }
pm2 save --force | Out-Null
$global:LASTEXITCODE = 0

# ── Health check ───────────────────────────────────────────────────────────────────────
Step 'Health check'
# The Python app loads pandas and the Snowflake connector before it listens: allow ~3 min.
$okSvc = Test-Url "http://127.0.0.1:$svcPort/health" 90
$okFe  = Test-Url "http://127.0.0.1:$fePort/"
Write-Host "service     :$svcPort  $(if ($okSvc) { 'OK' } else { 'NOT ANSWERING' })"
Write-Host "frontend    :$fePort  $(if ($okFe) { 'OK' } else { 'NOT ANSWERING' })"
pm2 ls
if (-not ($okSvc -and $okFe)) {
  pm2 logs $svcName --lines 60 --nostream
  pm2 logs $feName --lines 20 --nostream
  throw 'Deploy finished but the app is not answering - see the logs above'
}

# /health alone is not proof: an old engine answers it too. Check it is the NEW app that answers,
# directly and through the frontend's /api proxy (login is /api/auth/login: 404 = wrong backend).
$who = $null
try { $who = (Invoke-WebRequest "http://127.0.0.1:$svcPort/" -UseBasicParsing -TimeoutSec 10).Content } catch { }
Write-Host "service root: $who"
$authStatus = 0
try { $authStatus = (Invoke-WebRequest "http://127.0.0.1:$fePort/api/auth/me" -UseBasicParsing -TimeoutSec 15).StatusCode }
catch { if ($_.Exception.Response) { $authStatus = [int]$_.Exception.Response.StatusCode } }
Write-Host "frontend /api/auth/me -> $authStatus (401 expected: not signed in)"
if ($who -notmatch 'mis-ml-engine' -or $authStatus -eq 404 -or $authStatus -eq 0) {
  pm2 logs $svcName --lines 60 --nostream
  throw "The wrong backend is answering (root: $who, /api/auth/me: $authStatus). Logins would fail - see the log above."
}

Set-Content -Path $ShaFile -Value $Sha -Encoding ascii
Step "Deployed $Sha"
exit 0
