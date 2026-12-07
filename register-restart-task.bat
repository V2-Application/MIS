@echo off
REM Creates Task Scheduler folder \MIS APPLICATION\ with two hidden tasks (run as SYSTEM, no windows):
REM   MIS Start at Boot - pm2 resurrect when the server starts (replaces the old \MIS PM2 resurrect)
REM   MIS Restart       - click Run to restart mis-service + mis-frontend (e.g. after editing ml-engine\.env)
REM Asks for admin once. Re-running it is safe (-Force).
net session >nul 2>&1
if errorlevel 1 (
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $f='\MIS APPLICATION\'; $pm2=Join-Path $env:APPDATA 'npm\pm2.cmd'; $pre='/c set PM2_HOME=C:\pm2&& set PATH=C:\Program Files\nodejs;'+(Split-Path $pm2)+';%%PATH%%&& \"'+$pm2+'\" '; $p=New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest; $s=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew; Register-ScheduledTask -TaskPath $f -TaskName 'MIS Start at Boot' -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ($pre+'resurrect')) -Trigger (New-ScheduledTaskTrigger -AtStartup) -Principal $p -Settings $s -Description 'Starts V2 MIS (PM2 mis-service + mis-frontend, C:\pm2) when the server boots.' -Force -ErrorAction Stop | Out-Null; Register-ScheduledTask -TaskPath $f -TaskName 'MIS Restart' -Action (New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ($pre+'restart mis-service mis-frontend >> C:\pm2\logs\mis-restart-task.log 2>&1') -WorkingDirectory '%~dp0') -Principal $p -Settings $s -Description 'Run to restart V2 MIS in the background - no windows.' -Force -ErrorAction Stop | Out-Null; Unregister-ScheduledTask -TaskPath '\' -TaskName 'MIS PM2 resurrect' -Confirm:$false -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskPath '\DFS\' -TaskName 'MIS-Restart' -Confirm:$false -ErrorAction SilentlyContinue; Write-Host 'OK - \MIS APPLICATION\ tasks added.' -ForegroundColor Green } catch { Write-Host ('FAILED: ' + $_.Exception.Message) -ForegroundColor Red }"
timeout /t 8 >nul
