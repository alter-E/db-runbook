@echo off
rem ============================================================
rem  DB-Runbook 一键启动（Windows）
rem
rem  双击本文件即可：自动检查环境 -> 安装依赖 -> 启动服务 -> 打开浏览器
rem  想静默启动（不显示控制台窗口）请用 start.vbs
rem
rem  可选参数（也可直接双击，不需要任何参数）：
rem    start.bat --no-browser     不打开浏览器
rem    start.bat --foreground     前台运行，Ctrl+C 停止
rem    start.bat --port 8790      指定端口
rem    start.bat --force-install  强制重装依赖
rem ============================================================
setlocal
chcp 65001 >nul 2>&1
title DB-Runbook 启动中

cd /d "%~dp0"

where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo   [X] 未找到 Node.js
  echo       本工具需要 Node.js 22.5 或更高版本。
  echo       请到 https://nodejs.org 下载 LTS 版本安装后重试。
  echo.
  pause
  exit /b 1
)

node "%~dp0scripts\start.mjs" %*
set EXITCODE=%ERRORLEVEL%

if not "%EXITCODE%"=="0" (
  echo.
  echo   启动未成功（退出码 %EXITCODE%），请查看上面的提示。
  echo.
  pause
  exit /b %EXITCODE%
)

rem 后台模式：服务已经跑起来了，窗口不需要留着
if /i "%~1"=="--foreground" goto :eof
if /i "%~1"=="-f" goto :eof
timeout /t 4 >nul 2>&1
exit /b 0
