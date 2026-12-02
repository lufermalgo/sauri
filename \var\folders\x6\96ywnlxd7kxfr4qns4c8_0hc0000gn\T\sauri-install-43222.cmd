@echo off
"C:\Windows\System32\chcp.com" 65001 >nul
setlocal EnableExtensions DisableDelayedExpansion
set /a WAITED=0
:wait
"C:\Windows\System32\tasklist.exe" /FI "PID eq 43222" /NH 2>nul | "C:\Windows\System32\find.exe" "43222" >nul
if errorlevel 1 goto closed
set /a WAITED+=1
if %WAITED% geq 300 goto closed
"C:\Windows\System32\PING.EXE" -n 2 127.0.0.1 >nul
goto wait
:closed
set "INSTALLER=/var/folders/x6/96ywnlxd7kxfr4qns4c8_0hc0000gn/T/sauri-win-commands-ePB1U5/Sauri-0.3.0-win-x64.exe"
start "" "%INSTALLER%"
(goto) 2>nul & del /f /q "%~f0"
