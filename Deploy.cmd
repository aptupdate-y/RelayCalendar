@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul || goto neednode
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)" || goto neednode
if exist "node_modules\wrangler\bin\wrangler.js" goto ready
echo 首次安装本项目的依赖...
call npm ci --no-audit --no-fund --ignore-scripts
if errorlevel 1 goto failed
:ready
node build.mjs
if errorlevel 1 goto failed
node --test test.mjs notify.test.mjs
if errorlevel 1 goto failed
node deploy.mjs %1
set "deployResult=%errorlevel%"
if exist "private\Pair.html" start "" "%~dp0private\Pair.html"
if not "%deployResult%"=="0" goto failed
if "%1"=="--enable-bot" goto finished
if "%1"=="--new-pair" goto finished
if exist "private\Telegram.txt" start "" notepad.exe "%~dp0private\Telegram.txt"
:finished
pause
exit /b 0
:neednode
echo 请先安装 Node.js 24 LTS（含 npm） https://nodejs.org/
:failed
echo 已停止。请保留 private 目录，不要泄露或上传其中的文件。
pause
exit /b 1
