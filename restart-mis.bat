@echo off
rem Double-click to restart V2 MIS in the background (PM2: mis-service + mis-frontend). No windows stay open.
rem Rebuilds the frontend first, then restarts. To skip the build:  restart-mis.bat -NoBuild
rem Same as Task Scheduler \MIS APPLICATION\MIS Restart.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart-mis.ps1" %*
