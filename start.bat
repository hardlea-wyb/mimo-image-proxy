@echo off
echo Starting Mimo Image Proxy Server...
echo.

REM Check if .env file exists
if not exist .env (
    echo ERROR: .env file not found!
    echo Please copy .env.example to .env and configure it.
    echo.
    pause
    exit /b 1
)

REM Load environment variables from .env
for /F "tokens=*" %%i in (.env) do set %%i

REM Start the server
node server.js

pause
