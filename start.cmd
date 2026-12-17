@echo off
rem Starts chrome-mcp in HTTP mode, reachable from other machines, and prints how to connect.
rem Extra arguments are passed through, e.g.  start.cmd --port 9000  or  start.cmd --headless
setlocal
cd /d "%~dp0"
title chrome-mcp

if not exist token.txt (
	echo token.txt is missing. Create it with one line holding the secret.
	pause
	exit /b 1
)
set /p TOKEN=<token.txt
set PORT=8765
:args
if "%~1"=="" goto run
if /i "%~1"=="--port" (
	set PORT=%~2
	shift
	shift
	goto args
)
set EXTRA=%EXTRA% %1
shift
goto args

:run
echo.
echo   chrome-mcp
echo   ----------
echo   Local:  http://127.0.0.1:%PORT%/mcp
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | ForEach-Object IPAddress"`) do echo   LAN:    http://%%i:%PORT%/mcp
echo   Token:  %TOKEN%
echo   Header: Authorization: Bearer %TOKEN%
echo.
echo   Ctrl+C to stop. Chrome keeps running; use the browser_close tool to quit it.
echo.

node src\server.js --http --host 0.0.0.0 --port %PORT% %EXTRA%
