@echo off
setlocal DisableDelayedExpansion
"%~dp0app\node.exe" "%~dp0install.mjs"
set "NANO_INSTALL_RESULT=%errorlevel%"
if /i not "%~1"=="/quiet" pause
exit /b %NANO_INSTALL_RESULT%
