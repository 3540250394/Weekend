@echo off
cd /d "%~dp0"
node --disable-warning=ExperimentalWarning "%~dp0src/bootstrap/launch.mjs" %*
