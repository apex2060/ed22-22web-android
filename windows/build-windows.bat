@echo off
REM Builds 22Web Windows executables into the dist\ folder.
REM Requires Node.js 20+ (https://nodejs.org). Run from this folder.
setlocal
where node >nul 2>nul || (echo Node.js is not installed. Get it from https://nodejs.org & pause & exit /b 1)
echo Installing build tools...
call npm install || (echo npm install failed & pause & exit /b 1)
echo Running tests...
call npm test || (echo Tests failed & pause & exit /b 1)
echo Building 22Web.exe ...
call npx electron-builder --win --x64 || (echo Build failed & pause & exit /b 1)
echo.
echo Done. Your files are in the dist folder:
echo   dist\22Web-Setup-1.0.0.exe     (installer, installs for all users)
echo   dist\22Web-1.0.0-portable.exe  (single file, runs without installing)
explorer dist
pause
