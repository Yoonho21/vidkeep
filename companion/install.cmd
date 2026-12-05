@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo [VidKeep] Node.js not found. Install Node.js first: winget install OpenJS.NodeJS.LTS
  pause
  exit /b 1
)
node "%~dp0install.mjs" %*
if errorlevel 1 echo [VidKeep] Install failed. See the message above.
echo.
pause
