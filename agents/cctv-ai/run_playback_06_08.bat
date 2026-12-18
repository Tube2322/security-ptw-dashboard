@echo off
chcp 65001 >nul
for /f %%i in ('powershell -NoProfile -Command "Get-Date -Format yyyy-MM-dd"') do set TODAY=%%i
set /p SCAN_DATE=ใส่วันที่ต้องการสแกน (ค.ศ. YYYY-MM-DD, กด Enter = วันนี้ %TODAY%): 
if "%SCAN_DATE%"=="" set SCAN_DATE=%TODAY%
echo === เริ่มสแกนย้อนหลัง 18 กล้อง วันที่ %SCAN_DATE% เวลา 06:00 - 08:00 ===
python soc_parking_ai.py --mode playback --date %SCAN_DATE% --start 06:00 --end 08:00 --workers 3
pause
