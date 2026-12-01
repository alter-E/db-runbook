@echo off
setlocal
chcp 65001 >nul 2>&1
title DB-Runbook Lite Stop
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js was not found. DB-Runbook Lite uses the local Node.js runtime.
  pause
  exit /b 1
)

node --disable-warning=ExperimentalWarning "%~dp0server\cli.js" stop
set "EXITCODE=%ERRORLEVEL%"
echo.
pause
exit /b %EXITCODE%
