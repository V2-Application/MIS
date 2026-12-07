@echo off
rem Double-click to restart V2 MIS in the background (PM2: mis-service + mis-frontend). No windows stay open.
rem Add -Build to rebuild the frontend first:  restart-mis.bat -Build
rem Same as Task Scheduler \MIS APPLICATION\MIS Restart.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart-mis.ps1" %*
