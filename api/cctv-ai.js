/* SOC CCTV AI Vision API — Stores AI parking/ALPR detection events + compressed evidence frames
   in private Vercel Blob under cctv-ai/events/<YYYY-MM-DD>/<id>.json (30-day retention).
   Auth: Supabase user JWT (Admin Console) OR matching x-cctv-key header (local Python RTSP agent).

   POST /api/cctv-ai
     { action: 'list',   date }               // date = 'YYYY-MM-DD' or '' (all recent, max 200)
     { action: 'ingest', event }              // create/upsert detection event
     { action: 'update', id, date, patch }    // verify/edit plate/staff/status/note
     { action: 'delete', id, date }           // remove single event */

const blob = require('@vercel/blob');

const SUPABASE_URL = 'https://mxlrxivnwtxtiloifksr.supabase.co';
const PUBLISHABLE = 'sb_publishable_9_W9xONvn3Gw89F4V_QPZw_mOmoGIF2';
const PREFIX = 'cctv-ai/events/';
const AGENT_STATUS_PATH = 'cctv-ai/agent-status.json';
const AGENT_CMD_PATH = 'cctv-ai/agent-cmd.json';
const AGENT_FRAME_PATH = 'cctv-ai/agent-frame.json';
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_IMG_CHARS = 450 * 1024; /* ~330 KB JPEG base64 cap per frame */

function sanitizeDate(raw) {
  const s = String(raw || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function sanitizeId(raw) {
  const s = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
  return s || ('ev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6));
}

function cleanStr(raw, max) {
  return String(raw == null ? '' : raw).trim().slice(0, max || 120);
}

function cleanImg(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!s.startsWith('data:image/') && !s.startsWith('https://')) return '';
  return s.length <= MAX_IMG_CHARS ? s : '';
}

function cleanCameras(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const c = String(item || '').trim().toUpperCase();
    if (/^FD-OD-\d+-\d+$/.test(c) && !out.includes(c)) out.push(c);
    if (out.length >= 18) break;
  }
  return out;
}

function cleanJourneys(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    out.push({
      vehicleKey: cleanStr(item.vehicleKey, 48),
      plate: cleanStr(item.plate, 32),
      vehicleType: cleanStr(item.vehicleType, 24),
      vehicleColor: cleanStr(item.vehicleColor, 24),
      lastCam: cleanStr(item.lastCam, 32),
      zone: cleanStr(item.zone, 40),
      route: cleanCameras(item.route),
      matchScore: Math.max(0, Math.min(100, Math.round(Number(item.matchScore) || 0))),
      visitCount: Math.max(0, Math.min(99999, Math.round(Number(item.visitCount) || 0))),
      state: cleanStr(item.state || 'tracking', 24),
      updatedAt: Number(item.updatedAt) || 0
    });
    if (out.length >= 8) break;
  }
  return out;
}

function normalizeCommand(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const op = ['start', 'stop', 'snapshot', 'update'].includes(c.op) ? c.op : 'start';
  const mode = ['live', 'playback', 'test'].includes(c.mode) ? c.mode : 'live';
  const mission = ['plate_person', 'plate_only', 'person_only'].includes(c.mission) ? c.mission : 'plate_person';
  const workers = Math.max(1, Math.min(6, Math.round(Number(c.workers) || 2)));
  const durationMin = Math.max(0, Math.min(720, Math.round(Number(c.durationMin) || 0)));
  return {
    id: sanitizeId(c.id || ('cmd_' + Date.now().toString(36))),
    op,
    mode,
    mission,
    date: sanitizeDate(c.date) || '',
    startTime: cleanStr(c.startTime, 12),
    endTime: cleanStr(c.endTime, 12),
    cameras: cleanCameras(c.cameras),
    workers,
    durationMin,
    targetPlate: cleanStr(c.targetPlate, 32),
    targetColor: cleanStr(c.targetColor, 20),
    createdAt: Date.now()
  };
}

function normalizeEvent(raw) {
  const e = raw && typeof raw === 'object' ? raw : {};
  const capturedAt = Number(e.capturedAt) || Date.now();
  const isoDate = sanitizeDate(e.date) || new Date(capturedAt + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const status = ['pending', 'verified', 'alert', 'ignored'].includes(e.status) ? e.status : 'pending';
  return {
    id: sanitizeId(e.id),
    date: isoDate,
    capturedAt,
    plate: cleanStr(e.plate, 32),
    province: cleanStr(e.province, 40),
    plateConf: Math.max(0, Math.min(100, Math.round(Number(e.plateConf) || 0))),
    entryCam: cleanStr(e.entryCam || e.cameraId, 32),
    parkCam: cleanStr(e.parkCam, 32),
    zone: cleanStr(e.zone, 40),
    vehicleType: cleanStr(e.vehicleType || 'รถยนต์', 24),
    vehicleColor: cleanStr(e.vehicleColor, 24),
    routePath: cleanCameras(e.routePath),
    matchScore: Math.max(0, Math.min(100, Math.round(Number(e.matchScore) || 0))),
    matchReason: cleanStr(e.matchReason, 120),
    exitProof: cleanStr(e.exitProof, 40),
    visitCount: Math.max(0, Math.min(99999, Math.round(Number(e.visitCount) || 0))),
    driverMatch: cleanStr(e.driverMatch, 80),
    driverOutfit: cleanStr(e.driverOutfit, 80),
    staffName: cleanStr(e.staffName, 80),
    staffDept: cleanStr(e.staffDept, 60),
    isStaff: !!e.isStaff || !!cleanStr(e.staffName, 80),
    status,
    note: cleanStr(e.note, 240),
    carImg: cleanImg(e.carImg),
    personImg: cleanImg(e.personImg),
    source: cleanStr(e.source || 'rtsp-agent', 32)
  };
}

const USER_CACHE = new Map();
const USER_CACHE_TTL_MS = 60 * 1000;

function clearUserCache() {
  USER_CACHE.clear();
}

async function verifySupabaseUser(authHeader) {
  const m = /^Bearer\s+(.+)$/i.exec(String(authHeader || '').trim());
  if (!m) return null;
  const jwt = m[1];
  const now = Date.now();
  const cached = USER_CACHE.get(jwt);
  if (cached && cached.expiresAt > now) return cached.user;
  try {
    const res = await fetch(SUPABASE_URL + '/auth/v1/user', {
      headers: { apikey: PUBLISHABLE, Authorization: 'Bearer ' + jwt },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return null;
    const user = await res.json().catch(() => null);
    if (user && user.id) {
      if (USER_CACHE.size >= 200) {
        const firstKey = USER_CACHE.keys().next().value;
        if (firstKey !== undefined) USER_CACHE.delete(firstKey);
      }
      USER_CACHE.set(jwt, { user, expiresAt: now + USER_CACHE_TTL_MS });
      return user;
    }
    return null;
  } catch (_) {
    return null;
  }
}

async function authorize(headers, env, deps) {
  const e = env || process.env;
  const key = e.CCTV_AI_KEY;
  const sentKey = headers && (headers['x-cctv-key'] || headers['X-Cctv-Key']);
  if (key && sentKey && String(sentKey) === String(key)) {
    return { kind: 'agent' };
  }
  const verifyFn = (deps && deps.verifyUser) || verifySupabaseUser;
  const user = await verifyFn(headers && (headers.authorization || headers.Authorization));
  if (user) return { kind: 'user', user };
  return null;
}

async function readBlobJson(pathname, token, deps) {
  const getFn = (deps && deps.get) || blob.get;
  try {
    const res = await getFn(pathname, { access: 'private', useCache: false, token });
    if (!res || (res.statusCode && res.statusCode !== 200)) return null;
    const text = typeof res.text === 'string' ? res.text : (res.stream ? await new Response(res.stream).text() : '');
    return JSON.parse(text || 'null');
  } catch (_) {
    return null;
  }
}

async function handleAction(body, headers, env, deps) {
  const e = env || process.env;
  const token = e.BLOB_READ_WRITE_TOKEN;
  if (!token) {
    return { status: 503, body: { error: 'ยังไม่ได้เชื่อมต่อพื้นที่จัดเก็บ (Vercel Blob)' } };
  }

  const auth = await authorize(headers, e, deps);
  if (!auth) {
    return { status: 401, body: { error: 'ต้องเข้าสู่ระบบ Admin Console หรือส่ง x-cctv-key ที่ถูกต้อง' } };
  }

  const listFn = (deps && deps.list) || blob.list;
  const putFn = (deps && deps.put) || blob.put;
  const delFn = (deps && deps.del) || blob.del;
  const action = String((body && body.action) || '');

  if (action === 'list') {
    const date = sanitizeDate(body && body.date);
    const prefix = date ? (PREFIX + date + '/') : PREFIX;
    const blobs = [];
    let cursor;
    do {
      const page = await listFn({ prefix, limit: 100, cursor, token });
      if (Array.isArray(page.blobs)) blobs.push(...page.blobs);
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor && blobs.length < 200);

    const now = Date.now();
    const expiredUrls = [];
    const live = [];
    for (const b of blobs) {
      const upMs = b.uploadedAt ? new Date(b.uploadedAt).getTime() : now;
      if (now - upMs > RETENTION_MS) {
        expiredUrls.push(b.url);
        continue;
      }
      live.push(b);
    }
    if (expiredUrls.length) {
      await delFn(expiredUrls, { token }).catch(() => {});
    }

    live.sort((a, b) => new Date(b.uploadedAt || 0).getTime() - new Date(a.uploadedAt || 0).getTime());
    const slice = live.slice(0, 120);
    const [eventsRaw, agentStatus, agentCommand, liveFrame] = await Promise.all([
      Promise.all(slice.map((b) => readBlobJson(b.pathname, token, deps))),
      readBlobJson(AGENT_STATUS_PATH, token, deps),
      readBlobJson(AGENT_CMD_PATH, token, deps),
      readBlobJson(AGENT_FRAME_PATH, token, deps)
    ]);
    const events = eventsRaw.filter(Boolean);
    events.sort((a, b) => (Number(b.capturedAt) || 0) - (Number(a.capturedAt) || 0));
    return {
      status: 200,
      body: {
        ok: true,
        events,
        count: events.length,
        agentStatus: agentStatus || null,
        agentCommand: agentCommand || null,
        liveFrame: liveFrame || null
      }
    };
  }

  if (action === 'live_status') {
    const [agentStatus, agentCommand, liveFrame] = await Promise.all([
      readBlobJson(AGENT_STATUS_PATH, token, deps),
      readBlobJson(AGENT_CMD_PATH, token, deps),
      readBlobJson(AGENT_FRAME_PATH, token, deps)
    ]);
    return {
      status: 200,
      body: {
        ok: true,
        agentStatus: agentStatus || null,
        agentCommand: agentCommand || null,
        liveFrame: liveFrame || null
      }
    };
  }

  if (action === 'heartbeat') {
    const s = body && body.status && typeof body.status === 'object' ? body.status : (body || {});
    const etaSec = (s.etaSec === undefined || s.etaSec === null || s.etaSec === '') ? -1 : Math.max(-1, Math.round(Number(s.etaSec)));
    const progressPct = Math.max(0, Math.min(100, Math.round(Number(s.progressPct) || 0)));
    const clipTime = cleanStr(s.clipTime, 16);
    const frameSeq = Math.max(0, Math.round(Number(s.frameSeq) || 0));
    const agentStatus = {
      state: cleanStr(s.state || 'running', 24),
      mode: cleanStr(s.mode, 24),
      date: sanitizeDate(s.date) || '',
      mission: ['plate_person', 'plate_only', 'person_only'].includes(s.mission) ? s.mission : '',
      startTime: cleanStr(s.startTime, 12),
      endTime: cleanStr(s.endTime, 12),
      currentCam: cleanStr(s.currentCam, 48),
      doneCams: Math.max(0, Math.min(99, Math.round(Number(s.doneCams) || 0))),
      totalCams: Math.max(0, Math.min(99, Math.round(Number(s.totalCams) || 18))),
      eventsFound: Math.max(0, Math.round(Number(s.eventsFound) || 0)),
      device: cleanStr(s.device, 32),
      host: cleanStr(s.host, 48),
      agentVersion: cleanStr(s.agentVersion, 16),
      message: cleanStr(s.message, 220),
      lastCmdId: cleanStr(s.lastCmdId, 48),
      cameras: cleanCameras(s.cameras),
      startedAt: Number(s.startedAt) || 0,
      durationMin: Math.max(0, Math.min(1440, Math.round(Number(s.durationMin) || 0))),
      clipTime,
      progressPct,
      etaSec,
      frameSeq,
      memoryCount: Math.max(0, Math.round(Number(s.memoryCount) || 0)),
      reidBackend: cleanStr(s.reidBackend, 32),
      activeJourneys: cleanJourneys(s.activeJourneys),
      updatedAt: Date.now()
    };
    const writes = [
      putFn(AGENT_STATUS_PATH, JSON.stringify(agentStatus), {
        access: 'private',
        allowOverwrite: true,
        addRandomSuffix: false,
        contentType: 'application/json',
        token
      })
    ];
    let liveFrame = null;
    const previewImg = cleanImg(s.previewImg);
    if (previewImg) {
      liveFrame = {
        img: previewImg,
        cam: cleanStr(s.previewCam || s.currentCam, 48),
        mode: cleanStr(s.mode, 24),
        capturedAt: Number(s.previewAt) || Date.now(),
        cars: Math.max(0, Math.round(Number(s.cars) || 0)),
        persons: Math.max(0, Math.round(Number(s.persons) || 0)),
        clipTime,
        progressPct,
        etaSec,
        frameSeq,
        message: cleanStr(s.message, 180),
        updatedAt: Date.now()
      };
      writes.push(
        putFn(AGENT_FRAME_PATH, JSON.stringify(liveFrame), {
          access: 'private',
          allowOverwrite: true,
          addRandomSuffix: false,
          contentType: 'application/json',
          token
        })
      );
    }
    await Promise.all(writes);
    return { status: 200, body: { ok: true, agentStatus, liveFrame } };
  }

  if (action === 'command') {
    if (auth.kind !== 'user') {
      return { status: 403, body: { error: 'เฉพาะผู้ใช้ Admin Console เท่านั้นที่สั่งงานเครื่องกล้องได้' } };
    }
    const command = normalizeCommand(body && body.command);
    await putFn(AGENT_CMD_PATH, JSON.stringify(command), {
      access: 'private',
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: 'application/json',
      token
    });
    return { status: 200, body: { ok: true, command } };
  }

  if (action === 'poll_command') {
    const command = await readBlobJson(AGENT_CMD_PATH, token, deps);
    return { status: 200, body: { ok: true, command: command || null } };
  }

  if (action === 'ingest') {
    const ev = normalizeEvent(body && body.event);
    const pathname = PREFIX + ev.date + '/' + ev.id + '.json';
    await putFn(pathname, JSON.stringify(ev), {
      access: 'private',
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: 'application/json',
      token
    });
    return { status: 200, body: { ok: true, event: ev, pathname } };
  }

  if (action === 'update') {
    const id = sanitizeId(body && body.id);
    const date = sanitizeDate(body && body.date);
    if (!id || !date) return { status: 400, body: { error: 'ต้องระบุ id และ date ให้ถูกต้อง' } };
    const pathname = PREFIX + date + '/' + id + '.json';
    const cur = await readBlobJson(pathname, token, deps);
    if (!cur) return { status: 404, body: { error: 'ไม่พบรายการตรวจจับนี้' } };
    const patch = body && body.patch && typeof body.patch === 'object' ? body.patch : {};
    const next = normalizeEvent(Object.assign({}, cur, patch, { id: cur.id, date: cur.date, capturedAt: cur.capturedAt }));
    await putFn(pathname, JSON.stringify(next), {
      access: 'private',
      allowOverwrite: true,
      addRandomSuffix: false,
      contentType: 'application/json',
      token
    });
    return { status: 200, body: { ok: true, event: next } };
  }

  if (action === 'delete') {
    const id = sanitizeId(body && body.id);
    const date = sanitizeDate(body && body.date);
    if (!id || !date) return { status: 400, body: { error: 'ต้องระบุ id และ date ให้ถูกต้อง' } };
    const pathname = PREFIX + date + '/' + id + '.json';
    const page = await listFn({ prefix: pathname, limit: 5, token });
    const urls = (page.blobs || []).filter((b) => b.pathname === pathname).map((b) => b.url);
    if (urls.length) await delFn(urls, { token });
    return { status: 200, body: { ok: true, deleted: urls.length } };
  }

  return { status: 400, body: { error: 'ไม่รู้จักคำสั่ง: ' + action } };
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const out = await handleAction(body, req.headers || {}, process.env);
    res.status(out.status).json(out.body);
  } catch (err) {
    res.status(500).json({ error: err && err.message ? err.message : 'Server error' });
  }
};

module.exports.handleAction = handleAction;
module.exports.normalizeEvent = normalizeEvent;
module.exports.clearUserCache = clearUserCache;
