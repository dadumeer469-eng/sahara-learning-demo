@echo off
title Sahara Live Rate Scraper
echo ===============================================
echo  Sahara Live Rate Scraper - starting...
echo ===============================================
echo.

REM --- Check Node.js is installed ---
node --version >nul 2>&1
if errorlevel 1 (
  echo Node.js nahi mila!
  echo Pehle https://nodejs.org se Node.js LTS install karein,
  echo phir is file ko dobara double-click karein.
  echo.
  pause
  exit /b 1
)

cd /d "%~dp0"

REM --- Puppeteer: never download Chromium here; use the Chrome 127 the
REM --- owner already installed (v3.6 fix, now in the repo copy too).
set PUPPETEER_SKIP_DOWNLOAD=true
set PUPPETEER_EXECUTABLE_PATH=%USERPROFILE%\.cache\puppeteer\chrome\win64-127.0.6533.88\chrome-win64\chrome.exe

REM --- First run: install dependencies (includes Chromium download) ---
if not exist "node_modules" (
  echo Pehli baar setup ho raha hai, thora waqt lagega...
  echo (Node packages + Chromium download ho raha hai)
  call npm install
  if errorlevel 1 (
    echo npm install fail ho gaya. Internet check karke dobara chalaiye.
    pause
    exit /b 1
  )
)

REM --- Copy default config on first run ---
if not exist ".env" (
  copy ".env.example" ".env" >nul
  echo Config file .env bana di gayi hai.
)

echo.
echo Scraper chal raha hai. Is window ko BAND NA karein.
echo Check karein: http://localhost:4001/api/health
echo Band karne ke liye Ctrl+C dabayein.
echo.
node server.js
pause
