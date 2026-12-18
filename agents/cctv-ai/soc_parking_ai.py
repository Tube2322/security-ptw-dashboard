"""SOC Parking AI Vision Agent (0-Token Local RTSP + YOLO11 + EasyOCR)
Supports BOTH:
  - Playback mode: scan NVR6 historical footage (e.g., 06:00 - 08:00) across 18 cameras
  - Live mode:     realtime monitoring across 18 cameras
Sends compressed dual-evidence frames (car+plate + person exit) to /api/cctv-ai
and saves local backup in captures/<YYYY-MM-DD>/log.csv.
"""
import argparse
import base64
import csv
import json
import os
import socket
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from urllib.parse import quote

import cv2
import easyocr
import requests
import torch
from ultralytics import YOLO

# Exact 18 NVR6 cameras (192.168.25.205) mapped from Live View
CAMERAS = [
    # Plate Capture (3)
    {"id": "FD-OD-1-1", "ch": 1,  "role": "plate",  "zone": "ทางเข้า โซน 1"},
    {"id": "FD-OD-2-1", "ch": 10, "role": "plate",  "zone": "ทางเข้า โซน 2"},
    {"id": "FD-OD-2-2", "ch": 11, "role": "plate",  "zone": "ทางเข้า โซน 2"},
    # Hybrid Plate + Parking (4)
    {"id": "FD-OD-2-7", "ch": 16, "role": "hybrid", "zone": "ลานจอด โซน 2"},
    {"id": "FD-OD-5-2", "ch": 27, "role": "hybrid", "zone": "ลานจอด โซน 5"},
    {"id": "FD-OD-5-5", "ch": 30, "role": "hybrid", "zone": "ลานจอด โซน 5"},
    {"id": "FD-OD-5-6", "ch": 31, "role": "hybrid", "zone": "ลานจอด โซน 5"},
    # Parking & Person Exit (11)
    {"id": "FD-OD-1-3", "ch": 3,  "role": "park",   "zone": "ลานจอด โซน 1"},
    {"id": "FD-OD-1-4", "ch": 4,  "role": "park",   "zone": "ลานจอด โซน 1"},
    {"id": "FD-OD-1-5", "ch": 5,  "role": "park",   "zone": "ลานจอด โซน 1"},
    {"id": "FD-OD-1-6", "ch": 6,  "role": "park",   "zone": "ลานจอด โซน 1"},
    {"id": "FD-OD-1-7", "ch": 7,  "role": "park",   "zone": "ลานจอด โซน 1"},
    {"id": "FD-OD-1-8", "ch": 8,  "role": "park",   "zone": "ลานจอด โซน 1"},
    {"id": "FD-OD-2-3", "ch": 12, "role": "park",   "zone": "ลานจอด โซน 2"},
    {"id": "FD-OD-2-4", "ch": 13, "role": "park",   "zone": "ลานจอด โซน 2"},
    {"id": "FD-OD-2-5", "ch": 14, "role": "park",   "zone": "ลานจอด โซน 2"},
    {"id": "FD-OD-2-6", "ch": 15, "role": "park",   "zone": "ลานจอด โซน 2"},
    {"id": "FD-OD-2-8", "ch": 17, "role": "park",   "zone": "ลานจอด โซน 2"},
]

os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = "rtsp_transport;tcp"

csv_lock = threading.Lock()
ocr_lock = threading.Lock()
plate_pool_lock = threading.Lock()
status_lock = threading.Lock()
preview_lock = threading.Lock()
last_preview_ts = [0.0]
recent_plates = []  # [{ts, plate, conf, cam, car_b64, car_path}]
AGENT_STATE = {
    "done_cams": 0,
    "total_cams": len(CAMERAS),
    "events_found": 0,
    "host": socket.gethostname()[:40],
    "device": "CPU",
    "last_cmd_id": "",
    "cameras": [],
    "started_at": 0,
    "duration_min": 0,
    "clip_time": "",
    "cam_progress": {},
    "frame_seq": 0,
    "mode": "",
}


def compute_job_metrics():
    """Called under status_lock. Returns (progress_pct, eta_sec)."""
    started = float(AGENT_STATE.get("started_at") or 0)
    elapsed_sec = max(0.0, (time.time() * 1000.0 - started) / 1000.0) if started > 0 else 0.0
    mode = AGENT_STATE.get("mode", "")
    if mode == "playback":
        total = float(max(1, AGENT_STATE.get("total_cams") or 1))
        active_sum = sum(float(v) for v in AGENT_STATE.get("cam_progress", {}).values())
        frac = (float(AGENT_STATE.get("done_cams") or 0) + active_sum) / total
        pct = int(round(max(0.0, min(100.0, frac * 100.0))))
        if pct >= 100:
            eta = 0
        elif pct >= 2 and elapsed_sec > 0:
            eta = int(round(elapsed_sec * (100.0 - pct) / float(pct)))
        else:
            eta = -1
        return pct, eta
    if mode == "live" and int(AGENT_STATE.get("duration_min") or 0) > 0:
        total_s = float(AGENT_STATE["duration_min"]) * 60.0
        pct = int(round(max(0.0, min(100.0, (elapsed_sec / total_s) * 100.0))))
        eta = max(0, int(round(total_s - elapsed_sec)))
        return pct, eta
    if mode == "test":
        pct = 100 if int(AGENT_STATE.get("done_cams") or 0) >= 1 else 15
        return pct, (0 if pct == 100 else 3)
    return 0, -1


def send_heartbeat(cfg, state, mode, date_str, start_t="", end_t="", current_cam="", message="", preview_img="", preview_cam="", preview_at=0, cars=0, persons=0):
    api_url = str(cfg.get("api_url") or "").strip()
    api_key = str(cfg.get("cctv_ai_key") or "").strip()
    if not api_url or not api_key:
        return False
    with status_lock:
        pct, eta = compute_job_metrics()
        if state == "done":
            pct, eta = 100, 0
        st_obj = {
            "state": state,
            "mode": mode,
            "date": date_str,
            "startTime": start_t,
            "endTime": end_t,
            "currentCam": current_cam,
            "doneCams": AGENT_STATE["done_cams"],
            "totalCams": AGENT_STATE["total_cams"],
            "eventsFound": AGENT_STATE["events_found"],
            "device": AGENT_STATE["device"],
            "host": AGENT_STATE["host"],
            "lastCmdId": AGENT_STATE["last_cmd_id"],
            "cameras": AGENT_STATE["cameras"],
            "startedAt": AGENT_STATE["started_at"],
            "durationMin": AGENT_STATE["duration_min"],
            "clipTime": AGENT_STATE["clip_time"],
            "progressPct": pct,
            "etaSec": eta,
            "frameSeq": AGENT_STATE["frame_seq"],
            "message": message[:200],
        }
        if preview_img:
            st_obj["previewImg"] = preview_img
            st_obj["previewCam"] = preview_cam or current_cam
            st_obj["previewAt"] = int(preview_at or int(time.time() * 1000))
            st_obj["cars"] = int(cars or 0)
            st_obj["persons"] = int(persons or 0)
        payload = {"action": "heartbeat", "status": st_obj}
    try:
        r = requests.post(api_url, json=payload, headers={"x-cctv-key": api_key, "Content-Type": "application/json"}, timeout=10)
        return r.ok
    except Exception:
        return False


def load_config(path):
    if not os.path.exists(path):
        alt = path + ".json"
        if os.path.exists(alt):
            try:
                os.replace(alt, path)
                print(f"[INFO] แก้ชื่อไฟล์ {alt} -> {path} ให้อัตโนมัติแล้ว")
            except Exception:
                path = alt
        else:
            print(f"[ERROR] ไม่พบไฟล์ {path} — กรุณาก๊อป config.example.json เป็น config.json แล้วใส่รหัส NVR")
            sys.exit(1)
    with open(path, "r", encoding="utf-8-sig") as f:
        return json.load(f)


def build_rtsp_url(cfg, ch, mode, stream_code, start_dt=None, end_dt=None):
    user = quote(str(cfg["nvr_user"]), safe="")
    pwd = quote(str(cfg["nvr_pass"]), safe="")
    ip = cfg["nvr_ip"]
    port = cfg.get("rtsp_port", 554)
    track = f"{ch}0{stream_code}"
    if mode == "playback" and start_dt and end_dt:
        tz_shift = int(cfg.get("playback_tz_shift_hours", 0))
        s = (start_dt + timedelta(hours=tz_shift)).strftime("%Y%m%dT%H%M%SZ")
        e = (end_dt + timedelta(hours=tz_shift)).strftime("%Y%m%dT%H%M%SZ")
        return f"rtsp://{user}:{pwd}@{ip}:{port}/Streaming/tracks/{track}?starttime={s}&endtime={e}"
    return f"rtsp://{user}:{pwd}@{ip}:{port}/Streaming/Channels/{track}"


def encode_jpg_b64(frame, max_w=720, quality=72):
    h, w = frame.shape[:2]
    if w > max_w:
        scale = max_w / float(w)
        frame = cv2.resize(frame, (max_w, int(h * scale)), interpolation=cv2.INTER_AREA)
    ok, buf = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    if not ok:
        return ""
    return "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii")


def annotate_preview(frame, cam_label, mode, sim_ts, cars, persons, plates_by_tid=None, pct=0):
    h, w = frame.shape[:2]
    max_w = 640
    scale = (max_w / float(w)) if w > max_w else 1.0
    img = cv2.resize(frame, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_AREA) if scale < 1.0 else frame.copy()
    plates_map = plates_by_tid or {}

    for tid, box in cars:
        x1, y1, x2, y2 = [int(v * scale) for v in box]
        cv2.rectangle(img, (x1, y1), (x2, y2), (160, 145, 15), 2)
        tag = f"CAR #{tid} [OK]" if plates_map.get(tid) else f"CAR #{tid}"
        ty = max(16, y1 - 5)
        cv2.rectangle(img, (x1, ty - 14), (min(img.shape[1] - 1, x1 + len(tag) * 7 + 8), ty + 3), (160, 145, 15), -1)
        cv2.putText(img, tag, (x1 + 4, ty - 1), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (255, 255, 255), 1, cv2.LINE_AA)

    for box in persons:
        x1, y1, x2, y2 = [int(v * scale) for v in box]
        cv2.rectangle(img, (x1, y1), (x2, y2), (30, 140, 235), 2)
        ty = max(16, y1 - 5)
        cv2.rectangle(img, (x1, ty - 14), (min(img.shape[1] - 1, x1 + 60), ty + 3), (30, 140, 235), -1)
        cv2.putText(img, "PERSON", (x1 + 4, ty - 1), cv2.FONT_HERSHEY_SIMPLEX, 0.42, (255, 255, 255), 1, cv2.LINE_AA)

    # Compact ASCII HUD strip (OpenCV putText only renders ASCII cleanly)
    dt_str = datetime.fromtimestamp(sim_ts or time.time()).strftime("%H:%M:%S")
    pct_txt = f" | {pct}%" if pct > 0 else ""
    hud = f"{cam_label} | {mode.upper()} {dt_str} | CAR:{len(cars)} PERSON:{len(persons)}{pct_txt}"
    cv2.rectangle(img, (0, 0), (img.shape[1], 24), (20, 26, 36), -1)
    cv2.putText(img, hud, (8, 17), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (235, 248, 255), 1, cv2.LINE_AA)
    return encode_jpg_b64(img, max_w=640, quality=58)


def maybe_push_preview(cfg, frame, cam_label, mode, date_str, start_t, end_t, sim_ts, cars, persons, plates_by_tid=None, force=False, message=""):
    now = time.time()
    with preview_lock:
        if not force and (now - last_preview_ts[0]) < 1.8:
            return False
        last_preview_ts[0] = now
    with status_lock:
        AGENT_STATE["frame_seq"] += 1
        pct, _ = compute_job_metrics()
    b64 = annotate_preview(frame, cam_label, mode, sim_ts, cars, persons, plates_by_tid, pct=pct)
    if not b64:
        return False
    msg = message or f"กำลังตรวจ {cam_label} · พบรถ {len(cars)} คัน · คน {len(persons)} คน"
    return send_heartbeat(
        cfg, "running", mode, date_str, start_t, end_t, cam_label, msg,
        preview_img=b64, preview_cam=cam_label, preview_at=int((sim_ts or now) * 1000),
        cars=len(cars), persons=len(persons),
    )


def overlap(a, b, pad=45):
    return not (a[2] + pad < b[0] or b[2] + pad < a[0] or a[3] + pad < b[1] or b[3] + pad < a[1])


def read_plate(reader, frame, box):
    h, w = frame.shape[:2]
    x1, y1, x2, y2 = [int(v) for v in box]
    # Focus lower 60% of vehicle box where license plates sit
    py1 = max(0, y1 + int((y2 - y1) * 0.35))
    crop = frame[py1:min(h, y2), max(0, x1):min(w, x2)]
    if crop.size == 0:
        return "", 0
    with ocr_lock:
        results = reader.readtext(crop)
    if not results:
        return "", 0
    texts = [r[1].strip() for r in results if r[2] >= 0.25]
    confs = [r[2] for r in results if r[2] >= 0.25]
    plate = " ".join(texts).strip()[:30]
    conf = int(round((sum(confs) / len(confs)) * 100)) if confs else 0
    return plate, conf


def push_to_web(cfg, event):
    api_url = str(cfg.get("api_url") or "").strip()
    api_key = str(cfg.get("cctv_ai_key") or "").strip()
    if not api_url or not api_key:
        return False
    try:
        r = requests.post(
            api_url,
            json={"action": "ingest", "event": event},
            headers={"x-cctv-key": api_key, "Content-Type": "application/json"},
            timeout=15,
        )
        return r.ok
    except Exception as ex:
        print(f"[WARN] ส่งขึ้นเว็บไม่สำเร็จ (เก็บในเครื่องแล้ว): {ex}")
        return False


def save_csv(out_dir, row):
    csv_path = os.path.join(out_dir, "log.csv")
    with csv_lock:
        is_new = not os.path.exists(csv_path)
        with open(csv_path, "a", newline="", encoding="utf-8-sig") as f:
            w = csv.writer(f)
            if is_new:
                w.writerow(["time", "date", "plate", "conf", "entry_cam", "park_cam", "zone", "car_img", "person_img"])
            w.writerow(row)


def match_recent_plate(ev_ts, window_sec=180):
    with plate_pool_lock:
        best = None
        for item in reversed(recent_plates):
            if 0 <= (ev_ts - item["ts"]) <= window_sec:
                best = item
                break
        return best


def process_camera(cam, cfg, model, reader, mode, date_str, start_dt, end_dt, out_dir, start_t="", end_t="", max_sec=0, count_done=True):
    # Plate & hybrid cams use Main Stream (1) for sharp plates; park-only uses Sub Stream (2) in live mode
    stream_code = 1 if (cam["role"] in ("plate", "hybrid") or mode == "playback") else 2
    url = build_rtsp_url(cfg, cam["ch"], mode, stream_code, start_dt, end_dt)
    cam_label = f"{cam['id']} (D{cam['ch']})"
    print(f"[START] {cam_label} · {cam['role']} -> {mode}", flush=True)
    send_heartbeat(cfg, "running", mode, date_str, start_t, end_t, cam_label, f"กำลังสแกนกล้อง {cam_label}")

    cap = cv2.VideoCapture(url, cv2.CAP_FFMPEG)
    if not cap.isOpened():
        msg = f"เปิดกล้อง {cam_label} ไม่ได้ (เช็กรหัส NVR หรือช่วงเวลา)"
        print(f"[ERR] {msg}", flush=True)
        if count_done:
            with status_lock:
                AGENT_STATE["done_cams"] += 1
        send_heartbeat(cfg, "running", mode, date_str, start_t, end_t, cam_label, msg)
        return

    fps = cap.get(cv2.CAP_PROP_FPS) or 15.0
    step_sec = float(cfg.get("sample_interval_sec", 0.7))
    frame_stride = max(1, int(round(fps * step_sec)))
    frame_idx = 0
    active_cars = {}
    last_wall = 0.0
    started_wall = time.time()
    sent_first_preview = False

    while True:
        if max_sec > 0 and (time.time() - started_wall) >= max_sec:
            break
        if mode == "live" and AGENT_STATE["duration_min"] > 0 and AGENT_STATE["started_at"] > 0:
            if (time.time() * 1000.0 - AGENT_STATE["started_at"]) >= AGENT_STATE["duration_min"] * 60000.0:
                break
        ok, frame = cap.read()
        if not ok:
            if mode == "playback":
                break
            time.sleep(2)
            cap.release()
            cap = cv2.VideoCapture(url, cv2.CAP_FFMPEG)
            continue

        frame_idx += 1
        if not sent_first_preview:
            sent_first_preview = True
            init_ts = start_dt.timestamp() if (mode == "playback" and start_dt) else time.time()
            maybe_push_preview(cfg, frame, cam_label, mode, date_str, start_t, end_t, init_ts, [], [], force=True, message=f"เชื่อมต่อกล้อง {cam_label} แล้ว กำลังวิเคราะห์ด้วย AI...")

        if mode == "playback":
            if frame_idx % frame_stride != 0:
                continue
            sim_ts = (start_dt + timedelta(seconds=frame_idx / fps)).timestamp()
            total_clip_sec = max(1.0, (end_dt - start_dt).total_seconds())
            cam_frac = max(0.0, min(1.0, (sim_ts - start_dt.timestamp()) / total_clip_sec))
            with status_lock:
                AGENT_STATE["cam_progress"][cam["id"]] = cam_frac
                AGENT_STATE["clip_time"] = datetime.fromtimestamp(sim_ts).strftime("%H:%M:%S")
        else:
            now = time.time()
            if now - last_wall < step_sec:
                continue
            last_wall = now
            sim_ts = now
            with status_lock:
                AGENT_STATE["clip_time"] = datetime.fromtimestamp(sim_ts).strftime("%H:%M:%S")

        res = model.track(frame, persist=True, classes=[0, 2, 3, 7], conf=0.45, verbose=False)[0]
        persons, cars = [], []
        if res.boxes is not None and res.boxes.id is not None:
            for box, cls, tid in zip(res.boxes.xyxy.tolist(), res.boxes.cls.tolist(), res.boxes.id.int().tolist()):
                if int(cls) == 0:
                    persons.append(box)
                else:
                    cars.append((tid, box))

        plates_by_tid = {tid: bool(st.get("plate")) for tid, st in active_cars.items()}
        maybe_push_preview(cfg, frame, cam_label, mode, date_str, start_t, end_t, sim_ts, cars, persons, plates_by_tid=plates_by_tid)

        for tid, box in cars:
            st = active_cars.setdefault(tid, {"t0": sim_ts, "saved_car": False, "saved_person": False})
            elapsed = sim_ts - st["t0"]

            # 1) Plate capture on entry/hybrid OR parked vehicle > 2.5s
            need_sec = 0.5 if cam["role"] == "plate" else 2.5
            if not st["saved_car"] and elapsed >= need_sec:
                plate, conf = read_plate(reader, frame, box) if cam["role"] in ("plate", "hybrid") else ("", 0)
                dt_obj = datetime.fromtimestamp(sim_ts)
                ts_tag = dt_obj.strftime("%Y%m%d_%H%M%S")
                car_path = os.path.join(out_dir, f"{ts_tag}_{cam['id']}_id{tid}_car.jpg")
                cv2.imwrite(car_path, frame)
                car_b64 = encode_jpg_b64(frame)
                st.update({"saved_car": True, "ts": sim_ts, "ts_tag": ts_tag, "plate": plate, "conf": conf, "car_path": car_path, "car_b64": car_b64})

                if cam["role"] in ("plate", "hybrid") and plate:
                    with plate_pool_lock:
                        recent_plates.append({"ts": sim_ts, "plate": plate, "conf": conf, "cam": cam["id"], "car_b64": car_b64, "car_path": car_path})
                        if len(recent_plates) > 200:
                            recent_plates.pop(0)
                    print(f"[{dt_obj.strftime('%H:%M:%S')}] {cam['id']} ป้าย='{plate}' ({conf}%)")

            # 2) Person exiting near parked car (park & hybrid cams)
            if cam["role"] in ("park", "hybrid") and st["saved_car"] and not st["saved_person"] and elapsed <= 35:
                if any(overlap(box, p) for p in persons):
                    dt_obj = datetime.fromtimestamp(sim_ts)
                    p_path = os.path.join(out_dir, f"{st['ts_tag']}_{cam['id']}_id{tid}_person.jpg")
                    cv2.imwrite(p_path, frame)
                    p_b64 = encode_jpg_b64(frame)
                    st["saved_person"] = True

                    plate = st.get("plate", "")
                    conf = st.get("conf", 0)
                    entry_cam = cam["id"]
                    car_b64 = st.get("car_b64", "")
                    car_path = st.get("car_path", "")
                    if not plate:
                        matched = match_recent_plate(st["ts"])
                        if matched:
                            plate, conf, entry_cam, car_b64, car_path = matched["plate"], matched["conf"], matched["cam"], matched["car_b64"], matched["car_path"]

                    ev_id = f"{cam['id']}_{st['ts_tag']}_{tid}"
                    ev = {
                        "id": ev_id,
                        "date": date_str,
                        "capturedAt": int(sim_ts * 1000),
                        "plate": plate or "รอตรวจสอบป้าย",
                        "plateConf": conf,
                        "entryCam": entry_cam,
                        "parkCam": cam["id"],
                        "zone": cam["zone"],
                        "status": "pending",
                        "note": f"โหมด{'ย้อนหลัง' if mode == 'playback' else 'สด'} · {cam['id']} (D{cam['ch']})",
                        "carImg": car_b64,
                        "personImg": p_b64,
                        "source": "rtsp-" + mode,
                    }
                    save_csv(out_dir, [dt_obj.strftime("%H:%M:%S"), date_str, ev["plate"], conf, entry_cam, cam["id"], cam["zone"], car_path, p_path])
                    pushed = push_to_web(cfg, ev)
                    with status_lock:
                        AGENT_STATE["events_found"] += 1
                    send_heartbeat(cfg, "running", mode, date_str, start_t, end_t, cam_label, f"จับได้ {ev['plate']} ที่ {cam_label}")
                    print(f"[{dt_obj.strftime('%H:%M:%S')}] ✓ {cam['id']} จับคนลงจากรถ ทะเบียน='{ev['plate']}' {'(ขึ้นเว็บแล้ว)' if pushed else '(เซฟในเครื่องแล้ว)'}", flush=True)

    cap.release()
    if count_done:
        with status_lock:
            AGENT_STATE["cam_progress"].pop(cam["id"], None)
            AGENT_STATE["done_cams"] += 1
        print(f"[DONE] {cam_label}", flush=True)
        send_heartbeat(cfg, "running", mode, date_str, start_t, end_t, cam_label, f"สแกน {cam_label} เสร็จแล้ว")


def main():
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser(description="SOC Parking AI Vision Agent (18 NVR6 cameras)")
    ap.add_argument("--config", default="config.json")
    ap.add_argument("--mode", choices=["playback", "live", "test"], default="playback")
    ap.add_argument("--date", default=datetime.now().strftime("%Y-%m-%d"), help="YYYY-MM-DD (ค.ศ.)")
    ap.add_argument("--start", default="06:00", help="HH:MM")
    ap.add_argument("--end", default="08:00", help="HH:MM")
    ap.add_argument("--workers", type=int, default=3, help="จำนวนกล้องที่สแกนพร้อมกันในโหมดย้อนหลัง")
    ap.add_argument("--cameras", default="", help="รายการรหัสกล้องคั่นด้วยคอมมา เช่น FD-OD-2-7,FD-OD-1-1 (ว่าง = ครบ 18 กล้อง)")
    ap.add_argument("--cmd-id", default="", help="รหัสคำสั่งจากหน้าเว็บ (สำหรับยืนยันรับคำสั่ง)")
    ap.add_argument("--duration-min", type=int, default=0, help="ระยะเวลาดูสดเป็นนาที (0 = ต่อเนื่องจนกว่าจะหยุด)")
    args = ap.parse_args()

    wanted = [c.strip().upper() for c in str(args.cameras or "").split(",") if c.strip()]
    selected_cams = [c for c in CAMERAS if c["id"] in wanted] if wanted else list(CAMERAS)
    if not selected_cams:
        selected_cams = list(CAMERAS)

    start_dt = datetime.strptime(f"{args.date} {args.start}", "%Y-%m-%d %H:%M") if args.mode == "playback" else None
    end_dt = datetime.strptime(f"{args.date} {args.end}", "%Y-%m-%d %H:%M") if args.mode == "playback" else None
    if start_dt and end_dt and end_dt <= start_dt:
        end_dt = end_dt + timedelta(days=1)

    cfg = load_config(args.config)
    use_gpu = torch.cuda.is_available()
    AGENT_STATE["device"] = "NVIDIA GPU" if use_gpu else "CPU"
    AGENT_STATE["mode"] = args.mode
    AGENT_STATE["started_at"] = int(time.time() * 1000)
    AGENT_STATE["total_cams"] = 1 if args.mode == "test" else len(selected_cams)
    AGENT_STATE["last_cmd_id"] = str(args.cmd_id or "").strip()
    AGENT_STATE["cameras"] = [c["id"] for c in selected_cams]
    if args.mode == "playback" and start_dt and end_dt:
        AGENT_STATE["duration_min"] = max(1, int(round((end_dt - start_dt).total_seconds() / 60.0)))
    elif args.mode == "live":
        AGENT_STATE["duration_min"] = max(0, int(args.duration_min or 0))
    else:
        AGENT_STATE["duration_min"] = 0
    print(f"=== SOC Parking AI Vision ({args.mode.upper()}) | Device: {AGENT_STATE['device']} | Cams: {len(selected_cams)} | Duration: {AGENT_STATE['duration_min']}m ===", flush=True)
    send_heartbeat(cfg, "running", args.mode, args.date, args.start, args.end, "", f"กำลังเตรียมระบบ AI ({len(selected_cams)} กล้อง)...")

    out_dir = os.path.join("captures", args.date)
    os.makedirs(out_dir, exist_ok=True)

    if args.mode == "test":
        cam = selected_cams[0] if wanted else next((c for c in CAMERAS if c["ch"] == 16), CAMERAS[0])
        cam_label = f"{cam['id']} (D{cam['ch']})"
        url = build_rtsp_url(cfg, cam["ch"], "live", 1)
        print(f"[TEST] กำลังทดสอบเชื่อมต่อกล้อง {cam_label} ที่ NVR {cfg.get('nvr_ip')}...", flush=True)
        send_heartbeat(cfg, "running", "test", args.date, "", "", cam_label, f"กำลังดึงภาพสดจากกล้อง {cam_label}...")
        cap = cv2.VideoCapture(url, cv2.CAP_FFMPEG)
        if not cap.isOpened():
            msg = f"ต่อกล้อง {cam_label} ไม่สำเร็จ — เช็กรหัส nvr_user / nvr_pass ใน config.json หรือ RTSP port 554"
            print(f"[ERR] {msg}", flush=True)
            send_heartbeat(cfg, "error", "test", args.date, "", "", cam_label, msg)
            sys.exit(2)
        ok, frame = cap.read()
        cap.release()
        if not ok or frame is None:
            msg = f"เปิดช่อง {cam_label} ได้ แต่ดึงภาพเฟรมแรกไม่สำเร็จ"
            print(f"[ERR] {msg}", flush=True)
            send_heartbeat(cfg, "error", "test", args.date, "", "", cam_label, msg)
            sys.exit(3)
        h, w = frame.shape[:2]
        test_path = os.path.join(out_dir, f"test_{cam['id']}.jpg")
        cv2.imwrite(test_path, frame)
        now_ts = time.time()
        with status_lock:
            AGENT_STATE["frame_seq"] += 1
            AGENT_STATE["clip_time"] = datetime.fromtimestamp(now_ts).strftime("%H:%M:%S")
            AGENT_STATE["done_cams"] = 1
        preview_b64 = annotate_preview(frame, cam_label, "snapshot", now_ts, [], [], pct=100)
        msg = f"ดึงภาพสดจากกล้อง {cam_label} สำเร็จ ({w}x{h}) — แสดงบนจอมอนิเตอร์เว็บแล้ว"
        print(f"[OK] {msg}", flush=True)
        send_heartbeat(cfg, "done", "test", args.date, "", "", cam_label, msg, preview_img=preview_b64, preview_cam=cam_label, preview_at=int(now_ts * 1000))
        return

    model_path = cfg.get("yolo_model", "yolo11n.pt")
    reader = easyocr.Reader(["th", "en"], gpu=use_gpu)

    if args.mode == "playback":
        # Run plate & hybrid cameras first so entry plates populate recent_plates before parking cams match them
        ordered = [c for c in selected_cams if c["role"] in ("plate", "hybrid")] + [c for c in selected_cams if c["role"] == "park"]
        workers = max(1, min(args.workers, 6, len(ordered)))
        with ThreadPoolExecutor(max_workers=workers) as ex:
            futs = [ex.submit(process_camera, cam, cfg, YOLO(model_path), reader, "playback", args.date, start_dt, end_dt, out_dir, args.start, args.end) for cam in ordered]
            for f in futs:
                f.result()
        done_msg = f"สแกนย้อนหลัง {args.date} ({args.start}-{args.end}) ครบ {len(ordered)} กล้องแล้ว พบ {AGENT_STATE['events_found']} รายการ"
        print(f"=== {done_msg} ===", flush=True)
        send_heartbeat(cfg, "done", "playback", args.date, args.start, args.end, "", done_msg)
    else:
        cam_desc = f"{len(selected_cams)} กล้อง" if len(selected_cams) > 1 else f"{selected_cams[0]['id']} (D{selected_cams[0]['ch']})"
        dur_txt = f" · ตั้งเวลา {AGENT_STATE['duration_min']} นาที" if AGENT_STATE["duration_min"] > 0 else " · ต่อเนื่อง"
        send_heartbeat(cfg, "running", "live", args.date, "", "", cam_desc, f"กำลังดูสดพร้อมกรอบ AI ({cam_desc}{dur_txt})...")
        if len(selected_cams) <= 4 or use_gpu:
            with ThreadPoolExecutor(max_workers=len(selected_cams)) as ex:
                futs = [ex.submit(process_camera, cam, cfg, YOLO(model_path), reader, "live", args.date, None, None, out_dir) for cam in selected_cams]
                for f in futs:
                    f.result()
        else:
            # shortcut: CPU-only round-robin patrol when >4 live cameras selected; switch to parallel threads when GPU is present
            patrol_workers = max(1, min(args.workers, 3))
            patrol_sec = 20
            while True:
                if AGENT_STATE["duration_min"] > 0 and (time.time() * 1000.0 - AGENT_STATE["started_at"]) >= AGENT_STATE["duration_min"] * 60000.0:
                    break
                with ThreadPoolExecutor(max_workers=patrol_workers) as ex:
                    futs = [ex.submit(process_camera, cam, cfg, YOLO(model_path), reader, "live", args.date, None, None, out_dir, "", "", patrol_sec, False) for cam in selected_cams]
                    for f in futs:
                        f.result()
        if AGENT_STATE["duration_min"] > 0:
            done_msg = f"ดูสดครบ {AGENT_STATE['duration_min']} นาทีแล้ว ({cam_desc}) พบ {AGENT_STATE['events_found']} รายการ"
            print(f"=== {done_msg} ===", flush=True)
            send_heartbeat(cfg, "done", "live", args.date, "", "", cam_desc, done_msg)


if __name__ == "__main__":
    main()
