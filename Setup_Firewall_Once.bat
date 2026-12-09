@echo off
chcp 65001 >nul
title إعداد جدار الحماية لنظام عافيتوز (مرة واحدة)

net session >nul 2>&1
if %errorlevel% neq 0 (
  echo.
  echo [مطلوب صلاحية المسؤول]
  echo اضغط بزر الفأرة الأيمن على هذا الملف واختر:
  echo   Run as administrator / تشغيل كمسؤول
  echo.
  pause
  exit /b 1
)

echo.
echo جاري فتح المنفذ 3000 على الشبكة المحلية لنظام ولاء عافيتوز...
netsh advfirewall firewall delete rule name="Afiyetuz Loyalty Server" >nul 2>&1
netsh advfirewall firewall add rule name="Afiyetuz Loyalty Server" dir=in action=allow protocol=TCP localport=3000 profile=any

if %errorlevel% equ 0 (
  echo.
  echo [تم بنجاح!] يمكن الآن لجوالات العملاء الآيفون والأندرويد الاتصال بالنظام عبر واي فاي المطعم.
) else (
  echo.
  echo [تنبيه] لم تكتمل إضافة القاعدة. تأكد من التشغيل كمسؤول.
)
echo.
pause
