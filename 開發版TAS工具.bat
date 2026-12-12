@echo off
chcp 65001 >nul
cd /d "%~dp0"
rem 開發版 TAS 工具（Node 伺服器＋Vite 頁面，瀏覽器開 http://127.0.0.1:8790/）：還沒進 exe 的新功能先在這裡看
powershell -NoProfile -ExecutionPolicy Bypass -File tas\launch.ps1
pause
