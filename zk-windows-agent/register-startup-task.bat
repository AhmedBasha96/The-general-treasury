@echo off
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not installed. Install Node.js LTS first.
    pause
    exit /b 1
)

if not exist "node_modules\zkteco-js" (
    echo Installing dependencies first...
    call npm install --production
)

set "NODE_EXE=node"
for /f "delims=" %%i in ('where node') do set "NODE_EXE=%%i" & goto :found_node
:found_node

set "SCRIPT_PATH=%~dp0sync.js"
set "TASK_NAME=CashSafeZKTecoSync"

echo Creating Windows Scheduled Task "%TASK_NAME%" to run on startup...
schtasks /Create /TN "%TASK_NAME%" /TR "\"%NODE_EXE%\" \"%SCRIPT_PATH%\"" /SC ONSTART /RU SYSTEM /RL HIGHEST /F

if %errorlevel% equ 0 (
    echo [OK] Scheduled task created! Starting task now...
    schtasks /Run /TN "%TASK_NAME%"
    echo Task is running in background even after server reboot.
) else (
    echo [ERROR] Failed to create task. Please right-click and "Run as administrator".
)
pause
