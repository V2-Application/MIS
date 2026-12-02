@echo off
REM Adds Task Scheduler \DFS\MIS-Restart (beside SalePlan-Restart). Asks for admin once.
REM After this, restart MIS with:  Task Scheduler > DFS > MIS-Restart > Run
REM                           or:  schtasks /Run /TN \DFS\MIS-Restart
net session >nul 2>&1
if errorlevel 1 (
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -File \"%~dp0restart-mis.ps1\" -NoPause') -WorkingDirectory '%~dp0'; $p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Highest; $s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30); Register-ScheduledTask -TaskPath '\DFS\' -TaskName 'MIS-Restart' -Action $a -Principal $p -Settings $s -Description 'Click Run after a code change: stops V2 MIS (ml-engine 8188, mis-service 3101, frontend 5174), rebuilds the frontend and starts them again. Script: E:\AKASH\MIS_APPLICATION\restart-mis.ps1' -Force -ErrorAction Stop | Out-Null; Write-Host 'OK - \DFS\MIS-Restart added.' -ForegroundColor Green } catch { Write-Host ('FAILED: ' + $_.Exception.Message) -ForegroundColor Red }"
timeout /t 8 >nul
