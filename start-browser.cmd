@echo off
setlocal
cd /d "%~dp0"
where uv >nul 2>nul
if errorlevel 1 (
  echo Install uv first: https://docs.astral.sh/uv/getting-started/installation/
  pause
  exit /b 1
)
uv run --locked --python 3.12 python scripts/atelier_archive.py restore
if errorlevel 1 (
  pause
  exit /b 1
)
echo After startup, open http://127.0.0.1:8765/ in your browser.
echo Keep this window open. Press Ctrl+C to stop.
uv run --locked --python 3.12 python app.py
if errorlevel 1 pause
