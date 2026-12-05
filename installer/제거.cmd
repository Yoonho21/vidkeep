@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title VidKeep 제거
rem 설치한 VidKeep(%LOCALAPPDATA%\VidKeep)을 지운다. yt-dlp·ffmpeg·deno·Node.js는 그대로 둔다.
set "NODE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE set "NODE=%%i"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE (
  echo Node.js가 없어요. VidKeep이 설치되어 있지 않은 것 같아요.
  pause
  exit /b 1
)
"%NODE%" "%~dp0files\companion\setup.mjs" --uninstall %*
echo.
pause
