@echo off
cd /d "%~dp0"
python -I -X utf8 "scripts\local-ollama-launcher.py"
if errorlevel 1 pause
