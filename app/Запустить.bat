@echo off
chcp 65001 >nul
title Анализ кормления
pushd "%~dp0"
if not exist "server.py" (
    echo Не найден server.py. Сначала распакуйте архив целиком.
    pause >nul
    exit /b 1
)
set "PY="
py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3,8) else 1)" >nul 2>&1 && set "PY=py -3"
if not defined PY python -c "import sys; sys.exit(0 if sys.version_info >= (3,8) else 1)" >nul 2>&1 && set "PY=python"
if not defined PY (
    echo Не найден Python 3.8 или новее.
    echo Установите Python с https://www.python.org/downloads/ ^(отметьте "Add Python to PATH"^)
    echo или скачайте готовый TMR.exe из раздела Releases на GitHub.
    pause >nul
    exit /b 1
)
%PY% -X utf8 server.py
popd
echo.
echo Приложение остановлено. Нажмите любую клавишу.
pause >nul
