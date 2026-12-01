@echo off
setlocal
chcp 65001 >nul 2>&1
title DB-Runbook Status
cd /d "%~dp0"
"%~dp0runtime\node.exe" --disable-warning=ExperimentalWarning "%~dp0server\cli.js" status
echo.
pause
exit /b %ERRORLEVEL%
