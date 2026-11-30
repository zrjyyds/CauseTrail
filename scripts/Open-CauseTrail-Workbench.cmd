@echo off
setlocal
cd /d "%~dp0.."
if not exist "web\dist\index.html" (
  call npm.cmd run web:build
  if errorlevel 1 exit /b 1
)
node --import tsx "%~dp0serve-web.ts" --desktop %*
exit /b %errorlevel%
