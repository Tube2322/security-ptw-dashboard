/* SOC Drop — Temporary Cloud Intermediary API backed by private Vercel Blob (Singapore sin1).
   Files live ONLY until the receiver clicks "จบงาน (ลบไฟล์ออก)" (or auto-expire after 24 hours).
   Zero database tables, zero Supabase egress for file bytes, max 1 GB per file.

   POST /api/drop
     { action: 'list',         room }
     { action: 'upload-token', room, filename, size, contentType, uploader, note, group }
     { action: 'download-url', room, pathname }
     { action: 'set-group',    room, pathnames, group }
     { action: 'finish',       room, pathname }
     { action: 'finish-many',  room, pathnames }
     { action: 'finish-all',   room }

   Access control:
     - room === 'TEAM' requires a valid Supabase user JWT in Authorization: Bearer <token>
     - 4..16 char room code (e.g. 6-digit PIN) scopes access strictly to drop/room-<CODE>/ */

const crypto = require('node:crypto');
const blob = require('@vercel/blob');
const blobClient = require('@vercel/blob/client');

const SUPABASE_URL = 'https://mxlrxivnwtxtiloifksr.supabase.co';
const PUBLISHABLE = 'sb_publishable_9_W9xONvn3Gw89F4V_QPZw_mOmoGIF2';

const MAX_FILE_BYTES = 1024 * 1024 * 1024; /* 1 GB hard cap per file */
const CF_KV_MAX_FILE_BYTES = 24 * 1024 * 1024; /* 24 MB cap for Cloudflare KV backup */
const EXPIRE_MS = 24 * 60 * 60 * 1000;     /* 24-hour safety auto-cleanup */
const BLOB_API_URL = 'https://vercel.com/api/blob';
const BLOB_API_VERSION = '13';
const GROUPS_FILE = '_groups.json';
const DROP_TABLE = 'soc_drop_files';

function sanitizeRoom(raw) {
  return String(raw == null ? '' : raw)
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '')
    .slice(0, 16);
}

function roomPrefix(room) {
  const code = sanitizeRoom(room);
  if (!code) return null;
  if (code === 'TEAM') return 'drop/team/';
  if (code.length < 4) return null;
  return 'drop/room-' + code + '/';
}

function safeFilename(raw) {
  const cleaned = String(raw || 'file')
    .replace(/[\\/\x00-\x1f:*?"<>|]/g, '_')
    .replace(/\.{2,}/g, '.')
    .trim()
    .slice(0, 140);
  return cleaned || 'file';
}

function cleanGroupName(raw) {
  return String(raw == null ? '' : raw).trim().slice(0, 80);
}

function encodeMeta(uploader, note, group) {
  const obj = {};
  const by = String(uploader || '').trim().slice(0, 40);
  const nt = String(note || '').trim().slice(0, 100);
  const gr = cleanGroupName(group);
  if (by) obj.by = by;
  if (nt) obj.n = nt;
  if (gr) obj.g = gr;
  const raw = JSON.stringify(obj);
  return Buffer.from(raw, 'utf8').toString('base64url');
}

function decodeMeta(b64) {
  if (!b64) return { uploader: '', note: '', group: '' };
  try {
    const obj = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    return {
      uploader: typeof obj.by === 'string' ? obj.by : '',
      note: typeof obj.n === 'string' ? obj.n : '',
      group: typeof obj.g === 'string' ? obj.g : ''
    };
  } catch (_) {
    return { uploader: '', note: '', group: '' };
  }
}

function buildPathname(prefix, filename, uploader, note, nowMs, randId, group) {
  const ts = nowMs || Date.now();
  const id = randId || Math.random().toString(36).slice(2, 8);
  const meta = encodeMeta(uploader, note, group);
  return prefix + ts + '_' + id + '__' + meta + '/' + safeFilename(filename);
}

function parsePathname(pathname) {
  const parts = String(pathname || '').split('/');
  /* expected: ['drop', 'team'|'room-XXXXXX', '<ts>_<id>__<meta>', '<filename>'] */
  if (parts.length < 4 || parts[0] !== 'drop') return null;
  const folder = parts[2] || '';
  const name = parts.slice(3).join('/');
  const sep = folder.indexOf('__');
  const head = sep >= 0 ? folder.slice(0, sep) : folder;
  const metaB64 = sep >= 0 ? folder.slice(sep + 2) : '';
  const us = head.indexOf('_');
  const ts = us >= 0 ? Number(head.slice(0, us)) : 0;
  const id = us >= 0 ? head.slice(us + 1) : head;
  const meta = decodeMeta(metaB64);
  return {
    id: id || folder,
    createdAt: Number.isFinite(ts) && ts > 0 ? ts : 0,
    name: name || 'file',
    uploader: meta.uploader,
    note: meta.note,
    group: meta.group
  };
}

function parseStoreId(token) {
  const parts = String(token || '').split('_');
  return parts[3] || '';
}

function signDownloadTicket(pathname, filename, secret, validUntil) {
  const payloadB64 = Buffer.from(JSON.stringify({
    p: pathname,
    n: filename || 'file',
    exp: validUntil
  }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return payloadB64 + '.' + sig;
}

async function verifySupabaseUser(authHeader) {
  const m = /^Bearer\s+(.+)$/i.exec(String(authHeader || '').trim());
  if (!m) return null;
  try {
    const res = await fetch(SUPABASE_URL + '/auth/v1/user', {
      headers: {
        apikey: PUBLISHABLE,
        Authorization: 'Bearer ' + m[1]
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return null;
    const user = await res.json().catch(() => null);
    return user && user.id ? user : null;
  } catch (_) {
    return null;
  }
}

async function listAllUnder(prefix, token, deps) {
  const listFn = (deps && deps.list) || blob.list;
  const out = [];
  let cursor;
  do {
    const page = await listFn({ prefix, limit: 100, cursor, token });
    if (Array.isArray(page.blobs)) out.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor && out.length < 300);
  return out;
}

async function readGroupsManifest(manifestPath, token, deps) {
  const getFn = (deps && deps.get) || blob.get;
  if (!getFn) return {};
  try {
    const res = await getFn(manifestPath, { access: 'private', useCache: false, token });
    if (!res || (res.statusCode && res.statusCode !== 200)) return {};
    let text = '';
    if (typeof res.text === 'string') {
      text = res.text;
    } else if (res.stream) {
      text = await new Response(res.stream).text();
    }
    const obj = JSON.parse(text || '{}');
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch (_) {
    return {};
  }
}

async function writeGroupsManifest(manifestPath, map, existingUrl, token, deps) {
  const putFn = (deps && deps.put) || blob.put;
  const delFn = (deps && deps.del) || blob.del;
  if (!Object.keys(map).length) {
    if (existingUrl) await delFn([existingUrl], { token }).catch(() => {});
    return;
  }
  await putFn(manifestPath, JSON.stringify(map), {
    access: 'private',
    allowOverwrite: true,
    addRandomSuffix: false,
    contentType: 'application/json',
    token
  });
}

async function forwardToCfDrop(body, cfUrl, cfSecret, deps) {
  const fetchFn = (deps && deps.fetch) || fetch;
  const endpoint = String(cfUrl || '').replace(/\/+$/, '') + '/';
  const res = await fetchFn(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Drop-Secret': cfSecret
    },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({ error: 'ตอบกลับจากเซิร์ฟเวอร์สำรอง Cloudflare ไม่ถูกต้อง' }));
  if (data && data.ok && body && body.action === 'download-url' && data.url && !data.downloadUrl) {
    data.downloadUrl = data.url;
  }
  return { status: res.status, body: data };
}

function rowToFile(row) {
  const parsed = parsePathname(row.pathname);
  return {
    id: (parsed && parsed.id) || row.pathname,
    pathname: row.pathname,
    name: row.name || (parsed && parsed.name) || 'file',
    size: Number(row.size) || 0,
    uploadedAt: Number(row.uploaded_at) || 0,
    expiresAt: Number(row.expires_at) || 0,
    uploader: row.uploader || '',
    note: row.note || '',
    group: row.grp || ''
  };
}

function encodeInList(pathnames) {
  return '(' + pathnames.map((p) => '"' + String(p).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join(',') + ')';
}

function makeIndexClient(serviceKey, deps) {
  if (deps && deps.index) return deps.index;
  if (!serviceKey) return null;
  const fetchFn = (deps && deps.fetch) || fetch;
  const baseHeaders = {
    apikey: serviceKey,
    Authorization: 'Bearer ' + serviceKey,
    'Content-Type': 'application/json'
  };
  return {
    async list(room, nowMs) {
      const url = SUPABASE_URL + '/rest/v1/' + DROP_TABLE
        + '?room=eq.' + encodeURIComponent(room)
        + '&expires_at=gt.' + encodeURIComponent(String(nowMs))
        + '&order=uploaded_at.desc';
      const res = await fetchFn(url, { method: 'GET', headers: baseHeaders, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error('โหลดดัชนีไฟล์ไม่สำเร็จ (HTTP ' + res.status + ')');
      const rows = await res.json().catch(() => []);
      return Array.isArray(rows) ? rows.map(rowToFile) : [];
    },
    async upsert(row) {
      const url = SUPABASE_URL + '/rest/v1/' + DROP_TABLE;
      const res = await fetchFn(url, {
        method: 'POST',
        headers: Object.assign({}, baseHeaders, { Prefer: 'resolution=merge-duplicates' }),
        body: JSON.stringify(row),
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) throw new Error('บันทึกดัชนีไฟล์ไม่สำเร็จ (HTTP ' + res.status + ')');
    },
    async deletePaths(room, pathnames) {
      if (!pathnames.length) return;
      const url = SUPABASE_URL + '/rest/v1/' + DROP_TABLE
        + '?room=eq.' + encodeURIComponent(room)
        + '&pathname=in.' + encodeURIComponent(encodeInList(pathnames));
      await fetchFn(url, { method: 'DELETE', headers: baseHeaders, signal: AbortSignal.timeout(8000) }).catch(() => {});
    },
    async deleteRoom(room) {
      const url = SUPABASE_URL + '/rest/v1/' + DROP_TABLE
        + '?room=eq.' + encodeURIComponent(room);
      await fetchFn(url, { method: 'DELETE', headers: baseHeaders, signal: AbortSignal.timeout(8000) }).catch(() => {});
    },
    async updateGroup(room, pathnames, group) {
      if (!pathnames.length) return;
      const url = SUPABASE_URL + '/rest/v1/' + DROP_TABLE
        + '?room=eq.' + encodeURIComponent(room)
        + '&pathname=in.' + encodeURIComponent(encodeInList(pathnames));
      await fetchFn(url, {
        method: 'PATCH',
        headers: baseHeaders,
        body: JSON.stringify({ grp: cleanGroupName(group) }),
        signal: AbortSignal.timeout(8000)
      }).catch(() => {});
    }
  };
}

async function handleCfDropWithIndex(action, room, prefix, body, cfUrl, cfSecret, index, deps) {
  if (!index) return forwardToCfDrop(body, cfUrl, cfSecret, deps);
  if (action === 'list') {
    const files = await index.list(room, Date.now());
    const totalBytes = files.reduce((s, f) => s + (Number(f.size) || 0), 0);
    return {
      status: 200,
      body: {
        ok: true,
        room,
        files,
        totalBytes,
        maxFileBytes: CF_KV_MAX_FILE_BYTES,
        maxBytes: CF_KV_MAX_FILE_BYTES,
        provider: 'cf-kv'
      }
    };
  }
  if (action === 'finish') {
    const pathname = String((body && body.pathname) || '');
    if (!pathname.startsWith(prefix) || pathname.includes('..') || pathname === prefix + GROUPS_FILE) {
      return { status: 403, body: { error: 'ไม่มีสิทธิ์ลบไฟล์นอกห้องนี้' } };
    }
    await index.deletePaths(room, [pathname]);
    return forwardToCfDrop(body, cfUrl, cfSecret, deps);
  }
  if (action === 'finish-many') {
    const list = Array.isArray(body && body.pathnames) ? body.pathnames.map((p) => String(p || '')) : [];
    if (!list.length) return { status: 400, body: { error: 'กรุณาเลือกอย่างน้อย 1 ไฟล์' } };
    for (const p of list) {
      if (!p.startsWith(prefix) || p.includes('..') || p === prefix + GROUPS_FILE) {
        return { status: 403, body: { error: 'ไม่มีสิทธิ์ลบไฟล์นอกห้องนี้' } };
      }
    }
    await index.deletePaths(room, list);
    return forwardToCfDrop(body, cfUrl, cfSecret, deps);
  }
  if (action === 'finish-all') {
    await index.deleteRoom(room);
    return forwardToCfDrop(body, cfUrl, cfSecret, deps);
  }
  if (action === 'set-group') {
    const list = Array.isArray(body && body.pathnames) ? body.pathnames.map((p) => String(p || '')) : [];
    if (!list.length) return { status: 400, body: { error: 'กรุณาเลือกอย่างน้อย 1 ไฟล์' } };
    for (const p of list) {
      if (!p.startsWith(prefix) || p.includes('..') || p === prefix + GROUPS_FILE) {
        return { status: 403, body: { error: 'ไม่มีสิทธิ์จัดกลุ่มไฟล์นอกห้องนี้' } };
      }
    }
    await index.updateGroup(room, list, body && body.group);
    return forwardToCfDrop(body, cfUrl, cfSecret, deps);
  }
  return forwardToCfDrop(body, cfUrl, cfSecret, deps);
}

async function handleAction(body, headers, env, deps) {
  const e = env || process.env;
  const token = e.BLOB_READ_WRITE_TOKEN;
  const cfUrl = e.CF_DROP_URL || '';
  const cfSecret = e.CF_DROP_SECRET || '';
  const index = makeIndexClient(e.SUPABASE_SERVICE_ROLE_KEY || '', deps);

  const action = String((body && body.action) || '');
  const room = sanitizeRoom(body && body.room);
  const prefix = roomPrefix(room);
  if (!prefix) {
    return { status: 400, body: { error: 'รหัสห้องไม่ถูกต้อง (ต้องมีอย่างน้อย 4 ตัวอักษร)' } };
  }

  if (room === 'TEAM') {
    const verifyFn = (deps && deps.verifyUser) || verifySupabaseUser;
    const user = await verifyFn(headers && (headers.authorization || headers.Authorization));
    if (!user) {
      return { status: 401, body: { error: 'ห้องทีมต้องเข้าสู่ระบบ Admin Console ก่อนใช้งาน' } };
    }
  }

  if (action === 'confirm-upload') {
    const pathname = String((body && body.pathname) || '');
    if (!pathname.startsWith(prefix) || pathname.includes('..') || pathname === prefix + GROUPS_FILE) {
      return { status: 403, body: { error: 'ไม่มีสิทธิ์บันทึกไฟล์นอกห้องนี้' } };
    }
    const parsed = parsePathname(pathname) || {};
    const uploadedAt = Date.now();
    const expiresAt = (parsed.createdAt || uploadedAt) + EXPIRE_MS;
    const size = Math.max(0, Number(body && body.size) || 0);
    const provider = String((body && body.provider) || (token ? 'vercel-blob' : 'cf-kv')).slice(0, 24);
    const file = {
      id: parsed.id || pathname,
      pathname,
      name: parsed.name || pathname.split('/').pop() || 'file',
      size,
      uploadedAt,
      expiresAt,
      uploader: parsed.uploader || '',
      note: parsed.note || '',
      group: parsed.group || ''
    };
    if (index) {
      await index.upsert({
        pathname: file.pathname,
        room,
        name: file.name,
        size: file.size,
        uploaded_at: file.uploadedAt,
        expires_at: file.expiresAt,
        uploader: file.uploader,
        note: file.note,
        grp: file.group,
        provider
      });
    }
    return { status: 200, body: { ok: true, file } };
  }

  if (!token) {
    if (cfUrl && cfSecret) {
      return handleCfDropWithIndex(action, room, prefix, body, cfUrl, cfSecret, index, deps);
    }
    return { status: 503, body: { error: 'ยังไม่ได้เชื่อมต่อพื้นที่ฝากไฟล์ (Vercel Blob / Cloudflare)' } };
  }

  try {
  const delFn = (deps && deps.del) || blob.del;
  const genTokenFn = (deps && deps.generateClientToken) || blobClient.generateClientTokenFromReadWriteToken;
  const issueSignedFn = (deps && deps.issueSignedToken) || blob.issueSignedToken;
  const presignFn = (deps && deps.presignUrl) || blob.presignUrl;
  const getDlUrlFn = (deps && deps.getDownloadUrl) || blob.getDownloadUrl;

  const manifestPath = prefix + GROUPS_FILE;

  if (action === 'list') {
    const all = await listAllUnder(prefix, token, deps);
    const now = Date.now();
    const expiredUrls = [];
    const files = [];
    let manifestBlob = null;

    for (const b of all) {
      if (b.pathname === manifestPath) {
        manifestBlob = b;
        continue;
      }
      const uploadedMs = b.uploadedAt ? new Date(b.uploadedAt).getTime() : 0;
      const parsed = parsePathname(b.pathname);
      const createdMs = (parsed && parsed.createdAt) || uploadedMs || now;
      if (now - createdMs > EXPIRE_MS) {
        expiredUrls.push(b.url);
        continue;
      }
      files.push({
        id: (parsed && parsed.id) || b.pathname,
        pathname: b.pathname,
        name: (parsed && parsed.name) || b.pathname.split('/').pop() || 'file',
        size: Number(b.size) || 0,
        uploadedAt: uploadedMs || createdMs,
        expiresAt: createdMs + EXPIRE_MS,
        uploader: (parsed && parsed.uploader) || '',
        note: (parsed && parsed.note) || '',
        group: (parsed && parsed.group) || ''
      });
    }

    if (manifestBlob) {
      if (files.length) {
        const groupMap = await readGroupsManifest(manifestPath, token, deps);
        for (const f of files) {
          if (Object.prototype.hasOwnProperty.call(groupMap, f.pathname)) {
            f.group = cleanGroupName(groupMap[f.pathname]);
          }
        }
      } else {
        expiredUrls.push(manifestBlob.url);
      }
    }

    if (expiredUrls.length) {
      await delFn(expiredUrls, { token }).catch(() => {});
    }

    files.sort((a, b) => b.uploadedAt - a.uploadedAt);
    const totalBytes = files.reduce((s, f) => s + f.size, 0);
    return {
      status: 200,
      body: { ok: true, room, files, totalBytes, maxBytes: MAX_FILE_BYTES }
    };
  }

  if (action === 'upload-token') {
    const size = Number(body && body.size) || 0;
    if (size <= 0) {
      return { status: 400, body: { error: 'ไม่รองรับไฟล์ว่าง (0 ไบต์)' } };
    }
    if (size > MAX_FILE_BYTES) {
      return { status: 413, body: { error: 'ขนาดไฟล์เกินกำหนด (สูงสุด 1 GB ต่อไฟล์)' } };
    }

    const pathname = buildPathname(prefix, body.filename, body.uploader, body.note, undefined, undefined, body.group);
    const clientToken = await genTokenFn({
      token,
      pathname,
      maximumSizeInBytes: MAX_FILE_BYTES,
      addRandomSuffix: false,
      allowOverwrite: true,
      ttlDays: 1,
      validUntil: Date.now() + 60 * 60 * 1000 /* 1 hour to finish large uploads */
    });

    return {
      status: 200,
      body: {
        ok: true,
        clientToken,
        pathname,
        storeId: parseStoreId(token),
        apiUrl: BLOB_API_URL,
        apiVersion: BLOB_API_VERSION,
        access: 'private'
      }
    };
  }

  if (action === 'download-url') {
    const pathname = String((body && body.pathname) || '');
    if (!pathname.startsWith(prefix) || pathname.includes('..')) {
      return { status: 403, body: { error: 'ไม่มีสิทธิ์เข้าถึงไฟล์นอกห้องนี้' } };
    }

    const parsed = parsePathname(pathname);
    const filename = (parsed && parsed.name) || pathname.split('/').pop() || 'file';
    const validUntil = Date.now() + 15 * 60 * 1000; /* 15-minute signed download URL */
    const ticket = signDownloadTicket(pathname, filename, token, validUntil);
    const proxyUrl = '/api/drop-download?t=' + encodeURIComponent(ticket);

    let directUrl = '';
    try {
      const signed = await issueSignedFn({
        token,
        pathname,
        operations: ['get'],
        validUntil
      });
      const { presignedUrl } = await presignFn(signed, {
        operation: 'get',
        pathname,
        access: 'private',
        validUntil,
        useCache: false
      });
      directUrl = getDlUrlFn(presignedUrl);
    } catch (_) {
      /* proxyUrl alone is sufficient */
    }
    return { status: 200, body: { ok: true, downloadUrl: proxyUrl, directUrl, validUntil } };
  }

  if (action === 'set-group') {
    const list = Array.isArray(body && body.pathnames) ? body.pathnames.map((p) => String(p || '')) : [];
    if (!list.length) {
      return { status: 400, body: { error: 'กรุณาเลือกอย่างน้อย 1 ไฟล์' } };
    }
    for (const p of list) {
      if (!p.startsWith(prefix) || p.includes('..') || p === manifestPath) {
        return { status: 403, body: { error: 'ไม่มีสิทธิ์จัดกลุ่มไฟล์นอกห้องนี้' } };
      }
    }
    const group = cleanGroupName(body && body.group);
    const all = await listAllUnder(prefix, token, deps);
    const manifestBlob = all.find((b) => b.pathname === manifestPath) || null;
    const livePaths = new Set(all.filter((b) => b.pathname !== manifestPath).map((b) => b.pathname));
    const current = manifestBlob ? await readGroupsManifest(manifestPath, token, deps) : {};
    const nextMap = {};
    for (const k of Object.keys(current)) {
      if (livePaths.has(k)) nextMap[k] = cleanGroupName(current[k]);
    }
    for (const p of list) {
      if (!livePaths.has(p)) continue;
      const parsed = parsePathname(p);
      const baseGroup = (parsed && parsed.group) || '';
      if (group) {
        nextMap[p] = group;
      } else if (baseGroup) {
        nextMap[p] = '';
      } else {
        delete nextMap[p];
      }
    }
    await writeGroupsManifest(manifestPath, nextMap, manifestBlob && manifestBlob.url, token, deps);
    return { status: 200, body: { ok: true, group, updated: list.length } };
  }

  if (action === 'finish') {
    const pathname = String((body && body.pathname) || '');
    if (!pathname.startsWith(prefix) || pathname.includes('..') || pathname === manifestPath) {
      return { status: 403, body: { error: 'ไม่มีสิทธิ์ลบไฟล์นอกห้องนี้' } };
    }
    const found = await listAllUnder(pathname, token, deps);
    const matches = found.filter((b) => b.pathname === pathname).map((b) => b.url);
    if (matches.length) {
      await delFn(matches, { token });
    }
    return { status: 200, body: { ok: true, deleted: matches.length } };
  }

  if (action === 'finish-many') {
    const list = Array.isArray(body && body.pathnames) ? body.pathnames.map((p) => String(p || '')) : [];
    if (!list.length) {
      return { status: 400, body: { error: 'กรุณาเลือกอย่างน้อย 1 ไฟล์' } };
    }
    for (const p of list) {
      if (!p.startsWith(prefix) || p.includes('..') || p === manifestPath) {
        return { status: 403, body: { error: 'ไม่มีสิทธิ์ลบไฟล์นอกห้องนี้' } };
      }
    }
    const targetSet = new Set(list);
    const all = await listAllUnder(prefix, token, deps);
    const matches = all.filter((b) => targetSet.has(b.pathname)).map((b) => b.url);
    if (matches.length) {
      await delFn(matches, { token });
    }
    return { status: 200, body: { ok: true, deleted: matches.length } };
  }

  if (action === 'finish-all') {
    const all = await listAllUnder(prefix, token, deps);
    const urls = all.map((b) => b.url);
    if (urls.length) {
      await delFn(urls, { token });
    }
    return { status: 200, body: { ok: true, deleted: urls.length } };
  }

  return { status: 400, body: { error: 'ไม่รู้จักคำสั่ง: ' + action } };
  } catch (err) {
    if (cfUrl && cfSecret && /suspended|limit|quota/i.test(String((err && err.message) || ''))) {
      return handleCfDropWithIndex(action, room, prefix, body, cfUrl, cfSecret, index, deps);
    }
    throw err;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }
  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (_) { body = {}; }
    }
    const out = await handleAction(body || {}, req.headers || {}, process.env);
    res.status(out.status).json(out.body);
  } catch (err) {
    res.status(500).json({ error: err && err.message ? err.message : 'เกิดข้อผิดพลาดฝั่งเซิร์ฟเวอร์' });
  }
};

module.exports.MAX_FILE_BYTES = MAX_FILE_BYTES;
module.exports.EXPIRE_MS = EXPIRE_MS;
module.exports.sanitizeRoom = sanitizeRoom;
module.exports.roomPrefix = roomPrefix;
module.exports.safeFilename = safeFilename;
module.exports.buildPathname = buildPathname;
module.exports.parsePathname = parsePathname;
module.exports.signDownloadTicket = signDownloadTicket;
module.exports.handleAction = handleAction;
