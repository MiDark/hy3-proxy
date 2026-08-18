@echo off
chcp 65001 >nul
where node >nul 2>&1 || (echo Node.js is not installed or not in PATH. Download: https://nodejs.org/ & echo. & pause & exit /b 1)
node proxy.js
if errorlevel 1 pause
