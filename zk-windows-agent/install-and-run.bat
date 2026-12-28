@echo off
cd /d "%~dp0"
title Cash Safe - ZKTeco MB20 Sync Agent

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not installed on this server!
    echo Please install Node.js LTS from https://nodejs.org/ and try again.
    pause
    exit /b 1
)

if not exist "node_modules\zkteco-js" (
    echo Installing required dependencies...
    call npm install --production
    if %errorlevel% neq 0 (
        echo [ERROR] npm install failed. Check internet connection.
        pause
        exit /b 1
    )
)

echo Starting ZKTeco MB20 Sync Agent...
node sync.js
pause
