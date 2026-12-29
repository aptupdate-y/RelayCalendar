@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
node check.mjs
if not errorlevel 1 start "" notepad.exe "%~dp0private\Telegram.txt"
pause
