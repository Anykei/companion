@echo off
setlocal
cd /d "%~dp0"

where node.exe >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 22.18 or newer and reopen this terminal.
  goto failed
)
node -e "const [major, minor] = process.versions.node.split('.').map(Number); process.exit((major === 22 ? minor >= 18 : major > 22) ? 0 : 1)"
if errorlevel 1 (
  echo Companion Lab needs Node.js 22.18 or newer.
  goto failed
)
where npm.cmd >nul 2>nul
if errorlevel 1 (
  echo Install npm with Node.js and add it to PATH.
  goto failed
)
where uv.exe >nul 2>nul
if errorlevel 1 (
  echo Install uv and add it to PATH.
  goto failed
)

if not defined RUSTUP_TOOLCHAIN set "RUSTUP_TOOLCHAIN=1.94.1-x86_64-pc-windows-msvc"
rustup run "%RUSTUP_TOOLCHAIN%" rustc --version >nul 2>nul
if errorlevel 1 (
  echo Install Rust with rustup and run: rustup toolchain install "%RUSTUP_TOOLCHAIN%"
  goto failed
)

node -e "const server = require('node:net').createServer(); server.once('error', () => process.exit(1)); server.listen(1420, '127.0.0.1', () => server.close());"
if errorlevel 1 (
  echo Cannot start Vite on 127.0.0.1:1420. Close the other debug session if it is running.
  goto failed
)

if not defined COMPANION_DATA_DIR set "COMPANION_DATA_DIR=%CD%\artifacts\debug\data"
echo Debug profile: "%COMPANION_DATA_DIR%"
uv sync --locked --python 3.12 --inexact
if errorlevel 1 goto failed

if not exist desktop\node_modules\.bin\tauri.cmd goto install_js
call npm.cmd --prefix desktop ls --depth=0 --silent >nul 2>nul
if not errorlevel 1 goto launch

:install_js
call npm.cmd --prefix desktop ci --no-audit --no-fund
if errorlevel 1 goto failed

:launch
echo Keep this terminal open while Companion Lab is running.
call npm.cmd --prefix desktop run tauri -- dev --config src-tauri/tauri.debug.conf.json -- --locked
if errorlevel 1 goto failed
exit /b 0

:failed
echo Debug launch failed. See the error above.
pause
exit /b 1
