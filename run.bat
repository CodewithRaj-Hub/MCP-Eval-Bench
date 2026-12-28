@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo Creating virtual environment .venv ...
  py -3 -m venv .venv 2>nul
  if errorlevel 1 python -m venv .venv
  if errorlevel 1 (
    echo Python 3.11 or newer is required. Install it from https://www.python.org/downloads/
    pause
    exit /b 1
  )
)

echo Installing requirements ...
".venv\Scripts\python.exe" -m pip install -r requirements.txt
if errorlevel 1 (
  echo Could not install requirements. Check your network and Python version.
  pause
  exit /b 1
)

if not exist ".env" (
  copy ".env.example" ".env" >nul
  echo.
  echo Created .env from .env.example.
  echo You can add model keys in .env or later on the Models page.
  echo.
)

echo Starting MCP Eval Bench at http://127.0.0.1:8011 ...
".venv\Scripts\python.exe" -m uvicorn backend.app:app --host 127.0.0.1 --port 8011
pause
