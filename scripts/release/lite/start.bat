@echo off
setlocal
chcp 65001 >nul 2>&1
title DB-Runbook Lite Launcher
cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js was not found.
  echo DB-Runbook Lite requires Node.js 22.5 or newer.
  echo Download it from https://nodejs.org and try again.
  pause
  exit /b 1
)

where npm >nul 2>&1
if errorlevel 1 (
  echo [ERROR] npm was not found.
  echo Reinstall Node.js with npm included, then try again.
  pause
  exit /b 1
)

node --disable-warning=ExperimentalWarning "%~dp0scripts\start.mjs" %*
set "EXITCODE=%ERRORLEVEL%"
if not "%EXITCODE%"=="0" (
  echo.
  echo [ERROR] DB-Runbook failed to start. Exit code: %EXITCODE%
  echo Check data\logs\launcher.log or run this file from a command prompt for details.
  pause
)
exit /b %EXITCODE%
