@echo off
chcp 65001 >nul
title Просевы TMR
cd /d "%~dp0"
python -X utf8 server.py
echo.
echo Приложение остановлено. Нажмите любую клавишу.
pause >nul
