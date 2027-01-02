@echo off
setlocal
set SIM_AGENT_MODE=v2
cd /d "%~dp0..\.."
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\start-all-test.ps1" %*
set EXIT_CODE=%ERRORLEVEL%
if not "%EXIT_CODE%"=="0" (
  echo.
  echo Launch failed. Check the message above.
  pause
  exit /b %EXIT_CODE%
)
echo.
ping -n 6 127.0.0.1 >nul
endlocal
