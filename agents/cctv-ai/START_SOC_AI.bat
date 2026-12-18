@echo off
cd /d "%~dp0"
where pythonw >nul 2>nul
if %errorlevel%==0 (
  start "" pythonw "%~dp0soc_ai_app.py"
  exit /b 0
)
python "%~dp0soc_ai_app.py"
if %errorlevel% neq 0 (
  echo [ERROR] Python not found. Please install Python 3.10+ from python.org
  pause
)
