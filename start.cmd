@echo off
setlocal
set "VERSION=0.4.1"
set "RELEASE=%~dp0artifacts\release\x86_64-pc-windows-msvc"
set "INSTALLED_DIR=%LOCALAPPDATA%\Companion Lab"
set "INSTALLED_VERSION="
for /f "tokens=2,*" %%A in ('reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Companion Lab" /v InstallLocation 2^>nul') do (
  if /i "%%A"=="REG_SZ" set "INSTALLED_DIR=%%~B"
)
for /f "tokens=2,*" %%A in ('reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Companion Lab" /v DisplayVersion 2^>nul') do (
  if /i "%%A"=="REG_SZ" set "INSTALLED_VERSION=%%~B"
)
set "APP_DIR=%INSTALLED_DIR%"
if "%INSTALLED_VERSION%"=="%VERSION%" if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "APP_DIR=%RELEASE%\portable-%VERSION%"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "INSTALLER=%RELEASE%\Companion_Lab_%VERSION%_windows-x64-setup.exe"
if exist "%INSTALLER%" (
  start "" "%INSTALLER%"
  exit /b
)

echo Companion Lab %VERSION% was not found.
echo Put the Windows release installer in "%RELEASE%" or use start-debug.cmd to run from source.
pause
exit /b 1

:launch
start "" /d "%APP_DIR%" "%APP_DIR%\companion-lab.exe"
exit /b
