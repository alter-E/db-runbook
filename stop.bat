@echo off
rem ============================================================
rem  DB-Runbook 停止服务（Windows）
rem
rem  双击即可优雅停止：中止执行中的任务 -> 关闭数据库连接 ->
rem  元数据库收尾 -> 清理 PID 文件。
rem
rem  为什么不用直接关窗口：Windows 上关窗口/按 Ctrl+C 会直接终止进程，
rem  收尾逻辑不会执行（详见 README「停止服务为什么不用 Ctrl+C」）。
rem ============================================================
setlocal
chcp 65001 >nul 2>&1
title DB-Runbook 停止中

cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo   [X] 未找到 Node.js，无法执行停止命令。
  echo.
  pause
  exit /b 1
)

node "%~dp0server\cli.js" stop
echo.
timeout /t 2 >nul 2>&1
exit /b 0
