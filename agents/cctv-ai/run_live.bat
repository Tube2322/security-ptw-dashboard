@echo off
chcp 65001 >nul
echo === เริ่มเฝ้าสดเรียลไทม์ 18 กล้อง (NVR6: 192.168.25.205) ===
python soc_parking_ai.py --mode live
pause
