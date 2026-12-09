@echo off
setlocal EnableExtensions
chcp 65001 >nul 2>&1

where node >nul 2>&1
if errorlevel 1 (
  echo [RepoBridge] Node.js not found on PATH.
  echo Please install Node.js 22.18+ ^(22.x^), 24.x, or 26.x from https://nodejs.org/
  set "EXIT_CODE=1"
  goto failed
)

node -- "%~dp0scripts\start_studio.mjs" %*
set "EXIT_CODE=%ERRORLEVEL%"

if "%EXIT_CODE%"=="0" exit /b 0
echo.
echo [RepoBridge] Exited with code %EXIT_CODE%.

:failed
if not "%~1"=="" exit /b %EXIT_CODE%
if [%1]==[] pause
exit /b %EXIT_CODE%
