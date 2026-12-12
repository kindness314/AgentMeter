@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0monitor-install.ps1"
set "result=%errorlevel%"
pause
exit /b %result%
