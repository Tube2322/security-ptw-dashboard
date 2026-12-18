"""SOC Vision AI — Free 0-Token Cooperative 18-Camera Mesh, Visual Re-ID & Persistent Memory.

Uses:
  - torchvision MobileNetV3-Small (pretrained, ~10MB one-time, ~15ms CPU) for 576-dim visual Re-ID
  - Automatic offline fallback to 3-band OpenCV HSV+LAB color-spatial histogram (96-dim)
  - Python stdlib sqlite3 for persistent vehicle + driver memory (soc_vision_memory.db)
  - Strict Spawn-at-Door spatial-temporal proof to confirm exiting person belongs to that car
"""
import hashlib
import json
import math
import re
import sqlite3
import threading
import time

import cv2
import numpy as np

# 18 NVR6 cameras grouped into logical parking zones
CAMERA_ZONE_MAP = {
    "FD-OD-1-1": "Z1",
    "FD-OD-1-3": "Z1", "FD-OD-1-4": "Z1", "FD-OD-1-5": "Z1",
    "FD-OD-1-6": "Z1", "FD-OD-1-7": "Z1", "FD-OD-1-8": "Z1",
    "FD-OD-2-1": "Z2", "FD-OD-2-2": "Z2",
    "FD-OD-2-3": "Z2", "FD-OD-2-4": "Z2", "FD-OD-2-5": "Z2",
    "FD-OD-2-6": "Z2", "FD-OD-2-7": "Z2", "FD-OD-2-8": "Z2",
    "FD-OD-5-2": "Z5", "FD-OD-5-5": "Z5", "FD-OD-5-6": "Z5",
}

CAMERA_GRAPH = {
    "Z1": {"Z1", "Z2"},
    "Z2": {"Z2", "Z1", "Z5"},
    "Z5": {"Z5", "Z2"},
}

ZONE_PARK_CAMS = {
    "Z1": ["FD-OD-1-3", "FD-OD-1-4", "FD-OD-1-5", "FD-OD-1-6", "FD-OD-1-7", "FD-OD-1-8"],
    "Z2": ["FD-OD-2-3", "FD-OD-2-4", "FD-OD-2-5", "FD-OD-2-6", "FD-OD-2-7", "FD-OD-2-8"],
    "Z5": ["FD-OD-5-2", "FD-OD-5-5", "FD-OD-5-6"],
}


def norm_plate(raw):
    return re.sub(r"[^0-9\u0E00-\u0E7FA-Za-z]", "", str(raw or "").upper())


def cameras_connected(cam_a, cam_b):
    """Returns graph adjacency score: 1.0 same cam/zone, 0.65 adjacent zone, 0.30 distant."""
    if not cam_a or not cam_b:
        return 0.5
    if cam_a == cam_b:
        return 1.0
    za = CAMERA_ZONE_MAP.get(cam_a, "")
    zb = CAMERA_ZONE_MAP.get(cam_b, "")
    if not za or not zb:
        return 0.5
    if za == zb:
        return 1.0
    if zb in CAMERA_GRAPH.get(za, set()):
        return 0.65
    return 0.30


def cosine_sim(v1, v2):
    """Cosine similarity clamped to [0.0, 1.0] for two equal-length float vectors."""
    if not v1 or not v2 or len(v1) != len(v2):
        return 0.0
    a = np.asarray(v1, dtype=np.float32)
    b = np.asarray(v2, dtype=np.float32)
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if na <= 1e-8 or nb <= 1e-8:
        return 0.0
    sim = float(np.dot(a, b) / (na * nb))
    return max(0.0, min(1.0, sim))


def _ema_vec(old_v, new_v, alpha=0.25):
    if not old_v or len(old_v) != len(new_v):
        return [round(float(x), 4) for x in new_v]
    a = np.asarray(old_v, dtype=np.float32)
    b = np.asarray(new_v, dtype=np.float32)
    m = (1.0 - alpha) * a + alpha * b
    n = float(np.linalg.norm(m))
    if n > 1e-8:
        m = m / n
    return [round(float(x), 4) for x in m.tolist()]


def _box_overlap(a, b, pad=45):
    return not (a[2] + pad < b[0] or b[2] + pad < a[0] or a[3] + pad < b[1] or b[3] + pad < a[1])


def check_spawn_at_door(car_box, car_t0, car_stopped_sec, person_box, person_first_box, person_first_ts, pad_now=45, pad_origin=42):
    """Strict Spawn-at-Door proof:
    Person must currently touch the car's door zone AND have FIRST appeared at/inside
    the car's door zone after (or near) the car arriving — rejects passersby from sidewalks.
    """
    if not _box_overlap(car_box, person_box, pad=pad_now):
        return False, "not_near_car"
    if not person_first_box or not _box_overlap(car_box, person_first_box, pad=pad_origin):
        return False, "passerby_rejected"
    if float(person_first_ts) < float(car_t0) - 1.5:
        return False, "passerby_rejected"
    if float(car_stopped_sec) >= 2.0:
        return True, "spawn_at_door_parked"
    return True, "spawn_at_door"


def extract_outfit_thai(frame, pbox, detect_color_fn):
    """Extract upper shirt + lower pants Thai color description from a person bounding box."""
    if frame is None or frame.size == 0 or not pbox:
        return ""
    fh, fw = frame.shape[:2]
    px1, py1, px2, py2 = [int(v) for v in pbox]
    ph = max(1, py2 - py1)
    pw = max(1, px2 - px1)
    ux1 = max(0, px1 + int(pw * 0.20))
    ux2 = min(fw, px1 + int(pw * 0.80))

    top_y1 = max(0, py1 + int(ph * 0.15))
    top_y2 = min(fh, py1 + int(ph * 0.52))
    bot_y1 = max(0, py1 + int(ph * 0.52))
    bot_y2 = min(fh, py1 + int(ph * 0.88))

    shirt = detect_color_fn(frame[top_y1:top_y2, ux1:ux2]) if top_y2 > top_y1 and ux2 > ux1 else ""
    pants = detect_color_fn(frame[bot_y1:bot_y2, ux1:ux2]) if bot_y2 > bot_y1 and ux2 > ux1 else ""
    parts = []
    if shirt:
        parts.append(f"เสื้อสี{shirt}")
    if pants:
        parts.append(f"กางเกงสี{pants}")
    return " · ".join(parts)


class ReIDEmbedder:
    """Free 0-token visual Re-ID embedder: torchvision MobileNetV3-Small with OpenCV HSV+LAB fallback."""

    def __init__(self, use_deep=True):
        self._lock = threading.Lock()
        self.backend = "opencv-hsv-lab"
        self._torch = None
        self._model = None
        self._device = "cpu"
        self._mean = None
        self._std = None
        if use_deep:
            self._try_load_mobilenet()

    def _try_load_mobilenet(self):
        try:
            import torch
            import torchvision.models as tv_models
            weights = tv_models.MobileNet_V3_Small_Weights.DEFAULT
            net = tv_models.mobilenet_v3_small(weights=weights)
            net.classifier = torch.nn.Identity()
            net.eval()
            device = "cuda" if torch.cuda.is_available() else "cpu"
            net.to(device)
            self._torch = torch
            self._model = net
            self._device = device
            self._mean = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(3, 1, 1)
            self._std = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(3, 1, 1)
            self.backend = "mobilenetv3"
        except Exception:
            self.backend = "opencv-hsv-lab"
            self._model = None

    def _embed_opencv(self, bgr_crop):
        img = cv2.resize(bgr_crop, (64, 96), interpolation=cv2.INTER_AREA)
        hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
        lab = cv2.cvtColor(img, cv2.COLOR_BGR2LAB)
        feats = []
        band_h = 32
        for i in range(3):
            y1, y2 = i * band_h, (i + 1) * band_h
            bhsv = hsv[y1:y2, :]
            blab = lab[y1:y2, :]
            # Mask out low-saturation pixels when histogramming Hue so white/silver/black cars don't jitter across Hue bins
            sat_mask = cv2.inRange(bhsv[:, :, 1], 30, 255)
            h_hist = cv2.calcHist([bhsv], [0], sat_mask, [16], [0, 180]).flatten()
            s_hist = cv2.calcHist([bhsv], [1], None, [8], [0, 256]).flatten()
            l_hist = cv2.calcHist([blab], [0], None, [8], [0, 256]).flatten()
            for hist in (h_hist, s_hist, l_hist):
                total = float(hist.sum())
                if total > 1e-6:
                    hist = hist / total
                feats.append(hist)
        vec = np.concatenate(feats).astype(np.float32)
        norm = float(np.linalg.norm(vec))
        if norm > 1e-8:
            vec = vec / norm
        return [round(float(x), 4) for x in vec.tolist()]

    def embed(self, bgr_crop):
        if bgr_crop is None or getattr(bgr_crop, "size", 0) == 0:
            return []
        if bgr_crop.shape[0] < 8 or bgr_crop.shape[1] < 8:
            return []
        if self._model is not None and self._torch is not None:
            try:
                rgb = cv2.cvtColor(cv2.resize(bgr_crop, (160, 160), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2RGB)
                arr = rgb.astype(np.float32).transpose(2, 0, 1) / 255.0
                arr = (arr - self._mean) / self._std
                with self._lock, self._torch.no_grad():
                    t = self._torch.from_numpy(arr).unsqueeze(0).to(self._device)
                    out = self._model(t).squeeze(0).detach().cpu().numpy().astype(np.float32)
                norm = float(np.linalg.norm(out))
                if norm > 1e-8:
                    out = out / norm
                return [round(float(x), 4) for x in out.tolist()]
            except Exception:
                pass
        return self._embed_opencv(bgr_crop)


class VehicleMemoryDB:
    """Persistent SQLite memory for vehicles & their regular drivers (0-token, stdlib sqlite3)."""

    def __init__(self, db_path, backend="opencv-hsv-lab"):
        self.db_path = db_path
        self.backend = backend
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._init_schema()

    def _init_schema(self):
        with self._lock:
            cur = self._conn.cursor()
            cur.execute("""
                CREATE TABLE IF NOT EXISTS known_vehicles (
                    vehicle_key TEXT PRIMARY KEY,
                    plate TEXT DEFAULT '',
                    vehicle_type TEXT DEFAULT '',
                    vehicle_color TEXT DEFAULT '',
                    car_emb TEXT DEFAULT '[]',
                    driver_emb TEXT DEFAULT '[]',
                    driver_outfit TEXT DEFAULT '',
                    visit_count INTEGER DEFAULT 1,
                    last_cam TEXT DEFAULT '',
                    last_zone TEXT DEFAULT '',
                    last_seen_ts REAL DEFAULT 0,
                    last_route TEXT DEFAULT '[]'
                )
            """)
            cur.execute("""
                CREATE TABLE IF NOT EXISTS vehicle_sightings (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts REAL,
                    vehicle_key TEXT,
                    cam_id TEXT,
                    role TEXT,
                    match_score INTEGER DEFAULT 0,
                    driver_match TEXT DEFAULT ''
                )
            """)
            self._conn.commit()

    def close(self):
        with self._lock:
            try:
                self._conn.close()
            except Exception:
                pass

    def count_vehicles(self):
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) FROM known_vehicles").fetchone()
            return int(row[0]) if row else 0

    def _make_key(self, plate, car_emb, ev_ts):
        np_str = norm_plate(plate)
        if np_str:
            return "P_" + np_str
        sig = ",".join(f"{x:.2f}" for x in (car_emb or [])[:16]) + f"_{int(ev_ts)}"
        return "R_" + hashlib.sha1(sig.encode("utf-8")).hexdigest()[:12]

    def remember_vehicle(self, plate, v_type, v_color, car_emb, cam_id, zone, route, ev_ts, matched_key="", role="", match_score=0):
        with self._lock:
            key = matched_key or self._make_key(plate, car_emb, ev_ts)
            row = self._conn.execute(
                "SELECT plate, vehicle_type, vehicle_color, car_emb, visit_count, last_seen_ts FROM known_vehicles WHERE vehicle_key = ?",
                (key,),
            ).fetchone()
            route_json = json.dumps(list(route or []), ensure_ascii=False)
            if row:
                old_plate, old_type, old_color, old_emb_j, old_visits, old_ts = row
                final_plate = plate or old_plate or ""
                final_type = v_type or old_type or ""
                final_color = v_color or old_color or ""
                try:
                    old_emb = json.loads(old_emb_j or "[]")
                except Exception:
                    old_emb = []
                merged_emb = _ema_vec(old_emb, car_emb, alpha=0.25) if car_emb else old_emb
                # Increment visit_count only if returning after >180s gap
                visits = int(old_visits or 1) + (1 if (ev_ts - float(old_ts or 0)) > 180.0 else 0)
                self._conn.execute(
                    """UPDATE known_vehicles
                       SET plate=?, vehicle_type=?, vehicle_color=?, car_emb=?, visit_count=?,
                           last_cam=?, last_zone=?, last_seen_ts=?, last_route=?
                       WHERE vehicle_key=?""",
                    (final_plate, final_type, final_color, json.dumps(merged_emb), visits, cam_id, zone, float(ev_ts), route_json, key),
                )
            else:
                visits = 1
                self._conn.execute(
                    """INSERT INTO known_vehicles
                       (vehicle_key, plate, vehicle_type, vehicle_color, car_emb, visit_count, last_cam, last_zone, last_seen_ts, last_route)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (key, plate or "", v_type or "", v_color or "", json.dumps(car_emb or []), visits, cam_id, zone, float(ev_ts), route_json),
                )
            self._conn.execute(
                "INSERT INTO vehicle_sightings (ts, vehicle_key, cam_id, role, match_score) VALUES (?, ?, ?, ?, ?)",
                (float(ev_ts), key, cam_id, role or "", int(match_score or 0)),
            )
            self._conn.commit()
            return key, visits

    def search_memory(self, car_emb, v_type="", v_color="", min_sim=0.72):
        if not car_emb:
            return None
        with self._lock:
            rows = self._conn.execute(
                "SELECT vehicle_key, plate, vehicle_type, vehicle_color, car_emb, visit_count FROM known_vehicles ORDER BY last_seen_ts DESC LIMIT 400"
            ).fetchall()
        best = None
        best_score = min_sim
        for key, plate, r_type, r_color, emb_j, visits in rows:
            try:
                emb = json.loads(emb_j or "[]")
            except Exception:
                continue
            sim = cosine_sim(car_emb, emb)
            if sim < min_sim:
                continue
            bonus = 0.0
            if v_type and r_type and v_type == r_type:
                bonus += 0.05
            if v_color and r_color and v_color == r_color:
                bonus += 0.05
            score = min(1.0, sim + bonus)
            if score >= best_score:
                best_score = score
                best = {
                    "vehicle_key": key,
                    "plate": plate or "",
                    "vehicle_type": r_type or "",
                    "vehicle_color": r_color or "",
                    "visit_count": int(visits or 1),
                    "sim": round(sim, 3),
                }
        return best

    def verify_driver_owner(self, vehicle_key, driver_emb, driver_outfit=""):
        """Compare exiting person against stored regular driver of this vehicle."""
        if not vehicle_key:
            return "first_record", "บันทึกผู้ขับครั้งแรกของรถคันนี้", 100
        thresh = 0.72 if self.backend == "mobilenetv3" else 0.78
        with self._lock:
            row = self._conn.execute(
                "SELECT driver_emb, driver_outfit FROM known_vehicles WHERE vehicle_key = ?",
                (vehicle_key,),
            ).fetchone()
            if not row:
                return "first_record", "บันทึกผู้ขับครั้งแรกของรถคันนี้", 100
            old_emb_j, old_outfit = row
            try:
                old_emb = json.loads(old_emb_j or "[]")
            except Exception:
                old_emb = []
            if not old_emb:
                if driver_emb:
                    self._conn.execute(
                        "UPDATE known_vehicles SET driver_emb=?, driver_outfit=? WHERE vehicle_key=?",
                        (json.dumps(driver_emb), driver_outfit or "", vehicle_key),
                    )
                    self._conn.commit()
                return "first_record", "บันทึกผู้ขับครั้งแรกของรถคันนี้", 100

            sim = cosine_sim(old_emb, driver_emb) if driver_emb else 0.0
            # Small bonus if exact same upper/lower outfit description
            if driver_outfit and old_outfit and driver_outfit == old_outfit:
                sim = min(1.0, sim + 0.06)
            pct = int(round(sim * 100))
            if sim >= thresh:
                merged = _ema_vec(old_emb, driver_emb, alpha=0.20)
                self._conn.execute(
                    "UPDATE known_vehicles SET driver_emb=?, driver_outfit=? WHERE vehicle_key=?",
                    (json.dumps(merged), driver_outfit or old_outfit or "", vehicle_key),
                )
                self._conn.commit()
                return "matched_owner", f"ตรงผู้ขับเดิม {pct}%", pct
            return "new_driver", f"ผู้ขับลักษณะต่างจากเดิม ({pct}%)", pct


class CooperativeMesh:
    """Shared real-time 18-camera relay bus connecting entry, corridor, and parking cameras."""

    def __init__(self, db_path, use_deep=True):
        self.embedder = ReIDEmbedder(use_deep=use_deep)
        self.memory_db = VehicleMemoryDB(db_path, backend=self.embedder.backend)
        self._lock = threading.Lock()
        self.active_journeys = {}  # vehicle_key -> dict
        self.zone_alerts = {}      # "Z1"|"Z2"|"Z5" -> wall_ts

    def _prune(self, now_ts):
        expired = [k for k, j in self.active_journeys.items() if (now_ts - float(j.get("last_ts", 0))) > 240.0]
        for k in expired:
            self.active_journeys.pop(k, None)
        if len(self.active_journeys) > 120:
            oldest = sorted(self.active_journeys.items(), key=lambda kv: kv[1].get("last_ts", 0))
            for k, _ in oldest[: len(self.active_journeys) - 120]:
                self.active_journeys.pop(k, None)

    def report_vehicle(self, cam_id, zone, role, ev_ts, plate, conf, v_type, v_color, car_crop, car_b64="", car_path=""):
        car_emb = self.embedder.embed(car_crop)
        p_norm = norm_plate(plate)
        now_wall = time.time()

        with self._lock:
            self._prune(ev_ts)
            best_key = ""
            best_score = 0.0
            best_reason = ""

            # 1) Exact plate match in active journeys
            if p_norm:
                for k, j in self.active_journeys.items():
                    if j.get("plate_norm") and j["plate_norm"] == p_norm and 0 <= (ev_ts - j["last_ts"]) <= 240.0:
                        best_key = k
                        best_score = 0.98
                        best_reason = "ตรงเลขทะเบียนข้ามกล้อง"
                        break

            # 2) Visual Re-ID + Camera Graph + Vehicle Type/Color match across active journeys
            if not best_key and car_emb:
                for k, j in self.active_journeys.items():
                    dt = ev_ts - float(j.get("last_ts", 0))
                    if dt < -5.0 or dt > 240.0:
                        continue
                    emb_sim = cosine_sim(car_emb, j.get("car_emb") or [])
                    if emb_sim < 0.58:
                        continue
                    g_bonus = cameras_connected(j.get("last_cam", ""), cam_id)
                    t_bonus = 1.0 if (v_type and j.get("v_type") and v_type == j["v_type"]) else 0.4
                    c_bonus = 1.0 if (v_color and j.get("v_color") and v_color == j["v_color"]) else 0.3
                    score = 0.50 * emb_sim + 0.25 * g_bonus + 0.15 * t_bonus + 0.10 * c_bonus
                    if score >= 0.62 and score > best_score:
                        best_key = k
                        best_score = score
                        best_reason = f"Re-ID ภาพรถ {int(round(emb_sim * 100))}% + ผังกล้องต่อเนื่อง"

            # 3) Fallback: recall returning vehicle from SQLite persistent memory if OCR missed plate
            recalled = None
            if not best_key and not p_norm and car_emb:
                recalled = self.memory_db.search_memory(car_emb, v_type=v_type, v_color=v_color, min_sim=0.72)
                if recalled:
                    best_key = recalled["vehicle_key"]
                    best_score = recalled["sim"]
                    best_reason = f"จำรถเดิมจากความจำ AI ({int(round(recalled['sim'] * 100))}%)"

            match_pct = int(round(best_score * 100)) if best_score > 0 else 0

            if best_key and best_key in self.active_journeys:
                j = self.active_journeys[best_key]
                route = list(j["route"])
                if not route or route[-1] != cam_id:
                    route.append(cam_id)
                j["route"] = route[-12:]
                j["last_cam"] = cam_id
                j["zone"] = zone or j["zone"]
                j["last_ts"] = float(ev_ts)
                j["updated_wall"] = now_wall
                if car_emb:
                    j["car_emb"] = _ema_vec(j.get("car_emb") or [], car_emb, alpha=0.30)
                if plate and (not j["plate"] or int(conf or 0) > int(j["conf"] or 0)):
                    j["plate"] = plate
                    j["plate_norm"] = p_norm
                    j["conf"] = int(conf or 0)
                    if car_b64:
                        j["car_b64"] = car_b64
                        j["car_path"] = car_path
                if v_type and not j["v_type"]:
                    j["v_type"] = v_type
                if v_color and not j["v_color"]:
                    j["v_color"] = v_color
                j["match_score"] = max(int(j.get("match_score") or 0), match_pct)
                if best_reason:
                    j["match_reason"] = best_reason
                j["state"] = "parked" if role == "park" else "tracking"
                vkey, visits = self.memory_db.remember_vehicle(
                    j["plate"], j["v_type"], j["v_color"], j["car_emb"],
                    cam_id, j["zone"], j["route"], ev_ts, matched_key=best_key, role=role, match_score=j["match_score"],
                )
                j["visit_count"] = visits
                result = dict(j)
            else:
                final_plate = plate or (recalled["plate"] if recalled else "")
                final_type = v_type or (recalled["vehicle_type"] if recalled else "")
                final_color = v_color or (recalled["vehicle_color"] if recalled else "")
                route = [cam_id]
                vkey, visits = self.memory_db.remember_vehicle(
                    final_plate, final_type, final_color, car_emb,
                    cam_id, zone, route, ev_ts, matched_key=best_key, role=role, match_score=match_pct,
                )
                j = {
                    "vehicle_key": vkey,
                    "plate": final_plate,
                    "plate_norm": norm_plate(final_plate),
                    "conf": int(conf or 0),
                    "v_type": final_type,
                    "v_color": final_color,
                    "car_emb": car_emb,
                    "entry_cam": cam_id,
                    "last_cam": cam_id,
                    "zone": zone,
                    "car_b64": car_b64,
                    "car_path": car_path,
                    "route": route,
                    "match_score": match_pct,
                    "match_reason": best_reason,
                    "visit_count": visits,
                    "last_ts": float(ev_ts),
                    "updated_wall": now_wall,
                    "state": "parked" if role == "park" else "entry",
                }
                self.active_journeys[vkey] = j
                result = dict(j)

            # Trigger zone relay alert so parking cameras in this zone activate immediately
            zk = CAMERA_ZONE_MAP.get(cam_id)
            if zk and role in ("plate", "hybrid"):
                self.zone_alerts[zk] = now_wall

        return result

    def mark_driver_exited(self, vehicle_key, park_cam):
        with self._lock:
            j = self.active_journeys.get(vehicle_key)
            if j:
                if park_cam and (not j["route"] or j["route"][-1] != park_cam):
                    j["route"].append(park_cam)
                j["last_cam"] = park_cam or j["last_cam"]
                j["state"] = "exited"
                j["updated_wall"] = time.time()

    def get_live_summary(self, limit=6):
        now_wall = time.time()
        with self._lock:
            items = [j for j in self.active_journeys.values() if (now_wall - float(j.get("updated_wall", 0))) <= 180.0]
            items.sort(key=lambda j: float(j.get("updated_wall", 0)), reverse=True)
            out = []
            for j in items[:limit]:
                out.append({
                    "vehicleKey": j["vehicle_key"],
                    "plate": j["plate"] or "กำลังติดตาม",
                    "vehicleType": j["v_type"],
                    "vehicleColor": j["v_color"],
                    "lastCam": j["last_cam"],
                    "zone": j["zone"],
                    "route": list(j["route"]),
                    "matchScore": int(j.get("match_score") or 0),
                    "visitCount": int(j.get("visit_count") or 1),
                    "state": j.get("state", "tracking"),
                    "updatedAt": int(float(j.get("updated_wall", now_wall)) * 1000),
                })
            return out

    def pick_priority_batch(self, selected_cams, batch_size=3, cursor=0):
        """Cooperative scheduler: prioritizes parking cameras of recently alerted zones alongside entry/hybrid cams."""
        if not selected_cams:
            return [], 0
        now_wall = time.time()
        with self._lock:
            hot_zones = [zk for zk, ts in self.zone_alerts.items() if (now_wall - ts) <= 90.0]
        by_id = {c["id"]: c for c in selected_cams}
        priority_ids = []
        for zk in hot_zones:
            for cid in ZONE_PARK_CAMS.get(zk, []):
                if cid in by_id and cid not in priority_ids:
                    priority_ids.append(cid)

        # Always keep at least 1 entry/hybrid watch cam in the batch when available
        entry_cams = [c for c in selected_cams if c.get("role") in ("plate", "hybrid")]
        picked = []
        picked_ids = set()

        if priority_ids:
            # Take up to (batch_size - 1) alerted parking cams + 1 rotating entry/hybrid cam
            park_slots = max(1, batch_size - 1) if entry_cams and batch_size > 1 else batch_size
            start = cursor % len(priority_ids)
            for i in range(min(park_slots, len(priority_ids))):
                cid = priority_ids[(start + i) % len(priority_ids)]
                picked.append(by_id[cid])
                picked_ids.add(cid)
            if entry_cams and len(picked) < batch_size:
                ec = entry_cams[cursor % len(entry_cams)]
                if ec["id"] not in picked_ids:
                    picked.append(ec)
                    picked_ids.add(ec["id"])
        else:
            # No active alert: prioritize entry/hybrid cams, then rotate parking cams
            ordered = entry_cams + [c for c in selected_cams if c.get("role") not in ("plate", "hybrid")]
            start = cursor % len(ordered)
            for i in range(min(batch_size, len(ordered))):
                c = ordered[(start + i) % len(ordered)]
                if c["id"] not in picked_ids:
                    picked.append(c)
                    picked_ids.add(c["id"])

        return picked, cursor + 1
