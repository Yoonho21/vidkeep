@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title VidKeep 설치
rem VidKeep 설치·업데이트. 실제 작업은 files\companion\setup.mjs가 한다 (Node.js 필요).
set "NODE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE set "NODE=%%i"
if not defined NODE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if defined NODE goto run

echo VidKeep을 쓰려면 Node.js가 필요한데, 이 PC에는 없어요.
choice /c YN /m "winget으로 Node.js LTS를 설치할까요"
if errorlevel 2 goto nonode
winget install --id OpenJS.NodeJS.LTS -e --silent --accept-source-agreements --accept-package-agreements
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE=%ProgramFiles%\nodejs\node.exe"
if defined NODE goto run

:nonode
echo.
echo Node.js가 없어 설치를 멈췄어요. https://nodejs.org 에서 LTS를 설치한 뒤 다시 실행하세요.
pause
exit /b 1

:run
"%NODE%" "%~dp0files\companion\setup.mjs" %*
echo.
pause
