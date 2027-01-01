@echo off
setlocal
set "RELEASE=%~dp0artifacts\release\x86_64-pc-windows-msvc"
set "APP_DIR=%RELEASE%\portable-0.3.6"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch
set "APP_DIR=%RELEASE%\portable-0.3.5"

set "INSTALLED_DIR=%LOCALAPPDATA%\Companion Lab"
set "INSTALLED_VERSION="
for /f "tokens=2,*" %%A in ('reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Companion Lab" /v InstallLocation 2^>nul') do (
  if /i "%%A"=="REG_SZ" set "INSTALLED_DIR=%%~B"
)
for /f "tokens=2,*" %%A in ('reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Companion Lab" /v DisplayVersion 2^>nul') do (
  if /i "%%A"=="REG_SZ" set "INSTALLED_VERSION=%%~B"
)
set "APP_DIR=%INSTALLED_DIR%"
if /i "%INSTALLED_VERSION%"=="0.3.6" if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "INSTALLER=%RELEASE%\Companion_Lab_0.3.6_windows-x64-setup.exe"
if exist "%INSTALLER%" (
  start "" "%INSTALLER%"
  exit /b
)

set "APP_DIR=%RELEASE%\portable-0.3.5"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "APP_DIR=%INSTALLED_DIR%"
if /i "%INSTALLED_VERSION%"=="0.3.5" if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "INSTALLER=%RELEASE%\Companion_Lab_0.3.5_windows-x64-setup.exe"
if exist "%INSTALLER%" (
  start "" "%INSTALLER%"
  exit /b
)

set "APP_DIR=%RELEASE%\portable-0.3.4"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "APP_DIR=%INSTALLED_DIR%"
if /i "%INSTALLED_VERSION%"=="0.3.4" if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "INSTALLER=%RELEASE%\Companion_Lab_0.3.4_windows-x64-setup.exe"
if exist "%INSTALLER%" (
  start "" "%INSTALLER%"
  exit /b
)

set "APP_DIR=%RELEASE%\portable-0.3.3"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "APP_DIR=%INSTALLED_DIR%"
if /i "%INSTALLED_VERSION%"=="0.3.3" if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "INSTALLER=%RELEASE%\Companion_Lab_0.3.3_windows-x64-setup.exe"
if exist "%INSTALLER%" (
  start "" "%INSTALLER%"
  exit /b
)

set "APP_DIR=%RELEASE%\portable-0.3.2"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "APP_DIR=%INSTALLED_DIR%"
if /i "%INSTALLED_VERSION%"=="0.3.2" if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "INSTALLER=%RELEASE%\Companion_Lab_0.3.2_windows-x64-setup.exe"
if exist "%INSTALLER%" (
  start "" "%INSTALLER%"
  exit /b
)

set "APP_DIR=%RELEASE%\portable-0.3.1-assets"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "APP_DIR=%RELEASE%\portable-0.3.1"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "APP_DIR=%INSTALLED_DIR%"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "INSTALLER=%RELEASE%\Companion_Lab_0.3.1_windows-x64-setup.exe"
if exist "%INSTALLER%" (
  start "" "%INSTALLER%"
  exit /b
)

set "APP_DIR=%RELEASE%\portable"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

echo Companion Lab desktop files were not found.
echo Put the Windows release installer in "%RELEASE%" or install it first.
pause
exit /b 1

:launch
start "" /d "%APP_DIR%" "%APP_DIR%\companion-lab.exe"
exit /b
