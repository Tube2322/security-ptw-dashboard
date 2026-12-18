"""SOC CCTV AI — One-Click Desktop Launcher (Standard-library Tkinter, 0 extra deps).
Double-click START_SOC_AI.bat to open this app:
  1. Auto-fixes config.json.json -> config.json (Windows hidden extension trap)
  2. Auto-installs missing AI libraries (opencv-python, ultralytics, easyocr, requests)
  3. Runs 18-camera NVR6 Playback (06:00-08:00) or Live monitoring
  4. Sends live heartbeat status to /api/cctv-ai so progress & errors show on ฟีเจอร์CCTV
"""
import importlib.util
import json
import os
import socket
import subprocess
import sys
import threading
import tkinter as tk
from datetime import datetime
from tkinter import scrolledtext
from urllib import request as urlreq

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "config.json")
AGENT_SCRIPT = os.path.join(BASE_DIR, "soc_parking_ai.py")
HOST_NAME = socket.gethostname()[:40]
REQUIRED_PKGS = [
    ("cv2", "opencv-python"),
    ("ultralytics", "ultralytics"),
    ("easyocr", "easyocr"),
    ("requests", "requests"),
]
NO_WIN = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def find_compatible_python():
    """Return a Python 3.10-3.12 executable path (prebuilt wheels for torch/easyocr/scikit-image)."""
    if (3, 10) <= sys.version_info[:2] <= (3, 12):
        # Prefer python.exe over pythonw.exe for subprocess stdout capture
        exe = sys.executable
        if exe.lower().endswith("pythonw.exe"):
            cand = exe[:-11] + "python.exe"
            if os.path.exists(cand):
                return cand
        return exe
    for ver in ("-3.12", "-3.11", "-3.10"):
        try:
            r = subprocess.run(
                ["py", ver, "-c", "import sys; print(sys.executable)"],
                capture_output=True, text=True, timeout=10, creationflags=NO_WIN,
            )
            p = (r.stdout or "").strip().splitlines()
            if r.returncode == 0 and p and os.path.exists(p[-1]):
                return p[-1]
        except Exception:
            pass
    local = os.environ.get("LOCALAPPDATA", "")
    candidates = [
        os.path.join(local, "Python", "pythoncore-3.12-64", "python.exe"),
        os.path.join(local, "Programs", "Python", "Python312", "python.exe"),
        os.path.join(local, "Python", "pythoncore-3.11-64", "python.exe"),
        os.path.join(local, "Programs", "Python", "Python311", "python.exe"),
    ]
    for c in candidates:
        if c and os.path.exists(c):
            return c
    return None


def load_config_safe():
    alt = CONFIG_PATH + ".json"
    if not os.path.exists(CONFIG_PATH) and os.path.exists(alt):
        try:
            os.replace(alt, CONFIG_PATH)
        except Exception:
            pass
    path = CONFIG_PATH if os.path.exists(CONFIG_PATH) else (alt if os.path.exists(alt) else None)
    if not path:
        return None, "ไม่พบไฟล์ config.json ในโฟลเดอร์นี้"
    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            return json.load(f), None
    except Exception as ex:
        return None, f"อ่าน config.json ไม่ได้: {ex}"


def send_heartbeat(cfg, state, mode="", date_str="", start_t="", end_t="", message=""):
    if not cfg:
        return
    api_url = str(cfg.get("api_url") or "").strip()
    api_key = str(cfg.get("cctv_ai_key") or "").strip()
    if not api_url or not api_key:
        return
    body = json.dumps({
        "action": "heartbeat",
        "status": {
            "state": state,
            "mode": mode,
            "date": date_str,
            "startTime": start_t,
            "endTime": end_t,
            "currentCam": "",
            "doneCams": 0,
            "totalCams": 18,
            "eventsFound": 0,
            "device": "Launcher",
            "host": HOST_NAME,
            "message": str(message)[:200],
        },
    }).encode("utf-8")
    req = urlreq.Request(api_url, data=body, headers={"Content-Type": "application/json", "x-cctv-key": api_key}, method="POST")
    try:
        with urlreq.urlopen(req, timeout=8):
            pass
    except Exception:
        pass


class SocAiApp:
    def __init__(self, root):
        self.root = root
        self.root.title("SOC CCTV AI · 18 กล้อง NVR6 (กด 1 ปุ่มรันอัตโนมัติ)")
        self.root.geometry("760x540")
        self.root.configure(bg="#07111c")
        self.proc = None
        self.running = False

        # Header
        hdr = tk.Frame(root, bg="#0b1a2b", padx=14, pady=12)
        hdr.pack(fill="x")
        tk.Label(hdr, text="SOC AI Vision · ตัวรันกล้อง NVR6 (18 กล้อง · 0 โทเค้น)", bg="#0b1a2b", fg="#e2f3ff", font=("Segoe UI", 13, "bold")).pack(anchor="w")
        self.status_lbl = tk.Label(hdr, text="สถานะ: พร้อมทำงาน — กดปุ่มสีฟ้าด้านล่างเพื่อเริ่มอัตโนมัติ", bg="#0b1a2b", fg="#38bdf8", font=("Segoe UI", 10))
        self.status_lbl.pack(anchor="w", pady=(4, 0))

        # Date & Time Row
        bar = tk.Frame(root, bg="#07111c", padx=14, pady=10)
        bar.pack(fill="x")
        tk.Label(bar, text="วันที่ (ค.ศ.):", bg="#07111c", fg="#cbd5e1", font=("Segoe UI", 10)).pack(side="left")
        self.date_var = tk.StringVar(value=datetime.now().strftime("%Y-%m-%d"))
        tk.Entry(bar, textvariable=self.date_var, width=12, bg="#0f2233", fg="#ffffff", insertbackground="#ffffff", relief="flat", font=("Consolas", 10)).pack(side="left", padx=(6, 14), ipady=4)

        tk.Label(bar, text="เวลา:", bg="#07111c", fg="#cbd5e1", font=("Segoe UI", 10)).pack(side="left")
        self.start_var = tk.StringVar(value="06:00")
        tk.Entry(bar, textvariable=self.start_var, width=7, bg="#0f2233", fg="#ffffff", insertbackground="#ffffff", relief="flat", font=("Consolas", 10)).pack(side="left", padx=(6, 4), ipady=4)
        tk.Label(bar, text="ถึง", bg="#07111c", fg="#94a3b8", font=("Segoe UI", 10)).pack(side="left")
        self.end_var = tk.StringVar(value="08:00")
        tk.Entry(bar, textvariable=self.end_var, width=7, bg="#0f2233", fg="#ffffff", insertbackground="#ffffff", relief="flat", font=("Consolas", 10)).pack(side="left", padx=(4, 10), ipady=4)

        # Action Buttons
        btns = tk.Frame(root, bg="#07111c", padx=14, pady=4)
        btns.pack(fill="x")
        self.btn_play = tk.Button(btns, text="▶ เริ่มทำงานอัตโนมัติ (ติดตั้ง + สแกนย้อนหลัง)", command=lambda: self.start_job("playback"), bg="#0891b2", fg="#ffffff", activebackground="#06b6d4", relief="flat", padx=14, pady=9, font=("Segoe UI", 10, "bold"), cursor="hand2")
        self.btn_play.pack(side="left", padx=(0, 8))

        self.btn_live = tk.Button(btns, text="📡 โหมดดูสดเรียลไทม์ (18 กล้อง)", command=lambda: self.start_job("live"), bg="#059669", fg="#ffffff", activebackground="#10b981", relief="flat", padx=14, pady=9, font=("Segoe UI", 10, "bold"), cursor="hand2")
        self.btn_live.pack(side="left", padx=(0, 8))

        self.btn_test = tk.Button(btns, text="🧪 เทส 1 กล้อง (D16)", command=lambda: self.start_job("test"), bg="#4f46e5", fg="#ffffff", activebackground="#6366f1", relief="flat", padx=12, pady=9, font=("Segoe UI", 10, "bold"), cursor="hand2")
        self.btn_test.pack(side="left", padx=(0, 8))

        self.btn_stop = tk.Button(btns, text="⏹ หยุด", command=self.stop_job, bg="#991b1b", fg="#ffffff", activebackground="#dc2626", relief="flat", padx=14, pady=9, font=("Segoe UI", 10, "bold"), state="disabled", cursor="hand2")
        self.btn_stop.pack(side="left")

        # Log Box (never auto-closes!)
        self.log_box = scrolledtext.ScrolledText(root, bg="#040b12", fg="#bae6fd", insertbackground="#ffffff", font=("Consolas", 9), relief="flat", padx=10, pady=8)
        self.log_box.pack(fill="both", expand=True, padx=14, pady=(10, 14))

        cfg, err = load_config_safe()
        if err:
            self.log(f"[WARNING] {err}")
            self.set_status(err, "#f87171")
        else:
            api_ok = bool(cfg.get("api_url") and cfg.get("cctv_ai_key"))
            self.log(f"[READY] โหลด config.json สำเร็จ · NVR: {cfg.get('nvr_ip')} · เชื่อมเว็บฟีเจอร์CCTV: {'พร้อมส่งเรียลไทม์' if api_ok else 'ยังไม่ใส่คีย์'}")
            self.log("[INFO] กดปุ่มสีฟ้าเพื่อติดตั้งไลบรารี (ถ้ายังไม่มี) และเริ่มสแกนทันที — ดูสถานะบนเว็บ ฟีเจอร์CCTV ได้เลย")

    def log(self, text):
        def _append():
            self.log_box.insert("end", text + "\n")
            self.log_box.see("end")
        self.root.after(0, _append)

    def set_status(self, text, color="#38bdf8"):
        self.root.after(0, lambda: self.status_lbl.config(text="สถานะ: " + text, fg=color))

    def set_buttons(self, busy):
        def _upd():
            self.btn_play.config(state="disabled" if busy else "normal")
            self.btn_live.config(state="disabled" if busy else "normal")
            self.btn_test.config(state="disabled" if busy else "normal")
            self.btn_stop.config(state="normal" if busy else "disabled")
        self.root.after(0, _upd)

    def start_job(self, mode):
        if self.running:
            return
        cfg, err = load_config_safe()
        if err:
            self.log(f"[ERROR] {err}")
            self.set_status(err, "#f87171")
            return
        self.running = True
        self.set_buttons(True)
        threading.Thread(target=self._worker, args=(cfg, mode), daemon=True).start()

    def _run_cmd(self, cmd):
        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.proc = subprocess.Popen(cmd, cwd=BASE_DIR, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", env=env, creationflags=flags)
        last_line = ""
        for line in self.proc.stdout:
            s = line.rstrip()
            if s:
                last_line = s
                self.log(s)
        rc = self.proc.wait()
        self.proc = None
        return rc, last_line

    def ensure_python_312(self, cfg, mode, date_str, start_t, end_t):
        py_exe = find_compatible_python()
        if py_exe:
            self.log(f"[PYTHON] ใช้ Python 3.10-3.12 ที่: {py_exe}")
            return py_exe
        ver_str = f"{sys.version_info.major}.{sys.version_info.minor}"
        msg = f"พบ Python {ver_str} ซึ่งใหม่เกินไปสำหรับไลบรารี AI — กำลังติดตั้ง Python 3.12 อัตโนมัติ (~30 วินาที)..."
        self.set_status(msg, "#fbbf24")
        self.log("[PYTHON] " + msg)
        send_heartbeat(cfg, "installing", mode, date_str, start_t, end_t, msg)
        try:
            self._run_cmd(["py", "install", "3.12"])
        except Exception as ex:
            self.log(f"[PYTHON] py install 3.12 ข้าม: {ex}")
        py_exe = find_compatible_python()
        if not py_exe and self.running:
            self.log("[PYTHON] ลองติดตั้ง Python 3.12 ผ่าน winget...")
            try:
                self._run_cmd(["winget", "install", "-e", "--id", "Python.Python.3.12", "--silent", "--accept-package-agreements", "--accept-source-agreements"])
            except Exception as ex:
                self.log(f"[PYTHON] winget ข้าม: {ex}")
            py_exe = find_compatible_python()
        if py_exe:
            self.log(f"[PYTHON] ติดตั้ง Python 3.12 สำเร็จ: {py_exe}")
            return py_exe
        self.log("[ERROR] ติดตั้ง Python 3.12 อัตโนมัติไม่สำเร็จ — เปิด cmd แล้วพิมพ์: py install 3.12 หรือโหลด Python 3.12 จาก python.org")
        return None

    def _find_missing_pkgs(self, py_exe):
        probe = (
            "import importlib.util, json; "
            "pkgs=[('cv2','opencv-python'),('ultralytics','ultralytics'),('easyocr','easyocr'),('requests','requests')]; "
            "print(json.dumps([p for m,p in pkgs if importlib.util.find_spec(m) is None]))"
        )
        try:
            r = subprocess.run([py_exe, "-c", probe], capture_output=True, text=True, timeout=20, creationflags=NO_WIN)
            if r.returncode == 0 and (r.stdout or "").strip():
                return json.loads(r.stdout.strip().splitlines()[-1])
        except Exception:
            pass
        return [pip_name for _, pip_name in REQUIRED_PKGS]

    def _worker(self, cfg, mode):
        date_str = self.date_var.get().strip() or datetime.now().strftime("%Y-%m-%d")
        start_t = self.start_var.get().strip() or "06:00"
        end_t = self.end_var.get().strip() or "08:00"
        try:
            py_exe = self.ensure_python_312(cfg, mode, date_str, start_t, end_t)
            if not py_exe:
                err_msg = "ต้องใช้ Python 3.12 (เปิด cmd พิมพ์: py install 3.12)"
                self.set_status(err_msg, "#f87171")
                send_heartbeat(cfg, "error", mode, date_str, start_t, end_t, err_msg)
                return

            if not self.running:
                return

            missing = self._find_missing_pkgs(py_exe)
            if missing:
                msg = f"กำลังติดตั้งไลบรารี AI บน Python 3.12 ({', '.join(missing)})... รอประมาณ 1-3 นาที"
                self.set_status(msg, "#fbbf24")
                self.log("[INSTALL] " + msg)
                send_heartbeat(cfg, "installing", mode, date_str, start_t, end_t, msg)
                # Ensure pip exists inside py_exe
                chk_pip = subprocess.run([py_exe, "-m", "pip", "--version"], capture_output=True, text=True, creationflags=NO_WIN)
                if chk_pip.returncode != 0:
                    self._run_cmd([py_exe, "-m", "ensurepip", "--upgrade"])
                rc, last_line = self._run_cmd([py_exe, "-m", "pip", "install", "--upgrade"] + missing)
                if rc != 0:
                    err_msg = f"ติดตั้งไลบรารีไม่สำเร็จ: {last_line}"
                    self.set_status(err_msg, "#f87171")
                    send_heartbeat(cfg, "error", mode, date_str, start_t, end_t, err_msg)
                    return

            if not self.running:
                return

            mode_txt = "ทดสอบ 1 กล้อง D16" if mode == "test" else ("ย้อนหลัง " + date_str + " " + start_t + "-" + end_t if mode == "playback" else "ดูสด 18 กล้อง")
            run_msg = f"กำลังรัน AI โหมด{mode_txt}..."
            self.set_status(run_msg, "#34d399")
            self.log("[RUN] " + run_msg)
            send_heartbeat(cfg, "running", mode, date_str, start_t, end_t, run_msg)

            cmd = [py_exe, "-u", AGENT_SCRIPT, "--config", CONFIG_PATH, "--mode", mode, "--date", date_str, "--start", start_t, "--end", end_t, "--workers", "3"]
            rc, last_line = self._run_cmd(cmd)
            if not self.running:
                self.set_status("หยุดการทำงานแล้ว", "#fbbf24")
                send_heartbeat(cfg, "stopped", mode, date_str, start_t, end_t, "ผู้ใช้กดหยุดการทำงาน")
            elif rc == 0:
                self.set_status("เสร็จสมบูรณ์ — ดูผลทั้งหมดที่หน้า ฟีเจอร์CCTV บนเว็บได้เลย", "#34d399")
            else:
                err_msg = f"หยุดเพราะ error (code {rc}): {last_line}"
                self.set_status(err_msg, "#f87171")
                send_heartbeat(cfg, "error", mode, date_str, start_t, end_t, err_msg)
        except Exception as ex:
            err_msg = f"เกิดข้อผิดพลาด: {ex}"
            self.log("[ERROR] " + err_msg)
            self.set_status(err_msg, "#f87171")
            send_heartbeat(cfg, "error", mode, date_str, start_t, end_t, err_msg)
        finally:
            self.running = False
            self.set_buttons(False)

    def stop_job(self):
        self.running = False
        if self.proc:
            try:
                self.proc.terminate()
            except Exception:
                pass
        self.log("[STOP] กำลังหยุดการทำงาน...")
        self.set_status("กำลังหยุด...", "#fbbf24")


if __name__ == "__main__":
    app_root = tk.Tk()
    SocAiApp(app_root)
    app_root.mainloop()
