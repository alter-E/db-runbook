@echo off
setlocal
chcp 65001 >nul 2>&1
title DB-Runbook Lite Status
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js was not found. DB-Runbook Lite uses the local Node.js runtime.
  pause
  exit /b 1
)

node --disable-warning=ExperimentalWarning "%~dp0server\cli.js" status
echo.
pause
exit /b %ERRORLEVEL%
