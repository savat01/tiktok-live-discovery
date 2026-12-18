@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ==============================================
echo TikTok Live Discovery
echo ==============================================
where node >nul 2>nul
if errorlevel 1 (
  echo ERROR: Node.js 18 or newer is required.
  pause
  exit /b 1
)
if not exist "node_modules\playwright" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 pause & exit /b 1
)
node -e "const fs=require('fs'),pw=require('playwright');process.exit(fs.existsSync(pw.chromium.executablePath())?0:1)" >nul 2>nul
if errorlevel 1 (
  echo Installing Chromium for Playwright...
  call npx playwright install chromium
  if errorlevel 1 pause & exit /b 1
)
call npm start
pause
