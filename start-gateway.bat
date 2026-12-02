@echo off
title Studio Index - Local AI Gateway (Port 4000)
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] Node.js is not installed or not in PATH.
    echo Please install Node.js LTS from https://nodejs.org/ and try again.
    pause
    exit /b 1
)

where pnpm >nul 2>nul
if errorlevel 1 (
    echo [ERROR] pnpm is not installed or not in PATH.
    echo Install pnpm 10.28.2 with: npm install -g pnpm@10.28.2
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo [INFO] Installing dependencies for the first time...
    call pnpm install --frozen-lockfile
    if errorlevel 1 (
        echo [ERROR] pnpm install failed.
        pause
        exit /b 1
    )
)

echo [INFO] Starting Studio Index AI Gateway on http://localhost:4000 ...
start "" http://localhost:4000
node src/server.js
pause
