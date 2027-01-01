@echo off
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 22.18 or newer and reopen this terminal.
  pause
  exit /b 1
)

rem The background launcher owns its console so cmd is no longer waiting
rem on a batch file when the user presses Ctrl+C.
start "Companion Lab Debug" /d "%~dp0." node.exe "%~dp0scripts\start_debug.mjs" --keep-open-on-error
exit /b %errorlevel%
