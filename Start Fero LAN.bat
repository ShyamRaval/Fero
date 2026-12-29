@echo off
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  py -3 lan-hub.py %*
  goto :end
)
where python >nul 2>nul
if %errorlevel%==0 (
  python lan-hub.py %*
  goto :end
)
echo Python 3 was not found. Install Python 3 from https://www.python.org/downloads/ and try again.
pause
:end
