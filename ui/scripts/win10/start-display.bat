@echo off
setlocal
cd /d "%~dp0"

set "NODE=%~dp0node\node.exe"
if not exist "%NODE%" (
  echo Error: node\node.exe not found. Make sure you extracted the entire zip archive.
  pause
  exit /b 1
)

title VCU Display (Live UDP Router)
"%NODE%" "%~dp0app\server.cjs" --gateway=router --display --open %*
if errorlevel 1 (
  echo.
  echo Server exited with an error.
  pause
)
