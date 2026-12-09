@echo off
setlocal DisableDelayedExpansion
set "NANO_NCA_VERSION="
set /p "NANO_NCA_VERSION="<"%~dp0..\current.txt"
if not defined NANO_NCA_VERSION (
    >&2 echo Nano CLI Agent installation was not found.
    exit /b 1
)
set "NANO_NCA_APP=%~dp0..\versions\%NANO_NCA_VERSION%"
"%NANO_NCA_APP%\node.exe" "%NANO_NCA_APP%\launch.mjs" %*
exit /b %errorlevel%
