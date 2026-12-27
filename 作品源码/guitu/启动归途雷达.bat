@echo off
setlocal
cd /d "%~dp0"
echo ============================================================
echo   GUI TU LEI DA - HTTPS DEMO LAUNCHER
echo ============================================================
echo Generating local HTTPS certificate (self-signed)...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0make_https_cert.ps1"
if errorlevel 1 (
    echo.
    echo [ERROR] Certificate generation failed.
    echo Alternative: run  python -u app.py --lan  and use http mode.
    pause
    exit /b 1
)
set GUITU_HTTPS=1
echo.
echo Starting server. Keep this window open.
echo Computer: https://127.0.0.1:8000/
echo Phone: use the LAN URL printed by the certificate step (same Wi-Fi).
echo If the browser warns about the certificate: Advanced - Proceed.
echo.
python -u app.py --lan
pause