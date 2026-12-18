/* SOC CCTV AI Vision & ALPR Command Center — window.SOCCctvAi
   Futuristic tactical monitor for 18 NVR6 cameras (192.168.25.205):
     • Plate Capture (3):  FD-OD-1-1, FD-OD-2-1, FD-OD-2-2
     • Hybrid Plate+Park (4): FD-OD-2-7, FD-OD-5-2, FD-OD-5-5, FD-OD-5-6
     • Parking & Person Exit (11): FD-OD-1-3..1-8, FD-OD-2-3..2-6, FD-OD-2-8
   Zero-token local Python RTSP agent pushes compressed dual-evidence frames to /api/cctv-ai
   (or import local captures/ folder directly in browser). */
(function (root) {
  'use strict';

  var NVR_IP = '192.168.25.205';
  var STAFF_STORAGE_KEY = 'soc_cctv_ai_staff_v1';
  var DISABLED_STORAGE_KEY = 'soc_cctv_ai_disabled_v1';

  function isSystemDisabled(storage) {
    var st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!st || !st.getItem) return false;
    try { return st.getItem(DISABLED_STORAGE_KEY) === '1'; } catch (_) { return false; }
  }

  function setSystemDisabled(disabled, storage) {
    var st = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
    if (!st) return;
    try {
      if (disabled) st.setItem(DISABLED_STORAGE_KEY, '1');
      else if (st.removeItem) st.removeItem(DISABLED_STORAGE_KEY);
      else st.setItem(DISABLED_STORAGE_KEY, '0');
    } catch (_) {}
  }

  var CAMERAS = [
    { id: 'FD-OD-1-1', ch: 1,  role: 'plate',  zone: 'ทางเข้า โซน 1', label: 'เก็บป้ายทะเบียน' },
    { id: 'FD-OD-2-1', ch: 10, role: 'plate',  zone: 'ทางเข้า โซน 2', label: 'เก็บป้ายทะเบียน' },
    { id: 'FD-OD-2-2', ch: 11, role: 'plate',  zone: 'ทางเข้า โซน 2', label: 'เก็บป้ายทะเบียน' },
    { id: 'FD-OD-2-7', ch: 16, role: 'hybrid', zone: 'ลานจอด โซน 2',  label: 'ผสม ป้าย + จอด' },
    { id: 'FD-OD-5-2', ch: 27, role: 'hybrid', zone: 'ลานจอด โซน 5',  label: 'ผสม ป้าย + จอด' },
    { id: 'FD-OD-5-5', ch: 30, role: 'hybrid', zone: 'ลานจอด โซน 5',  label: 'ผสม ป้าย + จอด' },
    { id: 'FD-OD-5-6', ch: 31, role: 'hybrid', zone: 'ลานจอด โซน 5',  label: 'ผสม ป้าย + จอด' },
    { id: 'FD-OD-1-3', ch: 3,  role: 'park',   zone: 'ลานจอด โซน 1',  label: 'ดูจุดจอด + คนลงรถ' },
    { id: 'FD-OD-1-4', ch: 4,  role: 'park',   zone: 'ลานจอด โซน 1',  label: 'ดูจุดจอด + คนลงรถ' },
    { id: 'FD-OD-1-5', ch: 5,  role: 'park',   zone: 'ลานจอด โซน 1',  label: 'ดูจุดจอด + คนลงรถ' },
    { id: 'FD-OD-1-6', ch: 6,  role: 'park',   zone: 'ลานจอด โซน 1',  label: 'ดูจุดจอด + คนลงรถ' },
    { id: 'FD-OD-1-7', ch: 7,  role: 'park',   zone: 'ลานจอด โซน 1',  label: 'ดูจุดจอด + คนลงรถ' },
    { id: 'FD-OD-1-8', ch: 8,  role: 'park',   zone: 'ลานจอด โซน 1',  label: 'ดูจุดจอด + คนลงรถ' },
    { id: 'FD-OD-2-3', ch: 12, role: 'park',   zone: 'ลานจอด โซน 2',  label: 'ดูจุดจอด + คนลงรถ' },
    { id: 'FD-OD-2-4', ch: 13, role: 'park',   zone: 'ลานจอด โซน 2',  label: 'ดูจุดจอด + คนลงรถ' },
    { id: 'FD-OD-2-5', ch: 14, role: 'park',   zone: 'ลานจอด โซน 2',  label: 'ดูจุดจอด + คนลงรถ' },
    { id: 'FD-OD-2-6', ch: 15, role: 'park',   zone: 'ลานจอด โซน 2',  label: 'ดูจุดจอด + คนลงรถ' },
    { id: 'FD-OD-2-8', ch: 17, role: 'park',   zone: 'ลานจอด โซน 2',  label: 'ดูจุดจอด + คนลงรถ' }
  ];

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function normalizePlate(raw) {
    return String(raw == null ? '' : raw).replace(/[\s\-_.,]+/g, '').toUpperCase();
  }

  function parseStaffLines(text) {
    var out = [];
    String(text || '').split(/\r?\n/).forEach(function (line) {
      var trimmed = line.trim();
      if (!trimmed || trimmed.charAt(0) === '#') return;
      var parts = trimmed.split(/[,\t|]+/).map(function (x) { return x.trim(); });
      if (!parts[0]) return;
      out.push({
        plate: parts[0],
        norm: normalizePlate(parts[0]),
        name: parts[1] || 'เจ้าหน้าที่',
        dept: parts[2] || ''
      });
    });
    return out;
  }

  function matchStaff(plate, staffList) {
    var norm = normalizePlate(plate);
    if (!norm || !Array.isArray(staffList)) return null;
    for (var i = 0; i < staffList.length; i++) {
      var s = staffList[i];
      var sn = s.norm || normalizePlate(s.plate);
      if (sn && (norm === sn || norm.indexOf(sn) >= 0 || sn.indexOf(norm) >= 0)) {
        return { name: s.name || 'เจ้าหน้าที่', dept: s.dept || '' };
      }
    }
    return null;
  }

  function enrichEvents(events, staffList) {
    return (Array.isArray(events) ? events : []).map(function (ev) {
      if (ev.staffName) return Object.assign({}, ev, { isStaff: true });
      var m = matchStaff(ev.plate, staffList);
      if (m) return Object.assign({}, ev, { staffName: m.name, staffDept: m.dept, isStaff: true });
      return ev;
    });
  }

  function computeStats(events) {
    var list = Array.isArray(events) ? events : [];
    var staff = 0, unknown = 0, dual = 0, verified = 0, alert = 0;
    var byCam = {};
    list.forEach(function (ev) {
      if (ev.isStaff || ev.staffName) staff++; else unknown++;
      if (ev.carImg && ev.personImg) dual++;
      if (ev.status === 'verified') verified++;
      if (ev.status === 'alert') alert++;
      [ev.entryCam, ev.parkCam].forEach(function (c) {
        if (c) byCam[c] = (byCam[c] || 0) + 1;
      });
    });
    return { total: list.length, staff: staff, unknown: unknown, dual: dual, verified: verified, alert: alert, byCam: byCam };
  }

  function filterEvents(events, opts) {
    var o = opts || {};
    var q = String(o.query || '').trim().toLowerCase();
    var qNorm = normalizePlate(o.query || '');
    var cam = String(o.camera || '').trim();
    var tab = String(o.tab || 'all');
    var date = String(o.date || '').trim();
    return (Array.isArray(events) ? events : []).filter(function (ev) {
      if (date && ev.date !== date) return false;
      if (cam && ev.entryCam !== cam && ev.parkCam !== cam) return false;
      if (tab === 'staff' && !(ev.isStaff || ev.staffName)) return false;
      if (tab === 'unknown' && (ev.isStaff || ev.staffName)) return false;
      if (tab === 'dual' && !(ev.carImg && ev.personImg)) return false;
      if (tab === 'alert' && ev.status !== 'alert') return false;
      if (tab === 'verified' && ev.status !== 'verified') return false;
      if (q) {
        var hay = [ev.plate, ev.province, ev.staffName, ev.staffDept, ev.entryCam, ev.parkCam, ev.zone, ev.note].join(' ').toLowerCase();
        var plateMatch = qNorm && normalizePlate(ev.plate).indexOf(qNorm) >= 0;
        if (!plateMatch && hay.indexOf(q) < 0) return false;
      }
      return true;
    });
  }

  function formatTime(ts) {
    var d = new Date(Number(ts) || Date.now());
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    var ss = String(d.getSeconds()).padStart(2, '0');
    return hh + ':' + mm + ':' + ss;
  }

  function formatThaiDate(iso) {
    var p = String(iso || '').split('-');
    if (p.length !== 3) return iso || '—';
    return Number(p[2]) + '/' + Number(p[1]) + '/' + (Number(p[0]) + 543);
  }

  function camWithCh(camId) {
    var id = String(camId || '').trim();
    if (!id) return '—';
    for (var i = 0; i < CAMERAS.length; i++) {
      if (CAMERAS[i].id === id) return 'D' + CAMERAS[i].ch + ' · ' + id;
    }
    return id;
  }

  function formatRoutePath(ev) {
    if (!ev) return '—';
    var rp = Array.isArray(ev.routePath) ? ev.routePath.filter(Boolean) : [];
    if (rp.length >= 2) return rp.map(camWithCh).join(' → ');
    var a = ev.entryCam ? camWithCh(ev.entryCam) : '';
    var b = ev.parkCam && ev.parkCam !== ev.entryCam ? camWithCh(ev.parkCam) : '';
    if (a && b) return a + ' → ' + b;
    return a || b || '—';
  }

  function resolveRemoteCameras(preset, singleCam) {
    if (preset === 'one') return [String(singleCam || 'FD-OD-2-7').trim().toUpperCase()];
    if (preset === 'hybrid') return CAMERAS.filter(function (c) { return c.role === 'hybrid'; }).map(function (c) { return c.id; });
    if (preset === 'plate') return CAMERAS.filter(function (c) { return c.role === 'plate'; }).map(function (c) { return c.id; });
    return [];
  }

  function calcRangeMinutes(startHHMM, endHHMM) {
    var m1 = /^(\d{1,2}):(\d{2})$/.exec(String(startHHMM || '').trim());
    var m2 = /^(\d{1,2}):(\d{2})$/.exec(String(endHHMM || '').trim());
    if (!m1 || !m2) return 0;
    var a = Number(m1[1]) * 60 + Number(m1[2]);
    var b = Number(m2[1]) * 60 + Number(m2[2]);
    if (a > 1440 || b > 1440) return 0;
    var diff = b - a;
    return diff > 0 ? diff : (diff === 0 ? 0 : diff + 1440);
  }

  function formatDurationThai(totalSec) {
    var s = Math.max(0, Math.round(Number(totalSec) || 0));
    if (s <= 0) return '0 วิ';
    if (s < 60) return s + ' วิ';
    var mins = Math.floor(s / 60);
    var remS = s % 60;
    if (mins < 60) return remS > 0 ? (mins + ' นาที ' + remS + ' วิ') : (mins + ' นาที');
    var hrs = Math.floor(mins / 60);
    var remM = mins % 60;
    return remM > 0 ? (hrs + ' ชม. ' + remM + ' นาที') : (hrs + ' ชม.');
  }

  var MISSION_LABELS = {
    plate_person: 'จับทะเบียน + ตามไปจุดจอด + แคปคนลงจากรถ',
    plate_only: 'จับป้ายทะเบียนทุกคัน',
    person_only: 'ตรวจจับบุคคล / ตามหาคน'
  };

  function estimateJobTiming(mode, camCount, rangeMin, mission) {
    var n = Math.max(1, Number(camCount) || CAMERAS.length);
    var mLabel = MISSION_LABELS[mission] || MISSION_LABELS.plate_person;
    if (mode === 'test') {
      return '📸 ดึงภาพสด 1 เฟรมพร้อมกรอบ AI · ใช้เวลาประมาณ ~3–5 วินาที';
    }
    if (mode === 'playback') {
      var m = Math.max(1, Number(rangeMin) || 0);
      return '⏳ สแกนย้อนหลัง ' + m + ' นาที × ' + n + ' กล้อง · ภารกิจ: ' + mLabel + ' · ระบบจะคำนวณเวลาคงเหลือจริง (อีกกี่นาทีจบงาน) ให้อัตโนมัติทันทีที่เริ่มรัน';
    }
    if (n > 4) {
      var cycleMin = Math.max(1, Math.round((n * 20) / 60));
      return '📡 ดูสดต่อเนื่องไม่จำกัดเวลา (จนกว่าจะกดหยุด) · ภารกิจ: ' + mLabel + ' · วนตามครบ ' + n + ' กล้องต่อเนื่อง (~' + cycleMin + ' นาที/รอบบน CPU หรือพร้อมกันทุกกล้องถ้ามี GPU)';
    }
    return '📡 ดูสดต่อเนื่องไม่จำกัดเวลา (จนกว่าจะกดหยุด) · ภารกิจ: ' + mLabel + ' · เฝ้าพร้อมกัน ' + n + ' กล้องตลอดเวลา';
  }

  function buildDemoLiveFrame(tick) {
    var step = Math.abs(Number(tick) || 0) % 4;
    var carX = [110, 215, 225, 225][step];
    var showPlate = step >= 1;
    var showPerson = step >= 2;
    var savedOk = step === 3;
    var sec = 10 + (Math.abs(Number(tick) || 0) * 8) % 50;
    var clipTime = '06:14:' + String(sec).padStart(2, '0');
    var pct = Math.min(96, 18 + (Math.abs(Number(tick) || 0) * 3) % 72);
    var etaSec = Math.max(25, Math.round((100 - pct) * 4.2));
    var stageLabel = [
      '1/4 ตรวจพบรถขับเข้าช่องจอด D16 (YOLO11)',
      '2/4 ล็อกรถ + อ่านป้ายทะเบียน ฉจ 8794 (96%)',
      '3/4 ตรวจพบคนลงจากรถข้างตัวรถ (PERSON)',
      '4/4 บันทึกหลักฐานคู่ 2 ช็อตส่งขึ้นเว็บแล้ว!'
    ][step];
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">'
      + '<defs><linearGradient id="dbg" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#1e293b"/><stop offset="100%" stop-color="#0f172a"/></linearGradient></defs>'
      + '<rect width="640" height="360" fill="url(#dbg)"/>'
      + '<path d="M 70 330 L 180 140 L 470 140 L 580 330 Z" fill="#1e293b" stroke="#334155" stroke-width="2"/>'
      + '<line x1="210" y1="330" x2="270" y2="155" stroke="#475569" stroke-width="2" stroke-dasharray="10 8"/>'
      + '<line x1="430" y1="330" x2="375" y2="155" stroke="#475569" stroke-width="2" stroke-dasharray="10 8"/>'
      + '<rect x="0" y="0" width="640" height="28" fill="#09111d" fill-opacity="0.9"/>'
      + '<text x="12" y="19" fill="#e2f3ff" font-family="monospace" font-size="13" font-weight="bold">D16 FD-OD-2-7 | PLAYBACK ' + clipTime + ' | CAR:1 PERSON:' + (showPerson ? 1 : 0) + ' | ' + pct + '%</text>'
      + '<g transform="translate(' + carX + ',158)">'
      + '<rect x="0" y="28" width="190" height="72" rx="14" fill="#cbd5e1" stroke="#94a3b8" stroke-width="2"/>'
      + '<rect x="28" y="4" width="128" height="38" rx="10" fill="#e2e8f0" stroke="#94a3b8" stroke-width="2"/>'
      + '<rect x="64" y="76" width="62" height="16" rx="3" fill="#ffffff" stroke="#0f8a99" stroke-width="1.5"/>'
      + '<text x="95" y="88" text-anchor="middle" fill="#0f172a" font-family="sans-serif" font-size="10" font-weight="bold">ฉจ 8794</text>'
      + '<rect x="-8" y="-6" width="206" height="114" rx="8" fill="none" stroke="#14b8a6" stroke-width="3"/>'
      + '<rect x="-8" y="-26" width="' + (showPlate ? 148 : 82) + '" height="20" rx="4" fill="#0f8a99"/>'
      + '<text x="0" y="-12" fill="#ffffff" font-family="monospace" font-size="11.5" font-weight="bold">' + (showPlate ? 'CAR #12 [PLATE OK]' : 'CAR #12') + '</text>'
      + '</g>'
      + (showPerson
        ? ('<g transform="translate(432,162)">'
          + '<circle cx="24" cy="18" r="11" fill="#fde68a"/>'
          + '<rect x="11" y="32" width="26" height="44" rx="8" fill="#38bdf8"/>'
          + '<rect x="13" y="76" width="9" height="28" rx="3" fill="#1e3a8a"/>'
          + '<rect x="26" y="76" width="9" height="28" rx="3" fill="#1e3a8a"/>'
          + '<rect x="0" y="-4" width="48" height="114" rx="6" fill="none" stroke="#f59e0b" stroke-width="3"/>'
          + '<rect x="0" y="-24" width="62" height="20" rx="4" fill="#d97706"/>'
          + '<text x="6" y="-10" fill="#ffffff" font-family="monospace" font-size="11" font-weight="bold">PERSON</text>'
          + '</g>')
        : '')
      + '<rect x="14" y="318" width="612" height="30" rx="8" fill="' + (savedOk ? '#065f46' : '#0f172a') + '" fill-opacity="0.88" stroke="' + (savedOk ? '#34d399' : '#334155') + '"/>'
      + '<text x="26" y="338" fill="#f8fafc" font-family="sans-serif" font-size="12.5" font-weight="bold">' + stageLabel + '</text>'
      + '</svg>';
    return {
      img: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg),
      cam: 'FD-OD-2-7 (D16)',
      mode: 'playback',
      capturedAt: Date.now(),
      updatedAt: Date.now(),
      cars: 1,
      persons: showPerson ? 1 : 0,
      clipTime: clipTime,
      progressPct: pct,
      etaSec: etaSec,
      frameSeq: (Math.abs(Number(tick) || 0) + 1),
      message: stageLabel
    };
  }

  function makeHudPlaceholderSvg(kind, camId, plateText, timeText) {
    var isCar = kind === 'car';
    var accent = isCar ? '#0f8a99' : '#2b9270';
    var label = isCar ? 'จับป้ายทะเบียน · ' + (plateText || 'กำลังอ่าน') : 'จับจังหวะคนลงจากรถ';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">'
      + '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">'
      + '<stop offset="0%" stop-color="#f8fafc"/><stop offset="100%" stop-color="#e2e8f0"/></linearGradient>'
      + '<pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">'
      + '<path d="M 32 0 L 0 0 0 32" fill="none" stroke="rgba(15,23,42,0.06)" stroke-width="1"/></pattern></defs>'
      + '<rect width="640" height="360" fill="url(#bg)"/>'
      + '<rect width="640" height="360" fill="url(#grid)"/>'
      + '<rect x="136" y="84" width="368" height="192" rx="12" fill="#ffffff" fill-opacity="0.72" stroke="' + accent + '" stroke-width="2" stroke-dasharray="10 6"/>'
      + '<path d="M136 116 V84 H168 M504 116 V84 H472 M136 244 V276 H168 M504 244 V276 H472" fill="none" stroke="' + accent + '" stroke-width="4"/>'
      + '<text x="320" y="168" fill="#0f172a" font-family="sans-serif" font-size="26" font-weight="700" text-anchor="middle">' + escapeHtml(isCar ? (plateText || 'รถยนต์') : 'ภาพผู้ขับขี่ลงจากรถ') + '</text>'
      + '<text x="320" y="204" fill="' + accent + '" font-family="sans-serif" font-size="14" font-weight="600" text-anchor="middle">' + escapeHtml(label) + '</text>'
      + '<text x="20" y="34" fill="#475569" font-family="monospace" font-size="13" font-weight="600">' + escapeHtml(camWithCh(camId) + ' · ' + timeText) + '</text>'
      + '<text x="620" y="340" fill="#64748b" font-family="sans-serif" font-size="12" text-anchor="end">ภาพตัวอย่างสำหรับพรีวิว UI</text>'
      + '</svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function buildSampleEvents() {
    var now = Date.now();
    var today = new Date(now + 7 * 3600 * 1000).toISOString().slice(0, 10);
    var rows = [
      { id: 'demo_1', date: today, capturedAt: now - 4 * 60000, plate: 'ฉจ 8794', province: 'ชลบุรี', plateConf: 96, entryCam: 'FD-OD-2-1', parkCam: 'FD-OD-2-4', zone: 'ลานจอด โซน 2', vehicleType: 'SUV', vehicleColor: 'ขาว', routePath: ['FD-OD-2-1', 'FD-OD-2-4', 'FD-OD-2-7'], matchScore: 93, matchReason: 'Re-ID ภาพรถ 91% + ผังกล้องต่อเนื่อง', exitProof: 'spawn_at_door_parked', visitCount: 5, driverMatch: 'ตรงผู้ขับเดิม 89%', driverOutfit: 'เสื้อสีขาว · กางเกงสีดำ', staffName: 'พญ. ตัวอย่าง (พรีวิว)', staffDept: 'OPD', isStaff: true, status: 'verified', note: 'พรีวิวตัวอย่าง: กล้องส่งต่อข้ามจุดอัตโนมัติและยืนยันคนลงจากประตูรถคันนี้', source: 'demo' },
      { id: 'demo_2', date: today, capturedAt: now - 16 * 60000, plate: 'กข 4521', province: 'ระยอง', plateConf: 91, entryCam: 'FD-OD-1-1', parkCam: 'FD-OD-1-6', zone: 'ลานจอด โซน 1', vehicleType: 'เก๋ง', vehicleColor: 'เทา', routePath: ['FD-OD-1-1', 'FD-OD-1-4', 'FD-OD-1-6'], matchScore: 86, matchReason: 'Re-ID ภาพรถ 84% + ผังกล้องต่อเนื่อง', exitProof: 'spawn_at_door_parked', visitCount: 2, driverMatch: 'ผู้ขับลักษณะต่างจากเดิม (61%)', driverOutfit: 'เสื้อสีแดง · กางเกงสีดำ', staffName: '', staffDept: '', isStaff: false, status: 'alert', note: 'พรีวิวตัวอย่าง: ไม่พบในทะเบียนเจ้าหน้าที่ — รอตรวจยืนยัน', source: 'demo' },
      { id: 'demo_3', date: today, capturedAt: now - 31 * 60000, plate: 'ขค 9012', province: 'ชลบุรี', plateConf: 94, entryCam: 'FD-OD-5-2', parkCam: 'FD-OD-5-5', zone: 'ลานจอด โซน 5', vehicleType: 'กระบะ', vehicleColor: 'ดำ', routePath: ['FD-OD-5-2', 'FD-OD-5-5'], matchScore: 95, matchReason: 'ตรงเลขทะเบียนข้ามกล้อง', exitProof: 'spawn_at_door', visitCount: 1, driverMatch: 'บันทึกผู้ขับครั้งแรกของรถคันนี้', driverOutfit: 'เสื้อสีน้ำเงิน · กางเกงสีเทา', staffName: 'คุณสมชาย (พรีวิว)', staffDept: 'วิศวกรรม', isStaff: true, status: 'pending', note: 'พรีวิวตัวอย่าง: กล้องโซน 5 ผสมจับป้าย + จุดจอด', source: 'demo' }
    ];
    return rows.map(function (r) {
      var t = formatTime(r.capturedAt);
      return Object.assign({}, r, {
        carImg: makeHudPlaceholderSvg('car', r.entryCam, r.plate, t),
        personImg: makeHudPlaceholderSvg('person', r.parkCam, r.plate, t)
      });
    });
  }

  function buildAgentSnippet(apiUrl) {
    return [
      '# สคริปต์ส่งผลจากคอมกล้อง NVR6 (' + NVR_IP + ') ขึ้นหน้า "SOC Vision AI" (0 โทเค้น)',
      'import base64, requests',
      '',
      'API_URL = "' + (apiUrl || 'https://security-ptw-dashboard.vercel.app/api/cctv-ai') + '"',
      'CCTV_KEY = "ตั้งค่า CCTV_AI_KEY บน Vercel แล้วใส่ตรงนี้"',
      '',
      'def img_to_data_url(path):',
      '    with open(path, "rb") as f:',
      '        return "data:image/jpeg;base64," + base64.b64encode(f.read()).decode()',
      '',
      'def push_detection(plate, entry_cam, park_cam, car_jpg, person_jpg, conf=90):',
      '    payload = {',
      '        "action": "ingest",',
      '        "event": {',
      '            "plate": plate, "plateConf": conf,',
      '            "entryCam": entry_cam, "parkCam": park_cam,',
      '            "carImg": img_to_data_url(car_jpg),',
      '            "personImg": img_to_data_url(person_jpg)',
      '        }',
      '    }',
      '    r = requests.post(API_URL, json=payload, headers={"x-cctv-key": CCTV_KEY}, timeout=15)',
      '    return r.json()'
    ].join('\n');
  }

  function ensureStyles() {
    if (typeof document === 'undefined' || document.getElementById('soc-cctv-ai-styles')) return;
    var css = [
      '@keyframes scai-pulse { 0%,100% { box-shadow: 0 0 0 0 rgba(15,138,153,0.45); } 50% { box-shadow: 0 0 0 6px rgba(15,138,153,0); } }',
      '.scai-wrap { display: flex; flex-direction: column; gap: 14px; color: var(--text); font-size: 13px; min-width: 0; }',
      '.scai-hero { border-radius: 16px; border: 1px solid var(--line); border-top: 3px solid var(--accent); background: var(--panel); box-shadow: var(--card-shadow); padding: 15px 18px; display: flex; flex-direction: column; gap: 12px; }',
      '.scai-hero-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 14px; }',
      '.scai-title-row { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }',
      '.scai-badge-live { display: inline-flex; align-items: center; gap: 7px; padding: 4px 11px; border-radius: 99px; font-size: 11.5px; font-weight: 700; background: var(--accent-soft); border: 1px solid var(--accent-line); color: var(--accent); }',
      '.scai-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); animation: scai-pulse 1.9s infinite; flex-shrink: 0; }',
      '.scai-badge-live.is-ok { background: rgba(43,146,112,0.12); border-color: rgba(43,146,112,0.38); color: var(--ok); }',
      '.scai-badge-live.is-ok .scai-dot { background: var(--ok); }',
      '.scai-badge-live.is-demo, .scai-badge-live.is-warn { background: rgba(168,128,42,0.12); border-color: rgba(168,128,42,0.4); color: var(--warn); }',
      '.scai-badge-live.is-demo .scai-dot, .scai-badge-live.is-warn .scai-dot { background: var(--warn); }',
      '.scai-badge-live.is-err { background: rgba(192,75,56,0.12); border-color: rgba(192,75,56,0.4); color: var(--danger); }',
      '.scai-badge-live.is-err .scai-dot { background: var(--danger); animation: none; }',
      '.scai-tele { font-size: 12px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 6px 14px; }',
      '.scai-tele b { color: var(--text); font-weight: 600; }',
      '.scai-actions { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; }',
      '.scai-btn { min-height: 34px; padding: 0 12px; border-radius: 9px; border: 1px solid var(--line-2); background: var(--panel); color: var(--text); cursor: pointer; font-size: 12px; font-weight: 500; display: inline-flex; align-items: center; gap: 6px; transition: all 140ms ease; }',
      '.scai-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }',
      '.scai-btn:disabled { opacity: 0.5; cursor: not-allowed; }',
      '.scai-btn.primary { background: var(--accent); border-color: var(--accent); color: #ffffff; font-weight: 600; }',
      '.scai-btn.primary:hover:not(:disabled) { filter: brightness(1.06); color: #ffffff; }',
      '.scai-btn.soft { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); font-weight: 600; }',
      '.scai-btn.ok { background: rgba(43,146,112,0.12); border-color: rgba(43,146,112,0.4); color: var(--ok); font-weight: 600; }',
      '.scai-btn.warn { background: rgba(168,128,42,0.12); border-color: rgba(168,128,42,0.42); color: var(--warn); font-weight: 600; }',
      '.scai-btn.danger { background: rgba(192,75,56,0.1); border-color: rgba(192,75,56,0.4); color: var(--danger); font-weight: 600; }',
      '.scai-status-bar { padding: 10px 14px; border-radius: 12px; background: var(--panel-2); border: 1px solid var(--line); border-left: 3.5px solid var(--accent); display: flex; flex-direction: column; gap: 6px; }',
      '.scai-status-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; font-size: 12.5px; }',
      '.scai-prog-track { height: 6px; border-radius: 99px; background: var(--line); overflow: hidden; }',
      '.scai-prog-fill { height: 100%; border-radius: 99px; background: linear-gradient(90deg, var(--accent), var(--ok)); transition: width .35s ease; }',
      '.scai-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(165px, 1fr)); gap: 10px; }',
      '.scai-kpi { border-radius: 12px; border: 1px solid var(--line); border-top: 2.5px solid transparent; background: var(--panel-2); padding: 11px 13px; display: flex; flex-direction: column; gap: 2px; cursor: pointer; text-align: left; transition: border-color 140ms ease, transform 140ms ease, background 140ms ease; }',
      '.scai-kpi:hover { border-color: var(--accent-line); background: var(--panel); transform: translateY(-1px); }',
      '.scai-kpi.is-active { background: var(--panel); border-color: var(--accent-line); box-shadow: 0 2px 8px rgba(15,138,153,0.1); }',
      '.scai-kpi-lbl { font-size: 11.5px; color: var(--muted); font-weight: 600; }',
      '.scai-kpi-val { font-family: "IBM Plex Mono", monospace; font-size: 23px; font-weight: 700; line-height: 1.15; }',
      '.scai-kpi-sub { font-size: 11px; color: var(--muted); }',
      '.scai-panel { border-radius: 16px; border: 1px solid var(--line); background: var(--panel); box-shadow: var(--card-shadow); padding: 16px 18px; display: flex; flex-direction: column; gap: 13px; min-width: 0; }',
      '.scai-panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }',
      /* Detail Monitor Screen */
      '.scai-monitor-grid { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(290px, 1fr); gap: 14px; align-items: start; }',
      '.scai-monitor-box { border-radius: 13px; border: 1px solid var(--line-2); background: var(--panel-2); padding: 11px; display: flex; flex-direction: column; gap: 10px; }',
      '.scai-monitor-screens { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }',
      '.scai-screen { position: relative; border-radius: 10px; overflow: hidden; border: 1px solid var(--line-2); background: #eef2f6; aspect-ratio: 16 / 9; cursor: zoom-in; }',
      '.scai-screen img { width: 100%; height: 100%; object-fit: cover; display: block; transition: transform 180ms ease; }',
      '.scai-screen:hover img { transform: scale(1.02); }',
      '.scai-screen-tag { position: absolute; left: 8px; top: 8px; font-family: "IBM Plex Mono", monospace; font-size: 10.5px; font-weight: 700; padding: 3px 8px; border-radius: 7px; background: rgba(15,23,42,0.78); color: #ffffff; backdrop-filter: blur(4px); }',
      '.scai-screen-tag.person { background: rgba(15,118,110,0.86); }',
      '.scai-screen-foot { position: absolute; left: 8px; right: 8px; bottom: 8px; display: flex; justify-content: space-between; gap: 6px; pointer-events: none; }',
      '.scai-screen-pill { font-size: 10.5px; font-weight: 600; padding: 2px 7px; border-radius: 6px; background: rgba(255,255,255,0.92); color: #0f172a; border: 1px solid rgba(15,23,42,0.12); }',
      '.scai-screen-empty { width: 100%; height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 5px; color: var(--muted); font-size: 12px; text-align: center; padding: 12px; }',
      '.scai-inspect { border-radius: 13px; border: 1px solid var(--line); background: var(--panel); padding: 14px; display: flex; flex-direction: column; gap: 12px; }',
      '.scai-plate-badge { display: inline-flex; align-items: center; gap: 8px; padding: 5px 12px; border-radius: 9px; border: 2px solid #1e293b; background: #ffffff; color: #0f172a; font-family: "IBM Plex Mono", monospace; font-size: 16px; font-weight: 700; letter-spacing: 0.6px; box-shadow: 0 1px 2px rgba(15,23,42,0.08); }',
      '.scai-plate-badge.sm { font-size: 13px; padding: 3px 9px; border-width: 1.5px; }',
      '.scai-plate-prov { font-family: inherit; font-size: 11px; font-weight: 600; color: #475569; border-left: 1px solid #cbd5e1; padding-left: 7px; }',
      '.scai-conf { font-family: "IBM Plex Mono", monospace; font-size: 11px; padding: 3px 8px; border-radius: 99px; background: var(--accent-soft); color: var(--accent); font-weight: 700; }',
      '.scai-timeline { display: flex; flex-direction: column; gap: 10px; border-left: 2px solid var(--line-2); margin-left: 7px; padding-left: 14px; }',
      '.scai-tl-item { position: relative; display: flex; flex-direction: column; gap: 2px; }',
      '.scai-tl-dot { position: absolute; left: -21px; top: 3px; width: 10px; height: 10px; border-radius: 50%; background: var(--accent); border: 2px solid var(--panel); box-shadow: 0 0 0 1px var(--accent); }',
      '.scai-tl-dot.ok { background: var(--ok); box-shadow: 0 0 0 1px var(--ok); }',
      '.scai-tl-dot.warn { background: var(--warn); box-shadow: 0 0 0 1px var(--warn); }',
      '.scai-tl-title { font-size: 12px; font-weight: 700; color: var(--text); }',
      '.scai-tl-sub { font-size: 12px; color: var(--muted); line-height: 1.45; }',
      /* 18-Camera Matrix */
      '.scai-cam-groups { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; }',
      '.scai-cam-group { border-radius: 12px; border: 1px solid var(--line); background: var(--panel-2); padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }',
      '.scai-cam-gtitle { font-size: 12px; font-weight: 700; color: var(--text); }',
      '.scai-cam-chips { display: flex; flex-wrap: wrap; gap: 6px; }',
      '.scai-cam-chip { border: 1px solid var(--line-2); background: var(--panel); color: var(--text); border-radius: 8px; padding: 4px 8px; font-family: "IBM Plex Mono", monospace; font-size: 11.5px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; transition: all 120ms ease; }',
      '.scai-cam-chip:hover { border-color: var(--accent); color: var(--accent); }',
      '.scai-cam-chip.active { background: var(--accent); border-color: var(--accent); color: #ffffff; font-weight: 700; }',
      '.scai-cam-chip.active .scai-cam-cnt { background: rgba(255,255,255,0.22); color: #ffffff; }',
      '.scai-cam-chip.is-selected { border-color: var(--ok); background: rgba(43,146,112,0.08); }',
      '.scai-cam-chip.is-scanning { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }',
      '.scai-cam-chip.is-relay { border-color: #0284c7; background: rgba(2,132,199,0.08); box-shadow: 0 0 0 2px rgba(2,132,199,0.14); }',
      '.scai-cam-cnt { font-size: 10px; padding: 0 6px; border-radius: 99px; background: var(--accent-soft); color: var(--accent); font-weight: 700; }',
      /* Filter & Detailed Table */
      '.scai-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }',
      '.scai-input { min-height: 35px; padding: 0 11px; border-radius: 9px; border: 1px solid var(--line-2); background: var(--panel); color: var(--text); font-size: 12.5px; }',
      '.scai-tabs { display: inline-flex; flex-wrap: wrap; gap: 5px; }',
      '.scai-tab { min-height: 32px; padding: 0 11px; border-radius: 99px; border: 1px solid var(--line-2); background: var(--panel); color: var(--muted); cursor: pointer; font-size: 12px; font-weight: 500; }',
      '.scai-tab.active { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); font-weight: 700; }',
      '.scai-table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 12px; }',
      '.scai-table { width: 100%; border-collapse: collapse; font-size: 12.5px; min-width: 720px; }',
      '.scai-table th { text-align: left; padding: 10px 12px; background: var(--panel-2); color: var(--muted); font-weight: 600; font-size: 11.5px; border-bottom: 1px solid var(--line); white-space: nowrap; }',
      '.scai-table td { padding: 10px 12px; border-bottom: 1px solid var(--line); vertical-align: middle; }',
      '.scai-table tr:last-child td { border-bottom: none; }',
      '.scai-table tbody tr { cursor: pointer; transition: background 120ms ease; }',
      '.scai-table tbody tr:hover { background: var(--panel-2); }',
      '.scai-table tbody tr.is-active { background: var(--accent-soft); }',
      '.scai-thumbs { display: inline-flex; gap: 5px; }',
      '.scai-thumb { width: 58px; height: 34px; border-radius: 6px; overflow: hidden; border: 1px solid var(--line-2); background: var(--panel-2); flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; color: var(--muted); }',
      '.scai-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }',
      '.scai-status { display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; font-weight: 600; padding: 3px 9px; border-radius: 99px; border: 1px solid var(--line); white-space: nowrap; }',
      '.scai-status.staff { background: rgba(43,146,112,0.12); border-color: rgba(43,146,112,0.35); color: var(--ok); }',
      '.scai-status.unknown { background: rgba(168,128,42,0.12); border-color: rgba(168,128,42,0.38); color: var(--warn); }',
      '.scai-status.alert { background: rgba(192,75,56,0.12); border-color: rgba(192,75,56,0.38); color: var(--danger); }',
      '.scai-drawer { border-radius: 14px; border: 1px solid var(--accent-line); background: var(--panel); padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; box-shadow: var(--card-shadow); }',
      '.scai-code { margin: 0; padding: 11px 12px; border-radius: 10px; background: var(--panel-2); color: var(--text); border: 1px solid var(--line-2); font-family: "IBM Plex Mono", monospace; font-size: 11.5px; line-height: 1.5; overflow-x: auto; }',
      '.scai-empty { border: 1px dashed var(--line-2); border-radius: 12px; padding: 28px 18px; text-align: center; background: var(--panel-2); display: flex; flex-direction: column; align-items: center; gap: 8px; }',
      '.scai-modal-bg { position: fixed; inset: 0; z-index: 9999; background: rgba(15,23,42,0.58); backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; padding: 18px; }',
      '.scai-modal { width: min(1040px, 100%); max-height: 92vh; overflow: auto; border-radius: 16px; border: 1px solid var(--line-2); background: var(--panel); color: var(--text); box-shadow: 0 20px 50px rgba(15,23,42,0.22); padding: 18px 20px; display: flex; flex-direction: column; gap: 13px; }',
      '.scai-live-grid { display: grid; grid-template-columns: minmax(0, 1.28fr) minmax(320px, 1fr); gap: 14px; align-items: start; }',
      '.scai-live-screen { position: relative; width: 100%; min-width: 0; max-width: 100%; aspect-ratio: 16/9; border-radius: 12px; overflow: hidden; border: 1px solid var(--line-2); background: #0f172a; cursor: pointer; display: flex; align-items: center; justify-content: center; }',
      '.scai-live-screen img { width: 100%; height: 100%; object-fit: contain; display: block; background: #0f172a; }',
      '.scai-live-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; text-align: center; padding: 18px 20px; color: var(--muted); background: var(--panel-2); width: 100%; height: 100%; font-size: 12.5px; }',
      '.scai-live-steps { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin-top: 2px; }',
      '.scai-live-step { font-size: 11px; color: var(--text); background: var(--panel); border: 1px solid var(--line); border-radius: 99px; padding: 3px 9px; font-weight: 500; }',
      '.scai-live-top { position: absolute; top: 8px; left: 8px; right: 8px; display: flex; align-items: center; justify-content: space-between; gap: 6px; pointer-events: none; flex-wrap: wrap; }',
      '.scai-live-pill { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 99px; background: rgba(15,23,42,0.78); color: #f8fafc; backdrop-filter: blur(4px); font-family: "IBM Plex Mono", monospace; }',
      '.scai-live-pill.ok { background: rgba(15,138,153,0.88); }',
      '.scai-remote-box { min-width: 0; border-radius: 13px; border: 1px solid var(--line); background: var(--panel-2); padding: 13px 14px; display: flex; flex-direction: column; gap: 10px; justify-content: space-between; }',
      '.scai-step-head { display: flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 700; color: var(--text); }',
      '.scai-step-num { width: 20px; height: 20px; border-radius: 99px; background: var(--accent-soft); border: 1px solid var(--accent-line); color: var(--accent); font-size: 11px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; font-family: "IBM Plex Mono", monospace; }',
      '.scai-remote-pills { display: flex; flex-wrap: wrap; gap: 6px; }',
      '.scai-remote-pill { min-height: 30px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--line-2); background: var(--panel); color: var(--text); cursor: pointer; font-size: 12px; font-weight: 500; transition: all 130ms ease; }',
      '.scai-remote-pill:hover { border-color: var(--accent); color: var(--accent); }',
      '.scai-remote-pill.active { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); font-weight: 700; }',
      '.scai-shift-pills { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 6px; }',
      '.scai-shift-pill { min-height: 24px; padding: 0 8px; border-radius: 6px; border: 1px solid var(--line-2); background: var(--panel); color: var(--muted); cursor: pointer; font-size: 11px; font-weight: 500; transition: all 120ms ease; }',
      '.scai-shift-pill:hover { border-color: var(--accent); color: var(--accent); }',
      '.scai-shift-pill.active { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); font-weight: 700; }',
      '.scai-route-pill { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; padding: 5px 10px; border-radius: 9px; background: var(--panel-2); border: 1px solid var(--line); font-size: 11.5px; color: var(--text); font-weight: 600; }',
      '.scai-proof-row { display: flex; flex-wrap: wrap; gap: 6px; }',
      '.scai-proof-pill { display: inline-flex; align-items: center; gap: 4px; padding: 3px 9px; border-radius: 99px; font-size: 11px; font-weight: 600; border: 1px solid var(--line-2); background: var(--panel-2); color: var(--text); }',
      '.scai-proof-pill.ok { background: rgba(43,146,112,0.10); border-color: rgba(43,146,112,0.35); color: var(--ok); }',
      '.scai-proof-pill.info { background: var(--accent-soft); border-color: var(--accent-line); color: var(--accent); }',
      '.scai-proof-pill.warn { background: rgba(168,128,42,0.12); border-color: rgba(168,128,42,0.38); color: var(--warn); }',
      '.scai-relay-bar { margin-top: 10px; padding: 9px 12px; border-radius: 11px; border: 1px solid var(--accent-line); background: var(--panel-2); display: flex; flex-wrap: wrap; align-items: center; gap: 7px; font-size: 11.5px; }',
      '.scai-relay-chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 8px; background: var(--panel); border: 1px solid var(--line-2); color: var(--text); font-weight: 600; font-family: "IBM Plex Mono", monospace; font-size: 11px; }',
      '.scai-case-nav { display: inline-flex; align-items: center; gap: 5px; }',
      '@media (max-width: 920px) { .scai-monitor-grid, .scai-live-grid { grid-template-columns: 1fr; } }',
      '@media (max-width: 620px) { .scai-monitor-screens { grid-template-columns: 1fr; } }'
    ].join('\n');
    var st = document.createElement('style');
    st.id = 'soc-cctv-ai-styles';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function mount(container, opts) {
    if (!container) return null;
    ensureStyles();
    opts = opts || {};

    var apiBase = opts.apiBase || '/api/cctv-ai';
    var isAdmin = !!opts.isAdmin;
    var onFlash = typeof opts.onFlash === 'function' ? opts.onFlash : function () {};

    var events = [];
    var agentStatus = null;
    var agentCommand = null;
    var liveFrame = null;
    var cmdSending = false;
    var lastCmdSentAt = 0;
    var lastKnownEventsFound = -1;
    var remoteMode = 'playback';
    var remoteMission = 'plate_person';
    var remoteTargetPlate = '';
    var remoteTargetColor = '';
    var remotePreset = 'all';
    var remoteCam = 'FD-OD-2-7';
    var remoteDate = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
    var remoteStart = '06:00';
    var remoteEnd = '08:00';
    var demoTick = 0;
    var liveLightbox = false;
    var demoMode = false;
    var loading = false;
    var apiError = '';
    var query = '';
    var activeCam = '';
    var activeTab = 'all';
    var activeDate = '';
    var showAgentDrawer = false;
    var showStaffDrawer = false;
    var staffText = '';
    try { staffText = localStorage.getItem(STAFF_STORAGE_KEY) || ''; } catch (_) {}
    var systemDisabled = isSystemDisabled();
    var editingId = '';
    var editDraft = { plate: '', staffName: '', note: '' };
    var selectedId = '';
    var lightboxEv = null;
    var destroyed = false;
    var lastLiveSig = '';

    function computeLiveSig(ag, lf, cmd) {
      return [
        ag ? ag.state : '', ag ? ag.currentCam : '', ag ? ag.doneCams : '',
        ag ? ag.eventsFound : '', ag ? ag.progressPct : '', ag ? ag.frameSeq : '',
        ag ? ag.message : '', ag ? ag.memoryCount : '',
        ag && Array.isArray(ag.activeJourneys) ? ag.activeJourneys.length : 0,
        lf ? lf.capturedAt : '', cmd ? cmd.id : ''
      ].join('|');
    }

    var hiddenImport = document.createElement('input');
    hiddenImport.type = 'file';
    hiddenImport.multiple = true;
    hiddenImport.accept = 'image/*,.csv,.json';
    hiddenImport.style.display = 'none';

    async function getAuthHeaders() {
      var headers = { 'Content-Type': 'application/json' };
      var sb = opts.supabase || (typeof window !== 'undefined' ? window.supabaseClient : null);
      if (sb && sb.auth && sb.auth.getSession) {
        try {
          var res = await sb.auth.getSession();
          var tok = res && res.data && res.data.session ? res.data.session.access_token : '';
          if (tok) headers.Authorization = 'Bearer ' + tok;
        } catch (_) {}
      }
      return headers;
    }

    async function callApi(payload) {
      var headers = await getAuthHeaders();
      var res = await fetch(apiBase, { method: 'POST', headers: headers, body: JSON.stringify(payload) });
      var data = await res.json().catch(function () { return null; });
      if (!res.ok || !data) throw new Error((data && data.error) || ('HTTP ' + res.status));
      return data;
    }

    async function loadEvents(silent) {
      if (destroyed || systemDisabled) return;
      if (!silent) { loading = true; render(); }
      apiError = '';
      try {
        var data = await callApi({ action: 'list', date: activeDate });
        events = Array.isArray(data.events) ? data.events : [];
        agentStatus = data.agentStatus || null;
        agentCommand = data.agentCommand || null;
        liveFrame = data.liveFrame || null;
        if (agentStatus && typeof agentStatus.eventsFound === 'number') {
          lastKnownEventsFound = agentStatus.eventsFound;
        }
        lastLiveSig = computeLiveSig(agentStatus, liveFrame, agentCommand);
      } catch (err) {
        apiError = err && err.message ? err.message : 'โหลดข้อมูลไม่สำเร็จ';
      } finally {
        loading = false;
        if (!destroyed) render();
      }
    }

    async function pollLiveStatus() {
      if (destroyed || demoMode || systemDisabled) return;
      try {
        var data = await callApi({ action: 'live_status' });
        if (destroyed) return;
        agentStatus = data.agentStatus || agentStatus;
        agentCommand = data.agentCommand || agentCommand;
        liveFrame = data.liveFrame || liveFrame;
        var foundNow = agentStatus && typeof agentStatus.eventsFound === 'number' ? agentStatus.eventsFound : lastKnownEventsFound;
        if (lastKnownEventsFound >= 0 && foundNow > lastKnownEventsFound) {
          lastKnownEventsFound = foundNow;
          loadEvents(true);
          return;
        }
        lastKnownEventsFound = foundNow;
        var nextSig = computeLiveSig(agentStatus, liveFrame, agentCommand);
        if (nextSig === lastLiveSig) return;
        lastLiveSig = nextSig;
        var activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        var isTyping = !!(editingId || lightboxEv || liveLightbox || (activeEl && container.contains(activeEl) && /^(INPUT|TEXTAREA|SELECT)$/i.test(activeEl.tagName)));
        if (isTyping) {
          var liveImgEl = container.querySelector('[data-scai="live-img"]');
          if (liveImgEl && liveFrame && liveFrame.img) liveImgEl.src = liveFrame.img;
          var liveMetaEl = container.querySelector('[data-scai="live-meta"]');
          if (liveMetaEl && liveFrame && liveFrame.capturedAt) liveMetaEl.textContent = '🕒 ' + formatTime(liveFrame.capturedAt) + ' น.';
        } else {
          render();
        }
      } catch (_) {}
    }

    async function sendRemoteCommand(op) {
      if (systemDisabled || cmdSending) return;
      cmdSending = true;
      render();
      try {
        var mode = op === 'snapshot' ? 'test' : remoteMode;
        var cams = op === 'stop' ? [] : (mode === 'test' ? [remoteCam] : resolveRemoteCameras(remotePreset, remoteCam));
        var workers = cams.length === 1 ? 1 : (cams.length === 0 ? 3 : 2);
        var res = await callApi({
          action: 'command',
          command: {
            op: op,
            mode: mode,
            mission: remoteMission,
            date: remoteDate,
            startTime: remoteStart,
            endTime: remoteEnd,
            cameras: cams,
            workers: workers,
            durationMin: mode === 'playback' ? calcRangeMinutes(remoteStart, remoteEnd) : 0,
            targetPlate: remoteTargetPlate.trim(),
            targetColor: remoteMission === 'person_only' ? remoteTargetColor : ''
          }
        });
        if (res && res.command) {
          agentCommand = res.command;
          lastCmdSentAt = Date.now();
          onFlash(
            op === 'stop' ? '⏹ ส่งคำสั่งหยุดไปยังเครื่องกล้องแล้ว (~12 วินาที)'
              : op === 'update' ? '🔄 ส่งคำสั่งอัปเดตตัวรันไปที่เครื่องกล้องแล้ว — เครื่องจะอัปเดตและออนไลน์ใหม่ใน ~15 วิ'
              : '✓ ส่งคำสั่งไปยังเครื่องกล้องแล้ว รอภาพสดขึ้นจอภายใน ~12 วินาที'
          );
        }
      } catch (err) {
        onFlash('ส่งคำสั่งไม่สำเร็จ: ' + (err && err.message ? err.message : 'error'));
      } finally {
        cmdSending = false;
        if (!destroyed) render();
      }
    }

    function readFileAsDataUrl(file) {
      return new Promise(function (resolve) {
        var r = new FileReader();
        r.onload = function () { resolve(String(r.result || '')); };
        r.onerror = function () { resolve(''); };
        r.readAsDataURL(file);
      });
    }

    function compressImageDataUrl(dataUrl) {
      return new Promise(function (resolve) {
        var img = new Image();
        img.onload = function () {
          var maxW = 720;
          var scale = img.width > maxW ? (maxW / img.width) : 1;
          var w = Math.max(1, Math.round(img.width * scale));
          var h = Math.max(1, Math.round(img.height * scale));
          var c = document.createElement('canvas');
          c.width = w; c.height = h;
          c.getContext('2d').drawImage(img, 0, 0, w, h);
          resolve(c.toDataURL('image/jpeg', 0.72));
        };
        img.onerror = function () { resolve(dataUrl); };
        img.src = dataUrl;
      });
    }

    hiddenImport.addEventListener('change', async function () {
      var picked = Array.prototype.slice.call(hiddenImport.files || []);
      hiddenImport.value = '';
      if (!picked.length) return;
      var byPair = {};
      for (var i = 0; i < picked.length; i++) {
        var f = picked[i];
        if (!/^image\//i.test(f.type)) continue;
        var rawUrl = await readFileAsDataUrl(f);
        var url = await compressImageDataUrl(rawUrl);
        var base = f.name.replace(/_(car|person)\.[a-z0-9]+$/i, '').replace(/\.[a-z0-9]+$/i, '');
        var isPerson = /_person\./i.test(f.name);
        if (!byPair[base]) {
          byPair[base] = {
            id: 'imp_' + Date.now().toString(36) + '_' + i,
            date: new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10),
            capturedAt: f.lastModified || Date.now(),
            plate: base.slice(0, 20),
            province: '',
            plateConf: 0,
            entryCam: 'FD-OD-2-7',
            parkCam: 'FD-OD-2-4',
            zone: 'นำเข้าจากเครื่อง',
            vehicleType: 'รถยนต์',
            vehicleColor: '',
            staffName: '',
            staffDept: '',
            isStaff: false,
            status: 'pending',
            note: 'นำเข้าไฟล์: ' + f.name,
            carImg: '',
            personImg: '',
            source: 'local-import'
          };
        }
        if (isPerson) byPair[base].personImg = url; else byPair[base].carImg = url;
      }
      var created = Object.keys(byPair).map(function (k) { return byPair[k]; });
      if (!created.length) { onFlash('กรุณาเลือกไฟล์ภาพ (.jpg / .png) จากโฟลเดอร์ captures'); return; }
      demoMode = false;
      events = created.concat(events);
      render();
      onFlash('✓ นำเข้าภาพตรวจจับเข้าหน้าจอแล้ว ' + created.length + ' รายการ (แสดงเฉพาะในหน้านี้จนกว่าจะบันทึก)');
    });

    async function exportExcel(list) {
      if (!window.ExcelJS) { onFlash('ยังโหลด ExcelJS ไม่เสร็จ'); return; }
      var wb = new window.ExcelJS.Workbook();
      wb.creator = 'SOC Vision AI'; wb.created = new Date();
      var ws = wb.addWorksheet('CCTV_AI_Report');
      ws.columns = [
        { header: 'วันที่', width: 13 },
        { header: 'เวลา', width: 11 },
        { header: 'ทะเบียนรถ', width: 16 },
        { header: 'จังหวัด', width: 14 },
        { header: 'ความแม่นยำ (%)', width: 14 },
        { header: 'กล้องเก็บป้าย', width: 14 },
        { header: 'กล้องจุดจอด', width: 14 },
        { header: 'โซน', width: 16 },
        { header: 'เจ้าหน้าที่', width: 22 },
        { header: 'แผนก', width: 16 },
        { header: 'สถานะ', width: 14 },
        { header: 'หมายเหตุ', width: 32 }
      ];
      ws.getRow(1).font = { bold: true };
      list.forEach(function (ev) {
        ws.addRow([
          formatThaiDate(ev.date),
          formatTime(ev.capturedAt),
          ev.plate || '—',
          ev.province || '',
          ev.plateConf || 0,
          ev.entryCam || '',
          ev.parkCam || '',
          ev.zone || '',
          ev.staffName || (ev.isStaff ? 'เจ้าหน้าที่' : 'รถภายนอก/รอตรวจ'),
          ev.staffDept || '',
          ev.status === 'verified' ? 'ยืนยันแล้ว' : ev.status === 'alert' ? 'แจ้งตรวจสอบ' : 'รอตรวจ',
          ev.note || ''
        ]);
      });
      var buf = await wb.xlsx.writeBuffer();
      var url = URL.createObjectURL(new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
      var a = document.createElement('a');
      a.href = url;
      a.download = 'SOC_CCTV_AI_' + new Date().toISOString().slice(0, 10) + '.xlsx';
      a.click();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      onFlash('✓ ส่งออกรายงาน Excel แล้ว (' + list.length + ' รายการ)');
    }

    function render() {
      if (destroyed) return;
      var activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      var isEditableFocus = !!(activeEl && container.contains(activeEl) && /^(INPUT|TEXTAREA|SELECT)$/i.test(activeEl.tagName));
      var activeKey = isEditableFocus ? activeEl.getAttribute('data-scai') : null;
      var activeSel = activeKey && typeof activeEl.selectionStart === 'number'
        ? { start: activeEl.selectionStart, end: activeEl.selectionEnd } : null;
      var prevScrollX = typeof window !== 'undefined' ? (window.scrollX || window.pageXOffset || 0) : 0;
      var prevScrollY = typeof window !== 'undefined' ? (window.scrollY || window.pageYOffset || 0) : 0;
      var prevHeight = container.offsetHeight || 0;

      if (systemDisabled) {
        var offHtml = '<div class="scai-root">'
          + '<section class="scai-hero">'
          + '<div class="scai-hero-bar">'
          + '<div style="min-width:0;display:flex;flex-direction:column;gap:4px;">'
          + '<div class="scai-title-row">'
          + '<span style="font-size:18px;">📹</span>'
          + '<b style="font-size:16px;letter-spacing:-0.2px;color:var(--text);">SOC Vision AI</b>'
          + '<span class="scai-badge-live is-err"><span class="scai-dot"></span><span>ปิดระบบชั่วคราว · หยุดเรียก API (0 Request)</span></span>'
          + '</div></div>'
          + '<div class="scai-actions">'
          + '<button type="button" class="scai-btn primary" data-scai="toggle-power">▶ เปิดระบบ SOC Vision AI</button>'
          + '</div></div>'
          + '<div style="background:var(--panel-2);border:1px dashed var(--line-2);border-radius:12px;padding:16px 18px;font-size:13px;color:var(--muted);line-height:1.6;">'
          + '<b style="color:var(--text);">ปิดระบบ SOC Vision AI บนหน้าเว็บชั่วคราวแล้ว</b><br>'
          + 'ระบบหยุดการเชื่อมต่อและดึงข้อมูลทั้งหมดบนหน้าเว็บ (0 Request) เพื่อช่วยประหยัดโควต้า Supabase / Vercel — ข้อมูลเดิมไม่ถูกลบ กดปุ่ม <b>▶ เปิดระบบ SOC Vision AI</b> ด้านบนเพื่อกลับมาใช้งานได้ทุกเมื่อ'
          + '</div>'
          + '</section></div>';
        container.innerHTML = offHtml;
        if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
          var offNowY = window.scrollY || window.pageYOffset || 0;
          if (Math.abs(offNowY - prevScrollY) > 2) window.scrollTo(prevScrollX, prevScrollY);
        }
        Array.prototype.forEach.call(container.querySelectorAll('[data-scai="toggle-power"]'), function (b) {
          b.addEventListener('click', function () {
            systemDisabled = false;
            setSystemDisabled(false);
            render();
            loadEvents(false);
            onFlash('▶ เปิดระบบ SOC Vision AI แล้ว');
          });
        });
        return;
      }

      var staffList = parseStaffLines(staffText);
      var rawList = demoMode ? buildSampleEvents() : events;
      var enriched = enrichEvents(rawList, staffList);
      var stats = computeStats(enriched);
      var visible = filterEvents(enriched, { query: query, camera: activeCam, tab: activeTab, date: activeDate });

      var camByRole = {
        plate: CAMERAS.filter(function (c) { return c.role === 'plate'; }),
        hybrid: CAMERAS.filter(function (c) { return c.role === 'hybrid'; }),
        park: CAMERAS.filter(function (c) { return c.role === 'park'; })
      };

      var html = '<div class="scai-wrap">';

      var selectedEv = visible.filter(function (x) { return x.id === selectedId; })[0] || visible[0] || null;
      var ag = agentStatus;
      var agAgeSec = ag && ag.updatedAt ? Math.max(0, Math.round((Date.now() - Number(ag.updatedAt)) / 1000)) : 999999;
      var agOnline = !!(ag && agAgeSec < 240);
      var agState = ag ? String(ag.state || '') : '';
      var agBadgeCls = demoMode ? 'is-demo'
        : agState === 'error' ? 'is-err'
        : agState === 'done' ? 'is-ok'
        : agState === 'installing' ? 'is-warn'
        : agOnline ? '' : 'is-warn';
      var agBadgeText = demoMode
        ? 'โหมดพรีวิวตัวอย่าง · ไม่บันทึกข้อมูลจริง'
        : (agOnline
          ? (agState === 'done' ? 'สแกนเสร็จสมบูรณ์' : agState === 'standby' ? 'เครื่องกล้องออนไลน์ · พร้อมรับคำสั่ง' : agState === 'error' ? 'เครื่องกล้องแจ้งข้อผิดพลาด' : agState === 'installing' ? 'กำลังติดตั้งระบบบนเครื่องกล้อง…' : 'เครื่องกล้องออนไลน์ · ' + (ag.mode === 'live' ? 'ดูสด AI' : ag.mode === 'test' ? 'ดึงภาพสด' : 'สแกนย้อนหลัง'))
          : (stats.total > 0 ? 'พร้อมใช้งาน · มีข้อมูลตรวจจับ' : 'รอเครื่องกล้องเชื่อมต่อ'));

      /* 1. White Main-Site Command Header + Full Live Agent Status + 4 Clickable KPIs */
      html += '<section class="scai-hero">'
        + '<div class="scai-hero-bar">'
        + '<div style="min-width:0;display:flex;flex-direction:column;gap:4px;">'
        + '<div class="scai-title-row">'
        + '<span style="font-size:18px;">📹</span>'
        + '<b style="font-size:16px;letter-spacing:-0.2px;color:var(--text);">SOC Vision AI</b>'
        + '<span class="scai-badge-live ' + agBadgeCls + '"><span class="scai-dot"></span><span>' + escapeHtml(agBadgeText) + '</span></span>'
        + '</div>'
        + '<div class="scai-tele">'
        + '<span><b>NVR6 (' + NVR_IP + ')</b></span>'
        + '<span><b>18 กล้องเชื่อมต่อเนื่อง</b> (ป้าย 3 · ผสม 4 · ลานจอด 11)</span>'
        + '<span>รายชื่อเจ้าหน้าที่: <b>' + staffList.length + ' คัน</b></span>'
        + '</div></div>'
        + '<div class="scai-actions">'
        + '<button type="button" class="scai-btn" data-scai="toggle-staff">🪪 ทะเบียนเจ้าหน้าที่ (' + staffList.length + ')</button>'
        + '<button type="button" class="scai-btn" data-scai="export-excel" ' + (!visible.length ? 'disabled' : '') + '>📊 Excel</button>'
        + '<button type="button" class="scai-btn soft" data-scai="refresh" ' + (loading ? 'disabled' : '') + '>↻ รีเฟรช</button>'
        + '<button type="button" class="scai-btn ' + (demoMode ? 'warn' : '') + '" data-scai="toggle-demo">' + (demoMode ? '✕ ปิดพรีวิว' : '🧪 พรีวิว') + '</button>'
        + '<button type="button" class="scai-btn" data-scai="import-local">📥 นำเข้า</button>'
        + '<button type="button" class="scai-btn" data-scai="toggle-agent">⚙️ คู่มือ</button>'
        + '<button type="button" class="scai-btn danger" data-scai="toggle-power" title="ปิดระบบ SOC Vision AI บนหน้าเว็บชั่วคราว (หยุดเรียก API ทั้งหมด ไม่ลบข้อมูลเดิม)">⏻ ปิดระบบ</button>'
        + '</div></div>';

      /* Full Live Agent Status Bar + Job Range & ETA (clean light surface) */
      var demoLf = demoMode ? buildDemoLiveFrame(demoTick) : null;
      var effAg = demoMode ? {
        state: 'running',
        mode: 'playback',
        date: new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10),
        startTime: '06:00',
        endTime: '08:00',
        currentCam: 'FD-OD-2-7 (D16)',
        doneCams: 0,
        totalCams: 1,
        eventsFound: 3,
        device: 'CPU (ตัวอย่าง)',
        host: 'DESKTOP-OHM5NDT',
        startedAt: Date.now() - 135000,
        durationMin: 120,
        clipTime: demoLf.clipTime,
        progressPct: demoLf.progressPct,
        etaSec: demoLf.etaSec,
        frameSeq: demoLf.frameSeq,
        message: demoLf.message,
        updatedAt: Date.now()
      } : ag;
      var effOnline = demoMode ? true : agOnline;
      var effState = effAg ? String(effAg.state || '') : '';
      var agDotColor = !effAg ? '#94a3b8' : effState === 'error' ? 'var(--danger)' : effState === 'done' ? 'var(--ok)' : effOnline ? 'var(--accent)' : 'var(--warn)';
      var agTotal = effAg && effAg.totalCams ? effAg.totalCams : 18;
      var agDone = effAg ? Math.min(agTotal, Number(effAg.doneCams) || 0) : 0;
      var agPct = effAg && Number(effAg.progressPct) > 0
        ? Math.min(100, Number(effAg.progressPct))
        : (effState === 'done' ? 100 : (agTotal > 0 ? Math.round((agDone / agTotal) * 100) : 0));
      var agDurMin = effAg ? (Number(effAg.durationMin) || (effAg.mode === 'playback' ? calcRangeMinutes(effAg.startTime, effAg.endTime) : 0)) : 0;
      var agRangeTxt = '';
      if (effAg) {
        if (effAg.mode === 'playback') {
          agRangeTxt = 'ดูย้อนหลัง ' + (effAg.date ? formatThaiDate(effAg.date) + ' · ' : '') + (effAg.startTime || '06:00') + '–' + (effAg.endTime || '08:00') + ' น.' + (agDurMin ? (' (รวม ' + agDurMin + ' นาที)') : '');
        } else if (effAg.mode === 'live') {
          var stClock = effAg.startedAt ? formatTime(effAg.startedAt).slice(0, 5) : '';
          var endClock = (effAg.startedAt && agDurMin > 0) ? formatTime(effAg.startedAt + agDurMin * 60000).slice(0, 5) : '';
          agRangeTxt = agDurMin > 0
            ? ('ดูสด ' + (stClock && endClock ? (stClock + '–' + endClock + ' น. · ') : '') + 'รวม ' + agDurMin + ' นาที')
            : ('ดูสดต่อเนื่อง' + (stClock ? (' ตั้งแต่ ' + stClock + ' น.') : ''));
        } else if (effAg.mode === 'test') {
          agRangeTxt = 'โหมดดึงภาพสด 1 เฟรม';
        } else if (effState === 'standby') {
          agRangeTxt = 'สแตนด์บายพร้อมรับคำสั่งจากหน้าเว็บ (เลือกกล้องและกดสั่งงานด้านล่างได้เลย)';
        }
      }
      if (effAg && effAg.mission && MISSION_LABELS[effAg.mission]) {
        agRangeTxt += (agRangeTxt ? ' · ' : '') + 'ภารกิจ: ' + MISSION_LABELS[effAg.mission];
      }
      var agElapsedSec = (effAg && effAg.startedAt && effState === 'running') ? Math.max(0, Math.round((Date.now() - Number(effAg.startedAt)) / 1000)) : 0;
      var agEtaSec = (effAg && typeof effAg.etaSec === 'number') ? effAg.etaSec : -1;
      var agEtaTxt = effState === 'done'
        ? '✓ งานจบสมบูรณ์แล้ว'
        : (effState === 'running'
          ? (agEtaSec > 0
            ? ('เหลืออีก ~' + formatDurationThai(agEtaSec) + ' (คาดว่าจบ ~' + formatTime(Date.now() + agEtaSec * 1000).slice(0, 5) + ' น.)')
            : (effAg && effAg.mode === 'live' && agDurMin === 0 ? 'ทำงานต่อเนื่องจนกว่าจะกดหยุด' : 'กำลังคำนวณเวลาคงเหลือ…'))
          : '');
      var agTimeAgo = !effAg ? '—' : (demoMode ? 'จำลองสดทุก 2 วิ' : (agAgeSec < 60 ? ('อัปเดต ' + agAgeSec + ' วิที่แล้ว') : agAgeSec < 3600 ? ('อัปเดต ' + Math.round(agAgeSec / 60) + ' นาทีที่แล้ว') : ('อัปเดตเวลา ' + formatTime(effAg.updatedAt) + ' น.')));
      html += '<div class="scai-status-bar" style="border-left-color:' + agDotColor + ';">'
        + '<div class="scai-status-row">'
        + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">'
        + '<span style="display:inline-flex;align-items:center;gap:6px;font-weight:700;color:' + agDotColor + ';"><span style="width:9px;height:9px;border-radius:99px;background:' + agDotColor + ';"></span>'
        + escapeHtml(demoMode ? 'จำลองการทำงานสด AI (พรีวิว)' : (!effAg ? 'สถานะเครื่องกล้อง: รอเชื่อมต่อ' : effState === 'error' ? 'สถานะเครื่องกล้อง: แจ้งข้อผิดพลาด' : effState === 'done' ? 'สถานะเครื่องกล้อง: สแกนเสร็จสิ้น' : effState === 'standby' ? 'สถานะเครื่องกล้อง: ออนไลน์พร้อมรับคำสั่ง' : effState === 'installing' ? 'สถานะเครื่องกล้อง: กำลังติดตั้งไลบรารี' : effOnline ? 'สถานะเครื่องกล้อง: กำลังทำงาน' : 'สถานะเครื่องกล้อง: หยุดส่งสัญญาณ')) + '</span>'
        + '<span style="color:var(--muted);">· ' + escapeHtml(agRangeTxt || 'ยังไม่ได้รับสัญญาณจากเครื่องกล้อง (เปิด START_SOC_AI ที่เครื่องกล้องเพื่อเริ่ม)') + '</span>'
        + (effAg && effAg.currentCam ? '<span style="font-family:\'IBM Plex Mono\',monospace;font-weight:700;color:var(--accent);background:var(--panel);border:1px solid var(--line-2);padding:1px 7px;border-radius:6px;font-size:11.5px;">กล้อง: ' + escapeHtml(effAg.currentCam) + '</span>' : '')
        + '</div>'
        + '<div style="display:flex;align-items:center;gap:10px;font-size:11.5px;color:var(--muted);font-family:\'IBM Plex Mono\',monospace;">'
        + (effAg && effAg.device ? '<span>' + escapeHtml(effAg.device) + '</span>' : '')
        + (effAg && effAg.host ? '<span>PC: ' + escapeHtml(effAg.host) + (effAg.agentVersion ? (' · v' + escapeHtml(effAg.agentVersion)) : '') + '</span>' : '')
        + (effAg ? '<span><b style="color:var(--text);">' + agDone + '/' + agTotal + '</b> กล้อง · <b style="color:var(--accent);">' + agPct + '%</b></span>' : '')
        + '<span>' + escapeHtml(agTimeAgo) + '</span>'
        + '</div></div>'
        + (effAg ? '<div class="scai-prog-track"><div class="scai-prog-fill" style="width:' + agPct + '%;"></div></div>' : '')
        + (effAg && (effAg.clipTime || agEtaTxt || agElapsedSec > 0)
          ? ('<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--text);">'
            + '<div style="display:flex;flex-wrap:wrap;gap:12px;">'
            + (effAg.clipTime ? '<span>🕒 ตำแหน่งคลิปตอนนี้: <b style="font-family:\'IBM Plex Mono\',monospace;color:var(--accent);">' + escapeHtml(effAg.clipTime) + ' น.</b></span>' : '')
            + (agElapsedSec > 0 ? '<span>⏱️ ทำไปแล้ว: <b>' + escapeHtml(formatDurationThai(agElapsedSec)) + '</b></span>' : '')
            + '</div>'
            + (agEtaTxt ? '<span style="font-weight:700;color:' + (effState === 'done' ? 'var(--ok)' : 'var(--accent)') + ';">⏳ ' + escapeHtml(agEtaTxt) + '</span>' : '')
            + '</div>')
          : '')
        + (effAg && effAg.message ? '<div style="font-size:12px;color:' + (effState === 'error' ? 'var(--danger)' : 'var(--muted)') + ';font-family:\'IBM Plex Mono\',monospace;word-break:break-word;">▸ ' + escapeHtml(effAg.message) + '</div>' : '')
        + '</div>';

      html += '<div class="scai-kpis">'
        + '<button type="button" class="scai-kpi ' + (activeTab === 'all' && !activeCam ? 'is-active' : '') + '" data-scai="kpi-tab" data-tab="all" style="border-top-color:var(--accent);"><span class="scai-kpi-lbl">ตรวจจับทั้งหมด</span><span class="scai-kpi-val" style="color:var(--accent);">' + stats.total + '</span><span class="scai-kpi-sub">ยืนยันแล้ว ' + stats.verified + ' · แจ้งตรวจ ' + stats.alert + '</span></button>'
        + '<button type="button" class="scai-kpi ' + (activeTab === 'staff' ? 'is-active' : '') + '" data-scai="kpi-tab" data-tab="staff" style="border-top-color:var(--ok);"><span class="scai-kpi-lbl">ตรงทะเบียนเจ้าหน้าที่</span><span class="scai-kpi-val" style="color:var(--ok);">' + stats.staff + '</span><span class="scai-kpi-sub">จับคู่อัตโนมัติจากรายชื่อ</span></button>'
        + '<button type="button" class="scai-kpi ' + (activeTab === 'unknown' ? 'is-active' : '') + '" data-scai="kpi-tab" data-tab="unknown" style="border-top-color:var(--warn);"><span class="scai-kpi-lbl">รถภายนอก / รอตรวจ</span><span class="scai-kpi-val" style="color:var(--warn);">' + stats.unknown + '</span><span class="scai-kpi-sub">คลิกเพื่อกรองเฉพาะเคสนี้</span></button>'
        + '<button type="button" class="scai-kpi ' + (activeTab === 'dual' ? 'is-active' : '') + '" data-scai="kpi-tab" data-tab="dual" style="border-top-color:#0284c7;"><span class="scai-kpi-lbl">หลักฐานครบ 2 ช็อต</span><span class="scai-kpi-val" style="color:#0284c7;">' + stats.dual + '</span><span class="scai-kpi-sub">มีทั้งภาพรถ/ป้าย + คนลงจากรถ</span></button>'
        + '</div></section>';

      if (apiError && !demoMode) {
        html += '<div style="padding:10px 14px;border-radius:11px;border:1px solid rgba(168,128,42,0.4);background:rgba(168,128,42,0.1);color:var(--warn);font-size:12.5px;">⚠️ ' + escapeHtml(apiError) + '</div>';
      }

      /* Optional Staff Whitelist Drawer */
      if (showStaffDrawer) {
        html += '<section class="scai-drawer">'
          + '<div class="scai-panel-head">'
          + '<b>🪪 รายชื่อทะเบียนรถเจ้าหน้าที่ (จับคู่อัตโนมัติเมื่อ AI ส่งภาพเข้า)</b>'
          + '<button type="button" class="scai-btn" data-scai="toggle-staff" style="min-height:28px;padding:0 10px;">ปิด</button>'
          + '</div>'
          + '<div style="font-size:12px;color:var(--muted);">พิมพ์บรรทัดละ 1 คัน รูปแบบ: <code>ทะเบียน, ชื่อเจ้าหน้าที่, แผนก</code> (บันทึกในเครื่องนี้ทันที)</div>'
          + '<textarea data-scai="staff-textarea" rows="5" class="scai-input" style="padding:9px 11px;height:auto;font-family:\'IBM Plex Mono\',monospace;resize:vertical;" placeholder="ฉจ 8794, คุณสมชาย ใจดี, วิศวกรรม&#10;กข 1234, พญ.วิภา, OPD">' + escapeHtml(staffText) + '</textarea>'
          + '</section>';
      }

      /* Optional Python Agent Setup Drawer */
      if (showAgentDrawer) {
        var fullApiUrl = (typeof window !== 'undefined' && window.location && window.location.origin ? window.location.origin : 'https://security-ptw-dashboard.vercel.app') + apiBase;
        html += '<section class="scai-drawer">'
          + '<div class="scai-panel-head">'
          + '<b>⚙️ วิธีเชื่อมต่อเครื่องคอมกล้อง NVR6 (' + NVR_IP + ') เข้าหน้านี้</b>'
          + '<div style="display:flex;gap:6px;">'
          + '<button type="button" class="scai-btn soft" data-scai="copy-agent">📋 คัดลอกโค้ดส่งข้อมูล</button>'
          + '<button type="button" class="scai-btn" data-scai="toggle-agent" style="min-height:28px;padding:0 10px;">ปิด</button>'
          + '</div></div>'
          + '<div style="font-size:12px;color:var(--muted);">รันแอป <b>START_SOC_AI</b> บนเครื่องกล้อง (<b>0 โทเค้น</b>) ภาพหลักฐานและสถานะจะส่งขึ้นมาแสดงที่จอมอนิเตอร์ด้านล่างอัตโนมัติทุก 12 วินาที</div>'
          + '<pre class="scai-code">' + escapeHtml(buildAgentSnippet(fullApiUrl)) + '</pre>'
          + '</section>';
      }

      /* 1.5 Live Camera AI Feed + Web Remote Control (also animated in Demo Mode!) */
      var lf = demoMode ? demoLf : liveFrame;
      var lfAgeSec = lf && lf.updatedAt ? Math.max(0, Math.round((Date.now() - Number(lf.updatedAt)) / 1000)) : 999999;
      var lfAgeTxt = demoMode ? 'พรีวิวจำลองทุก 2 วิ' : (!lf ? '' : (lfAgeSec < 60 ? ('อัปเดต ' + lfAgeSec + ' วิที่แล้ว') : lfAgeSec < 3600 ? ('อัปเดต ' + Math.round(lfAgeSec / 60) + ' นาทีที่แล้ว') : ('เวลา ' + formatTime(lf.capturedAt) + ' น.')));
      var cmdAcked = !!(agentCommand && ag && ag.lastCmdId && ag.lastCmdId === agentCommand.id);
      var cmdAgeSec = agentCommand && agentCommand.createdAt ? Math.max(0, Math.round((Date.now() - Number(agentCommand.createdAt)) / 1000)) : 999999;
      var pbRangeMin = calcRangeMinutes(remoteStart, remoteEnd);
      html += '<section class="scai-panel">'
        + '<div class="scai-panel-head">'
        + '<div><b style="font-size:14.5px;color:var(--text);">📡 จอสดจากกล้อง NVR6 &amp; รีโมตสั่งงานเครื่องกล้อง</b>'
        + '<span style="font-size:12px;color:var(--muted);margin-left:8px;">' + (demoMode ? 'กำลังแสดงภาพจำลองการทำงานสดของ AI (กด "ปิดพรีวิวตัวอย่าง" เพื่อสั่งงานกล้องจริง)' : 'เห็นภาพจริงจากกล้องพร้อมกรอบ AI อัปเดตทุก ~4 วินาที พร้อมบอกช่วงเวลาและเวลาจบงาน') + '</span></div>'
        + (lf && lf.img ? '<button type="button" class="scai-btn soft" data-scai="zoom-live" style="min-height:29px;padding:0 10px;">🔍 ขยายจอสด</button>' : '')
        + '</div>'
        + '<div class="scai-live-grid">'
        + '<div class="scai-live-screen" ' + (lf && lf.img ? 'data-scai="zoom-live"' : 'style="cursor:default;"') + '>';

      if (lf && lf.img) {
        var lfHudEta = (lf.etaSec > 0) ? (' · เหลือ ~' + formatDurationThai(lf.etaSec)) : '';
        var lfHudPct = (lf.progressPct > 0) ? (' · ' + lf.progressPct + '%') : '';
        var lfHudSeq = (lf.frameSeq > 0) ? (' #' + lf.frameSeq) : '';
        html += '<img data-scai="live-img" src="' + escapeHtml(lf.img) + '" alt="ภาพสดจากกล้อง NVR6 พร้อมกรอบ AI">'
          + '<div class="scai-live-top">'
          + '<span class="scai-live-pill ok">● ' + (demoMode ? 'จำลองสด' : 'LIVE') + escapeHtml(lfHudSeq) + ' · ' + escapeHtml(lf.cam || 'NVR6') + '</span>'
          + '<span class="scai-live-pill">🚗 รถ ' + (lf.cars || 0) + ' · 🚶 คน ' + (lf.persons || 0) + '</span>'
          + '</div>'
          + '<div class="scai-screen-foot">'
          + '<span class="scai-screen-pill" data-scai="live-meta">🕒 ' + escapeHtml(lf.clipTime ? ('คลิป ' + lf.clipTime + ' น.') : (formatTime(lf.capturedAt) + ' น.')) + escapeHtml(lfHudPct + lfHudEta) + ' · ' + escapeHtml(lfAgeTxt) + '</span>'
          + '<span class="scai-screen-pill">คลิกเพื่อขยาย</span>'
          + '</div>';
      } else {
        html += '<div class="scai-live-empty">'
          + '<span style="font-size:28px;">📡</span>'
          + '<b style="color:var(--text);font-size:13.5px;">จอภาพสดจากกล้อง NVR6 (อัปเดตทุก ~4 วินาที)</b>'
          + '<span style="max-width:420px;line-height:1.5;">เปิดแอป <b>START_SOC_AI</b> ค้างไว้ที่เครื่องกล้อง แล้วเลือกช่วงเวลา·ภารกิจ·กล้องด้านขวา กด <b>▶ สั่งเครื่องกล้องเริ่มทำงาน</b> ภาพจริงพร้อมกรอบ AI จะขึ้นจอนี้ทันที</span>'
          + '<div class="scai-live-steps">'
          + '<span class="scai-live-step">① เปิดแอปที่เครื่องกล้อง</span>'
          + '<span class="scai-live-step">② ตั้งค่าภารกิจด้านขวา</span>'
          + '<span class="scai-live-step">③ กดสั่งเริ่ม — ดูผลสดที่นี่</span>'
          + '</div></div>';
      }

      html += '</div>'
        + '<div class="scai-remote-box">'
        + '<div style="display:flex;flex-direction:column;gap:10px;">'
        + '<div><div class="scai-step-head"><span class="scai-step-num">1</span><span>ช่วงเวลา &amp; แหล่งภาพ</span></div>'
        + '<div class="scai-remote-pills" style="margin-top:6px;">'
        + '<button type="button" class="scai-remote-pill ' + (remoteMode === 'playback' ? 'active' : '') + '" data-scai="remote-mode" data-mode="playback">⏪ สแกนย้อนหลัง</button>'
        + '<button type="button" class="scai-remote-pill ' + (remoteMode === 'live' ? 'active' : '') + '" data-scai="remote-mode" data-mode="live">📡 ดูสดต่อเนื่อง</button>'
        + '<button type="button" class="scai-remote-pill ' + (remoteMode === 'test' ? 'active' : '') + '" data-scai="remote-mode" data-mode="test">📸 ภาพสด 1 เฟรม</button>'
        + '</div>';

      if (remoteMode === 'playback') {
        html += '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:7px;align-items:center;">'
          + '<input type="date" data-scai="remote-date" class="scai-input" value="' + escapeHtml(remoteDate) + '" style="min-height:31px;width:136px;">'
          + '<input type="time" data-scai="remote-start" class="scai-input" value="' + escapeHtml(remoteStart) + '" style="min-height:31px;width:94px;">'
          + '<span style="font-size:12px;color:var(--muted);">ถึง</span>'
          + '<input type="time" data-scai="remote-end" class="scai-input" value="' + escapeHtml(remoteEnd) + '" style="min-height:31px;width:94px;">'
          + (pbRangeMin > 0 ? '<span style="font-size:11.5px;font-weight:700;color:var(--accent);">รวม ' + pbRangeMin + ' นาที</span>' : '')
          + '</div>'
          + '<div class="scai-shift-pills">'
          + [
              { s: '06:00', e: '08:00', l: 'เช้า 06–08' },
              { s: '08:00', e: '12:00', l: 'สาย 08–12' },
              { s: '12:00', e: '17:00', l: 'บ่าย 12–17' },
              { s: '17:00', e: '20:00', l: 'เย็น 17–20' }
            ].map(function (sh) {
              var actSh = remoteStart === sh.s && remoteEnd === sh.e;
              return '<button type="button" class="scai-shift-pill ' + (actSh ? 'active' : '') + '" data-scai="remote-shift" data-start="' + sh.s + '" data-end="' + sh.e + '">' + sh.l + '</button>';
            }).join('')
          + '</div>';
      }
      html += '</div>';

      if (remoteMode !== 'test') {
        html += '<div><div class="scai-step-head"><span class="scai-step-num">2</span><span>ภารกิจ AI (โหมดตรวจจับ)</span></div>'
          + '<div class="scai-remote-pills" style="margin-top:6px;">'
          + '<button type="button" class="scai-remote-pill ' + (remoteMission === 'plate_person' ? 'active' : '') + '" data-scai="remote-mission" data-mission="plate_person">🚗 จับทะเบียน + คนลงจากรถ</button>'
          + '<button type="button" class="scai-remote-pill ' + (remoteMission === 'plate_only' ? 'active' : '') + '" data-scai="remote-mission" data-mission="plate_only">🪪 จับป้ายทะเบียน</button>'
          + '<button type="button" class="scai-remote-pill ' + (remoteMission === 'person_only' ? 'active' : '') + '" data-scai="remote-mission" data-mission="person_only">🚶 จับบุคคล</button>'
          + '</div>';
        if (remoteMission === 'person_only') {
          html += '<div class="scai-shift-pills" style="align-items:center;">'
            + '<span style="font-size:11px;color:var(--muted);font-weight:600;">👕 สีเสื้อ:</span>'
            + ['', 'ดำ', 'ขาว', 'แดง', 'น้ำเงิน', 'เขียว', 'เหลือง'].map(function (col) {
                return '<button type="button" class="scai-shift-pill ' + (remoteTargetColor === col ? 'active' : '') + '" data-scai="remote-target-color" data-color="' + col + '">' + (col || 'ทุกสี') + '</button>';
              }).join('')
            + '</div>';
        } else {
          html += '<input type="text" data-scai="remote-target-plate" class="scai-input" value="' + escapeHtml(remoteTargetPlate) + '" placeholder="🎯 ตามหาทะเบียนเฉพาะ (ไม่บังคับ เช่น 8794)" style="margin-top:6px;width:100%;min-height:31px;font-size:12px;">';
        }
        html += '</div>';
      }

      html += '<div><div class="scai-step-head"><span class="scai-step-num">' + (remoteMode === 'test' ? '2' : '3') + '</span><span>เลือกกล้องที่ให้ AI ดู</span></div>';
      if (remoteMode !== 'test') {
        html += '<div class="scai-remote-pills" style="margin-top:6px;">'
          + '<button type="button" class="scai-remote-pill ' + (remotePreset === 'all' ? 'active' : '') + '" data-scai="remote-preset" data-preset="all">ครบ 18 กล้อง (ตามต่อเนื่อง)</button>'
          + '<button type="button" class="scai-remote-pill ' + (remotePreset === 'hybrid' ? 'active' : '') + '" data-scai="remote-preset" data-preset="hybrid">4 กล้องผสม</button>'
          + '<button type="button" class="scai-remote-pill ' + (remotePreset === 'plate' ? 'active' : '') + '" data-scai="remote-preset" data-preset="plate">3 กล้องป้าย</button>'
          + '<button type="button" class="scai-remote-pill ' + (remotePreset === 'one' ? 'active' : '') + '" data-scai="remote-preset" data-preset="one">1 กล้อง</button>'
          + '</div>';
      }
      if (remoteMode === 'test' || remotePreset === 'one') {
        html += '<select data-scai="remote-cam" class="scai-input" style="margin-top:6px;width:100%;min-height:33px;">'
          + CAMERAS.map(function (c) {
              return '<option value="' + escapeHtml(c.id) + '" ' + (remoteCam === c.id ? 'selected' : '') + '>D' + c.ch + ' · ' + escapeHtml(c.id) + ' (' + escapeHtml(c.zone) + ' · ' + escapeHtml(c.label) + ')</option>';
            }).join('')
          + '</select>';
      }
      var selCamCount = remoteMode === 'test' ? 1 : (resolveRemoteCameras(remotePreset, remoteCam).length || CAMERAS.length);
      html += '</div>'
        + '<div style="font-size:11.5px;line-height:1.5;color:var(--text);background:var(--accent-soft);border:1px solid var(--accent-line);border-radius:9px;padding:7px 10px;">'
        + escapeHtml(estimateJobTiming(remoteMode, selCamCount, pbRangeMin, remoteMission))
        + '</div></div>';

      html += '<div style="display:flex;flex-direction:column;gap:7px;padding-top:8px;border-top:1px solid var(--line);">'
        + '<div style="display:flex;flex-wrap:wrap;gap:7px;">'
        + '<button type="button" class="scai-btn primary" data-scai="remote-start-btn" style="flex:1;" ' + (cmdSending || demoMode ? 'disabled' : '') + '>'
        + (demoMode ? '🧪 กำลังแสดงพรีวิวตัวอย่าง' : (cmdSending ? '⏳ กำลังส่งคำสั่ง…' : (remoteMode === 'test' ? '📸 ดึงภาพสดจากกล้องนี้' : '▶ สั่งเครื่องกล้องเริ่มทำงาน')))
        + '</button>'
        + '<button type="button" class="scai-btn danger" data-scai="remote-stop-btn" ' + (cmdSending || demoMode ? 'disabled' : '') + '>⏹ หยุด</button>'
        + '<button type="button" class="scai-btn" data-scai="remote-update-btn" title="สั่งให้เครื่องกล้องเช็กและอัปเดตตัวรันเป็นเวอร์ชันล่าสุดอัตโนมัติ (ไม่แตะ config.json)" ' + (cmdSending || demoMode ? 'disabled' : '') + '>🔄 อัปเดต</button>'
        + '</div>'
        + '<div style="font-size:11.5px;color:var(--muted);">'
        + (demoMode
          ? '<span style="color:var(--warn);">🧪 โหมดพรีวิวจำลอง (ไม่ส่งคำสั่งไปเครื่องจริง) — กด "ปิดพรีวิวตัวอย่าง" เพื่อใช้งานจริง</span>'
          : (agentCommand && cmdAgeSec < 300
            ? (cmdAcked
              ? '<span style="color:var(--ok);font-weight:600;">✓ เครื่อง ' + escapeHtml((ag && ag.host) || 'กล้อง') + ' รับคำสั่งล่าสุดแล้ว</span>'
              : '<span style="color:var(--accent);font-weight:600;">⏳ ส่งคำสั่งแล้ว รอเครื่องกล้องรับภายใน ~12 วินาที…</span>')
            : (agOnline
              ? '<span style="color:var(--ok);">● เครื่อง ' + escapeHtml((ag && ag.host) || 'กล้อง') + ' ออนไลน์พร้อมรับคำสั่งทันที</span>'
              : '<span>💡 เปิดแอป <b>START_SOC_AI</b> ค้างไว้ที่เครื่องกล้องเพื่อให้รับคำสั่งจากเว็บได้ตลอด</span>')))
        + '</div></div></div></div>';

      /* Cooperative 18-Camera Live Relay Strip (shown when activeJourneys or AI memory is present, or in Demo Mode) */
      var liveJourneys = demoMode
        ? [
            { plate: 'ฉจ 8794', vehicleType: 'SUV', vehicleColor: 'ขาว', route: ['FD-OD-2-1', 'FD-OD-2-4', 'FD-OD-2-7'], matchScore: 93, visitCount: 5, state: 'exited' },
            { plate: 'กข 4521', vehicleType: 'เก๋ง', vehicleColor: 'เทา', route: ['FD-OD-1-1', 'FD-OD-1-4'], matchScore: 86, visitCount: 2, state: 'tracking' }
          ]
        : (ag && Array.isArray(ag.activeJourneys) ? ag.activeJourneys : []);
      var memCnt = demoMode ? 24 : Number((ag && ag.memoryCount) || 0);
      var reidName = demoMode ? 'MobileNetV3 · 0 โทเค้น' : ((ag && ag.reidBackend === 'mobilenetv3') ? 'MobileNetV3 · 0 โทเค้น' : (ag && ag.reidBackend ? 'OpenCV Re-ID · 0 โทเค้น' : ''));
      if (liveJourneys.length > 0 || memCnt > 0) {
        html += '<div class="scai-relay-bar">'
          + '<span style="font-weight:700;color:var(--accent);">🔗 ส่งต่อภาพข้ามกล้อง 18 ตัว:</span>'
          + (memCnt > 0 ? ('<span class="scai-proof-pill info">🧠 ความจำรถสะสม ' + memCnt + ' คัน' + (reidName ? (' · ' + escapeHtml(reidName)) : '') + '</span>') : '')
          + liveJourneys.slice(0, 4).map(function (j) {
              var rTxt = (Array.isArray(j.route) && j.route.length) ? j.route.map(function (cid) {
                for (var ci = 0; ci < CAMERAS.length; ci++) { if (CAMERAS[ci].id === cid) return 'D' + CAMERAS[ci].ch; }
                return cid;
              }).join('→') : (j.lastCam || '');
              return '<span class="scai-relay-chip">🚗 ' + escapeHtml(j.plate || 'กำลังติดตาม')
                + (rTxt ? (' · ' + escapeHtml(rTxt)) : '')
                + (j.matchScore ? (' · ' + j.matchScore + '%') : '')
                + '</span>';
            }).join('')
          + '</div>';
      }
      html += '</section>';

      /* 2. Dedicated Detail Monitor Screen + Case Nav + Detection Timeline */
      var selIdx = selectedEv ? visible.findIndex(function (x) { return x.id === selectedEv.id; }) : -1;
      html += '<section class="scai-panel scai-monitor-anchor">'
        + '<div class="scai-panel-head">'
        + '<div><b style="font-size:14.5px;color:var(--text);">📺 จอมอนิเตอร์ตรวจละเอียดเคส</b>'
        + '<span style="font-size:12px;color:var(--muted);margin-left:8px;">ภาพหลักฐานคู่ (ทะเบียน + คนลงจากรถ) พร้อมเส้นทางกล้องและเวลาที่พบ</span></div>'
        + (selectedEv
          ? ('<div class="scai-case-nav">'
            + (visible.length > 1
              ? ('<button type="button" class="scai-btn" data-scai="prev-ev" style="min-height:30px;padding:0 9px;" ' + (selIdx <= 0 ? 'disabled' : '') + '>◀</button>'
                + '<span style="font-size:11.5px;color:var(--muted);font-family:\'IBM Plex Mono\',monospace;padding:0 4px;">เคส ' + (selIdx + 1) + '/' + visible.length + '</span>'
                + '<button type="button" class="scai-btn" data-scai="next-ev" style="min-height:30px;padding:0 9px;" ' + (selIdx >= visible.length - 1 ? 'disabled' : '') + '>▶</button>')
              : '')
            + '<button type="button" class="scai-btn soft" data-scai="zoom-ev" data-id="' + escapeHtml(selectedEv.id) + '" style="min-height:30px;padding:0 11px;">🔍 ขยายเต็มจอ</button>'
            + '</div>')
          : '')
        + '</div>';

      if (selectedEv) {
        var isEdSel = editingId === selectedEv.id;
        var selTime = formatTime(selectedEv.capturedAt) + ' น.';
        var selDate = formatThaiDate(selectedEv.date);
        html += '<div class="scai-monitor-grid">'
          + '<div class="scai-monitor-box">'
          + '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px;font-size:12px;color:var(--muted);">'
          + '<span><b style="color:var(--text);">🕒 เวลาที่ตรวจพบ: ' + escapeHtml(selTime) + '</b> · วันที่ ' + escapeHtml(selDate) + '</span>'
          + '<span>📍 <b style="color:var(--text);">' + escapeHtml(selectedEv.zone || 'ไม่ระบุโซน') + '</b></span>'
          + '</div>'
          + '<div class="scai-monitor-screens">'
          + '<div class="scai-screen" data-scai="zoom-ev" data-id="' + escapeHtml(selectedEv.id) + '">'
          + '<span class="scai-screen-tag">จอ ① ป้ายทะเบียน · ' + escapeHtml(camWithCh(selectedEv.entryCam)) + '</span>'
          + (selectedEv.carImg ? ('<img src="' + escapeHtml(selectedEv.carImg) + '" alt="ภาพรถและป้ายทะเบียน">') : '<div class="scai-screen-empty"><span style="font-size:22px;">🚗</span><span>ยังไม่มีภาพป้ายทะเบียน</span></div>')
          + '<div class="scai-screen-foot"><span class="scai-screen-pill">🕒 ' + escapeHtml(selTime) + '</span><span class="scai-screen-pill">คลิกเพื่อขยาย</span></div>'
          + '</div>'
          + '<div class="scai-screen" data-scai="zoom-ev" data-id="' + escapeHtml(selectedEv.id) + '">'
          + '<span class="scai-screen-tag person">จอ ② คนลงจากรถ · ' + escapeHtml(camWithCh(selectedEv.parkCam)) + '</span>'
          + (selectedEv.personImg ? ('<img src="' + escapeHtml(selectedEv.personImg) + '" alt="จังหวะคนลงจากรถ">') : '<div class="scai-screen-empty"><span style="font-size:22px;">🚶</span><span>รอจับจังหวะคนลงจากรถ</span></div>')
          + '<div class="scai-screen-foot"><span class="scai-screen-pill">📍 ' + escapeHtml(selectedEv.zone || 'จุดจอด') + '</span><span class="scai-screen-pill">คลิกเพื่อขยาย</span></div>'
          + '</div></div></div>'
          + '<div class="scai-inspect">'
          + '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;">'
          + '<span class="scai-plate-badge"><span>' + escapeHtml(selectedEv.plate || 'ไม่พบป้าย') + '</span>'
          + (selectedEv.province ? ('<span class="scai-plate-prov">' + escapeHtml(selectedEv.province) + '</span>') : '')
          + '</span>'
          + (selectedEv.plateConf ? ('<span class="scai-conf">ความแม่นยำ AI ' + selectedEv.plateConf + '%</span>') : '')
          + '</div>'
          + '<div class="scai-route-pill"><span>🛣️ ' + escapeHtml(formatRoutePath(selectedEv)) + '</span><span style="color:var(--muted);font-weight:500;">· ' + escapeHtml(selectedEv.zone || 'ไม่ระบุโซน') + '</span></div>'
          + ((selectedEv.exitProof || selectedEv.matchScore || selectedEv.visitCount || selectedEv.driverMatch || selectedEv.driverOutfit)
            ? ('<div class="scai-proof-row">'
              + (selectedEv.exitProof && String(selectedEv.exitProof).indexOf('spawn_at_door') === 0 ? '<span class="scai-proof-pill ok" title="ตรวจยืนยันว่าบุคคลปรากฏตัวจากบริเวณประตูรถหลังรถเข้าจอด ไม่ใช่คนเดินผ่าน">✓ ยืนยันลงจากประตูรถคันนี้</span>' : '')
              + (selectedEv.matchScore > 0 ? ('<span class="scai-proof-pill info" title="' + escapeHtml(selectedEv.matchReason || 'จับคู่ข้ามกล้องด้วย Visual Re-ID') + '">🔗 ส่งต่อข้ามกล้อง ' + selectedEv.matchScore + '%</span>') : '')
              + (selectedEv.visitCount > 0 ? ('<span class="scai-proof-pill">🧠 จำรถคันนี้ (ครั้งที่ ' + selectedEv.visitCount + ')</span>') : '')
              + (selectedEv.driverMatch ? ('<span class="scai-proof-pill ' + (String(selectedEv.driverMatch).indexOf('ต่างจากเดิม') >= 0 ? 'warn' : 'ok') + '">👤 ' + escapeHtml(selectedEv.driverMatch) + (selectedEv.driverOutfit ? (' · ' + escapeHtml(selectedEv.driverOutfit)) : '') + '</span>') : (selectedEv.driverOutfit ? ('<span class="scai-proof-pill">👕 ' + escapeHtml(selectedEv.driverOutfit) + '</span>') : ''))
              + '</div>')
            : '')
          + (selectedEv.vehicleType || selectedEv.vehicleColor ? ('<div style="font-size:12px;color:var(--muted);">🚗 ลักษณะรถ: <b style="color:var(--text);">' + escapeHtml([selectedEv.vehicleType, selectedEv.vehicleColor].filter(Boolean).join(' สี')) + '</b></div>') : '')
          + '<div class="scai-timeline">'
          + '<div class="scai-tl-item"><span class="scai-tl-dot"></span><span class="scai-tl-title">① จุดจับป้ายทะเบียน</span><span class="scai-tl-sub">กล้อง <b style="color:var(--text);">' + escapeHtml(camWithCh(selectedEv.entryCam)) + '</b> · เวลา <b style="color:var(--text);">' + escapeHtml(selTime) + '</b> (' + escapeHtml(selDate) + ')</span></div>'
          + '<div class="scai-tl-item"><span class="scai-tl-dot ok"></span><span class="scai-tl-title">② จุดจอดรถ &amp; จังหวะลงจากรถ</span><span class="scai-tl-sub">กล้อง <b style="color:var(--text);">' + escapeHtml(camWithCh(selectedEv.parkCam)) + '</b> · โซน <b style="color:var(--text);">' + escapeHtml(selectedEv.zone || '—') + '</b> · เวลา ' + escapeHtml(selTime) + '</span></div>'
          + '<div class="scai-tl-item"><span class="scai-tl-dot ' + ((selectedEv.isStaff || selectedEv.staffName) ? 'ok' : 'warn') + '"></span><span class="scai-tl-title">③ ผลเทียบรายชื่อเจ้าหน้าที่</span><span class="scai-tl-sub">'
          + ((selectedEv.isStaff || selectedEv.staffName) ? ('<b style="color:var(--ok);">✓ ' + escapeHtml(selectedEv.staffName || 'เจ้าหน้าที่') + (selectedEv.staffDept ? (' (' + escapeHtml(selectedEv.staffDept) + ')') : '') + '</b>') : '<b style="color:var(--warn);">⚠️ ยังไม่พบในรายชื่อเจ้าหน้าที่ (รอตรวจสอบ)</b>')
          + '</span></div></div>';

        if (selectedEv.note && !isEdSel) {
          html += '<div style="font-size:12px;color:var(--muted);background:var(--panel-2);border-left:3px solid var(--accent);padding:6px 10px;border-radius:0 8px 8px 0;">💬 ' + escapeHtml(selectedEv.note) + '</div>';
        }

        if (isEdSel) {
          html += '<div style="display:flex;flex-direction:column;gap:7px;padding:10px;border-radius:10px;border:1px solid var(--accent-line);background:var(--panel-2);">'
            + '<input type="text" data-scai="edit-plate" class="scai-input" value="' + escapeHtml(editDraft.plate) + '" placeholder="เลขทะเบียนรถ">'
            + '<input type="text" data-scai="edit-staff" class="scai-input" value="' + escapeHtml(editDraft.staffName) + '" placeholder="ชื่อเจ้าหน้าที่ (ถ้ามี)">'
            + '<input type="text" data-scai="edit-note" class="scai-input" value="' + escapeHtml(editDraft.note) + '" placeholder="หมายเหตุเพิ่มเติม…">'
            + '<div style="display:flex;gap:6px;justify-content:flex-end;">'
            + '<button type="button" class="scai-btn primary" data-scai="save-edit" data-id="' + escapeHtml(selectedEv.id) + '">บันทึก</button>'
            + '<button type="button" class="scai-btn" data-scai="cancel-edit">ยกเลิก</button>'
            + '</div></div>';
        } else {
          html += '<div style="display:flex;flex-wrap:wrap;gap:6px;padding-top:6px;border-top:1px solid var(--line);">'
            + '<button type="button" class="scai-btn ' + (selectedEv.status === 'verified' ? 'ok' : '') + '" data-scai="set-status" data-id="' + escapeHtml(selectedEv.id) + '" data-status="verified" style="min-height:31px;padding:0 10px;">✓ ยืนยันถูกต้อง</button>'
            + '<button type="button" class="scai-btn ' + (selectedEv.status === 'alert' ? 'warn' : '') + '" data-scai="set-status" data-id="' + escapeHtml(selectedEv.id) + '" data-status="alert" style="min-height:31px;padding:0 10px;">⚑ แจ้งตรวจ</button>'
            + '<button type="button" class="scai-btn" data-scai="open-edit" data-id="' + escapeHtml(selectedEv.id) + '" style="min-height:31px;padding:0 10px;">✎ แก้ไข</button>'
            + (isAdmin && !demoMode ? ('<button type="button" class="scai-btn danger" data-scai="del-ev" data-id="' + escapeHtml(selectedEv.id) + '" style="min-height:31px;padding:0 10px;margin-left:auto;">ลบ</button>') : '')
            + '</div>';
        }
        html += '</div></div>';
      } else {
        html += '<div class="scai-monitor-grid">'
          + '<div class="scai-monitor-box">'
          + '<div class="scai-monitor-screens">'
          + '<div class="scai-screen" style="cursor:default;"><div class="scai-screen-empty"><span style="font-size:26px;">🚗</span><b>จอ ① รอรับภาพป้ายทะเบียน</b><span>กล้อง D1 · D10 · D11 · D16 · D27 · D30 · D31</span></div></div>'
          + '<div class="scai-screen" style="cursor:default;"><div class="scai-screen-empty"><span style="font-size:26px;">🚶</span><b>จอ ② รอรับภาพจังหวะคนลงจากรถ</b><span>กล้องลานจอดโซน 1 · โซน 2 · โซน 5</span></div></div>'
          + '</div></div>'
          + '<div class="scai-inspect">'
          + '<b style="font-size:13.5px;color:var(--text);">พร้อมแสดงผลตรวจละเอียดทันทีที่เครื่องกล้องส่งภาพเข้า</b>'
          + '<div class="scai-timeline">'
          + '<div class="scai-tl-item"><span class="scai-tl-dot"></span><span class="scai-tl-title">1. เปิดแอป START_SOC_AI ที่เครื่องกล้อง</span><span class="scai-tl-sub">กดปุ่มทดสอบ 1 กล้อง หรือสแกนย้อนหลัง 06:00–08:00</span></div>'
          + '<div class="scai-tl-item"><span class="scai-tl-dot ok"></span><span class="scai-tl-title">2. ดูสถานะและภาพเด้งเข้าจอนี้สดๆ</span><span class="scai-tl-sub">ระบบรีเฟรชอัตโนมัติทุก 12 วินาที พร้อมบอกจุดกล้องและเวลาเป๊ะ</span></div>'
          + '<div class="scai-tl-item"><span class="scai-tl-dot warn"></span><span class="scai-tl-title">3. ทดลองดูหน้าตาจอก่อนได้ทันที</span><span class="scai-tl-sub">กดปุ่มด้านล่างเพื่อพรีวิวตัวอย่างโดยไม่กระทบข้อมูลจริง</span></div>'
          + '</div>'
          + '<div style="display:flex;flex-wrap:wrap;gap:7px;">'
          + '<button type="button" class="scai-btn primary" data-scai="toggle-demo">🧪 ลองเปิดพรีวิวตัวอย่างหน้าจอ</button>'
          + '<button type="button" class="scai-btn" data-scai="import-local">📥 นำเข้าภาพ captures</button>'
          + '</div></div></div>';
      }
      html += '</section>';

      /* 3. 18-Camera Visual Map */
      html += '<section class="scai-panel">'
        + '<div class="scai-panel-head">'
        + '<div><b style="font-size:14px;color:var(--text);">📡 ผังกล้องทั้ง 18 ตัว · NVR6 (' + NVR_IP + ')</b>'
        + '<span style="font-size:12px;color:var(--muted);margin-left:8px;">คลิกชื่อกล้องเพื่อกรองดูเฉพาะภาพที่พบจากจุดนั้น</span></div>'
        + (activeCam ? ('<button type="button" class="scai-btn soft" data-scai="clear-cam" style="min-height:28px;padding:0 10px;font-size:11.5px;">✕ ล้างตัวกรองกล้อง (' + escapeHtml(camWithCh(activeCam)) + ')</button>') : '')
        + '</div>'
        + '<div class="scai-cam-groups">';

      var scanCamStr = ag && agOnline && ag.currentCam ? String(ag.currentCam) : '';
      var relayCamSet = {};
      liveJourneys.forEach(function (j) {
        (Array.isArray(j.route) ? j.route : []).forEach(function (cid) { relayCamSet[cid] = true; });
      });
      var selRouteSet = {};
      if (selectedEv) {
        if (selectedEv.entryCam) selRouteSet[selectedEv.entryCam] = true;
        if (selectedEv.parkCam) selRouteSet[selectedEv.parkCam] = true;
        (Array.isArray(selectedEv.routePath) ? selectedEv.routePath : []).forEach(function (cid) { selRouteSet[cid] = true; });
      }
      [
        { key: 'plate',  title: '🎯 จุดจับป้ายทะเบียน (3 ตัว)',       list: camByRole.plate },
        { key: 'hybrid', title: '⚡ ผสม ป้าย + จุดจอด (4 ตัว)',       list: camByRole.hybrid },
        { key: 'park',   title: '🅿️ ลานจอด & คนลงจากรถ (11 ตัว)',    list: camByRole.park }
      ].forEach(function (grp) {
        html += '<div class="scai-cam-group">'
          + '<div class="scai-cam-gtitle">' + grp.title + '</div>'
          + '<div class="scai-cam-chips">';
        grp.list.forEach(function (c) {
          var cnt = stats.byCam[c.id] || 0;
          var isAct = activeCam === c.id;
          var isSelCam = !!selRouteSet[c.id];
          var isRelay = !!relayCamSet[c.id];
          var isScan = !!(scanCamStr && scanCamStr.indexOf(c.id) >= 0);
          html += '<button type="button" class="scai-cam-chip ' + (isAct ? 'active' : '') + (isSelCam ? ' is-selected' : '') + (isRelay ? ' is-relay' : '') + (isScan ? ' is-scanning' : '') + '" data-scai="pick-cam" data-cam="' + escapeHtml(c.id) + '" title="ช่อง D' + c.ch + ' · ' + escapeHtml(c.zone) + ' · ' + escapeHtml(c.label) + (isRelay ? ' · กำลังส่งต่อรถข้ามกล้อง' : '') + '">'
            + '<span style="opacity:0.7;">D' + c.ch + '</span><span>' + escapeHtml(c.id) + '</span>'
            + (cnt ? ('<span class="scai-cam-cnt">' + cnt + '</span>') : '')
            + '</button>';
        });
        html += '</div></div>';
      });
      html += '</div></section>';

      /* 4. Filter Bar + Detailed Detection List Table (Click Row to Inspect on Monitor) */
      html += '<section class="scai-panel">'
        + '<div class="scai-panel-head">'
        + '<div style="font-weight:700;font-size:14px;color:var(--text);">📋 รายการตรวจจับละเอียด <span style="font-weight:400;color:var(--muted);font-size:12px;">(' + visible.length + ' รายการ · คลิกแถวเพื่อดูบนจอมอนิเตอร์ด้านบน)</span></div>'
        + '<div class="scai-toolbar">'
        + '<input type="text" data-scai="search-input" class="scai-input" value="' + escapeHtml(query) + '" placeholder="🔍 ค้นทะเบียน / ชื่อเจ้าหน้าที่ / กล้อง…" style="width:230px;">'
        + '<input type="date" data-scai="date-input" class="scai-input" value="' + escapeHtml(activeDate) + '" style="width:146px;">'
        + (activeDate ? '<button type="button" class="scai-btn" data-scai="clear-date" style="min-height:32px;padding:0 9px;">ทุกวัน</button>' : '')
        + '</div></div>'
        + '<div class="scai-tabs">'
        + [
            { id: 'all',      label: 'ทั้งหมด (' + stats.total + ')' },
            { id: 'staff',    label: '🪪 เจ้าหน้าที่ (' + stats.staff + ')' },
            { id: 'unknown',  label: '⚠️ รถนอก/รอตรวจ (' + stats.unknown + ')' },
            { id: 'dual',     label: '📸 ครบ 2 ช็อต (' + stats.dual + ')' },
            { id: 'verified', label: '✓ ยืนยันแล้ว (' + stats.verified + ')' },
            { id: 'alert',    label: '⚑ แจ้งตรวจ (' + stats.alert + ')' }
          ].map(function (t) {
            return '<button type="button" class="scai-tab ' + (activeTab === t.id ? 'active' : '') + '" data-scai="set-tab" data-tab="' + t.id + '">' + t.label + '</button>';
          }).join('')
        + '</div>';

      if (loading && !visible.length) {
        html += '<div class="scai-empty"><div style="font-size:22px;">📡</div><div>กำลังโหลดรายการตรวจจับจากระบบ…</div></div>';
      } else if (!visible.length) {
        html += '<div class="scai-empty">'
          + '<div style="font-size:26px;">📋</div>'
          + '<div style="font-size:13.5px;font-weight:700;color:var(--text);">ยังไม่มีรายการตรวจจับในตัวกรองนี้</div>'
          + '<div style="font-size:12px;color:var(--muted);">เมื่อ AI ตรวจพบรถและคนลงจากรถ ตารางนี้จะแสดงเวลา จุดกล้อง ทะเบียน และภาพย่อให้อัตโนมัติ</div>'
          + '</div>';
      } else {
        html += '<div class="scai-table-wrap"><table class="scai-table"><thead><tr>'
          + '<th>เวลา / วันที่</th>'
          + '<th>ทะเบียนรถ</th>'
          + '<th>จุดที่พบ (กล้อง → โซน)</th>'
          + '<th>ภาพ 2 ช็อต</th>'
          + '<th>เจ้าหน้าที่ / แผนก</th>'
          + '<th>สถานะ</th>'
          + '<th style="text-align:right;">ตรวจละเอียด</th>'
          + '</tr></thead><tbody>';
        visible.forEach(function (ev) {
          var isSelRow = selectedEv && selectedEv.id === ev.id;
          var stLabel = ev.status === 'verified' ? '✓ ยืนยันแล้ว' : ev.status === 'alert' ? '⚑ แจ้งตรวจ' : 'รอตรวจ';
          var stCls = ev.status === 'verified' ? 'staff' : ev.status === 'alert' ? 'alert' : 'unknown';
          html += '<tr class="' + (isSelRow ? 'is-active' : '') + '" data-scai="select-ev" data-id="' + escapeHtml(ev.id) + '">'
            + '<td style="white-space:nowrap;"><div style="font-weight:700;font-family:\'IBM Plex Mono\',monospace;color:var(--text);">' + escapeHtml(formatTime(ev.capturedAt)) + ' น.</div><div style="font-size:11px;color:var(--muted);">' + escapeHtml(formatThaiDate(ev.date)) + '</div></td>'
            + '<td><div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;"><span class="scai-plate-badge sm"><span>' + escapeHtml(ev.plate || 'ไม่พบป้าย') + '</span>'
            + (ev.province ? ('<span class="scai-plate-prov">' + escapeHtml(ev.province) + '</span>') : '')
            + '</span>' + (ev.plateConf ? ('<span class="scai-conf">' + ev.plateConf + '%</span>') : '') + '</div></td>'
            + '<td><div style="font-weight:600;color:var(--text);">' + escapeHtml(camWithCh(ev.entryCam)) + (ev.parkCam && ev.parkCam !== ev.entryCam ? (' → ' + escapeHtml(camWithCh(ev.parkCam))) : '') + '</div>'
            + '<div style="font-size:11.5px;color:var(--muted);">📍 ' + escapeHtml(ev.zone || '—') + (ev.vehicleType || ev.vehicleColor ? (' · ' + escapeHtml([ev.vehicleType, ev.vehicleColor].filter(Boolean).join(' สี'))) : '') + '</div></td>'
            + '<td><div class="scai-thumbs">'
            + '<span class="scai-thumb" title="ภาพป้ายทะเบียน">' + (ev.carImg ? ('<img src="' + escapeHtml(ev.carImg) + '" alt="ป้าย" loading="lazy">') : '🚗') + '</span>'
            + '<span class="scai-thumb" title="ภาพคนลงจากรถ">' + (ev.personImg ? ('<img src="' + escapeHtml(ev.personImg) + '" alt="คน" loading="lazy">') : '🚶') + '</span>'
            + '</div></td>'
            + '<td>' + ((ev.isStaff || ev.staffName) ? ('<div style="font-weight:600;color:var(--ok);">🪪 ' + escapeHtml(ev.staffName || 'เจ้าหน้าที่') + '</div>' + (ev.staffDept ? ('<div style="font-size:11px;color:var(--muted);">' + escapeHtml(ev.staffDept) + '</div>') : '')) : '<span style="color:var(--warn);font-weight:600;">⚠️ รถนอก / รอตรวจ</span>') + '</td>'
            + '<td><span class="scai-status ' + stCls + '">' + stLabel + '</span></td>'
            + '<td style="text-align:right;white-space:nowrap;"><button type="button" class="scai-btn ' + (isSelRow ? 'primary' : 'soft') + '" data-scai="select-ev-btn" data-id="' + escapeHtml(ev.id) + '" style="min-height:29px;padding:0 10px;font-size:11.5px;">' + (isSelRow ? '📺 กำลังดู' : '📺 ดูจอนี้') + '</button></td>'
            + '</tr>';
        });
        html += '</tbody></table></div>';
      }
      html += '</section>';

      /* Fullscreen Dual-Photo Lightbox Modal (Clean White Theme) */
      var activeLiveForModal = demoMode ? demoLf : liveFrame;
      if (liveLightbox && activeLiveForModal && activeLiveForModal.img) {
        html += '<div class="scai-modal-bg" data-scai="close-modal">'
          + '<div class="scai-modal" data-scai="modal-box">'
          + '<div class="scai-panel-head">'
          + '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px;">'
          + '<b style="font-size:14.5px;color:var(--accent);">📡 ภาพสดจากกล้อง NVR6 · ' + escapeHtml(activeLiveForModal.cam || '') + '</b>'
          + '<span style="font-size:12.5px;color:var(--muted);">🕒 ' + escapeHtml(activeLiveForModal.clipTime ? ('คลิป ' + activeLiveForModal.clipTime + ' น.') : (formatTime(activeLiveForModal.capturedAt) + ' น.')) + ' · 🚗 รถ ' + (activeLiveForModal.cars || 0) + ' คัน · 🚶 คน ' + (activeLiveForModal.persons || 0) + ' คน</span>'
          + '</div>'
          + '<button type="button" class="scai-btn" data-scai="close-modal">✕ ปิด</button>'
          + '</div>'
          + '<img src="' + escapeHtml(activeLiveForModal.img) + '" style="width:100%;max-height:76vh;object-fit:contain;border-radius:12px;border:1px solid var(--line-2);background:#0f172a;">'
          + '</div></div>';
      } else if (lightboxEv) {
        html += '<div class="scai-modal-bg" data-scai="close-modal">'
          + '<div class="scai-modal" data-scai="modal-box">'
          + '<div class="scai-panel-head">'
          + '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px;">'
          + '<span class="scai-plate-badge">' + escapeHtml(lightboxEv.plate || 'ไม่พบป้าย') + (lightboxEv.province ? ('<span class="scai-plate-prov">' + escapeHtml(lightboxEv.province) + '</span>') : '') + '</span>'
          + '<span style="font-size:13px;color:var(--muted);">🕒 <b style="color:var(--text);">' + escapeHtml(formatTime(lightboxEv.capturedAt)) + ' น.</b> · ' + escapeHtml(formatThaiDate(lightboxEv.date)) + ' · ' + escapeHtml(lightboxEv.zone || '') + ' · ' + escapeHtml(lightboxEv.staffName || 'ยังไม่ระบุชื่อเจ้าหน้าที่') + '</span>'
          + '</div>'
          + '<button type="button" class="scai-btn" data-scai="close-modal">✕ ปิด</button>'
          + '</div>'
          + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;">'
          + '<div style="display:flex;flex-direction:column;gap:6px;"><b style="color:var(--accent);font-size:12.5px;">① ภาพรถ &amp; ป้ายทะเบียน (' + escapeHtml(camWithCh(lightboxEv.entryCam)) + ')</b>'
          + (lightboxEv.carImg ? ('<img src="' + escapeHtml(lightboxEv.carImg) + '" style="width:100%;border-radius:12px;border:1px solid var(--line-2);">') : '<div class="scai-empty">ไม่มีภาพ</div>')
          + '</div>'
          + '<div style="display:flex;flex-direction:column;gap:6px;"><b style="color:var(--ok);font-size:12.5px;">② จุดจอด &amp; จังหวะคนลงจากรถ (' + escapeHtml(camWithCh(lightboxEv.parkCam)) + ')</b>'
          + (lightboxEv.personImg ? ('<img src="' + escapeHtml(lightboxEv.personImg) + '" style="width:100%;border-radius:12px;border:1px solid var(--line-2);">') : '<div class="scai-empty">ไม่มีภาพ</div>')
          + '</div></div>'
          + (lightboxEv.note ? ('<div style="font-size:12.5px;color:var(--muted);background:var(--panel-2);padding:8px 12px;border-radius:9px;">💬 ' + escapeHtml(lightboxEv.note) + '</div>') : '')
          + '</div></div>';
      }

      html += '</div>';
      if (prevHeight > 0) container.style.minHeight = prevHeight + 'px';
      container.innerHTML = html;
      container.style.minHeight = '';
      container.appendChild(hiddenImport);

      /* Wire DOM Events */
      function findEv(id) {
        return visible.filter(function (x) { return x.id === id; })[0] || enriched.filter(function (x) { return x.id === id; })[0];
      }

      async function patchEvent(ev, patch) {
        if (!ev) return;
        if (demoMode || ev.source === 'local-import') {
          if (demoMode) { onFlash('โหมดพรีวิวตัวอย่างไม่บันทึกลงระบบจริง'); return; }
          events = events.map(function (x) { return x.id === ev.id ? Object.assign({}, x, patch) : x; });
          render();
          return;
        }
        try {
          var res = await callApi({ action: 'update', id: ev.id, date: ev.date, patch: patch });
          if (res && res.event) {
            events = events.map(function (x) { return x.id === ev.id ? res.event : x; });
            render();
            onFlash('✓ อัปเดตรายการตรวจจับแล้ว');
          }
        } catch (err) {
          onFlash('อัปเดตไม่สำเร็จ: ' + (err && err.message ? err.message : 'error'));
        }
      }

      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="toggle-power"]'), function (b) {
        b.addEventListener('click', function () {
          systemDisabled = true;
          demoMode = false;
          editingId = '';
          lightboxEv = null;
          liveLightbox = false;
          setSystemDisabled(true);
          render();
          onFlash('⏻ ปิดระบบ SOC Vision AI บนหน้าเว็บแล้ว (หยุดเรียก API ทั้งหมด)');
        });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="toggle-demo"]'), function (b) {
        b.addEventListener('click', function () { demoMode = !demoMode; editingId = ''; render(); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="import-local"]'), function (b) {
        b.addEventListener('click', function () { hiddenImport.click(); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="toggle-staff"]'), function (b) {
        b.addEventListener('click', function () { showStaffDrawer = !showStaffDrawer; showAgentDrawer = false; render(); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="toggle-agent"]'), function (b) {
        b.addEventListener('click', function () { showAgentDrawer = !showAgentDrawer; showStaffDrawer = false; render(); });
      });
      var copyAgentBtn = container.querySelector('[data-scai="copy-agent"]');
      if (copyAgentBtn) copyAgentBtn.addEventListener('click', function () {
        var fullUrl = (window.location && window.location.origin ? window.location.origin : 'https://security-ptw-dashboard.vercel.app') + apiBase;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(buildAgentSnippet(fullUrl)).then(function () { onFlash('✓ คัดลอกโค้ด Python แล้ว'); });
        }
      });
      var exportBtn = container.querySelector('[data-scai="export-excel"]');
      if (exportBtn) exportBtn.addEventListener('click', function () { exportExcel(visible); });
      var refreshBtn = container.querySelector('[data-scai="refresh"]');
      if (refreshBtn) refreshBtn.addEventListener('click', function () { demoMode = false; loadEvents(false); });

      var staffTa = container.querySelector('[data-scai="staff-textarea"]');
      if (staffTa) staffTa.addEventListener('input', function () {
        staffText = staffTa.value;
        try { localStorage.setItem(STAFF_STORAGE_KEY, staffText); } catch (_) {}
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="pick-cam"]'), function (b) {
        b.addEventListener('click', function () {
          var id = b.getAttribute('data-cam') || '';
          activeCam = activeCam === id ? '' : id;
          render();
        });
      });
      var clearCamBtn = container.querySelector('[data-scai="clear-cam"]');
      if (clearCamBtn) clearCamBtn.addEventListener('click', function () { activeCam = ''; render(); });

      var searchIn = container.querySelector('[data-scai="search-input"]');
      if (searchIn) searchIn.addEventListener('input', function () { query = searchIn.value; render(); });
      var dateIn = container.querySelector('[data-scai="date-input"]');
      if (dateIn) dateIn.addEventListener('change', function () { activeDate = dateIn.value; if (!demoMode) loadEvents(false); else render(); });
      var clearDateBtn = container.querySelector('[data-scai="clear-date"]');
      if (clearDateBtn) clearDateBtn.addEventListener('click', function () { activeDate = ''; if (!demoMode) loadEvents(false); else render(); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="set-tab"]'), function (b) {
        b.addEventListener('click', function () { activeTab = b.getAttribute('data-tab') || 'all'; render(); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="kpi-tab"]'), function (b) {
        b.addEventListener('click', function () {
          var t = b.getAttribute('data-tab') || 'all';
          activeTab = t;
          if (t === 'all') activeCam = '';
          render();
        });
      });
      var prevEvBtn = container.querySelector('[data-scai="prev-ev"]');
      if (prevEvBtn) prevEvBtn.addEventListener('click', function () {
        if (selIdx > 0 && visible[selIdx - 1]) { selectedId = visible[selIdx - 1].id; editingId = ''; render(); }
      });
      var nextEvBtn = container.querySelector('[data-scai="next-ev"]');
      if (nextEvBtn) nextEvBtn.addEventListener('click', function () {
        if (selIdx >= 0 && selIdx < visible.length - 1 && visible[selIdx + 1]) { selectedId = visible[selIdx + 1].id; editingId = ''; render(); }
      });

      function selectEventRow(id) {
        if (!id) return;
        selectedId = id;
        editingId = '';
        render();
        var mon = container.querySelector('.scai-monitor-anchor');
        if (mon && mon.scrollIntoView) {
          try { mon.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch (_) {}
        }
      }
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="select-ev"]'), function (row) {
        row.addEventListener('click', function () { selectEventRow(row.getAttribute('data-id')); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="select-ev-btn"]'), function (btn) {
        btn.addEventListener('click', function (e) { e.stopPropagation(); selectEventRow(btn.getAttribute('data-id')); });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="remote-mode"]'), function (b) {
        b.addEventListener('click', function () { remoteMode = b.getAttribute('data-mode') || 'playback'; render(); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="remote-mission"]'), function (b) {
        b.addEventListener('click', function () { remoteMission = b.getAttribute('data-mission') || 'plate_person'; render(); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="remote-shift"]'), function (b) {
        b.addEventListener('click', function () {
          remoteStart = b.getAttribute('data-start') || '06:00';
          remoteEnd = b.getAttribute('data-end') || '08:00';
          render();
        });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="remote-target-color"]'), function (b) {
        b.addEventListener('click', function () { remoteTargetColor = b.getAttribute('data-color') || ''; render(); });
      });
      var remTargetPlateIn = container.querySelector('[data-scai="remote-target-plate"]');
      if (remTargetPlateIn) remTargetPlateIn.addEventListener('input', function () { remoteTargetPlate = remTargetPlateIn.value; });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="remote-preset"]'), function (b) {
        b.addEventListener('click', function () { remotePreset = b.getAttribute('data-preset') || 'all'; render(); });
      });
      var remCamSel = container.querySelector('[data-scai="remote-cam"]');
      if (remCamSel) remCamSel.addEventListener('change', function () { remoteCam = remCamSel.value; });
      var remDateIn = container.querySelector('[data-scai="remote-date"]');
      if (remDateIn) remDateIn.addEventListener('change', function () { remoteDate = remDateIn.value; });
      var remStartIn = container.querySelector('[data-scai="remote-start"]');
      if (remStartIn) remStartIn.addEventListener('change', function () { remoteStart = remStartIn.value; render(); });
      var remEndIn = container.querySelector('[data-scai="remote-end"]');
      if (remEndIn) remEndIn.addEventListener('change', function () { remoteEnd = remEndIn.value; render(); });
      var remStartBtn = container.querySelector('[data-scai="remote-start-btn"]');
      if (remStartBtn) remStartBtn.addEventListener('click', function () {
        if (!demoMode) sendRemoteCommand(remoteMode === 'test' ? 'snapshot' : 'start');
      });
      var remStopBtn = container.querySelector('[data-scai="remote-stop-btn"]');
      if (remStopBtn) remStopBtn.addEventListener('click', function () { if (!demoMode) sendRemoteCommand('stop'); });
      var remUpdateBtn = container.querySelector('[data-scai="remote-update-btn"]');
      if (remUpdateBtn) remUpdateBtn.addEventListener('click', function () { if (!demoMode) sendRemoteCommand('update'); });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="zoom-live"]'), function (b) {
        b.addEventListener('click', function () { if ((demoMode ? demoLf : liveFrame) && (demoMode ? demoLf : liveFrame).img) { liveLightbox = true; render(); } });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="zoom-ev"]'), function (b) {
        b.addEventListener('click', function () { lightboxEv = findEv(b.getAttribute('data-id')); render(); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="close-modal"]'), function (b) {
        b.addEventListener('click', function (e) {
          if (e.target === b || b.tagName === 'BUTTON') { lightboxEv = null; liveLightbox = false; render(); }
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="set-status"]'), function (b) {
        b.addEventListener('click', function () {
          var ev = findEv(b.getAttribute('data-id'));
          var nextSt = b.getAttribute('data-status');
          patchEvent(ev, { status: ev && ev.status === nextSt ? 'pending' : nextSt });
        });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="open-edit"]'), function (b) {
        b.addEventListener('click', function () {
          var ev = findEv(b.getAttribute('data-id'));
          if (!ev) return;
          editingId = ev.id;
          editDraft = { plate: ev.plate || '', staffName: ev.staffName || '', note: ev.note || '' };
          render();
        });
      });
      var edPlate = container.querySelector('[data-scai="edit-plate"]');
      if (edPlate) edPlate.addEventListener('input', function () { editDraft.plate = edPlate.value; });
      var edStaff = container.querySelector('[data-scai="edit-staff"]');
      if (edStaff) edStaff.addEventListener('input', function () { editDraft.staffName = edStaff.value; });
      var edNote = container.querySelector('[data-scai="edit-note"]');
      if (edNote) edNote.addEventListener('input', function () { editDraft.note = edNote.value; });

      var saveEditBtn = container.querySelector('[data-scai="save-edit"]');
      if (saveEditBtn) saveEditBtn.addEventListener('click', function () {
        var ev = findEv(saveEditBtn.getAttribute('data-id'));
        editingId = '';
        patchEvent(ev, { plate: editDraft.plate, staffName: editDraft.staffName, isStaff: !!editDraft.staffName.trim(), note: editDraft.note });
      });
      var cancelEditBtn = container.querySelector('[data-scai="cancel-edit"]');
      if (cancelEditBtn) cancelEditBtn.addEventListener('click', function () { editingId = ''; render(); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="del-ev"]'), function (b) {
        b.addEventListener('click', async function () {
          var ev = findEv(b.getAttribute('data-id'));
          if (!ev) return;
          if (ev.source === 'local-import') {
            events = events.filter(function (x) { return x.id !== ev.id; });
            render();
            return;
          }
          try {
            await callApi({ action: 'delete', id: ev.id, date: ev.date });
            events = events.filter(function (x) { return x.id !== ev.id; });
            render();
            onFlash('✓ ลบรายการตรวจจับแล้ว');
          } catch (err) {
            onFlash('ลบไม่สำเร็จ: ' + (err && err.message ? err.message : 'error'));
          }
        });
      });

      if (activeKey) {
        var restore = container.querySelector('[data-scai="' + activeKey + '"]');
        if (restore && restore.focus) {
          try { restore.focus({ preventScroll: true }); } catch (_) { restore.focus(); }
          if (activeSel && restore.setSelectionRange) {
            try { restore.setSelectionRange(activeSel.start, activeSel.end); } catch (_) {}
          }
        }
      }
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        var nowY = window.scrollY || window.pageYOffset || 0;
        if (Math.abs(nowY - prevScrollY) > 2) window.scrollTo(prevScrollX, prevScrollY);
      }
    }

    render();
    if (!systemDisabled) loadEvents(false);
    // Idle timer: lightweight live_status every 30s (auto-triggers loadEvents only when eventsFound increases)
    var pollTimer = setInterval(function () {
      if (destroyed || systemDisabled || demoMode || editingId || lightboxEv || liveLightbox) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      var st = agentStatus && agentStatus.state;
      var recentlySent = (Date.now() - lastCmdSentAt) < 45000;
      if (st !== 'running' && st !== 'installing' && !recentlySent) {
        pollLiveStatus();
      }
    }, 30000);
    var livePollTimer = setInterval(function () {
      if (destroyed || systemDisabled) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (demoMode) {
        if (!liveLightbox && !lightboxEv) {
          demoTick++;
          render();
        }
        return;
      }
      var st = agentStatus && agentStatus.state;
      var recentlySent = (Date.now() - lastCmdSentAt) < 45000;
      if (st === 'running' || st === 'installing' || recentlySent) {
        pollLiveStatus();
      }
    }, 4000);

    return {
      refresh: function () { if (!systemDisabled) loadEvents(false); },
      destroy: function () {
        destroyed = true;
        clearInterval(pollTimer);
        clearInterval(livePollTimer);
        container.innerHTML = '';
      }
    };
  }

  var api = {
    NVR_IP: NVR_IP,
    CAMERAS: CAMERAS,
    DISABLED_STORAGE_KEY: DISABLED_STORAGE_KEY,
    isSystemDisabled: isSystemDisabled,
    setSystemDisabled: setSystemDisabled,
    normalizePlate: normalizePlate,
    parseStaffLines: parseStaffLines,
    matchStaff: matchStaff,
    enrichEvents: enrichEvents,
    computeStats: computeStats,
    filterEvents: filterEvents,
    resolveRemoteCameras: resolveRemoteCameras,
    calcRangeMinutes: calcRangeMinutes,
    formatDurationThai: formatDurationThai,
    estimateJobTiming: estimateJobTiming,
    formatRoutePath: formatRoutePath,
    buildSampleEvents: buildSampleEvents,
    buildAgentSnippet: buildAgentSnippet,
    mount: mount
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SOCCctvAi = api;
})(typeof window !== 'undefined' ? window : globalThis);
