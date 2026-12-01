@echo off
setlocal
chcp 65001 >nul 2>&1
title DB-Runbook Stop
cd /d "%~dp0"

if not exist "%~dp0runtime\node.exe" (
  echo [ERROR] runtime\node.exe is missing. Please extract the complete ZIP package.
  pause
  exit /b 1
)

"%~dp0runtime\node.exe" --disable-warning=ExperimentalWarning "%~dp0server\cli.js" stop
set "EXITCODE=%ERRORLEVEL%"
echo.
pause
exit /b %EXITCODE%
