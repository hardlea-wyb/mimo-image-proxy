@echo off
echo Testing Mimo Image Proxy...
echo.

REM Check if proxy is running
curl -s http://localhost:8082/ >nul 2>&1
if errorlevel 1 (
    echo ERROR: Proxy is not running!
    echo Please start the proxy first with: start.bat
    echo.
    pause
    exit /b 1
)

echo Proxy is running!
echo.
echo Test 1: Simple text request (should pass through)
echo -----------------------------------------------
curl -X POST http://localhost:8082/v1/messages ^
  -H "Content-Type: application/json" ^
  -H "x-api-key: test" ^
  -d "{\"model\":\"mimo-v2.5-pro\",\"max_tokens\":100,\"messages\":[{\"role\":\"user\",\"content\":\"Hello, this is a test\"}]}"

echo.
echo.
echo Test 2: Check proxy logs for image detection
echo -----------------------------------------------
echo Send a request with an image to see the proxy in action.
echo.
pause
