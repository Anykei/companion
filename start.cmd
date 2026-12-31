@echo off
setlocal
set "RELEASE=%~dp0artifacts\release\x86_64-pc-windows-msvc"
set "APP_DIR=%RELEASE%\portable-0.3.1-assets"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "APP_DIR=%RELEASE%\portable-0.3.1"
if exist "%APP_DIR%\companion-lab.exe" if exist "%APP_DIR%\companion-service.exe" goto launch

set "APP_DIR=%LOCALAPPDATA%\Companion Lab"
for /f "tokens=2,*" %%A in ('reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Companion Lab" /v InstallLocation 2^>nul') do (
  if /i "%%A"=="REG_SZ" set "APP_DIR=%%~B"
)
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
