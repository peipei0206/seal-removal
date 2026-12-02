@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo 没有检测到 Node.js。
  echo 请先安装 Node.js ^(https://nodejs.org^)，或者用别的办法把本目录放到任意静态服务上。
  pause
  exit /b 1
)
echo 正在启动印章提取工作台...
node serve.js --open
pause
