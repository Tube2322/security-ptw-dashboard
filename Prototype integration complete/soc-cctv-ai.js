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

  function makeHudPlaceholderSvg(kind, camId, plateText, timeText) {
    var isCar = kind === 'car';
    var accent = isCar ? '#06b6d4' : '#10b981';
    var label = isCar ? 'ALPR LOCK · ' + (plateText || 'DETECTING') : 'PERSON EXIT TRACKED';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">'
      + '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">'
      + '<stop offset="0%" stop-color="#07111a"/><stop offset="100%" stop-color="#0f2233"/></linearGradient>'
      + '<pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">'
      + '<path d="M 32 0 L 0 0 0 32" fill="none" stroke="rgba(6,182,212,0.12)" stroke-width="1"/></pattern></defs>'
      + '<rect width="640" height="360" fill="url(#bg)"/>'
      + '<rect width="640" height="360" fill="url(#grid)"/>'
      + '<rect x="148" y="88" width="344" height="184" rx="10" fill="rgba(6,182,212,0.06)" stroke="' + accent + '" stroke-width="2" stroke-dasharray="10 6"/>'
      + '<path d="M148 118 V88 H178 M492 118 V88 H462 M148 242 V272 H178 M492 242 V272 H462" fill="none" stroke="' + accent + '" stroke-width="4"/>'
      + '<text x="320" y="168" fill="#e2f3ff" font-family="monospace" font-size="24" font-weight="700" text-anchor="middle">' + escapeHtml(isCar ? (plateText || 'VEHICLE') : 'DRIVER EXIT') + '</text>'
      + '<text x="320" y="202" fill="' + accent + '" font-family="monospace" font-size="14" text-anchor="middle">' + escapeHtml(label) + '</text>'
      + '<text x="20" y="34" fill="#94a3b8" font-family="monospace" font-size="14">' + escapeHtml(camId + ' · ' + timeText) + '</text>'
      + '<text x="620" y="340" fill="rgba(148,163,184,0.7)" font-family="monospace" font-size="12" text-anchor="end">PREVIEW SIMULATION</text>'
      + '</svg>';
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  }

  function buildSampleEvents() {
    var now = Date.now();
    var today = new Date(now + 7 * 3600 * 1000).toISOString().slice(0, 10);
    var rows = [
      { id: 'demo_1', date: today, capturedAt: now - 4 * 60000, plate: 'ฉจ 8794', province: 'ชลบุรี', plateConf: 96, entryCam: 'FD-OD-2-7', parkCam: 'FD-OD-2-4', zone: 'ลานจอด โซน 2', vehicleType: 'SUV', vehicleColor: 'ขาว', staffName: 'พญ. ตัวอย่าง (พรีวิว)', staffDept: 'OPD', isStaff: true, status: 'verified', note: 'พรีวิวตัวอย่าง: จับป้ายที่ทางเข้าและจับจังหวะลงจากรถครบ 2 ช็อต', source: 'demo' },
      { id: 'demo_2', date: today, capturedAt: now - 16 * 60000, plate: 'กข 4521', province: 'ระยอง', plateConf: 91, entryCam: 'FD-OD-1-1', parkCam: 'FD-OD-1-6', zone: 'ลานจอด โซน 1', vehicleType: 'เก๋ง', vehicleColor: 'เทา', staffName: '', staffDept: '', isStaff: false, status: 'alert', note: 'พรีวิวตัวอย่าง: ไม่พบในทะเบียนเจ้าหน้าที่ — รอตรวจยืนยัน', source: 'demo' },
      { id: 'demo_3', date: today, capturedAt: now - 31 * 60000, plate: 'ขค 9012', province: 'ชลบุรี', plateConf: 94, entryCam: 'FD-OD-5-2', parkCam: 'FD-OD-5-5', zone: 'ลานจอด โซน 5', vehicleType: 'กระบะ', vehicleColor: 'ดำ', staffName: 'คุณสมชาย (พรีวิว)', staffDept: 'วิศวกรรม', isStaff: true, status: 'pending', note: 'พรีวิวตัวอย่าง: กล้องโซน 5 ผสมจับป้าย + จุดจอด', source: 'demo' }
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
      '# สคริปต์ส่งผลจากคอมกล้อง NVR6 (' + NVR_IP + ') ขึ้นหน้า "ฟีเจอร์CCTV" (0 โทเค้น)',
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
      '@keyframes scai-pulse { 0%,100% { box-shadow: 0 0 0 0 rgba(6,182,212,0.55); } 50% { box-shadow: 0 0 0 7px rgba(6,182,212,0); } }',
      '@keyframes scai-scan { 0% { transform: translateY(-100%); } 100% { transform: translateY(420%); } }',
      '.scai-wrap { display: flex; flex-direction: column; gap: 15px; color: var(--text); font-size: 13px; min-width: 0; }',
      '.scai-hero { position: relative; overflow: hidden; border-radius: 18px; border: 1px solid rgba(6,182,212,0.38); background: radial-gradient(circle at 85% 15%, rgba(6,182,212,0.22) 0%, transparent 45%), radial-gradient(circle at 12% 90%, rgba(16,185,129,0.16) 0%, transparent 45%), linear-gradient(135deg, #07111a 0%, #0d1926 55%, #09131d 100%); color: #e8f5ff; padding: 18px 20px; display: flex; flex-direction: column; gap: 13px; }',
      '.scai-hero::before { content: ""; position: absolute; inset: 0; background-image: linear-gradient(rgba(6,182,212,0.07) 1px, transparent 1px), linear-gradient(90deg, rgba(6,182,212,0.07) 1px, transparent 1px); background-size: 28px 28px; pointer-events: none; }',
      '.scai-hero-top { position: relative; z-index: 1; display: flex; flex-direction: column; gap: 11px; }',
      '.scai-title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }',
      '.scai-badge-live { display: inline-flex; align-items: center; gap: 7px; padding: 4px 11px; border-radius: 99px; font-family: "IBM Plex Mono", monospace; font-size: 11px; font-weight: 700; letter-spacing: 0.6px; background: rgba(6,182,212,0.16); border: 1px solid rgba(6,182,212,0.45); color: #67e8f9; }',
      '.scai-dot { width: 8px; height: 8px; border-radius: 50%; background: #22d3ee; animation: scai-pulse 1.9s infinite; }',
      '.scai-badge-live.is-demo { background: rgba(245,158,11,0.18); border-color: rgba(245,158,11,0.5); color: #fcd34d; }',
      '.scai-badge-live.is-demo .scai-dot { background: #fbbf24; }',
      '.scai-tele { font-family: "IBM Plex Mono", monospace; font-size: 11.5px; color: #94a3b8; display: flex; flex-wrap: wrap; gap: 6px 14px; margin-top: 5px; }',
      '.scai-tele b { color: #67e8f9; font-weight: 600; }',
      '.scai-actions { position: relative; z-index: 1; display: flex; flex-wrap: wrap; gap: 7px; align-items: center; }',
      '.scai-btn { min-height: 34px; padding: 0 12px; border-radius: 9px; border: 1px solid var(--line-2); background: var(--panel); color: var(--text); cursor: pointer; font-size: 12px; font-weight: 500; display: inline-flex; align-items: center; gap: 6px; transition: all 140ms ease; }',
      '.scai-btn:hover:not(:disabled) { border-color: rgba(6,182,212,0.55); transform: translateY(-1px); }',
      '.scai-btn:disabled { opacity: 0.55; cursor: not-allowed; }',
      '.scai-btn.cyber { background: rgba(6,182,212,0.14); border-color: rgba(6,182,212,0.55); color: #0891b2; font-weight: 700; }',
      '.scai-hero .scai-btn.cyber { background: rgba(6,182,212,0.18); color: #67e8f9; }',
      '.scai-btn.hero-ghost { background: rgba(15,23,42,0.65); border-color: rgba(148,163,184,0.32); color: #e2e8f0; }',
      '.scai-btn.ok { background: rgba(16,185,129,0.16); border-color: rgba(16,185,129,0.45); color: #10b981; font-weight: 600; }',
      '.scai-btn.warn { background: rgba(245,158,11,0.16); border-color: rgba(245,158,11,0.45); color: #f59e0b; font-weight: 600; }',
      '.scai-btn.danger { background: rgba(239,68,68,0.14); border-color: rgba(239,68,68,0.45); color: #ef4444; font-weight: 600; }',
      '.scai-kpis { position: relative; z-index: 1; display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }',
      '.scai-kpi { border-radius: 13px; border: 1px solid rgba(148,163,184,0.18); background: rgba(15,23,42,0.62); backdrop-filter: blur(8px); padding: 11px 14px; display: flex; flex-direction: column; gap: 3px; }',
      '.scai-kpi-lbl { font-size: 11.5px; color: #94a3b8; }',
      '.scai-kpi-val { font-family: "IBM Plex Mono", monospace; font-size: 24px; font-weight: 700; line-height: 1.15; }',
      '.scai-kpi-sub { font-size: 11px; color: #64748b; }',
      '.scai-panel { border-radius: 16px; border: 1px solid var(--line); background: var(--panel); padding: 15px 16px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }',
      '.scai-panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }',
      '.scai-cam-groups { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; }',
      '.scai-cam-group { border-radius: 12px; border: 1px solid var(--line); background: var(--bg-2); padding: 10px 11px; display: flex; flex-direction: column; gap: 8px; }',
      '.scai-cam-gtitle { font-size: 11.5px; font-weight: 700; color: var(--muted); display: flex; align-items: center; justify-content: space-between; }',
      '.scai-cam-chips { display: flex; flex-wrap: wrap; gap: 6px; }',
      '.scai-cam-chip { border: 1px solid var(--line); background: var(--panel); color: var(--text); border-radius: 8px; padding: 4px 8px; font-family: "IBM Plex Mono", monospace; font-size: 11.5px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; transition: all 120ms ease; }',
      '.scai-cam-chip:hover { border-color: rgba(6,182,212,0.6); }',
      '.scai-cam-chip.active { background: rgba(6,182,212,0.18); border-color: #06b6d4; color: #06b6d4; font-weight: 700; }',
      '.scai-cam-cnt { font-size: 10px; padding: 0 5px; border-radius: 99px; background: rgba(6,182,212,0.18); color: #06b6d4; font-weight: 700; }',
      '.scai-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }',
      '.scai-input { min-height: 35px; padding: 0 11px; border-radius: 9px; border: 1px solid var(--line); background: var(--bg-2); color: var(--text); font-size: 12.5px; }',
      '.scai-tabs { display: inline-flex; flex-wrap: wrap; gap: 5px; }',
      '.scai-tab { min-height: 32px; padding: 0 11px; border-radius: 99px; border: 1px solid var(--line); background: var(--bg-2); color: var(--muted); cursor: pointer; font-size: 12px; font-weight: 500; }',
      '.scai-tab.active { background: rgba(6,182,212,0.16); border-color: rgba(6,182,212,0.55); color: #06b6d4; font-weight: 700; }',
      '.scai-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(460px, 100%), 1fr)); gap: 13px; }',
      '.scai-card { border-radius: 16px; border: 1px solid var(--line); background: var(--bg-2); padding: 13px 14px; display: flex; flex-direction: column; gap: 11px; transition: border-color 150ms ease, box-shadow 150ms ease; }',
      '.scai-card:hover { border-color: rgba(6,182,212,0.45); box-shadow: 0 6px 22px rgba(6,182,212,0.08); }',
      '.scai-card.is-alert { border-color: rgba(245,158,11,0.55); }',
      '.scai-card.is-verified { border-color: rgba(16,185,129,0.45); }',
      '.scai-card-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }',
      '.scai-plate-badge { display: inline-flex; align-items: center; gap: 8px; padding: 5px 11px; border-radius: 10px; border: 2px solid #06b6d4; background: linear-gradient(180deg, #0b1724 0%, #102438 100%); color: #f8fafc; font-family: "IBM Plex Mono", monospace; font-size: 15px; font-weight: 700; letter-spacing: 0.8px; }',
      '.scai-plate-prov { font-family: inherit; font-size: 11px; font-weight: 500; color: #67e8f9; border-left: 1px solid rgba(103,232,249,0.3); padding-left: 7px; }',
      '.scai-conf { font-family: "IBM Plex Mono", monospace; font-size: 10.5px; padding: 2px 7px; border-radius: 99px; background: rgba(6,182,212,0.14); color: #06b6d4; font-weight: 700; }',
      '.scai-status { font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 99px; border: 1px solid var(--line); }',
      '.scai-status.staff { background: rgba(16,185,129,0.14); border-color: rgba(16,185,129,0.4); color: #10b981; }',
      '.scai-status.unknown { background: rgba(245,158,11,0.14); border-color: rgba(245,158,11,0.45); color: #f59e0b; }',
      '.scai-frames { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; }',
      '.scai-frame { position: relative; border-radius: 11px; overflow: hidden; border: 1px solid var(--line-2); background: #07111a; aspect-ratio: 16 / 9; cursor: zoom-in; }',
      '.scai-frame img { width: 100%; height: 100%; object-fit: cover; display: block; transition: transform 200ms ease; }',
      '.scai-frame:hover img { transform: scale(1.03); }',
      '.scai-frame-tag { position: absolute; left: 7px; top: 7px; font-family: "IBM Plex Mono", monospace; font-size: 10px; font-weight: 700; padding: 2px 7px; border-radius: 6px; background: rgba(7,17,26,0.82); color: #67e8f9; border: 1px solid rgba(6,182,212,0.45); }',
      '.scai-frame-tag.person { color: #6ee7b7; border-color: rgba(16,185,129,0.45); }',
      '.scai-frame-empty { width: 100%; height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; color: #64748b; font-size: 11.5px; text-align: center; padding: 8px; }',
      '.scai-meta-line { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; font-size: 12px; color: var(--muted); }',
      '.scai-card-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-top: 8px; border-top: 1px solid var(--line); }',
      '.scai-drawer { border-radius: 14px; border: 1px solid rgba(6,182,212,0.35); background: var(--bg-2); padding: 14px; display: flex; flex-direction: column; gap: 10px; }',
      '.scai-code { margin: 0; padding: 11px 12px; border-radius: 10px; background: #07111a; color: #e2f3ff; border: 1px solid rgba(6,182,212,0.25); font-family: "IBM Plex Mono", monospace; font-size: 11.5px; line-height: 1.5; overflow-x: auto; }',
      '.scai-empty { border: 1px dashed rgba(6,182,212,0.35); border-radius: 16px; padding: 34px 18px; text-align: center; background: var(--bg-2); display: flex; flex-direction: column; align-items: center; gap: 9px; }',
      '.scai-modal-bg { position: fixed; inset: 0; z-index: 9999; background: rgba(3,8,14,0.86); backdrop-filter: blur(6px); display: flex; align-items: center; justify-content: center; padding: 18px; }',
      '.scai-modal { width: min(1040px, 100%); max-height: 92vh; overflow: auto; border-radius: 18px; border: 1px solid rgba(6,182,212,0.45); background: #0b141f; color: #e8f5ff; padding: 16px 18px; display: flex; flex-direction: column; gap: 12px; }',
      '@media (max-width: 620px) { .scai-frames { grid-template-columns: 1fr; } }'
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
    var editingId = '';
    var editDraft = { plate: '', staffName: '', note: '' };
    var lightboxEv = null;
    var destroyed = false;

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
      if (destroyed) return;
      if (!silent) { loading = true; render(); }
      apiError = '';
      try {
        var data = await callApi({ action: 'list', date: activeDate });
        events = Array.isArray(data.events) ? data.events : [];
        agentStatus = data.agentStatus || null;
      } catch (err) {
        apiError = err && err.message ? err.message : 'โหลดข้อมูลไม่สำเร็จ';
      } finally {
        loading = false;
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
      wb.creator = 'SOC CCTV AI Vision'; wb.created = new Date();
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
      var activeKey = (activeEl && container.contains(activeEl)) ? activeEl.getAttribute('data-scai') : null;
      var activeSel = activeKey && typeof activeEl.selectionStart === 'number'
        ? { start: activeEl.selectionStart, end: activeEl.selectionEnd } : null;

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

      var ag = agentStatus;
      var agAgeSec = ag && ag.updatedAt ? Math.max(0, Math.round((Date.now() - Number(ag.updatedAt)) / 1000)) : 999999;
      var agOnline = !!(ag && agAgeSec < 120);
      var agState = ag ? String(ag.state || '') : '';
      var agBadgeText = demoMode
        ? 'DEMO PREVIEW · ไม่บันทึกข้อมูลจริง'
        : (agOnline
          ? (agState === 'done' ? 'AGENT READY · สแกนครบแล้ว' : agState === 'error' ? 'AGENT ERROR · ดูข้อความด้านล่าง' : agState === 'installing' ? 'AGENT INSTALLING…' : 'AI AGENT ONLINE · ' + (ag.mode === 'live' ? 'LIVE' : 'PLAYBACK'))
          : (stats.total > 0 ? 'AI FEED ACTIVE' : 'NVR6 ARMED · STANDBY'));

      /* 1. Futuristic Tactical Hero Header */
      html += '<section class="scai-hero">'
        + '<div class="scai-hero-top">'
        + '<div style="min-width:0;flex:1;">'
        + '<div class="scai-title-row">'
        + '<span style="font-size:20px;">🛰️</span>'
        + '<b style="font-size:17px;letter-spacing:-0.2px;">SOC AI Vision · ระบบตรวจจับทะเบียนรถ &amp; จังหวะลงจากรถ</b>'
        + '<span class="scai-badge-live ' + (demoMode ? 'is-demo' : '') + '"><span class="scai-dot"></span><span>'
        + escapeHtml(agBadgeText)
        + '</span></span>'
        + '</div>'
        + '<div class="scai-tele">'
        + '<span>NVR: <b>' + NVR_IP + '</b></span>'
        + '<span>CAMERAS: <b>18 CHANNELS</b> (3 ป้าย · 4 ผสม · 11 จอด)</span>'
        + '<span>ENGINE: <b>LOCAL RTSP + YOLO (0 TOKEN)</b></span>'
        + '<span>WHITELIST: <b>' + staffList.length + ' ทะเบียน</b></span>'
        + '</div></div>'
        + '<div class="scai-actions">'
        + '<button type="button" class="scai-btn cyber" data-scai="toggle-demo">' + (demoMode ? '✕ ปิดพรีวิวตัวอย่าง' : '🧪 พรีวิวตัวอย่าง UI') + '</button>'
        + '<button type="button" class="scai-btn hero-ghost" data-scai="import-local">📥 นำเข้าภาพ captures</button>'
        + '<button type="button" class="scai-btn hero-ghost" data-scai="toggle-staff">🪪 ลิสต์ทะเบียนเจ้าหน้าที่ (' + staffList.length + ')</button>'
        + '<button type="button" class="scai-btn hero-ghost" data-scai="toggle-agent">⚙️ เชื่อมต่อ Python</button>'
        + '<button type="button" class="scai-btn hero-ghost" data-scai="export-excel" ' + (!visible.length ? 'disabled' : '') + '>📊 Excel</button>'
        + '<button type="button" class="scai-btn hero-ghost" data-scai="refresh" ' + (loading ? 'disabled' : '') + '>↻ รีเฟรช</button>'
        + '</div></div>';

      /* Live Agent Telemetry Strip (always visible when not in demo mode) */
      if (!demoMode) {
        var agDotColor = !ag ? '#64748b' : agState === 'error' ? '#f87171' : agState === 'done' ? '#34d399' : agOnline ? '#22d3ee' : '#f59e0b';
        var agTotal = ag && ag.totalCams ? ag.totalCams : 18;
        var agDone = ag ? Math.min(agTotal, Number(ag.doneCams) || 0) : 0;
        var agPct = agTotal > 0 ? Math.round((agDone / agTotal) * 100) : 0;
        var agModeLabel = !ag ? 'รอเชื่อมต่อจากเครื่อง CCTV (กดเปิด START_SOC_AI)'
          : (ag.mode === 'live' ? 'โหมดดูสด 18 กล้อง' : 'โหมดย้อนหลัง ' + (ag.date ? formatThaiDate(ag.date) + ' ' : '') + (ag.startTime && ag.endTime ? (ag.startTime + '–' + ag.endTime) : ''));
        var agTimeAgo = !ag ? '' : (agAgeSec < 60 ? ('อัปเดต ' + agAgeSec + ' วิที่แล้ว') : agAgeSec < 3600 ? ('อัปเดต ' + Math.round(agAgeSec / 60) + ' นาทีที่แล้ว') : ('อัปเดต ' + formatTime(ag.updatedAt)));
        html += '<div style="margin-top:12px;padding:10px 13px;border-radius:11px;background:rgba(2,12,24,0.58);border:1px solid rgba(56,189,248,0.22);display:flex;flex-direction:column;gap:6px;position:relative;z-index:1;">'
          + '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;font-size:12px;">'
          + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">'
          + '<span style="display:inline-flex;align-items:center;gap:6px;font-weight:700;color:' + agDotColor + ';"><span style="width:8px;height:8px;border-radius:999px;background:' + agDotColor + ';box-shadow:0 0 8px ' + agDotColor + ';"></span>'
          + escapeHtml(!ag ? 'เครื่องกล้องยังไม่ส่งสถานะ' : agState === 'error' ? 'เครื่องกล้องแจ้งข้อผิดพลาด' : agState === 'done' ? 'สแกนเสร็จสมบูรณ์' : agOnline ? 'เครื่องกล้องกำลังทำงาน' : 'เครื่องกล้องหยุดส่งสัญญาณ') + '</span>'
          + '<span style="color:#cbd5e1;">· ' + escapeHtml(agModeLabel) + '</span>'
          + (ag && ag.currentCam ? '<span style="font-family:\'IBM Plex Mono\',monospace;color:#67e8f9;font-size:11.5px;">[' + escapeHtml(ag.currentCam) + ']</span>' : '')
          + '</div>'
          + '<div style="display:flex;align-items:center;gap:10px;font-size:11.5px;color:#94a3b8;font-family:\'IBM Plex Mono\',monospace;">'
          + (ag && ag.device ? '<span>' + escapeHtml(ag.device) + '</span>' : '')
          + (ag && ag.host ? '<span>PC:' + escapeHtml(ag.host) + '</span>' : '')
          + (ag ? '<span>' + agDone + '/' + agTotal + ' กล้อง</span>' : '')
          + (agTimeAgo ? '<span>' + escapeHtml(agTimeAgo) + '</span>' : '')
          + '</div></div>'
          + (ag ? '<div style="height:4px;border-radius:999px;background:rgba(148,163,184,0.18);overflow:hidden;"><div style="height:100%;width:' + agPct + '%;background:linear-gradient(90deg,#06b6d4,#10b981);transition:width .35s;"></div></div>' : '')
          + (ag && ag.message ? '<div style="font-size:11.5px;color:' + (agState === 'error' ? '#fca5a5' : '#bae6fd') + ';font-family:\'IBM Plex Mono\',monospace;word-break:break-word;">' + escapeHtml(ag.message) + '</div>' : '')
          + '</div>';
      }

      html += '<div class="scai-kpis">'
        + '<div class="scai-kpi"><span class="scai-kpi-lbl">ตรวจจับทั้งหมด</span><span class="scai-kpi-val" style="color:#38bdf8;">' + stats.total + '</span><span class="scai-kpi-sub">ยืนยันแล้ว ' + stats.verified + ' · แจ้งตรวจ ' + stats.alert + '</span></div>'
        + '<div class="scai-kpi"><span class="scai-kpi-lbl">ตรงทะเบียนเจ้าหน้าที่</span><span class="scai-kpi-val" style="color:#34d399;">' + stats.staff + '</span><span class="scai-kpi-sub">จับคู่อัตโนมัติจากลิสต์ทะเบียน</span></div>'
        + '<div class="scai-kpi"><span class="scai-kpi-lbl">รถภายนอก / รอตรวจสอบ</span><span class="scai-kpi-val" style="color:#fbbf24;">' + stats.unknown + '</span><span class="scai-kpi-sub">ยังไม่พบชื่อในทะเบียนเจ้าหน้าที่</span></div>'
        + '<div class="scai-kpi"><span class="scai-kpi-lbl">หลักฐานครบ 2 ช็อต</span><span class="scai-kpi-val" style="color:#67e8f9;">' + stats.dual + '</span><span class="scai-kpi-sub">มีทั้งภาพป้ายทะเบียน + คนลงจากรถ</span></div>'
        + '</div></section>';

      if (apiError && !demoMode) {
        html += '<div style="padding:9px 13px;border-radius:11px;border:1px solid rgba(245,158,11,0.45);background:rgba(245,158,11,0.1);color:var(--warn);font-size:12.5px;">⚠️ ' + escapeHtml(apiError) + '</div>';
      }

      /* Optional Staff Whitelist Drawer */
      if (showStaffDrawer) {
        html += '<section class="scai-drawer">'
          + '<div class="scai-panel-head">'
          + '<b>🪪 รายชื่อทะเบียนรถเจ้าหน้าที่ (จับคู่อัตโนมัติเมื่อ AI ส่งภาพเข้า)</b>'
          + '<button type="button" class="scai-btn" data-scai="toggle-staff" style="min-height:28px;padding:0 9px;">ปิด</button>'
          + '</div>'
          + '<div style="font-size:12px;color:var(--muted);">พิมพ์บรรทัดละ 1 คัน รูปแบบ: <code>ทะเบียน, ชื่อเจ้าหน้าที่, แผนก</code> (เก็บในเครื่องนี้ทันที)</div>'
          + '<textarea data-scai="staff-textarea" rows="5" class="scai-input" style="padding:9px 11px;height:auto;font-family:\'IBM Plex Mono\',monospace;resize:vertical;" placeholder="ฉจ 8794, คุณสมชาย ใจดี, วิศวกรรม&#10;กข 1234, พญ.วิภา, OPD">' + escapeHtml(staffText) + '</textarea>'
          + '</section>';
      }

      /* Optional Python Agent Setup Drawer */
      if (showAgentDrawer) {
        var fullApiUrl = (typeof window !== 'undefined' && window.location && window.location.origin ? window.location.origin : 'https://security-ptw-dashboard.vercel.app') + apiBase;
        html += '<section class="scai-drawer">'
          + '<div class="scai-panel-head">'
          + '<b>⚙️ เชื่อมต่อสคริปต์ Python RTSP (NVR6: ' + NVR_IP + ') เข้าหน้านี้</b>'
          + '<div style="display:flex;gap:6px;">'
          + '<button type="button" class="scai-btn cyber" data-scai="copy-agent">📋 คัดลอกโค้ดส่งข้อมูล</button>'
          + '<button type="button" class="scai-btn" data-scai="toggle-agent" style="min-height:28px;padding:0 9px;">ปิด</button>'
          + '</div></div>'
          + '<div style="font-size:12px;color:var(--muted);">รัน YOLO + OCR ออฟไลน์บนคอมกล้อง (<b>0 โทเค้น</b>) แล้วเรียกฟังก์ชันด้านล่างเพื่อส่งภาพรถ + จังหวะคนลงจากรถขึ้นมาแสดงแบบเรียลไทม์บนหน้านี้</div>'
          + '<pre class="scai-code">' + escapeHtml(buildAgentSnippet(fullApiUrl)) + '</pre>'
          + '</section>';
      }

      /* 2. 18-Camera Tactical Matrix */
      html += '<section class="scai-panel">'
        + '<div class="scai-panel-head">'
        + '<div><b style="font-size:14px;">📡 ผังกล้อง 18 ตัว · NVR6 (' + NVR_IP + ')</b>'
        + '<span style="font-size:11.5px;color:var(--muted);margin-left:8px;">คลิกที่ชื่อกล้องเพื่อกรองดูเฉพาะภาพที่ AI จับได้จากกล้องนั้น</span></div>'
        + (activeCam ? ('<button type="button" class="scai-btn cyber" data-scai="clear-cam" style="min-height:28px;padding:0 10px;font-size:11.5px;">✕ ล้างตัวกรองกล้อง (' + escapeHtml(activeCam) + ')</button>') : '')
        + '</div>'
        + '<div class="scai-cam-groups">';

      [
        { key: 'plate',  title: '🎯 เก็บป้ายทะเบียน (3 ตัว)',       list: camByRole.plate },
        { key: 'hybrid', title: '⚡ ผสม ป้าย + จุดจอด (4 ตัว)',      list: camByRole.hybrid },
        { key: 'park',   title: '🅿️ ลานจอด & คนลงจากรถ (11 ตัว)',   list: camByRole.park }
      ].forEach(function (grp) {
        html += '<div class="scai-cam-group">'
          + '<div class="scai-cam-gtitle"><span>' + grp.title + '</span></div>'
          + '<div class="scai-cam-chips">';
        grp.list.forEach(function (c) {
          var cnt = stats.byCam[c.id] || 0;
          var isAct = activeCam === c.id;
          html += '<button type="button" class="scai-cam-chip ' + (isAct ? 'active' : '') + '" data-scai="pick-cam" data-cam="' + escapeHtml(c.id) + '" title="ช่อง D' + c.ch + ' · ' + escapeHtml(c.label) + '">'
            + '<span style="opacity:0.65;">D' + c.ch + '</span><span>' + escapeHtml(c.id) + '</span>'
            + (cnt ? ('<span class="scai-cam-cnt">' + cnt + '</span>') : '')
            + '</button>';
        });
        html += '</div></div>';
      });
      html += '</div></section>';

      /* 3. Filter Bar + Dual-Photo Evidence Feed */
      html += '<section class="scai-panel">'
        + '<div class="scai-panel-head">'
        + '<div style="font-weight:700;font-size:14px;">🎞️ รายการตรวจจับและภาพหลักฐานจาก AI <span style="font-weight:400;color:var(--muted);font-size:12px;">(' + visible.length + ' รายการ)</span></div>'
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
        html += '<div class="scai-empty"><div style="font-size:24px;">📡</div><div>กำลังเชื่อมต่อฟีดข้อมูล AI…</div></div>';
      } else if (!visible.length) {
        html += '<div class="scai-empty">'
          + '<div style="font-size:32px;">🛰️</div>'
          + '<div style="font-size:14.5px;font-weight:700;color:var(--text);">พร้อมรับภาพตรวจจับจากกล้อง NVR6 ทั้ง 18 ตัวแล้ว</div>'
          + '<div style="font-size:12.5px;color:var(--muted);max-width:480px;line-height:1.55;">ยังไม่มีรายการตรวจจับในตัวกรองนี้ · เมื่อสคริปต์ Python รันจับรถ+คนลงจากรถ ภาพจะเด้งขึ้นมาแสดงคู่กันที่นี่ทันที หรือกด <b>"🧪 พรีวิวตัวอย่าง UI"</b> เพื่อดูหน้าตาการ์ดหลักฐาน</div>'
          + '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:4px;">'
          + '<button type="button" class="scai-btn cyber" data-scai="toggle-demo">🧪 ดูพรีวิวตัวอย่าง UI</button>'
          + '<button type="button" class="scai-btn" data-scai="import-local">📥 นำเข้าภาพ captures จากเครื่อง</button>'
          + '</div></div>';
      } else {
        html += '<div class="scai-grid">';
        visible.forEach(function (ev) {
          var isEditing = editingId === ev.id;
          var cardCls = ev.status === 'alert' ? 'is-alert' : ev.status === 'verified' ? 'is-verified' : '';
          html += '<article class="scai-card ' + cardCls + '" data-ev-id="' + escapeHtml(ev.id) + '">'
            + '<div class="scai-card-head">'
            + '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:7px;">'
            + '<span class="scai-plate-badge"><span>' + escapeHtml(ev.plate || 'ไม่พบป้าย') + '</span>'
            + (ev.province ? ('<span class="scai-plate-prov">' + escapeHtml(ev.province) + '</span>') : '')
            + '</span>'
            + (ev.plateConf ? ('<span class="scai-conf">AI ' + ev.plateConf + '%</span>') : '')
            + '</div>'
            + '<span class="scai-status ' + ((ev.isStaff || ev.staffName) ? 'staff' : 'unknown') + '">'
            + ((ev.isStaff || ev.staffName) ? ('🪪 ' + escapeHtml(ev.staffName || 'เจ้าหน้าที่') + (ev.staffDept ? (' · ' + escapeHtml(ev.staffDept)) : '')) : '⚠️ รถนอก / ยังไม่ระบุชื่อ')
            + '</span></div>';

          html += '<div class="scai-meta-line">'
            + '<span>🕒 <b style="color:var(--text);">' + escapeHtml(formatTime(ev.capturedAt)) + '</b> · ' + escapeHtml(formatThaiDate(ev.date)) + '</span>'
            + '<span>📹 ' + escapeHtml(ev.entryCam || '—') + (ev.parkCam && ev.parkCam !== ev.entryCam ? (' → ' + escapeHtml(ev.parkCam)) : '') + '</span>'
            + (ev.zone ? ('<span>📍 ' + escapeHtml(ev.zone) + '</span>') : '')
            + (ev.vehicleColor || ev.vehicleType ? ('<span>🚗 ' + escapeHtml([ev.vehicleType, ev.vehicleColor].filter(Boolean).join(' สี')) + '</span>') : '')
            + '</div>';

          /* Dual-Photo HUD Frames */
          html += '<div class="scai-frames">'
            + '<div class="scai-frame" data-scai="zoom-ev" data-id="' + escapeHtml(ev.id) + '">'
            + '<span class="scai-frame-tag">① ป้ายทะเบียน · ' + escapeHtml(ev.entryCam || 'ENTRY') + '</span>'
            + (ev.carImg ? ('<img src="' + escapeHtml(ev.carImg) + '" alt="ภาพรถและป้ายทะเบียน" loading="lazy">') : '<div class="scai-frame-empty"><span>🚗</span><span>ยังไม่มีภาพป้าย</span></div>')
            + '</div>'
            + '<div class="scai-frame" data-scai="zoom-ev" data-id="' + escapeHtml(ev.id) + '">'
            + '<span class="scai-frame-tag person">② ลงจากรถ · ' + escapeHtml(ev.parkCam || 'PARK') + '</span>'
            + (ev.personImg ? ('<img src="' + escapeHtml(ev.personImg) + '" alt="จังหวะคนลงจากรถ" loading="lazy">') : '<div class="scai-frame-empty"><span>🚶</span><span>รอจับจังหวะลงจากรถ</span></div>')
            + '</div></div>';

          if (ev.note && !isEditing) {
            html += '<div style="font-size:12px;color:var(--muted);background:var(--panel);border-left:3px solid #06b6d4;padding:5px 9px;border-radius:0 8px 8px 0;">💬 ' + escapeHtml(ev.note) + '</div>';
          }

          if (isEditing) {
            html += '<div style="display:flex;flex-direction:column;gap:7px;padding:9px;border-radius:10px;border:1px solid rgba(6,182,212,0.4);background:var(--panel);">'
              + '<div style="display:flex;flex-wrap:wrap;gap:6px;">'
              + '<input type="text" data-scai="edit-plate" class="scai-input" value="' + escapeHtml(editDraft.plate) + '" placeholder="เลขทะเบียน" style="flex:1 1 120px;">'
              + '<input type="text" data-scai="edit-staff" class="scai-input" value="' + escapeHtml(editDraft.staffName) + '" placeholder="ชื่อเจ้าหน้าที่ (ถ้ามี)" style="flex:1 1 160px;">'
              + '</div>'
              + '<input type="text" data-scai="edit-note" class="scai-input" value="' + escapeHtml(editDraft.note) + '" placeholder="หมายเหตุเพิ่มเติม…">'
              + '<div style="display:flex;gap:6px;justify-content:flex-end;">'
              + '<button type="button" class="scai-btn ok" data-scai="save-edit" data-id="' + escapeHtml(ev.id) + '">บันทึก</button>'
              + '<button type="button" class="scai-btn" data-scai="cancel-edit">ยกเลิก</button>'
              + '</div></div>';
          } else {
            html += '<div class="scai-card-foot">'
              + '<div style="display:flex;flex-wrap:wrap;gap:6px;">'
              + '<button type="button" class="scai-btn ' + (ev.status === 'verified' ? 'ok' : '') + '" data-scai="set-status" data-id="' + escapeHtml(ev.id) + '" data-status="verified" style="min-height:30px;padding:0 10px;">✓ ยืนยัน</button>'
              + '<button type="button" class="scai-btn ' + (ev.status === 'alert' ? 'warn' : '') + '" data-scai="set-status" data-id="' + escapeHtml(ev.id) + '" data-status="alert" style="min-height:30px;padding:0 10px;">⚑ แจ้งตรวจ</button>'
              + '<button type="button" class="scai-btn" data-scai="open-edit" data-id="' + escapeHtml(ev.id) + '" style="min-height:30px;padding:0 10px;">✎ แก้ทะเบียน</button>'
              + '</div>'
              + '<div style="display:flex;gap:6px;">'
              + '<button type="button" class="scai-btn" data-scai="zoom-ev" data-id="' + escapeHtml(ev.id) + '" style="min-height:30px;padding:0 10px;">🔍 ขยายภาพ</button>'
              + (isAdmin && !demoMode ? ('<button type="button" class="scai-btn danger" data-scai="del-ev" data-id="' + escapeHtml(ev.id) + '" style="min-height:30px;padding:0 9px;">ลบ</button>') : '')
              + '</div></div>';
          }
          html += '</article>';
        });
        html += '</div>';
      }
      html += '</section>';

      /* Fullscreen Dual-Photo Lightbox Modal */
      if (lightboxEv) {
        html += '<div class="scai-modal-bg" data-scai="close-modal">'
          + '<div class="scai-modal" data-scai="modal-box">'
          + '<div class="scai-panel-head">'
          + '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px;">'
          + '<span class="scai-plate-badge">' + escapeHtml(lightboxEv.plate || 'ไม่พบป้าย') + (lightboxEv.province ? ('<span class="scai-plate-prov">' + escapeHtml(lightboxEv.province) + '</span>') : '') + '</span>'
          + '<span style="font-size:13px;color:#94a3b8;">' + escapeHtml(formatThaiDate(lightboxEv.date) + ' · ' + formatTime(lightboxEv.capturedAt) + ' · ' + (lightboxEv.staffName || 'ยังไม่ระบุชื่อเจ้าหน้าที่')) + '</span>'
          + '</div>'
          + '<button type="button" class="scai-btn hero-ghost" data-scai="close-modal">✕ ปิด</button>'
          + '</div>'
          + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;">'
          + '<div style="display:flex;flex-direction:column;gap:6px;"><b style="color:#67e8f9;font-size:12.5px;">① ภาพรถ &amp; ป้ายทะเบียน (' + escapeHtml(lightboxEv.entryCam || '—') + ')</b>'
          + (lightboxEv.carImg ? ('<img src="' + escapeHtml(lightboxEv.carImg) + '" style="width:100%;border-radius:12px;border:1px solid rgba(6,182,212,0.4);">') : '<div class="scai-empty">ไม่มีภาพ</div>')
          + '</div>'
          + '<div style="display:flex;flex-direction:column;gap:6px;"><b style="color:#6ee7b7;font-size:12.5px;">② จุดจอด &amp; จังหวะคนลงจากรถ (' + escapeHtml(lightboxEv.parkCam || '—') + ')</b>'
          + (lightboxEv.personImg ? ('<img src="' + escapeHtml(lightboxEv.personImg) + '" style="width:100%;border-radius:12px;border:1px solid rgba(16,185,129,0.4);">') : '<div class="scai-empty">ไม่มีภาพ</div>')
          + '</div></div>'
          + (lightboxEv.note ? ('<div style="font-size:12.5px;color:#cbd5e1;">💬 ' + escapeHtml(lightboxEv.note) + '</div>') : '')
          + '</div></div>';
      }

      html += '</div>';
      container.innerHTML = html;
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

      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="zoom-ev"]'), function (b) {
        b.addEventListener('click', function () { lightboxEv = findEv(b.getAttribute('data-id')); render(); });
      });
      Array.prototype.forEach.call(container.querySelectorAll('[data-scai="close-modal"]'), function (b) {
        b.addEventListener('click', function (e) {
          if (e.target === b || b.tagName === 'BUTTON') { lightboxEv = null; render(); }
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
          restore.focus();
          if (activeSel && restore.setSelectionRange) {
            try { restore.setSelectionRange(activeSel.start, activeSel.end); } catch (_) {}
          }
        }
      }
    }

    render();
    loadEvents(false);
    var pollTimer = setInterval(function () {
      if (destroyed || demoMode || editingId || lightboxEv) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      loadEvents(true);
    }, 12000);

    return {
      refresh: function () { loadEvents(false); },
      destroy: function () {
        destroyed = true;
        clearInterval(pollTimer);
        container.innerHTML = '';
      }
    };
  }

  var api = {
    NVR_IP: NVR_IP,
    CAMERAS: CAMERAS,
    normalizePlate: normalizePlate,
    parseStaffLines: parseStaffLines,
    matchStaff: matchStaff,
    enrichEvents: enrichEvents,
    computeStats: computeStats,
    filterEvents: filterEvents,
    buildSampleEvents: buildSampleEvents,
    buildAgentSnippet: buildAgentSnippet,
    mount: mount
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SOCCctvAi = api;
})(typeof window !== 'undefined' ? window : globalThis);
