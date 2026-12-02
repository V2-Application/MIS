@echo off
rem Double-click to restart V2 MIS (ml-engine, mis-service, frontend) with your latest code changes.
rem Add -NoBuild to skip the frontend build:  restart-mis.bat -NoBuild
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0restart-mis.ps1" %*
