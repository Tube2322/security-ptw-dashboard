"""SOC CCTV AI — One-Click Desktop Launcher (Standard-library Tkinter, 0 extra deps).
Double-click START_SOC_AI.bat to open this app:
  1. Auto-fixes config.json.json -> config.json (Windows hidden extension trap)
  2. Auto-installs missing AI libraries (opencv-python, ultralytics, easyocr, requests)
  3. Runs 18-camera NVR6 Playback (06:00-08:00) or Live monitoring
  4. Sends live heartbeat status to /api/cctv-ai so progress & errors show on SOC Vision AI
"""
import hashlib
import importlib.util
import json
import os
import socket
import subprocess
import sys
import threading
import time
import tkinter as tk
from datetime import datetime
from tkinter import scrolledtext
from urllib import request as urlreq
from urllib.parse import urlsplit

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(BASE_DIR, "config.json")
AGENT_SCRIPT = os.path.join(BASE_DIR, "soc_parking_ai.py")
HOST_NAME = socket.gethostname()[:40]
AGENT_VERSION = "8.0"
NO_AUTOSTART_MARKER = os.path.join(BASE_DIR, ".no_autostart")
UPDATABLE_FILES = {"soc_ai_app.py", "soc_parking_ai.py", "soc_vision_reid.py", "START_SOC_AI.bat", "install.bat"}
REQUIRED_PKGS = [
    ("cv2", "opencv-python"),
    ("ultralytics", "ultralytics"),
    ("torchvision", "torchvision"),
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


def send_heartbeat(cfg, state, mode="", date_str="", start_t="", end_t="", message="", last_cmd_id="", total_cams=18, started_at=0, duration_min=0):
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
            "totalCams": int(total_cams or 18),
            "eventsFound": 0,
            "device": "Launcher",
            "host": HOST_NAME,
            "agentVersion": AGENT_VERSION,
            "lastCmdId": str(last_cmd_id or "")[:48],
            "startedAt": int(started_at or 0),
            "durationMin": int(duration_min or 0),
            "message": str(message)[:200],
        },
    }).encode("utf-8")
    req = urlreq.Request(api_url, data=body, headers={"Content-Type": "application/json", "x-cctv-key": api_key}, method="POST")
    try:
        with urlreq.urlopen(req, timeout=8):
            pass
    except Exception:
        pass


def poll_remote_command(cfg):
    if not cfg:
        return None
    api_url = str(cfg.get("api_url") or "").strip()
    api_key = str(cfg.get("cctv_ai_key") or "").strip()
    if not api_url or not api_key:
        return None
    body = json.dumps({"action": "poll_command"}).encode("utf-8")
    req = urlreq.Request(api_url, data=body, headers={"Content-Type": "application/json", "x-cctv-key": api_key}, method="POST")
    try:
        with urlreq.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace") or "{}")
            return data.get("command")
    except Exception:
        return None


def startup_vbs_path():
    appdata = os.environ.get("APPDATA", "")
    if not appdata:
        return ""
    return os.path.join(appdata, "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "SOC_CCTV_AI_Startup.vbs")


def is_autostart_enabled():
    p = startup_vbs_path()
    return bool(p and os.path.exists(p))


def set_autostart(enabled):
    p = startup_vbs_path()
    if not p:
        return False, "ไม่พบโฟลเดอร์ Startup ของ Windows"
    if not enabled:
        try:
            if os.path.exists(p):
                os.remove(p)
            with open(NO_AUTOSTART_MARKER, "w", encoding="utf-8") as mf:
                mf.write("off\n")
            return True, "ปิดเปิดอัตโนมัติเมื่อเปิดเครื่องแล้ว"
        except Exception as ex:
            return False, f"ลบ Startup ไม่สำเร็จ: {ex}"
    bat_path = os.path.join(BASE_DIR, "START_SOC_AI.bat").replace('"', '""')
    vbs = f'Set sh = CreateObject("WScript.Shell")\nsh.Run """{bat_path}""", 1, False\n'
    try:
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8") as f:
            f.write(vbs)
        if os.path.exists(NO_AUTOSTART_MARKER):
            try:
                os.remove(NO_AUTOSTART_MARKER)
            except Exception:
                pass
        return True, "เปิดอัตโนมัติเมื่อเปิดเครื่อง Windows แล้ว (ครั้งหน้าเปิดคอมจะเชื่อมเว็บเองทันที)"
    except Exception as ex:
        return False, f"ตั้ง Startup ไม่สำเร็จ: {ex}"


def derive_update_base(api_url):
    raw = str(api_url or "").strip()
    if not raw:
        return ""
    sp = urlsplit(raw)
    if sp.scheme not in ("http", "https") or not sp.netloc:
        return ""
    return f"{sp.scheme}://{sp.netloc}/agent/"


def parse_version_tuple(ver):
    parts = []
    for tok in str(ver or "0").strip().lstrip("vV").split("."):
        num = "".join(ch for ch in tok if ch.isdigit())
        parts.append(int(num) if num else 0)
    return tuple(parts) if parts else (0,)


def _http_get_bytes(url, timeout=12):
    req = urlreq.Request(url, headers={"Cache-Control": "no-cache", "User-Agent": f"SOCVisionAI/{AGENT_VERSION}"})
    with urlreq.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def check_for_update(cfg, timeout=8, fetch_fn=None):
    base = derive_update_base((cfg or {}).get("api_url", ""))
    if not base:
        return False, None, "ไม่พบ api_url ใน config.json"
    getter = fetch_fn or _http_get_bytes
    try:
        raw = getter(f"{base}manifest.json?t={int(time.time())}", timeout=timeout)
        manifest = json.loads(raw.decode("utf-8"))
        remote_ver = str(manifest.get("version") or "").strip()
        if not remote_ver or not isinstance(manifest.get("files"), dict):
            return False, None, "ไฟล์ manifest ไม่สมบูรณ์"
        has_new = parse_version_tuple(remote_ver) > parse_version_tuple(AGENT_VERSION)
        return has_new, manifest, None
    except Exception as ex:
        return False, None, f"เช็กอัปเดตไม่สำเร็จ: {ex}"


def apply_update(cfg, manifest, base_dir=BASE_DIR, fetch_fn=None, log_fn=None):
    base = derive_update_base((cfg or {}).get("api_url", ""))
    if not base:
        return False, "ไม่พบ api_url ใน config.json"
    files_map = manifest.get("files") if isinstance(manifest, dict) else None
    if not isinstance(files_map, dict) or not files_map:
        return False, "ไม่มีรายการไฟล์ใน manifest"
    getter = fetch_fn or _http_get_bytes
    staged = []
    try:
        for fname, expected_sha in files_map.items():
            if os.path.basename(str(fname)) != str(fname) or fname not in UPDATABLE_FILES:
                raise ValueError(f"ไม่อนุญาตให้อัปเดตไฟล์: {fname}")
            exp = str(expected_sha or "").strip().lower()
            if len(exp) != 64:
                raise ValueError(f"SHA-256 ไม่ถูกต้องสำหรับ {fname}")
            if log_fn:
                log_fn(f"[UPDATE] กำลังดาวน์โหลด {fname}...")
            data = getter(f"{base}{fname}?t={int(time.time())}", timeout=15)
            got = hashlib.sha256(data).hexdigest().lower()
            if got != exp:
                raise ValueError(f"SHA-256 ไม่ตรงสำหรับ {fname} (ยกเลิกเพื่อความปลอดภัย)")
            tmp_path = os.path.join(base_dir, f"{fname}.update_tmp")
            with open(tmp_path, "wb") as f:
                f.write(data)
            staged.append((tmp_path, os.path.join(base_dir, fname)))
        for tmp_path, dst_path in staged:
            os.replace(tmp_path, dst_path)
        return True, f"อัปเดตเป็น v{manifest.get('version', '?')} สำเร็จ ({len(staged)} ไฟล์ · config.json เดิมปลอดภัย)"
    except Exception as ex:
        for tmp_path, _ in staged:
            try:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
            except Exception:
                pass
        return False, f"อัปเดตไม่สำเร็จ: {ex}"


def relaunch_self():
    bat_path = os.path.join(BASE_DIR, "START_SOC_AI.bat")
    try:
        if os.path.exists(bat_path):
            subprocess.Popen(["cmd", "/c", "start", "", bat_path], cwd=BASE_DIR, creationflags=NO_WIN)
            return True
        subprocess.Popen([sys.executable, os.path.abspath(__file__)], cwd=BASE_DIR, creationflags=NO_WIN)
        return True
    except Exception:
        return False


class SocAiApp:
    def __init__(self, root):
        self.root = root
        self.root.title(f"SOC Vision AI v{AGENT_VERSION} · 18 กล้อง NVR6 (Auto-Update + รีโมต)")
        self.root.geometry("760x540")
        self.root.configure(bg="#07111c")
        self.proc = None
        self.running = False
        self.updating = False
        self.closing = False
        self.handled_cmds = set()
        self.last_cmd_id = ""
        self.job_lock = threading.Lock()
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)

        # Auto-enable Windows Startup on first run of v8 unless explicitly disabled by user
        if not is_autostart_enabled() and not os.path.exists(NO_AUTOSTART_MARKER):
            set_autostart(True)

        # Header
        hdr = tk.Frame(root, bg="#0b1a2b", padx=14, pady=12)
        hdr.pack(fill="x")
        hdr_top = tk.Frame(hdr, bg="#0b1a2b")
        hdr_top.pack(fill="x")
        tk.Label(hdr_top, text=f"SOC Vision AI v{AGENT_VERSION} · ตัวรันกล้อง NVR6 (18 กล้อง · รีโมต)", bg="#0b1a2b", fg="#e2f3ff", font=("Segoe UI", 12, "bold")).pack(side="left", anchor="w")
        self.btn_auto = tk.Button(hdr_top, text="", command=self.toggle_autostart, bg="#1e293b", fg="#e2e8f0", activebackground="#334155", relief="flat", padx=9, pady=4, font=("Segoe UI", 9, "bold"), cursor="hand2")
        self.btn_auto.pack(side="right")
        self.btn_update = tk.Button(hdr_top, text=f"🔄 อัปเดต (v{AGENT_VERSION})", command=lambda: self.trigger_update(manual=True), bg="#1e3a5f", fg="#e0f2fe", activebackground="#0284c7", relief="flat", padx=9, pady=4, font=("Segoe UI", 9, "bold"), cursor="hand2")
        self.btn_update.pack(side="right", padx=(0, 6))
        self._refresh_autostart_btn()
        self.status_lbl = tk.Label(hdr, text="สถานะ: พร้อมรับคำสั่งจากเว็บ SOC Vision AI (ออนไลน์อัตโนมัติ)", bg="#0b1a2b", fg="#38bdf8", font=("Segoe UI", 10))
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
            self.log(f"[READY] โหลด config.json สำเร็จ (v{AGENT_VERSION}) · NVR: {cfg.get('nvr_ip')} · เชื่อมเว็บ SOC Vision AI: {'ออนไลน์พร้อมรับคำสั่งจากเว็บ' if api_ok else 'ยังไม่ใส่คีย์'}")
            self.log("[INFO] เปิดหน้าต่างนี้ทิ้งไว้ได้เลย — รองรับอัปเดตอัตโนมัติ + สั่งงานจากหน้าเว็บ SOC Vision AI ได้ทันที")
            if api_ok:
                threading.Thread(target=self._remote_control_loop, daemon=True).start()
                threading.Thread(target=self._auto_update_on_boot, daemon=True).start()

    def _refresh_autostart_btn(self):
        on = is_autostart_enabled()
        self.btn_auto.config(
            text="⚡ เปิดอัตโนมัติเมื่อเปิดเครื่อง: เปิดอยู่" if on else "⚡ เปิดอัตโนมัติเมื่อเปิดเครื่อง: ปิด",
            bg="#065f46" if on else "#1e293b",
            fg="#ecfdf5" if on else "#cbd5e1",
        )

    def toggle_autostart(self):
        ok, msg = set_autostart(not is_autostart_enabled())
        self._refresh_autostart_btn()
        self.log(f"[STARTUP] {msg}")
        self.set_status(msg, "#34d399" if ok else "#f87171")

    def _auto_update_on_boot(self):
        time.sleep(1.5)
        if self.closing or self.running or self.updating:
            return
        cfg, err = load_config_safe()
        if err or not cfg:
            return
        has_new, manifest, uerr = check_for_update(cfg)
        if has_new and manifest:
            self.log(f"[UPDATE] พบเวอร์ชันใหม่ v{manifest.get('version')} — กำลังอัปเดตอัตโนมัติ...")
            self.trigger_update(manual=False, manifest_override=manifest)
        elif not uerr:
            self.log(f"[UPDATE] ตัวรันเป็นเวอร์ชันล่าสุดแล้ว (v{AGENT_VERSION})")

    def trigger_update(self, manual=True, remote=False, cmd_id="", manifest_override=None):
        if self.updating:
            return
        self.updating = True
        def _run():
            try:
                cfg, err = load_config_safe()
                if err or not cfg:
                    self.log(f"[UPDATE] {err or 'ไม่พบ config.json'}")
                    return
                if self.running:
                    self.stop_job(remote=remote, cmd_id=cmd_id)
                    for _ in range(30):
                        if not self.running:
                            break
                        time.sleep(0.1)
                manifest = manifest_override
                if manifest is None:
                    self.set_status("กำลังเช็กเวอร์ชันใหม่จากเว็บ SOC Vision AI...", "#38bdf8")
                    has_new, manifest, uerr = check_for_update(cfg)
                    if uerr:
                        self.log(f"[UPDATE] {uerr}")
                        self.set_status(uerr, "#f87171")
                        return
                    if not has_new and not remote:
                        msg = f"เป็นเวอร์ชันล่าสุดแล้ว (v{AGENT_VERSION})"
                        self.log(f"[UPDATE] {msg}")
                        self.set_status(msg, "#34d399")
                        return
                new_ver = str((manifest or {}).get("version") or AGENT_VERSION)
                self.set_status(f"กำลังอัปเดตเป็น v{new_ver} (ตรวจ SHA-256)...", "#facc15")
                send_heartbeat(cfg, "installing", "", self.date_var.get().strip(), "", "", f"กำลังอัปเดตตัวรันเป็น v{new_ver}...", last_cmd_id=cmd_id or self.last_cmd_id)
                ok, msg = apply_update(cfg, manifest, log_fn=self.log)
                self.log(f"[UPDATE] {msg}")
                if ok:
                    self.set_status(f"อัปเดตเป็น v{new_ver} สำเร็จ — กำลังรีสตาร์ต...", "#34d399")
                    send_heartbeat(cfg, "standby", "", self.date_var.get().strip(), "", "", f"อัปเดตเป็น v{new_ver} สำเร็จ กำลังรีสตาร์ต...", last_cmd_id=cmd_id or self.last_cmd_id)
                    if relaunch_self():
                        self.closing = True
                        self.root.after(400, self.root.destroy)
                else:
                    self.set_status(msg, "#f87171")
                    send_heartbeat(cfg, "standby", "", self.date_var.get().strip(), "", "", msg, last_cmd_id=cmd_id or self.last_cmd_id)
            finally:
                self.updating = False
        threading.Thread(target=_run, daemon=True).start()

    def on_close(self):
        self.closing = True
        self.stop_job()
        self.root.destroy()

    def _remote_control_loop(self):
        first_poll = True
        last_standby_hb = 0.0
        while not self.closing:
            cfg, err = load_config_safe()
            if err or not cfg:
                time.sleep(5)
                continue
            now = time.time()
            if not self.running and (now - last_standby_hb) >= 120.0:
                last_standby_hb = now
                send_heartbeat(
                    cfg, "standby", "", self.date_var.get().strip(), self.start_var.get().strip(), self.end_var.get().strip(),
                    "เครื่องกล้องออนไลน์ พร้อมรับคำสั่งจากเว็บ SOC Vision AI", last_cmd_id=self.last_cmd_id,
                )
            cmd = poll_remote_command(cfg)
            if isinstance(cmd, dict) and cmd.get("id"):
                cid = str(cmd["id"])
                created_ms = float(cmd.get("createdAt") or 0)
                age_sec = (time.time() * 1000.0 - created_ms) / 1000.0 if created_ms else 9999.0
                if first_poll and age_sec > 60.0:
                    self.handled_cmds.add(cid)
                elif cid not in self.handled_cmds:
                    self.handled_cmds.add(cid)
                    self.last_cmd_id = cid
                    op = str(cmd.get("op") or "start")
                    mode = str(cmd.get("mode") or ("test" if op == "snapshot" else "live"))
                    cams = cmd.get("cameras") if isinstance(cmd.get("cameras"), list) else []
                    workers = int(cmd.get("workers") or 2)
                    dur_min = int(cmd.get("durationMin") or 0)
                    mission = str(cmd.get("mission") or "plate_person")
                    t_plate = str(cmd.get("targetPlate") or "").strip()
                    t_color = str(cmd.get("targetColor") or "").strip()
                    self.log(f"[REMOTE] รับคำสั่งจากเว็บ: {op.upper()} mode={mode} mission={mission} cams={','.join(cams) if cams else 'ALL 18'} target={t_plate or t_color or '-'}")
                    if op == "stop":
                        self.stop_job(remote=True, cmd_id=cid)
                        last_standby_hb = time.time()
                    elif op == "update":
                        self.trigger_update(manual=True, remote=True, cmd_id=cid)
                        last_standby_hb = time.time()
                    else:
                        if self.running:
                            self.stop_job(remote=True, cmd_id=cid)
                            for _ in range(40):
                                if not self.running:
                                    break
                                time.sleep(0.1)
                        if cmd.get("date"):
                            self.root.after(0, lambda v=str(cmd["date"]): self.date_var.set(v))
                        if cmd.get("startTime"):
                            self.root.after(0, lambda v=str(cmd["startTime"]): self.start_var.set(v))
                        if cmd.get("endTime"):
                            self.root.after(0, lambda v=str(cmd["endTime"]): self.end_var.set(v))
                        self.root.after(0, lambda m=mode, cs=cams, w=workers, ci=cid, dm=dur_min, dt=str(cmd.get("date") or ""), st=str(cmd.get("startTime") or ""), en=str(cmd.get("endTime") or ""), ms=mission, tp=t_plate, tc=t_color: self.start_job(m, cameras=cs, workers=w, cmd_id=ci, duration_min=dm, date_override=dt, start_override=st, end_override=en, mission=ms, target_plate=tp, target_color=tc))
            first_poll = False
            time.sleep(12.0)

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

    def start_job(self, mode, cameras=None, workers=3, cmd_id="", duration_min=0, date_override="", start_override="", end_override="", mission="plate_person", target_plate="", target_color=""):
        with self.job_lock:
            if self.running:
                return
            cfg, err = load_config_safe()
            if err:
                self.log(f"[ERROR] {err}")
                self.set_status(err, "#f87171")
                return
            self.running = True
            self.set_buttons(True)
            threading.Thread(
                target=self._worker,
                args=(cfg, mode, list(cameras or []), int(workers or 3), str(cmd_id or ""), int(duration_min or 0), date_override, start_override, end_override, str(mission or "plate_person"), str(target_plate or ""), str(target_color or "")),
                daemon=True,
            ).start()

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
            "pkgs=[('cv2','opencv-python'),('ultralytics','ultralytics'),('torchvision','torchvision'),('easyocr','easyocr'),('requests','requests')]; "
            "print(json.dumps([p for m,p in pkgs if importlib.util.find_spec(m) is None]))"
        )
        try:
            r = subprocess.run([py_exe, "-c", probe], capture_output=True, text=True, timeout=20, creationflags=NO_WIN)
            if r.returncode == 0 and (r.stdout or "").strip():
                return json.loads(r.stdout.strip().splitlines()[-1])
        except Exception:
            pass
        return [pip_name for _, pip_name in REQUIRED_PKGS]

    def _worker(self, cfg, mode, cameras=None, workers=3, cmd_id="", duration_min=0, date_override="", start_override="", end_override="", mission="plate_person", target_plate="", target_color=""):
        date_str = (date_override or self.date_var.get()).strip() or datetime.now().strftime("%Y-%m-%d")
        start_t = (start_override or self.start_var.get()).strip() or "06:00"
        end_t = (end_override or self.end_var.get()).strip() or "08:00"
        cam_list = list(cameras or [])
        total_cams = 1 if mode == "test" else (len(cam_list) if cam_list else 18)
        started_ms = int(time.time() * 1000)
        eff_dur_min = int(duration_min or 0)
        if mode == "playback":
            try:
                t1 = datetime.strptime(start_t, "%H:%M")
                t2 = datetime.strptime(end_t, "%H:%M")
                diff_m = int(round((t2 - t1).total_seconds() / 60.0))
                eff_dur_min = diff_m if diff_m > 0 else (diff_m + 1440)
            except Exception:
                eff_dur_min = 120
        try:
            py_exe = self.ensure_python_312(cfg, mode, date_str, start_t, end_t)
            if not py_exe:
                err_msg = "ต้องใช้ Python 3.12 (เปิด cmd พิมพ์: py install 3.12)"
                self.set_status(err_msg, "#f87171")
                send_heartbeat(cfg, "error", mode, date_str, start_t, end_t, err_msg, last_cmd_id=cmd_id, total_cams=total_cams)
                return

            if not self.running:
                return

            missing = self._find_missing_pkgs(py_exe)
            if missing:
                msg = f"กำลังติดตั้งไลบรารี AI บน Python 3.12 ({', '.join(missing)})... รอประมาณ 1-3 นาที"
                self.set_status(msg, "#fbbf24")
                self.log("[INSTALL] " + msg)
                send_heartbeat(cfg, "installing", mode, date_str, start_t, end_t, msg, last_cmd_id=cmd_id, total_cams=total_cams)
                # Ensure pip exists inside py_exe
                chk_pip = subprocess.run([py_exe, "-m", "pip", "--version"], capture_output=True, text=True, creationflags=NO_WIN)
                if chk_pip.returncode != 0:
                    self._run_cmd([py_exe, "-m", "ensurepip", "--upgrade"])
                rc, last_line = self._run_cmd([py_exe, "-m", "pip", "install", "--upgrade"] + missing)
                if rc != 0:
                    err_msg = f"ติดตั้งไลบรารีไม่สำเร็จ: {last_line}"
                    self.set_status(err_msg, "#f87171")
                    send_heartbeat(cfg, "error", mode, date_str, start_t, end_t, err_msg, last_cmd_id=cmd_id, total_cams=total_cams)
                    return

            if not self.running:
                return

            cam_txt = (",".join(cam_list) if len(cam_list) <= 2 else f"{len(cam_list)} กล้อง") if cam_list else "18 กล้อง"
            mode_txt = f"ดึงภาพสด ({cam_txt})" if mode == "test" else ("ย้อนหลัง " + date_str + " " + start_t + "-" + end_t + f" ({cam_txt})" if mode == "playback" else f"ดูสด AI ({cam_txt})")
            run_msg = f"กำลังรัน AI โหมด{mode_txt}..."
            self.set_status(run_msg, "#34d399")
            self.log("[RUN] " + run_msg)
            send_heartbeat(cfg, "running", mode, date_str, start_t, end_t, run_msg, last_cmd_id=cmd_id, total_cams=total_cams, started_at=started_ms, duration_min=eff_dur_min)

            cmd = [py_exe, "-u", AGENT_SCRIPT, "--config", CONFIG_PATH, "--mode", mode, "--mission", mission, "--date", date_str, "--start", start_t, "--end", end_t, "--workers", str(max(1, min(6, workers)))]
            if cam_list:
                cmd += ["--cameras", ",".join(cam_list)]
            if cmd_id:
                cmd += ["--cmd-id", cmd_id]
            if target_plate:
                cmd += ["--target-plate", target_plate]
            if target_color:
                cmd += ["--target-color", target_color]
            if mode == "live" and eff_dur_min > 0:
                cmd += ["--duration-min", str(eff_dur_min)]
            rc, last_line = self._run_cmd(cmd)
            if not self.running:
                self.set_status("หยุดการทำงานแล้ว — พร้อมรับคำสั่งใหม่จากเว็บ", "#fbbf24")
                send_heartbeat(cfg, "standby", mode, date_str, start_t, end_t, "หยุดการทำงานแล้ว พร้อมรับคำสั่งใหม่", last_cmd_id=cmd_id or self.last_cmd_id, total_cams=total_cams)
            elif rc == 0:
                self.set_status("เสร็จสมบูรณ์ — ดูผลทั้งหมดที่หน้า SOC Vision AI บนเว็บได้เลย", "#34d399")
            else:
                err_msg = f"หยุดเพราะ error (code {rc}): {last_line}"
                self.set_status(err_msg, "#f87171")
                send_heartbeat(cfg, "error", mode, date_str, start_t, end_t, err_msg, last_cmd_id=cmd_id, total_cams=total_cams)
        except Exception as ex:
            err_msg = f"เกิดข้อผิดพลาด: {ex}"
            self.log("[ERROR] " + err_msg)
            self.set_status(err_msg, "#f87171")
            send_heartbeat(cfg, "error", mode, date_str, start_t, end_t, err_msg, last_cmd_id=cmd_id, total_cams=total_cams)
        finally:
            self.running = False
            self.set_buttons(False)

    def stop_job(self, remote=False, cmd_id=""):
        self.running = False
        p = self.proc
        if p:
            try:
                p.terminate()
                try:
                    p.wait(timeout=3)
                except Exception:
                    p.kill()
            except Exception:
                pass
        self.log("[STOP] กำลังหยุดการทำงาน..." if not remote else "[REMOTE] หยุดการทำงานตามคำสั่งจากหน้าเว็บ")
        self.set_status("กำลังหยุด...", "#fbbf24")
        if remote:
            cfg, _ = load_config_safe()
            if cfg:
                send_heartbeat(cfg, "standby", "", self.date_var.get().strip(), self.start_var.get().strip(), self.end_var.get().strip(), "หยุดการทำงานตามคำสั่งเว็บแล้ว พร้อมรับคำสั่งใหม่", last_cmd_id=cmd_id)


if __name__ == "__main__":
    app_root = tk.Tk()
    SocAiApp(app_root)
    app_root.mainloop()
