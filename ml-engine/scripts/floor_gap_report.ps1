<#
    floor_gap_report.ps1 — run the D-Weekly FLR='NA' floor-gap report.

    Wraps floor_gap_report.py with the ml-engine venv (which has pyodbc + python-dotenv).
    DB credentials are read from ml-engine\.env by the Python script.

    Examples (run from anywhere):
        .\floor_gap_report.ps1
        .\floor_gap_report.ps1 -Store HB05 -Week 14
        .\floor_gap_report.ps1 -FyYear 2026-2027 -FyShort 2026-27 -Out C:\temp\gaps.csv
#>
[CmdletBinding()]
param(
    [string]$FyYear  = "2026-2027",   # ST_FLR_MAJ_CAT_AUTO_GANDOLA.FY_YEAR
    [string]$FyShort = "2026-27",     # WEEK_WISE_ST_FLOOR_MASTER.FY
    [string]$Store   = "",            # optional: focus one store, e.g. HB05
    [int]   $Week    = 0,             # optional: restrict to one FY_WEEK (0 = all)
    [string]$Out     = ""             # optional: output CSV path
)

$ErrorActionPreference = "Stop"

# Resolve paths relative to this script: ml-engine\scripts\ -> ml-engine\
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$mlEngine  = Split-Path -Parent $scriptDir
$py        = Join-Path $mlEngine "venv\Scripts\python.exe"
$pyScript  = Join-Path $scriptDir "floor_gap_report.py"

if (-not (Test-Path $py)) {
    throw "venv python not found at $py - create/activate the ml-engine venv first."
}
if (-not (Test-Path $pyScript)) {
    throw "floor_gap_report.py not found at $pyScript"
}

# Build argument list for the Python script.
$pyArgs = @($pyScript, "--fy-year", $FyYear, "--fy-short", $FyShort)
if ($Store) { $pyArgs += @("--store", $Store) }
if ($Week -gt 0) { $pyArgs += @("--week", "$Week") }
if ($Out) { $pyArgs += @("--out", $Out) }

Write-Host "Running: $py $($pyArgs -join ' ')" -ForegroundColor Cyan
& $py @pyArgs
exit $LASTEXITCODE
