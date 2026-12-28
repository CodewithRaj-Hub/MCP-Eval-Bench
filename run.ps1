# MCP Eval Bench local launcher for Windows PowerShell.
# Usage: powershell -ExecutionPolicy Bypass -File .\run.ps1
$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

$venvPython = Join-Path $PSScriptRoot ".venv\Scripts\python.exe"
if (-not (Test-Path $venvPython)) {
    Write-Host "Creating virtual environment .venv ..."
    $created = $false
    if (Get-Command py -ErrorAction SilentlyContinue) {
        & py -3 -m venv .venv
        $created = $LASTEXITCODE -eq 0
    }
    if (-not $created -and (Get-Command python -ErrorAction SilentlyContinue)) {
        & python -m venv .venv
        $created = $LASTEXITCODE -eq 0
    }
    if (-not $created -or -not (Test-Path $venvPython)) {
        Write-Host "Python 3.11 or newer is required. Install it from https://www.python.org/downloads/" -ForegroundColor Red
        exit 1
    }
}

Write-Host "Installing requirements ..."
& $venvPython -m pip install -r requirements.txt
if ($LASTEXITCODE -ne 0) {
    Write-Host "Could not install requirements. Check your network and Python version." -ForegroundColor Red
    exit 1
}

if (-not (Test-Path (Join-Path $PSScriptRoot ".env"))) {
    Copy-Item (Join-Path $PSScriptRoot ".env.example") (Join-Path $PSScriptRoot ".env")
    Write-Host ""
    Write-Host "Created .env from .env.example. You can add model keys in .env or later on the Models page." -ForegroundColor Yellow
}

Write-Host "Starting MCP Eval Bench at http://127.0.0.1:8011 ..."
& $venvPython -m uvicorn backend.app:app --host 127.0.0.1 --port 8011
