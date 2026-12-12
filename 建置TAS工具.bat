@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 建置 TAS 工具
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0app\build-exe.ps1"
pause
