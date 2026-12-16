@echo off
rem Double-click launcher: rebuilds the four chat desktop shortcuts on this PC.
rem Pass -WhatIf as an argument to preview without writing anything.
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-ChatShortcuts.ps1" %*
echo.
pause
