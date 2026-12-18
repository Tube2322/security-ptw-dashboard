@echo off
chcp 65001 >nul
echo === ติดตั้งไลบรารี AI ออฟไลน์ (ทำครั้งเดียว, 0 โทเค้น) ===
python --version
pip install --upgrade opencv-python ultralytics torchvision easyocr requests
if not exist config.json (
  copy config.example.json config.json >nul
  echo.
  echo [สำคัญ] สร้างไฟล์ config.json แล้ว — กรุณาเปิดแก้ nvr_user / nvr_pass ก่อนรัน
)
pause
