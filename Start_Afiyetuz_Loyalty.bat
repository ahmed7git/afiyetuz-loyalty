@echo off
chcp 65001 >nul
title نظام ولاء عافيتوز AFIYETUZ
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo.
  echo [خطأ] لم يتم العثور على Node.js على هذا الجهاز.
  echo الرجاء تثبيت Node.js من https://nodejs.org ثم إعادة التشغيل.
  echo.
  pause
  exit /b 1
)

echo.
echo جاري تشغيل نظام بطاقات الولاء المحلي لمطعم عافيتوز...
echo سيتم فتح لوحة الكاشير في المتصفح خلال ثوانٍ...
echo.

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3000"
node server.js
pause
