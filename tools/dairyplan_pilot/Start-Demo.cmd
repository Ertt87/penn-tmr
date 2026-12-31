@echo off
setlocal
"%~dp001-receiver\TMR-Pilot.exe" demo %*
set "DEMO_EXIT=%ERRORLEVEL%"
if not "%DEMO_EXIT%"=="0" if "%~1"=="" pause
exit /b %DEMO_EXIT%
