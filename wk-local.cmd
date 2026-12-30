@echo off
cd /d "%~dp0"
python -I -X utf8 "%~dp0local.py"
if errorlevel 1 pause
