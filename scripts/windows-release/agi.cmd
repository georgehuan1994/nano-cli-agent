@echo off
setlocal DisableDelayedExpansion
set "NANO_AGI_VERSION="
set /p "NANO_AGI_VERSION="<"%~dp0..\current.txt"
if not defined NANO_AGI_VERSION (
    >&2 echo Nano CLI Agent installation was not found.
    exit /b 1
)
set "NANO_AGI_APP=%~dp0..\versions\%NANO_AGI_VERSION%"
"%NANO_AGI_APP%\node.exe" "%NANO_AGI_APP%\launch.mjs" %*
exit /b %errorlevel%
