@echo off
setlocal
chcp 65001 >nul 2>&1
title DB-Runbook Launcher
cd /d "%~dp0"

if not exist "%~dp0runtime\node.exe" (
  echo [ERROR] runtime\node.exe is missing. Please extract the complete ZIP package.
  pause
  exit /b 1
)

"%~dp0runtime\node.exe" --disable-warning=ExperimentalWarning "%~dp0scripts\start.mjs" %*
set "EXITCODE=%ERRORLEVEL%"
if not "%EXITCODE%"=="0" (
  echo.
  echo [ERROR] DB-Runbook failed to start. Exit code: %EXITCODE%
  echo Check data\logs\launcher.log or run this file from a command prompt for details.
  pause
)
exit /b %EXITCODE%
