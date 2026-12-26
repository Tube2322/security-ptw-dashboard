/* ============================================================
   SOC Drop — Temporary Cloud Intermediary File Transfer
   window.SOCDrop
     • Workflow  : Upload (up to 1 GB) -> Receiver downloads on ANY network ->
                   Click "จบงาน (ดีดไฟล์ออก)" -> Permanently deleted from Vercel Blob immediately
     • Storage   : Private Vercel Blob (Singapore sin1), auto-TTL 24h safety net, zero DB tables
     • Realtime  : Supabase Realtime (Presence + Broadcast refresh) so uploads & job finishes
                   appear live on all open screens without refreshing
     • Works in  : Admin Console (ตั้งค่าระบบ) & standalone /drop.html
   ============================================================ */
(function (root) {
  'use strict';

  var ROOM_DIGITS = '0123456789';
  var MAX_FILE_BYTES = 1024 * 1024 * 1024; /* 1 GB per file */
  var MULTIPART_THRESHOLD = 8 * 1024 * 1024; /* > 8 MB uses multipart */
  var PART_SIZE = 8 * 1024 * 1024; /* 8 MB per part */
  var PART_CONCURRENCY = 3;
  var PART_RETRIES = 3;
  var P2P_CHUNK_SIZE = 64 * 1024; /* 64 KB per WebRTC DataChannel message */
  var P2P_HIGH_WATER = 2 * 1024 * 1024; /* 2 MB backpressure pause */
  var P2P_LOW_WATER = 512 * 1024; /* 512 KB backpressure resume */
  var P2P_ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ];
  var NAME_STORAGE_KEY = 'soc.drop.name';
  var SOUND_STORAGE_KEY = 'soc.drop.sound';

  function loadSoundPref() {
    try {
      var v = localStorage.getItem(SOUND_STORAGE_KEY);
      return v === null ? true : v !== '0';
    } catch (e) { return true; }
  }

  function playArrivalChime() {
    try {
      var Ctx = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
      if (!Ctx) return;
      var ctx = new Ctx();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.09);
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.23);
    } catch (e) {}
  }

  function normalizePastedFile(file) {
    if (file && file.name && file.name !== 'image.png' && file.name !== 'blob') return file;
    var ext = (file && file.type && file.type.split('/')[1]) || 'png';
    if (ext === 'jpeg') ext = 'jpg';
    var d = new Date();
    var pad = function (n) { return String(n).padStart(2, '0'); };
    var stamp = pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
    try {
      return new File([file], 'screenshot-' + stamp + '.' + ext.replace(/[^a-z0-9]/gi, ''), { type: file.type || 'image/png' });
    } catch (e) {
      return file;
    }
  }

  /* ---------------- Pure helpers (unit-tested in Node) ---------------- */

  function sanitizeRoom(raw) {
    return String(raw == null ? '' : raw)
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '')
      .slice(0, 16);
  }

  function generateRoomCode(len) {
    var n = len || 6;
    var out = '';
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
      var buf = new Uint8Array(n);
      crypto.getRandomValues(buf);
      for (var i = 0; i < n; i++) out += ROOM_DIGITS[buf[i] % ROOM_DIGITS.length];
    } else {
      for (var j = 0; j < n; j++) out += ROOM_DIGITS[Math.floor(Math.random() * ROOM_DIGITS.length)];
    }
    return out;
  }

  function channelTopic(room, allowTeam) {
    var code = sanitizeRoom(room);
    if (!code) return null;
    if (code === 'TEAM') return allowTeam ? 'soc-drop:team-v1' : null;
    if (code.length < 4) return null;
    return 'soc-drop:room-' + code;
  }

  function formatBytes(bytes) {
    var n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    if (n < 1024) return Math.round(n) + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
    return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function formatEta(remainingBytes, speedBps) {
    if (!remainingBytes || remainingBytes <= 0 || !speedBps || speedBps <= 0) return '';
    var sec = Math.ceil(remainingBytes / speedBps);
    if (sec < 60) return 'เหลือ ~' + sec + ' วิ';
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return 'เหลือ ~' + m + ' นาที' + (s ? ' ' + s + ' วิ' : '');
  }

  function formatTimeAgo(ts, nowMs) {
    var diff = Math.max(0, (nowMs || Date.now()) - (Number(ts) || 0));
    var sec = Math.floor(diff / 1000);
    if (sec < 45) return 'เมื่อสักครู่';
    var min = Math.floor(sec / 60);
    if (min < 60) return min + ' นาทีที่แล้ว';
    var hr = Math.floor(min / 60);
    return hr + ' ชม. ที่แล้ว';
  }

  function formatExpiresIn(expiresAt, nowMs) {
    var rem = Math.max(0, (Number(expiresAt) || 0) - (nowMs || Date.now()));
    var hr = Math.ceil(rem / (60 * 60 * 1000));
    if (hr <= 1) return 'ลบอัตโนมัติใน ~1 ชม.';
    return 'ลบอัตโนมัติใน ' + hr + ' ชม.';
  }

  function fileIconFor(filename) {
    var ext = String(filename || '').toLowerCase().split('.').pop();
    if (/^(mp4|mov|avi|mkv|webm|flv|dav)$/.test(ext)) return { icon: '🎬', tag: 'VIDEO' };
    if (/^(zip|rar|7z|tar|gz)$/.test(ext)) return { icon: '🗜️', tag: 'ZIP' };
    if (/^(jpg|jpeg|png|gif|webp|bmp|heic|svg)$/.test(ext)) return { icon: '🖼️', tag: 'IMG' };
    if (/^(xlsx|xls|csv)$/.test(ext)) return { icon: '📊', tag: 'EXCEL' };
    if (/^(pdf)$/.test(ext)) return { icon: '📕', tag: 'PDF' };
    if (/^(doc|docx|txt|rtf)$/.test(ext)) return { icon: '📄', tag: 'DOC' };
    return { icon: '📦', tag: (ext && ext.length <= 4 ? ext.toUpperCase() : 'FILE') };
  }

  function detectDevice(ua) {
    var s = String(ua || (typeof navigator !== 'undefined' ? navigator.userAgent : '') || '');
    var isIPad = /iPad/i.test(s) || (/Macintosh/i.test(s) && /Mobile/i.test(s));
    var isIPhone = /iPhone|iPod/i.test(s);
    var isAndroid = /Android/i.test(s);
    var isTablet = isIPad || (isAndroid && !/Mobile/i.test(s));
    var isMobile = isIPhone || (isAndroid && /Mobile/i.test(s));
    var os = isIPhone ? 'iPhone'
      : isIPad ? 'iPad'
      : isAndroid ? 'Android'
      : /Windows/i.test(s) ? 'Windows'
      : /Macintosh|Mac OS/i.test(s) ? 'macOS'
      : /Linux/i.test(s) ? 'Linux'
      : 'อุปกรณ์';
    var browser = /Edg\//i.test(s) ? 'Edge'
      : /OPR\//i.test(s) ? 'Opera'
      : /Chrome\//i.test(s) && !/Edg\//i.test(s) ? 'Chrome'
      : /Firefox\//i.test(s) ? 'Firefox'
      : /Safari\//i.test(s) && !/Chrome\//i.test(s) ? 'Safari'
      : 'Browser';
    var kind = isMobile ? 'mobile' : isTablet ? 'tablet' : 'desktop';
    return { kind: kind, icon: kind === 'desktop' ? '💻' : '📱', os: os, browser: browser, label: os + ' · ' + browser };
  }

  function buildDropUrl(baseHref, roomCode) {
    var code = sanitizeRoom(roomCode);
    if (!code || code === 'TEAM') return '';
    try {
      return new URL('/drop.html?room=' + encodeURIComponent(code), baseHref).href;
    } catch (e) {
      return './drop.html?room=' + encodeURIComponent(code);
    }
  }

  function normalizePeers(presenceState, selfId) {
    var byId = {};
    var state = presenceState || {};
    Object.keys(state).forEach(function (k) {
      var metas = state[k];
      if (!Array.isArray(metas)) return;
      metas.forEach(function (m) {
        if (!m || !m.peerId || m.peerId === selfId) return;
        byId[m.peerId] = {
          id: m.peerId,
          name: String(m.name || 'อุปกรณ์อื่น').slice(0, 40),
          icon: m.icon || '💻',
          deviceLabel: String(m.deviceLabel || '')
        };
      });
    });
    return Object.keys(byId).map(function (id) { return byId[id]; });
  }

  function groupDropFiles(files) {
    var list = Array.isArray(files) ? files : [];
    var groupMap = {};
    var groups = [];
    var ungrouped = [];
    list.forEach(function (f) {
      var title = String((f && f.group) || '').trim();
      if (!title) {
        ungrouped.push(f);
        return;
      }
      if (!groupMap[title]) {
        groupMap[title] = { title: title, files: [], totalBytes: 0, latestAt: 0 };
        groups.push(groupMap[title]);
      }
      var g = groupMap[title];
      g.files.push(f);
      g.totalBytes += Number(f.size) || 0;
      var ts = Number(f.uploadedAt) || 0;
      if (ts > g.latestAt) g.latestAt = ts;
    });
    groups.sort(function (a, b) { return b.latestAt - a.latestAt; });
    return { groups: groups, ungrouped: ungrouped };
  }

  function randomId(prefix) {
    return (prefix || 'id') + '_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  function defaultDisplayName(email, device) {
    try {
      var saved = localStorage.getItem(NAME_STORAGE_KEY);
      if (saved && saved.trim()) return saved.trim().slice(0, 40);
    } catch (e) {}
    if (email && String(email).indexOf('@') > 0) {
      return String(email).split('@')[0].slice(0, 28);
    }
    return device.os + '-' + generateRoomCode(3);
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* ---------------- Direct Vercel Blob Uploader (XHR + Multipart) ---------------- */

  function xhrRequest(method, url, headers, body, onProgress, abortRef) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      if (abortRef) {
        abortRef.xhrs.push(xhr);
        if (abortRef.aborted) { reject(new Error('ยกเลิกการอัปโหลดแล้ว')); return; }
      }
      xhr.open(method, url, true);
      Object.keys(headers || {}).forEach(function (k) {
        if (headers[k] !== undefined && headers[k] !== null) {
          xhr.setRequestHeader(k, String(headers[k]));
        }
      });
      if (onProgress && xhr.upload) {
        xhr.upload.onprogress = function (ev) {
          if (ev.lengthComputable) onProgress(ev.loaded, ev.total);
        };
      }
      xhr.onload = function () {
        if (xhr.status >= 200 && xhr.status < 300) {
          var data = null;
          try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = {}; }
          resolve(data);
        } else {
          var msg = 'อัปโหลดไม่สำเร็จ (HTTP ' + xhr.status + ')';
          try {
            var errJson = JSON.parse(xhr.responseText || '{}');
            if (errJson && errJson.error && errJson.error.message) msg = errJson.error.message;
          } catch (e) {}
          reject(new Error(msg));
        }
      };
      xhr.onerror = function () { reject(new Error('เครือข่ายขัดข้องระหว่างอัปโหลด')); };
      xhr.onabort = function () { reject(new Error('ยกเลิกการอัปโหลดแล้ว')); };
      xhr.send(body);
    });
  }

  async function uploadFileToBlob(file, tokenInfo, onProgress, abortRef) {
    if (tokenInfo && tokenInfo.provider === 'cf-kv' && tokenInfo.uploadUrl) {
      return xhrRequest('PUT', tokenInfo.uploadUrl, { 'Content-Type': file.type || 'application/octet-stream' }, file, function (loaded) {
        if (onProgress) onProgress(loaded, file.size);
      }, abortRef);
    }
    var apiUrl = tokenInfo.apiUrl || 'https://vercel.com/api/blob';
    var pathname = tokenInfo.pathname;
    var storeId = tokenInfo.storeId || '';
    var baseHeaders = {
      'authorization': 'Bearer ' + tokenInfo.clientToken,
      'x-api-version': String(tokenInfo.apiVersion || '13'),
      'x-vercel-blob-access': tokenInfo.access || 'private',
      'x-vercel-blob-store-id': storeId,
      'x-api-blob-request-id': storeId + ':' + Date.now() + ':' + Math.random().toString(16).slice(2),
      'x-api-blob-request-attempt': '0'
    };
    if (file.type) baseHeaders['x-content-type'] = file.type;

    var qs = 'pathname=' + encodeURIComponent(pathname);

    if (file.size <= MULTIPART_THRESHOLD) {
      var putHeaders = Object.assign({}, baseHeaders, { 'x-content-length': String(file.size) });
      return xhrRequest('PUT', apiUrl + '/?' + qs, putHeaders, file, function (loaded) {
        if (onProgress) onProgress(loaded, file.size);
      }, abortRef);
    }

    /* Official Vercel Blob Multipart Upload (8 MB parts, parallel workers + retry) */
    var createHeaders = Object.assign({}, baseHeaders, { 'x-mpu-action': 'create' });
    var created = await xhrRequest('POST', apiUrl + '/mpu?' + qs, createHeaders, null, null, abortRef);
    if (!created || !created.uploadId || !created.key) {
      throw new Error('เริ่มการอัปโหลดแบบแบ่งส่วนไม่สำเร็จ');
    }

    var totalParts = Math.ceil(file.size / PART_SIZE);
    var partLoaded = {};
    var completedParts = new Array(totalParts);
    var nextIdx = 0;

    function reportProgress() {
      if (!onProgress) return;
      var sum = 0;
      Object.keys(partLoaded).forEach(function (k) { sum += partLoaded[k]; });
      onProgress(Math.min(sum, file.size), file.size);
    }

    async function uploadOnePart(idx) {
      var partNumber = idx + 1;
      var start = idx * PART_SIZE;
      var end = Math.min(file.size, start + PART_SIZE);
      var slice = file.slice(start, end);
      var attempt = 0;

      while (true) {
        if (abortRef && abortRef.aborted) throw new Error('ยกเลิกการอัปโหลดแล้ว');
        attempt++;
        try {
          var partHeaders = Object.assign({}, baseHeaders, {
            'x-mpu-action': 'upload',
            'x-mpu-upload-id': created.uploadId,
            'x-mpu-key': encodeURIComponent(created.key),
            'x-mpu-part-number': String(partNumber),
            'x-content-length': String(slice.size)
          });
          var res = await xhrRequest('POST', apiUrl + '/mpu?' + qs, partHeaders, slice, function (loaded) {
            partLoaded[partNumber] = loaded;
            reportProgress();
          }, abortRef);
          partLoaded[partNumber] = slice.size;
          reportProgress();
          completedParts[idx] = { etag: res.etag, partNumber: partNumber };
          return;
        } catch (err) {
          if ((abortRef && abortRef.aborted) || attempt >= PART_RETRIES) throw err;
          partLoaded[partNumber] = 0;
          await new Promise(function (r) { setTimeout(r, 700 * attempt); });
        }
      }
    }

    var workers = [];
    var workerCount = Math.min(PART_CONCURRENCY, totalParts);
    for (var w = 0; w < workerCount; w++) {
      workers.push((async function () {
        while (nextIdx < totalParts) {
          if (abortRef && abortRef.aborted) return;
          var myIdx = nextIdx++;
          await uploadOnePart(myIdx);
        }
      })());
    }
    await Promise.all(workers);

    if (abortRef && abortRef.aborted) throw new Error('ยกเลิกการอัปโหลดแล้ว');

    var completeHeaders = Object.assign({}, baseHeaders, {
      'content-type': 'application/json',
      'x-mpu-action': 'complete',
      'x-mpu-upload-id': created.uploadId,
      'x-mpu-key': encodeURIComponent(created.key)
    });
    return xhrRequest('POST', apiUrl + '/mpu?' + qs, completeHeaders, JSON.stringify(completedParts), null, abortRef);
  }

  /* ---------------- Session Controller (API + Live Realtime Sync) ---------------- */

  function createSession(opts) {
    var sb = opts.supabase;
    var allowTeam = !!opts.allowTeam;
    var apiBase = opts.apiBase || '/api/drop';
    var device = detectDevice();
    var selfId = opts.peerId || randomId('peer');
    var displayName = (opts.name || defaultDisplayName(opts.email, device)).slice(0, 40);
    var room = sanitizeRoom(opts.room || (allowTeam ? 'TEAM' : ''));
    var destroyed = false;

    var channel = null;
    var rtStatus = 'idle'; // idle | connecting | online
    var peers = [];
    var files = [];
    var totalBytes = 0;
    var provider = 'vercel-blob';
    var maxFileBytes = MAX_FILE_BYTES;
    var loadingList = false;
    var apiError = '';
    var uploads = []; // [{ id, name, size, loaded, percent, speedBps, etaText, state, note, abortRef }]
    var busyPaths = {}; // pathname -> 'downloading' | 'finishing'
    var downloadedLocal = {}; // pathname -> downloadUrl (same-origin link for manual retry too)
    var confirmFinishPath = null;
    var messages = []; // ephemeral quick notes via broadcast
    var p2pSupported = typeof RTCPeerConnection === 'function';
    var localP2pFiles = {}; // offerId -> { id, file, name, size, mime, createdAt }
    var remoteP2pOffers = {}; // ownerId -> [{ id, name, size, mime, createdAt, ownerId, ownerName, ownerIcon }]
    var p2pTransfers = {}; // transferId -> active RTCPeerConnection state
    var knownPeerIds = {};
    var onState = typeof opts.onState === 'function' ? opts.onState : function () {};

    function allP2pOffers() {
      var list = [];
      Object.keys(localP2pFiles).forEach(function (id) {
        var f = localP2pFiles[id];
        list.push({
          id: f.id,
          name: f.name,
          size: f.size,
          mime: f.mime,
          createdAt: f.createdAt,
          ownerId: selfId,
          ownerName: displayName,
          ownerIcon: device.icon,
          isLocal: true
        });
      });
      Object.keys(remoteP2pOffers).forEach(function (ownerId) {
        var arr = remoteP2pOffers[ownerId] || [];
        arr.forEach(function (o) {
          list.push(Object.assign({}, o, { isLocal: false }));
        });
      });
      list.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
      return list;
    }

    function emit() {
      if (destroyed) return;
      onState({
        selfId: selfId,
        name: displayName,
        device: device,
        room: room,
        isTeamRoom: room === 'TEAM',
        allowTeam: allowTeam,
        rtStatus: rtStatus,
        peers: peers.slice(),
        files: files.slice(),
        totalBytes: totalBytes,
        provider: provider,
        maxFileBytes: maxFileBytes,
        loadingList: loadingList,
        apiError: apiError,
        uploads: uploads.slice(),
        busyPaths: Object.assign({}, busyPaths),
        downloadedLocal: Object.assign({}, downloadedLocal),
        confirmFinishPath: confirmFinishPath,
        messages: messages.slice(),
        p2pSupported: p2pSupported,
        p2pOffers: allP2pOffers()
      });
    }

    async function getAuthHeaders() {
      var headers = { 'content-type': 'application/json' };
      if (sb && sb.auth && typeof sb.auth.getSession === 'function') {
        try {
          var res = await sb.auth.getSession();
          var tok = res && res.data && res.data.session && res.data.session.access_token;
          if (tok) headers['authorization'] = 'Bearer ' + tok;
        } catch (e) {}
      }
      return headers;
    }

    async function callApi(payload) {
      var headers = await getAuthHeaders();
      var res = await fetch(apiBase, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload),
        cache: 'no-store'
      });
      var data = await res.json().catch(function () { return null; });
      if (!res.ok) {
        if (res.status === 404) {
          throw new Error('เซิร์ฟเวอร์ทดสอบในเครื่องไม่มี /api/drop — บนเว็บจริง (Vercel) ใช้งานได้เต็มระบบ');
        }
        throw new Error((data && data.error) || ('เกิดข้อผิดพลาด (HTTP ' + res.status + ')'));
      }
      return data || {};
    }

    function broadcastRoom(payload) {
      if (!channel || rtStatus !== 'online') return;
      channel.send({ type: 'broadcast', event: 'drop', payload: Object.assign({ from: selfId, fromName: displayName, fromIcon: device.icon }, payload) }).catch(function () {});
    }

    async function refreshList(silent) {
      if (destroyed) return;
      var topic = channelTopic(room, allowTeam);
      if (!topic) {
        files = [];
        totalBytes = 0;
        apiError = '';
        emit();
        return;
      }
      if (!silent) { loadingList = true; emit(); }
      try {
        var data = await callApi({ action: 'list', room: room });
        if (destroyed) return;
        files = Array.isArray(data.files) ? data.files : [];
        totalBytes = Number(data.totalBytes) || 0;
        if (data.provider) provider = String(data.provider);
        if (Number(data.maxFileBytes) > 0) maxFileBytes = Number(data.maxFileBytes);
        apiError = '';
      } catch (err) {
        if (destroyed) return;
        apiError = err && err.message ? err.message : 'โหลดรายการไฟล์ไม่สำเร็จ';
      } finally {
        loadingList = false;
        emit();
      }
    }

    function broadcastP2pOfferList() {
      var list = Object.keys(localP2pFiles).map(function (id) {
        var f = localP2pFiles[id];
        return { id: f.id, name: f.name, size: f.size, mime: f.mime, createdAt: f.createdAt };
      });
      broadcastRoom({ type: 'p2p-offer-list', offers: list });
    }

    function cleanupP2pTransfer(transferId) {
      var tr = p2pTransfers[transferId];
      if (!tr) return;
      delete p2pTransfers[transferId];
      if (tr.dc) {
        try { tr.dc.onopen = tr.dc.onmessage = tr.dc.onerror = tr.dc.onclose = null; tr.dc.close(); } catch (e) {}
      }
      if (tr.pc) {
        try { tr.pc.onicecandidate = tr.pc.ondatachannel = tr.pc.onconnectionstatechange = null; tr.pc.close(); } catch (e) {}
      }
    }

    function abortP2pTransfer(transferId, notifyPeer, reason) {
      var tr = p2pTransfers[transferId];
      if (!tr || tr.finished) return;
      tr.aborted = true;
      tr.finished = true;
      if (notifyPeer && tr.peerId) {
        broadcastRoom({ type: 'p2p-cancel', to: tr.peerId, transferId: transferId, reason: reason || '' });
      }
      if (tr.writer && typeof tr.writer.abort === 'function') {
        try { tr.writer.abort().catch(function () {}); } catch (e) {}
      }
      if (tr.up) {
        tr.up.state = 'cancelled';
        tr.up.note = reason || 'ยกเลิกการโอน P2P แล้ว';
        tr.up.etaText = '';
      }
      cleanupP2pTransfer(transferId);
      emit();
    }

    function flushPendingIce(tr) {
      if (!tr || !tr.pc || !tr.pc.remoteDescription || !tr.pendingIce.length) return;
      var q = tr.pendingIce.slice();
      tr.pendingIce = [];
      q.forEach(function (cand) {
        tr.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(function () {});
      });
    }

    function shareP2pFiles(fileList) {
      var list = Array.prototype.slice.call(fileList || []).filter(Boolean);
      if (!list.length) return { error: 'ไม่ได้เลือกไฟล์' };
      if (!channelTopic(room, allowTeam)) {
        return { error: 'กรุณาเข้าห้องด้วยโค้ดเลข 6 หลักก่อนส่งไฟล์' };
      }
      if (!p2pSupported) {
        return { error: 'เบราว์เซอร์นี้ไม่รองรับการส่งตรง P2P (WebRTC)' };
      }
      var added = 0;
      var errors = [];
      for (var i = 0; i < list.length; i++) {
        var f = list[i];
        if (!f || f.size <= 0) { errors.push((f ? f.name : 'ไฟล์') + ': ไฟล์ว่าง (0 B)'); continue; }
        var id = randomId('p2p');
        localP2pFiles[id] = {
          id: id,
          file: f,
          name: f.name || 'file',
          size: f.size,
          mime: f.type || 'application/octet-stream',
          createdAt: Date.now()
        };
        added++;
      }
      if (added > 0) {
        broadcastP2pOfferList();
        emit();
      }
      if (errors.length) return { error: errors.join(' · ') };
      return { ok: true, p2p: true, count: added };
    }

    function removeP2pOffer(offerId) {
      if (!localP2pFiles[offerId]) return;
      delete localP2pFiles[offerId];
      Object.keys(p2pTransfers).forEach(function (tid) {
        if (p2pTransfers[tid] && p2pTransfers[tid].offerId === offerId && p2pTransfers[tid].role === 'send') {
          abortP2pTransfer(tid, true, 'ผู้ส่งยกเลิกการแชร์ไฟล์แล้ว');
        }
      });
      broadcastP2pOfferList();
      emit();
    }

    async function waitDataChannelDrain(dc, tr) {
      if (!dc || tr.aborted || destroyed) return;
      if (dc.bufferedAmount <= P2P_HIGH_WATER) return;
      await new Promise(function (resolve) {
        var done = false;
        function finish() {
          if (done) return;
          done = true;
          clearInterval(poll);
          try { dc.removeEventListener('bufferedamountlow', onLow); } catch (e) {}
          resolve();
        }
        function onLow() {
          if (dc.bufferedAmount <= P2P_LOW_WATER) finish();
        }
        try { dc.addEventListener('bufferedamountlow', onLow); } catch (e) {}
        var poll = setInterval(function () {
          if (tr.aborted || destroyed || dc.readyState !== 'open' || dc.bufferedAmount <= P2P_LOW_WATER) finish();
        }, 20);
      });
    }

    async function handleP2pRequest(p) {
      var offer = localP2pFiles[p.offerId];
      if (!offer || !offer.file) {
        broadcastRoom({ type: 'p2p-cancel', to: p.from, transferId: p.transferId, reason: 'ไฟล์ถูกยกเลิกหรือปิดหน้าไปแล้ว' });
        return;
      }
      if (!p2pSupported) {
        broadcastRoom({ type: 'p2p-cancel', to: p.from, transferId: p.transferId, reason: 'เครื่องผู้ส่งไม่รองรับ WebRTC' });
        return;
      }

      var tid = p.transferId;
      var pc = new RTCPeerConnection({ iceServers: P2P_ICE_SERVERS });
      var dc = pc.createDataChannel('soc-p2p', { ordered: true });
      dc.binaryType = 'arraybuffer';
      try { dc.bufferedAmountLowThreshold = P2P_LOW_WATER; } catch (e) {}

      var up = {
        id: tid,
        name: offer.name,
        size: offer.size,
        loaded: 0,
        percent: 0,
        speedBps: 0,
        etaText: '',
        startedAt: Date.now(),
        state: 'uploading',
        direction: 'up',
        isP2p: true,
        note: '⚡ กำลังเชื่อมต่อตรงกับ ' + (p.fromName || 'เครื่องปลายทาง') + '…',
        abortRef: { aborted: false, xhrs: [], onCancel: function () { abortP2pTransfer(tid, true, 'ผู้ส่งยกเลิกการส่ง'); } }
      };
      uploads.unshift(up);

      var tr = {
        id: tid,
        role: 'send',
        peerId: p.from,
        offerId: offer.id,
        pc: pc,
        dc: dc,
        up: up,
        aborted: false,
        finished: false,
        pendingIce: []
      };
      p2pTransfers[tid] = tr;
      emit();

      pc.onicecandidate = function (ev) {
        if (ev.candidate && !tr.aborted) {
          broadcastRoom({ type: 'p2p-ice', to: p.from, transferId: tid, candidate: ev.candidate });
        }
      };
      pc.onconnectionstatechange = function () {
        if (tr.finished || tr.aborted) return;
        if (pc.connectionState === 'failed') {
          tr.finished = true;
          up.state = 'error';
          up.note = 'เชื่อมต่อตรงไม่สำเร็จ (อาจติด Firewall/คนละเครือข่าย)';
          up.etaText = '';
          cleanupP2pTransfer(tid);
          emit();
        }
      };

      dc.onmessage = function (ev) {
        if (typeof ev.data !== 'string') return;
        try {
          var msg = JSON.parse(ev.data);
          if (msg && msg.type === 'ack' && !tr.finished) {
            tr.finished = true;
            up.loaded = offer.size;
            up.percent = 100;
            up.etaText = '';
            up.state = 'done';
            up.note = '✓ ส่งตรง P2P สำเร็จ (' + (p.fromName || 'ปลายทาง') + ' รับครบแล้ว)';
            emit();
            setTimeout(function () { cleanupP2pTransfer(tid); }, 300);
            setTimeout(function () {
              uploads = uploads.filter(function (u) { return u.id !== up.id; });
              emit();
            }, 4000);
          }
        } catch (e) {}
      };

      dc.onopen = async function () {
        if (tr.aborted || destroyed) return;
        up.startedAt = Date.now();
        up.note = '⚡ กำลังส่งตรง P2P ไปยัง ' + (p.fromName || 'เครื่องปลายทาง') + '…';
        emit();
        try {
          dc.send(JSON.stringify({ type: 'meta', name: offer.name, size: offer.size, mime: offer.mime }));
          var offset = 0;
          var lastUi = 0;
          while (offset < offer.size && !tr.aborted && !destroyed) {
            if (dc.readyState !== 'open') throw new Error('การเชื่อมต่อ P2P ขาดหายระหว่างส่ง');
            await waitDataChannelDrain(dc, tr);
            if (tr.aborted || destroyed || dc.readyState !== 'open') break;
            var end = Math.min(offset + P2P_CHUNK_SIZE, offer.size);
            var buf = await offer.file.slice(offset, end).arrayBuffer();
            if (tr.aborted || destroyed || dc.readyState !== 'open') break;
            dc.send(buf);
            offset = end;
            var now = Date.now();
            if (now - lastUi >= 120 || offset >= offer.size) {
              lastUi = now;
              var elapsed = Math.max(0.1, (now - up.startedAt) / 1000);
              var speed = offset / elapsed;
              up.loaded = offset;
              up.percent = offer.size > 0 ? Math.min(99, Math.round((offset / offer.size) * 100)) : 99;
              up.speedBps = speed;
              up.etaText = formatEta(offer.size - offset, speed);
              emit();
            }
          }
          if (!tr.aborted && !destroyed && dc.readyState === 'open') {
            dc.send(JSON.stringify({ type: 'eof', totalBytes: offer.size }));
            up.note = '⚡ ส่งครบแล้ว · รอเครื่องปลายทางบันทึกลงดิสก์…';
            emit();
          }
        } catch (err) {
          if (!tr.aborted && !tr.finished) {
            tr.finished = true;
            up.state = 'error';
            up.note = (err && err.message) ? err.message : 'ส่งไฟล์ P2P ไม่สำเร็จ';
            up.etaText = '';
            cleanupP2pTransfer(tid);
            emit();
          }
        }
      };

      try {
        var rtcOffer = await pc.createOffer();
        await pc.setLocalDescription(rtcOffer);
        broadcastRoom({ type: 'p2p-rtc-offer', to: p.from, transferId: tid, offerId: offer.id, sdp: pc.localDescription });
      } catch (err) {
        tr.finished = true;
        up.state = 'error';
        up.note = 'สร้างการเชื่อมต่อ P2P ไม่สำเร็จ';
        cleanupP2pTransfer(tid);
        emit();
      }
    }

    async function requestP2pDownload(offer, writableStream) {
      if (!offer || !offer.id || !offer.ownerId) return { error: 'ไม่พบข้อมูลไฟล์ P2P' };
      if (!p2pSupported) return { error: 'เบราว์เซอร์นี้ไม่รองรับการรับไฟล์ตรง P2P (WebRTC)' };
      if (rtStatus !== 'online') return { error: 'กำลังเชื่อมต่อห้อง Realtime กรุณารอสักครู่' };

      var tid = randomId('tr');
      var up = {
        id: tid,
        name: offer.name,
        size: offer.size || 0,
        loaded: 0,
        percent: 0,
        speedBps: 0,
        etaText: '',
        startedAt: Date.now(),
        state: 'uploading',
        direction: 'down',
        isP2p: true,
        note: '⚡ กำลังเชื่อมต่อตรงกับ ' + (offer.ownerName || 'เครื่องผู้ส่ง') + '…',
        abortRef: { aborted: false, xhrs: [], onCancel: function () { abortP2pTransfer(tid, true, 'ผู้รับยกเลิกการรับไฟล์'); } }
      };
      uploads.unshift(up);

      var tr = {
        id: tid,
        role: 'recv',
        peerId: offer.ownerId,
        offerId: offer.id,
        pc: null,
        dc: null,
        writer: writableStream || null,
        writeChain: Promise.resolve(),
        chunks: writableStream ? null : [],
        received: 0,
        total: offer.size || 0,
        name: offer.name,
        mime: offer.mime || 'application/octet-stream',
        up: up,
        aborted: false,
        finished: false,
        pendingIce: []
      };
      p2pTransfers[tid] = tr;
      emit();

      broadcastRoom({ type: 'p2p-request', to: offer.ownerId, transferId: tid, offerId: offer.id });
      return { ok: true, transferId: tid };
    }

    async function handleP2pRtcOffer(p) {
      var tr = p2pTransfers[p.transferId];
      if (!tr || tr.role !== 'recv' || tr.aborted) return;

      var pc = new RTCPeerConnection({ iceServers: P2P_ICE_SERVERS });
      tr.pc = pc;
      pc.onicecandidate = function (ev) {
        if (ev.candidate && !tr.aborted) {
          broadcastRoom({ type: 'p2p-ice', to: p.from, transferId: tr.id, candidate: ev.candidate });
        }
      };
      pc.onconnectionstatechange = function () {
        if (tr.finished || tr.aborted) return;
        if (pc.connectionState === 'failed') {
          tr.finished = true;
          if (tr.writer && typeof tr.writer.abort === 'function') {
            try { tr.writer.abort().catch(function () {}); } catch (e) {}
          }
          tr.up.state = 'error';
          tr.up.note = 'เชื่อมต่อตรงไม่สำเร็จ (อาจติด Firewall/คนละเครือข่าย — ลองใช้ LAN/Wi-Fi วงเดียวกัน)';
          tr.up.etaText = '';
          cleanupP2pTransfer(tr.id);
          emit();
        }
      };

      pc.ondatachannel = function (ev) {
        var dc = ev.channel;
        tr.dc = dc;
        dc.binaryType = 'arraybuffer';
        var lastUi = 0;

        dc.onopen = function () {
          tr.up.startedAt = Date.now();
          tr.up.note = tr.writer ? '⚡ กำลังรับตรง P2P และเขียนลงดิสก์…' : '⚡ กำลังรับไฟล์ตรง P2P…';
          emit();
        };

        dc.onmessage = function (msgEv) {
          if (tr.aborted || tr.finished) return;
          if (typeof msgEv.data === 'string') {
            var ctrl = null;
            try { ctrl = JSON.parse(msgEv.data); } catch (e) {}
            if (!ctrl) return;
            if (ctrl.type === 'meta') {
              if (ctrl.size > 0) tr.total = ctrl.size;
              if (ctrl.name) tr.name = ctrl.name;
              if (ctrl.mime) tr.mime = ctrl.mime;
            } else if (ctrl.type === 'eof') {
              tr.writeChain = tr.writeChain.then(async function () {
                if (tr.aborted || tr.finished) return;
                if (tr.writer) {
                  await tr.writer.close();
                  tr.writer = null;
                } else {
                  var blob = new Blob(tr.chunks || [], { type: tr.mime || 'application/octet-stream' });
                  tr.chunks = null;
                  var url = URL.createObjectURL(blob);
                  var a = document.createElement('a');
                  a.href = url;
                  a.download = tr.name || 'file';
                  a.style.display = 'none';
                  document.body.appendChild(a);
                  a.click();
                  setTimeout(function () {
                    try { a.remove(); } catch (e) {}
                    try { URL.revokeObjectURL(url); } catch (e) {}
                  }, 15000);
                }
                tr.finished = true;
                try { if (dc.readyState === 'open') dc.send(JSON.stringify({ type: 'ack' })); } catch (e) {}
                tr.up.loaded = tr.total || tr.received;
                tr.up.percent = 100;
                tr.up.etaText = '';
                tr.up.state = 'done';
                tr.up.note = '✓ รับไฟล์ P2P เสร็จสมบูรณ์';
                emit();
                setTimeout(function () { cleanupP2pTransfer(tr.id); }, 300);
                setTimeout(function () {
                  uploads = uploads.filter(function (u) { return u.id !== tr.up.id; });
                  emit();
                }, 4000);
              }).catch(function (err) {
                if (tr.finished) return;
                tr.finished = true;
                tr.up.state = 'error';
                tr.up.note = (err && err.message) ? err.message : 'บันทึกไฟล์ไม่สำเร็จ';
                tr.up.etaText = '';
                cleanupP2pTransfer(tr.id);
                emit();
              });
            }
            return;
          }

          var raw = msgEv.data;
          var byteLen = raw && typeof raw.byteLength === 'number' ? raw.byteLength : (raw && raw.size ? raw.size : 0);
          if (tr.writer) {
            tr.writeChain = tr.writeChain.then(function () {
              if (tr.aborted || !tr.writer) return;
              return tr.writer.write(raw);
            });
          } else if (tr.chunks) {
            tr.chunks.push(raw);
          }
          tr.received += byteLen;
          var now = Date.now();
          if (now - lastUi >= 120 || (tr.total > 0 && tr.received >= tr.total)) {
            lastUi = now;
            var elapsed = Math.max(0.1, (now - tr.up.startedAt) / 1000);
            var speed = tr.received / elapsed;
            tr.up.loaded = tr.received;
            tr.up.percent = tr.total > 0 ? Math.min(99, Math.round((tr.received / tr.total) * 100)) : 50;
            tr.up.speedBps = speed;
            tr.up.etaText = tr.total > 0 ? formatEta(tr.total - tr.received, speed) : '';
            emit();
          }
        };
      };

      try {
        await pc.setRemoteDescription(new RTCSessionDescription(p.sdp));
        flushPendingIce(tr);
        var ans = await pc.createAnswer();
        await pc.setLocalDescription(ans);
        broadcastRoom({ type: 'p2p-rtc-answer', to: p.from, transferId: tr.id, sdp: pc.localDescription });
      } catch (err) {
        tr.finished = true;
        tr.up.state = 'error';
        tr.up.note = 'ตอบรับการเชื่อมต่อ P2P ไม่สำเร็จ';
        cleanupP2pTransfer(tr.id);
        emit();
      }
    }

    async function uploadFiles(fileList, noteText, groupText) {
      var list = Array.prototype.slice.call(fileList || []).filter(Boolean);
      if (!list.length) return;
      if (!channelTopic(room, allowTeam)) {
        return { error: 'กรุณาเข้าห้องด้วยโค้ดเลข 6 หลักก่อนอัปโหลด' };
      }

      var errors = [];
      var p2pList = [];
      var activeMax = maxFileBytes || MAX_FILE_BYTES;
      for (var i = 0; i < list.length; i++) {
        var f = list[i];
        if (f.size <= 0) { errors.push(f.name + ': ไฟล์ว่าง (0 B)'); continue; }
        if (f.size > activeMax) {
          if (p2pSupported) { p2pList.push(f); continue; }
          errors.push(f.name + ': ขนาดเกิน ' + formatBytes(activeMax));
          continue;
        }
        startSingleUpload(f, noteText, groupText);
      }
      if (p2pList.length) {
        var p2pRes = shareP2pFiles(p2pList);
        if (p2pRes && p2pRes.error) errors.push(p2pRes.error);
      }
      if (errors.length) return { error: errors.join(' · ') };
      return p2pList.length ? { ok: true, p2p: true, count: p2pList.length } : { ok: true };
    }

    function startSingleUpload(file, noteText, groupText) {
      var abortRef = { aborted: false, xhrs: [] };
      var up = {
        id: randomId('up'),
        name: file.name || 'file',
        size: file.size || 0,
        loaded: 0,
        percent: 0,
        speedBps: 0,
        etaText: '',
        startedAt: Date.now(),
        state: 'uploading', // uploading | done | error | cancelled
        note: 'กำลังเตรียมอัปโหลด…',
        abortRef: abortRef
      };
      uploads.unshift(up);
      emit();

      var lastUi = 0;
      (async function () {
        try {
          var tokenInfo = await callApi({
            action: 'upload-token',
            room: room,
            filename: file.name,
            size: file.size,
            contentType: file.type || 'application/octet-stream',
            uploader: displayName,
            note: String(noteText || '').trim().slice(0, 100),
            group: String(groupText || '').trim().slice(0, 80)
          });
          if (abortRef.aborted || destroyed) return;
          up.startedAt = Date.now();
          up.note = tokenInfo && tokenInfo.provider === 'cf-kv'
            ? 'กำลังอัปโหลดผ่านระบบสำรอง Cloudflare…'
            : (file.size > MULTIPART_THRESHOLD ? 'กำลังอัปโหลดแบบแบ่งส่วน (ข้ามเน็ตเสถียร)…' : 'กำลังอัปโหลดฝากไว้ชั่วคราว…');
          emit();

          await uploadFileToBlob(file, tokenInfo, function (loaded, total) {
            var now = Date.now();
            if (now - lastUi < 100 && loaded < total) return;
            lastUi = now;
            var elapsed = Math.max(0.1, (now - up.startedAt) / 1000);
            var speed = loaded / elapsed;
            up.loaded = loaded;
            up.percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 99;
            up.speedBps = speed;
            up.etaText = formatEta(total - loaded, speed);
            emit();
          }, abortRef);

          if (abortRef.aborted || destroyed) return;
          var confirmedFile = null;
          try {
            var confirmRes = await callApi({
              action: 'confirm-upload',
              room: room,
              pathname: tokenInfo.pathname,
              size: file.size,
              provider: (tokenInfo && tokenInfo.provider) || provider
            });
            if (confirmRes && confirmRes.file) confirmedFile = confirmRes.file;
          } catch (e) {
            /* best effort: refreshList below reconciles */
          }
          if (abortRef.aborted || destroyed) return;
          if (confirmedFile && confirmedFile.pathname) {
            var exists = files.some(function (x) { return x.pathname === confirmedFile.pathname; });
            if (!exists) {
              files = [confirmedFile].concat(files);
              totalBytes = files.reduce(function (s, x) { return s + (Number(x.size) || 0); }, 0);
            }
          }
          up.loaded = file.size;
          up.percent = 100;
          up.etaText = '';
          up.state = 'done';
          up.note = '✓ อัปโหลดเรียบร้อย — อีกเครื่องเห็นทันที';
          emit();

          broadcastRoom({ type: 'file-added', file: confirmedFile, fileName: file.name });
          refreshList(true);
          setTimeout(function () {
            uploads = uploads.filter(function (u) { return u.id !== up.id; });
            emit();
          }, 3200);
        } catch (err) {
          if (destroyed) return;
          if (abortRef.aborted) {
            up.state = 'cancelled';
            up.note = 'ยกเลิกการอัปโหลดแล้ว';
          } else {
            up.state = 'error';
            up.note = (err && err.message) ? err.message : 'อัปโหลดไม่สำเร็จ';
          }
          up.etaText = '';
          emit();
        }
      })();
    }

    function cancelUpload(uploadId) {
      var up = uploads.filter(function (u) { return u.id === uploadId; })[0];
      if (!up) return;
      if (up.state === 'uploading' && up.abortRef) {
        up.abortRef.aborted = true;
        if (typeof up.abortRef.onCancel === 'function') {
          up.abortRef.onCancel();
          return;
        }
        up.abortRef.xhrs.forEach(function (x) { try { x.abort(); } catch (e) {} });
        up.state = 'cancelled';
        up.note = 'ยกเลิกการอัปโหลดแล้ว';
        emit();
      } else {
        uploads = uploads.filter(function (u) { return u.id !== uploadId; });
        emit();
      }
    }

    async function downloadFile(fileObj) {
      if (!fileObj || !fileObj.pathname) return;
      busyPaths[fileObj.pathname] = 'downloading';
      emit();
      try {
        var data = await callApi({ action: 'download-url', room: room, pathname: fileObj.pathname });
        if (!data || !data.downloadUrl) throw new Error('สร้างลิงก์ดาวน์โหลดไม่สำเร็จ');
        var a = document.createElement('a');
        a.href = data.downloadUrl;
        a.download = fileObj.name || 'file';
        a.rel = 'noopener';
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { try { document.body.removeChild(a); } catch (e) {} }, 200);
        downloadedLocal[fileObj.pathname] = data.downloadUrl;
        confirmFinishPath = null;
        return { ok: true };
      } catch (err) {
        return { error: err && err.message ? err.message : 'ดาวน์โหลดไม่สำเร็จ' };
      } finally {
        delete busyPaths[fileObj.pathname];
        emit();
      }
    }

    async function finishFile(fileObj, force) {
      if (!fileObj || !fileObj.pathname) return;
      /* Safety guard: require 1-click inline confirmation if this tab hasn't clicked Download yet */
      if (!force && !downloadedLocal[fileObj.pathname] && confirmFinishPath !== fileObj.pathname) {
        confirmFinishPath = fileObj.pathname;
        emit();
        return { confirm: true };
      }
      confirmFinishPath = null;
      busyPaths[fileObj.pathname] = 'finishing';
      emit();
      try {
        await callApi({ action: 'finish', room: room, pathname: fileObj.pathname });
        delete downloadedLocal[fileObj.pathname];
        files = files.filter(function (f) { return f.pathname !== fileObj.pathname; });
        totalBytes = files.reduce(function (s, f) { return s + f.size; }, 0);
        broadcastRoom({ type: 'file-removed', pathnames: [fileObj.pathname], kind: 'finished', fileName: fileObj.name });
        return { ok: true };
      } catch (err) {
        return { error: err && err.message ? err.message : 'ลบไฟล์ไม่สำเร็จ' };
      } finally {
        delete busyPaths[fileObj.pathname];
        emit();
      }
    }

    function cancelConfirmFinish() {
      confirmFinishPath = null;
      emit();
    }

    async function setGroup(pathnames, groupName) {
      var list = (Array.isArray(pathnames) ? pathnames : []).filter(Boolean);
      if (!list.length) return { error: 'กรุณาเลือกอย่างน้อย 1 ไฟล์' };
      var clean = String(groupName || '').trim().slice(0, 80);
      loadingList = true;
      emit();
      try {
        await callApi({ action: 'set-group', room: room, pathnames: list, group: clean });
        var set = {};
        list.forEach(function (p) { set[p] = true; });
        files = files.map(function (f) {
          return set[f.pathname] ? Object.assign({}, f, { group: clean }) : f;
        });
        broadcastRoom({ type: 'refresh', kind: 'grouped', groupName: clean });
        return { ok: true, group: clean };
      } catch (err) {
        return { error: err && err.message ? err.message : 'จัดกลุ่มไฟล์ไม่สำเร็จ' };
      } finally {
        loadingList = false;
        emit();
      }
    }

    async function finishMany(pathnames, groupName) {
      var list = (Array.isArray(pathnames) ? pathnames : []).filter(Boolean);
      if (!list.length) return;
      loadingList = true;
      emit();
      try {
        await callApi({ action: 'finish-many', room: room, pathnames: list });
        var set = {};
        list.forEach(function (p) { set[p] = true; delete downloadedLocal[p]; });
        files = files.filter(function (f) { return !set[f.pathname]; });
        totalBytes = files.reduce(function (s, f) { return s + f.size; }, 0);
        confirmFinishPath = null;
        broadcastRoom({ type: 'file-removed', pathnames: list, kind: 'finished-group', groupName: groupName || '' });
        return { ok: true };
      } catch (err) {
        return { error: err && err.message ? err.message : 'ลบไฟล์กลุ่มนี้ไม่สำเร็จ' };
      } finally {
        loadingList = false;
        emit();
      }
    }

    async function finishAll() {
      if (!files.length) return;
      loadingList = true;
      emit();
      try {
        await callApi({ action: 'finish-all', room: room });
        files = [];
        totalBytes = 0;
        downloadedLocal = {};
        confirmFinishPath = null;
        broadcastRoom({ type: 'file-removed', all: true, kind: 'finished-all' });
        return { ok: true };
      } catch (err) {
        return { error: err && err.message ? err.message : 'ลบไฟล์ทั้งหมดไม่สำเร็จ' };
      } finally {
        loadingList = false;
        emit();
      }
    }

    function sendQuickText(raw) {
      var text = String(raw || '').trim().slice(0, 2000);
      if (!text) return false;
      broadcastRoom({ type: 'text', text: text });
      messages.unshift({ id: randomId('msg'), text: text, fromName: displayName + ' (คุณ)', fromIcon: device.icon, at: Date.now() });
      if (messages.length > 10) messages.pop();
      emit();
      return true;
    }

    function clearMessages() {
      messages = [];
      emit();
    }

    function disconnectRealtime() {
      peers = [];
      knownPeerIds = {};
      remoteP2pOffers = {};
      Object.keys(p2pTransfers).forEach(function (tid) { cleanupP2pTransfer(tid); });
      if (channel && sb) {
        var ch = channel;
        channel = null;
        try { ch.untrack(); } catch (e) {}
        try { sb.removeChannel(ch); } catch (e) {}
      }
      rtStatus = 'idle';
    }

    function joinRoom(nextRoom) {
      if (destroyed) return;
      if (typeof nextRoom === 'string') room = sanitizeRoom(nextRoom);
      disconnectRealtime();
      localP2pFiles = {};
      confirmFinishPath = null;
      messages = [];
      files = [];
      totalBytes = 0;
      apiError = '';

      var topic = channelTopic(room, allowTeam);
      if (!topic) {
        emit();
        return;
      }

      refreshList(false);

      if (sb && typeof sb.channel === 'function') {
        rtStatus = 'connecting';
        emit();
        var ch = sb.channel(topic, {
          config: { presence: { key: selfId }, broadcast: { self: false, ack: false } }
        });
        channel = ch;

        ch.on('presence', { event: 'sync' }, function () {
          if (channel !== ch || destroyed) return;
          peers = normalizePeers(ch.presenceState(), selfId);
          var alive = {};
          var hasNewPeer = false;
          peers.forEach(function (pr) {
            alive[pr.peerId] = true;
            if (!knownPeerIds[pr.peerId]) hasNewPeer = true;
          });
          knownPeerIds = alive;
          Object.keys(remoteP2pOffers).forEach(function (ownerId) {
            if (!alive[ownerId]) delete remoteP2pOffers[ownerId];
          });
          if (hasNewPeer && Object.keys(localP2pFiles).length > 0) {
            broadcastP2pOfferList();
          }
          emit();
        });

        ch.on('broadcast', { event: 'drop' }, function (msg) {
          if (channel !== ch || destroyed) return;
          var p = msg && msg.payload;
          if (!p) return;
          if (p.type === 'file-added') {
            if (p.file && p.file.pathname && !files.some(function (f) { return f.pathname === p.file.pathname; })) {
              files = [p.file].concat(files);
              totalBytes = files.reduce(function (s, f) { return s + (Number(f.size) || 0); }, 0);
              emit();
            }
            if (typeof opts.onRemoteEvent === 'function') opts.onRemoteEvent({ kind: 'uploaded', fileName: p.fileName || (p.file && p.file.name) || '' });
            refreshList(true);
          } else if (p.type === 'file-removed') {
            if (p.all) {
              files = [];
              totalBytes = 0;
              downloadedLocal = {};
            } else if (Array.isArray(p.pathnames) && p.pathnames.length) {
              var rm = {};
              p.pathnames.forEach(function (x) { rm[x] = true; delete downloadedLocal[x]; });
              files = files.filter(function (f) { return !rm[f.pathname]; });
              totalBytes = files.reduce(function (s, f) { return s + (Number(f.size) || 0); }, 0);
            }
            emit();
            if (typeof opts.onRemoteEvent === 'function') opts.onRemoteEvent(p);
            refreshList(true);
          } else if (p.type === 'refresh') {
            refreshList(true);
            if (typeof opts.onRemoteEvent === 'function') opts.onRemoteEvent(p);
          } else if (p.type === 'text' && p.text) {
            messages.unshift({ id: randomId('msg'), text: String(p.text).slice(0, 2000), fromName: p.fromName || 'อุปกรณ์อื่น', fromIcon: p.fromIcon || '💻', at: Date.now() });
            if (messages.length > 10) messages.pop();
            emit();
          } else if (p.type === 'p2p-offer-list' && p.from) {
            var prevIds = {};
            (remoteP2pOffers[p.from] || []).forEach(function (x) { prevIds[x.id] = true; });
            var incoming = Array.isArray(p.offers) ? p.offers : [];
            var mapped = incoming.map(function (o) {
              return {
                id: String(o.id || ''),
                name: String(o.name || 'file'),
                size: Number(o.size) || 0,
                mime: String(o.mime || 'application/octet-stream'),
                createdAt: Number(o.createdAt) || Date.now(),
                ownerId: p.from,
                ownerName: p.fromName || 'อุปกรณ์อื่น',
                ownerIcon: p.fromIcon || '💻'
              };
            }).filter(function (o) { return !!o.id; });
            if (mapped.length) remoteP2pOffers[p.from] = mapped;
            else delete remoteP2pOffers[p.from];
            var newlyAdded = mapped.filter(function (o) { return !prevIds[o.id]; });
            if (newlyAdded.length && typeof opts.onRemoteEvent === 'function') {
              opts.onRemoteEvent({ kind: 'uploaded', fileName: '⚡ P2P: ' + newlyAdded[0].name });
            }
            emit();
          } else if (p.type === 'p2p-request' && p.to === selfId) {
            handleP2pRequest(p);
          } else if (p.type === 'p2p-rtc-offer' && p.to === selfId) {
            handleP2pRtcOffer(p);
          } else if (p.type === 'p2p-rtc-answer' && p.to === selfId) {
            var trAns = p2pTransfers[p.transferId];
            if (trAns && trAns.pc && !trAns.aborted) {
              trAns.pc.setRemoteDescription(new RTCSessionDescription(p.sdp)).then(function () {
                flushPendingIce(trAns);
              }).catch(function () {});
            }
          } else if (p.type === 'p2p-ice' && p.to === selfId && p.candidate) {
            var trIce = p2pTransfers[p.transferId];
            if (trIce && !trIce.aborted) {
              if (trIce.pc && trIce.pc.remoteDescription) {
                trIce.pc.addIceCandidate(new RTCIceCandidate(p.candidate)).catch(function () {});
              } else {
                trIce.pendingIce.push(p.candidate);
              }
            }
          } else if (p.type === 'p2p-cancel' && p.to === selfId) {
            abortP2pTransfer(p.transferId, false, p.reason || 'อีกเครื่องยกเลิกการโอน P2P');
          }
        });

        ch.subscribe(function (st) {
          if (channel !== ch || destroyed) return;
          if (st === 'SUBSCRIBED') {
            rtStatus = 'online';
            ch.track({ peerId: selfId, name: displayName, icon: device.icon, deviceLabel: device.label }).catch(function () {});
            if (Object.keys(localP2pFiles).length > 0) broadcastP2pOfferList();
            emit();
          }
        });
      }
    }

    function setName(next) {
      var clean = String(next || '').trim().slice(0, 40);
      if (!clean) return;
      displayName = clean;
      try { localStorage.setItem(NAME_STORAGE_KEY, clean); } catch (e) {}
      if (channel && rtStatus === 'online') {
        channel.track({ peerId: selfId, name: displayName, icon: device.icon, deviceLabel: device.label }).catch(function () {});
      }
      emit();
    }

    function onPageHide() {
      if (channel) { try { channel.untrack(); } catch (e) {} }
    }
    function onFocusSync() {
      if (destroyed) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (channelTopic(room, allowTeam)) refreshList(true);
    }
    var fallbackTimer = null;
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
      window.addEventListener('focus', onFocusSync);
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onFocusSync);
      fallbackTimer = setInterval(function () {
        if (destroyed || rtStatus === 'online') return;
        if (typeof document !== 'undefined' && document.hidden) return;
        if (channelTopic(room, allowTeam)) refreshList(true);
      }, 12000);
    }

    function destroy() {
      destroyed = true;
      if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; }
      if (typeof window !== 'undefined') {
        window.removeEventListener('pagehide', onPageHide);
        window.removeEventListener('focus', onFocusSync);
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onFocusSync);
      }
      uploads.forEach(function (u) {
        if (u.abortRef) {
          u.abortRef.aborted = true;
          u.abortRef.xhrs.forEach(function (x) { try { x.abort(); } catch (e) {} });
        }
      });
      disconnectRealtime();
    }

    return {
      joinRoom: joinRoom,
      refreshList: refreshList,
      uploadFiles: uploadFiles,
      shareP2pFiles: shareP2pFiles,
      removeP2pOffer: removeP2pOffer,
      requestP2pDownload: requestP2pDownload,
      cancelUpload: cancelUpload,
      downloadFile: downloadFile,
      finishFile: finishFile,
      cancelConfirmFinish: cancelConfirmFinish,
      setGroup: setGroup,
      finishMany: finishMany,
      finishAll: finishAll,
      sendQuickText: sendQuickText,
      clearMessages: clearMessages,
      setName: setName,
      destroy: destroy
    };
  }

  /* ---------------- Polished UX/UI Widget ---------------- */

  function ensureStyles() {
    if (typeof document === 'undefined' || document.getElementById('soc-drop-styles')) return;
    var css = [
      '.sd-wrap { display: flex; flex-direction: column; gap: 14px; color: var(--text); font-size: 13px; }',
      '.sd-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 10px; }',
      '.sd-title { margin: 0; font-size: 16.5px; font-weight: 700; display: flex; align-items: center; gap: 8px; letter-spacing: -0.2px; }',
      '.sd-steps { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; }',
      '.sd-step { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: var(--muted); background: var(--bg-2); border: 1px solid var(--line); border-radius: 99px; padding: 3px 10px; }',
      '.sd-step b { color: var(--accent); font-weight: 600; }',
      '.sd-pill { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 99px; font-size: 12px; font-weight: 500; border: 1px solid var(--line); background: var(--bg-2); color: var(--muted); white-space: nowrap; }',
      '.sd-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dim); flex: none; }',
      '.sd-pill.is-on { border-color: rgba(63,191,143,0.45); background: rgba(63,191,143,0.12); color: var(--ok); }',
      '.sd-pill.is-on .sd-dot { background: var(--ok); box-shadow: 0 0 0 3px rgba(63,191,143,0.22); }',
      '.sd-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 11px 13px; border-radius: 13px; border: 1px solid var(--line); background: var(--bg-2); }',
      '.sd-seg { display: inline-flex; padding: 3px; border-radius: 10px; border: 1px solid var(--line); background: var(--panel); gap: 3px; }',
      '.sd-seg button { min-height: 32px; padding: 0 11px; border-radius: 7px; border: none; background: transparent; color: var(--muted); cursor: pointer; font-size: 12.5px; font-weight: 500; }',
      '.sd-seg button.active { background: var(--accent-soft); color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent-line); }',
      '.sd-btn { min-height: 36px; padding: 0 12px; border-radius: 9px; border: 1px solid var(--line); background: var(--panel); color: var(--text); cursor: pointer; font-size: 12.5px; font-weight: 500; display: inline-flex; align-items: center; justify-content: center; gap: 6px; transition: background 140ms ease, border-color 140ms ease, transform 90ms ease; }',
      '.sd-btn:hover:not(:disabled) { background: var(--panel-2); border-color: var(--line-2); }',
      '.sd-btn:active:not(:disabled) { transform: scale(0.98); }',
      '.sd-btn:disabled { opacity: 0.55; cursor: not-allowed; }',
      '.sd-btn.primary { border-color: var(--accent-line); background: var(--accent-soft); color: var(--accent); font-weight: 600; }',
      '.sd-btn.ok { border-color: rgba(63,191,143,0.5); background: rgba(63,191,143,0.16); color: var(--ok); font-weight: 600; }',
      '.sd-btn.danger { border-color: rgba(232,115,95,0.45); background: rgba(232,115,95,0.12); color: var(--danger); font-weight: 600; }',
      '.sd-input { min-height: 36px; padding: 0 11px; border-radius: 9px; border: 1px solid var(--line); background: var(--panel); color: var(--text); font-size: 13px; }',
      '.sd-mono { font-family: "IBM Plex Mono", monospace; }',
      '.sd-qr-box { display: flex; flex-wrap: wrap; align-items: center; gap: 15px; padding: 14px; border-radius: 14px; border: 1px solid var(--accent-line); background: linear-gradient(135deg, var(--accent-soft) 0%, var(--bg-2) 55%); }',
      '.sd-qr-canvas { width: 144px; height: 144px; flex: none; border-radius: 11px; background: #fff; padding: 9px; display: grid; place-items: center; box-shadow: 0 4px 14px rgba(0,0,0,0.12); }',
      '.sd-dropzone { position: relative; border-radius: 15px; border: 2px dashed var(--line-2); background: radial-gradient(circle at 50% 0%, var(--accent-soft) 0%, transparent 65%), var(--bg-2); padding: 24px 16px; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 8px; cursor: pointer; transition: border-color 160ms ease, background 160ms ease, transform 140ms ease; }',
      '.sd-dropzone:hover { border-color: var(--accent-line); }',
      '.sd-dropzone.is-drag { border-color: var(--accent); background: var(--accent-soft); transform: scale(1.006); }',
      '.sd-dz-icon { width: 52px; height: 52px; border-radius: 15px; display: grid; place-items: center; font-size: 25px; background: var(--accent-soft); border: 1px solid var(--accent-line); }',
      '.sd-queue-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-top: 2px; }',
      '.sd-list { display: flex; flex-direction: column; gap: 9px; }',
      '.sd-file-card { border: 1px solid var(--line); border-radius: 14px; background: var(--bg-2); padding: 13px 14px; display: flex; flex-direction: column; gap: 10px; transition: border-color 160ms ease, box-shadow 160ms ease; }',
      '.sd-file-card:hover { border-color: var(--line-2); }',
      '.sd-file-card.is-dl { border-color: rgba(63,191,143,0.42); }',
      '.sd-file-card.is-sel { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent-line); }',
      '@keyframes sd-card-in { 0% { opacity: 0; transform: translateY(-6px); background: rgba(63,191,143,0.16); border-color: rgba(63,191,143,0.65); box-shadow: 0 0 0 3px rgba(63,191,143,0.18); } 25% { opacity: 1; transform: translateY(0); background: rgba(63,191,143,0.13); border-color: rgba(63,191,143,0.58); box-shadow: 0 0 0 3px rgba(63,191,143,0.14); } 100% { opacity: 1; transform: translateY(0); background: var(--bg-2); border-color: var(--line); box-shadow: 0 0 0 0 rgba(63,191,143,0); } }',
      '.sd-file-card.is-new { animation: sd-card-in 2s ease-out; border-color: rgba(63,191,143,0.55); }',
      '.sd-new-badge { display: inline-flex; align-items: center; margin-left: 6px; padding: 1px 7px; border-radius: 99px; font-size: 10.5px; font-weight: 700; line-height: 1.5; background: rgba(63,191,143,0.18); color: var(--ok); border: 1px solid rgba(63,191,143,0.45); vertical-align: middle; }',
      '.sd-status-strip { display: flex; flex-direction: column; gap: 7px; padding: 10px 13px; border-radius: 12px; border: 1px solid var(--line); background: var(--bg-2); }',
      '.sd-status-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }',
      '.sd-cap-track { height: 4px; border-radius: 99px; background: var(--line); overflow: hidden; }',
      '.sd-cap-fill { height: 100%; border-radius: 99px; background: var(--accent); transition: width 260ms ease, background 200ms ease; }',
      '.sd-up-meta { display: flex; flex-wrap: wrap; gap: 8px; }',
      '.sd-up-meta .sd-input { flex: 1 1 220px; min-width: 0; }',
      '.sd-chk { width: 18px; height: 18px; margin-top: 12px; flex: none; accent-color: var(--accent); cursor: pointer; }',
      '.sd-sel-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; border-radius: 12px; border: 1px solid var(--accent-line); background: var(--accent-soft); }',
      '.sd-group-box { border: 1px solid var(--accent-line); border-radius: 15px; background: linear-gradient(180deg, var(--accent-soft) 0%, var(--bg-2) 56px); padding: 12px; display: flex; flex-direction: column; gap: 10px; }',
      '.sd-group-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-bottom: 8px; border-bottom: 1px solid var(--line); }',
      '.sd-group-title { display: inline-flex; align-items: center; gap: 7px; font-size: 14px; font-weight: 700; color: var(--text); overflow-wrap: anywhere; }',
      '.sd-group-badge { font-size: 11.5px; font-weight: 500; color: var(--muted); background: var(--panel); border: 1px solid var(--line); border-radius: 99px; padding: 2px 9px; white-space: nowrap; }',
      '.sd-group-body { display: flex; flex-direction: column; gap: 8px; }',
      '.sd-group-body .sd-file-card { background: var(--panel); }',
      '.sd-file-top { display: flex; align-items: flex-start; gap: 11px; min-width: 0; }',
      '.sd-ftype { width: 44px; height: 44px; flex: none; border-radius: 11px; border: 1px solid var(--line); background: var(--panel); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1px; }',
      '.sd-ftype-ico { font-size: 19px; line-height: 1; }',
      '.sd-ftype-tag { font-family: "IBM Plex Mono", monospace; font-size: 8.5px; font-weight: 700; color: var(--dim); letter-spacing: 0.4px; }',
      '.sd-file-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }',
      '.sd-file-name { font-size: 14px; font-weight: 600; color: var(--text); overflow-wrap: anywhere; line-height: 1.35; }',
      '.sd-file-sub { display: flex; flex-wrap: wrap; align-items: center; gap: 5px 9px; font-size: 11.5px; color: var(--dim); }',
      '.sd-size-tag { font-family: "IBM Plex Mono", monospace; font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 99px; background: var(--panel); border: 1px solid var(--line); color: var(--text); }',
      '.sd-note-chip { font-size: 12px; color: var(--muted); background: var(--panel); border-left: 3px solid var(--accent); padding: 5px 9px; border-radius: 0 8px 8px 0; overflow-wrap: anywhere; }',
      '.sd-file-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }',
      '.sd-file-actions .sd-btn { flex: 1 1 150px; min-height: 38px; }',
      '.sd-prog-track { height: 7px; border-radius: 99px; background: var(--line); overflow: hidden; }',
      '.sd-prog-fill { height: 100%; border-radius: 99px; background: var(--accent); transition: width 120ms linear; }',
      '.sd-empty { border: 1px dashed var(--line); border-radius: 13px; padding: 20px 14px; text-align: center; color: var(--dim); font-size: 12.5px; background: var(--bg-2); }',
      '.sd-card { border: 1px solid var(--line); border-radius: 12px; background: var(--bg-2); padding: 11px 13px; display: flex; flex-direction: column; gap: 8px; }',
      '.sd-banner { padding: 9px 12px; border-radius: 10px; font-size: 12.5px; line-height: 1.45; }',
      '.sd-banner.info { border: 1px solid var(--accent-line); background: var(--accent-soft); color: var(--accent); }',
      '.sd-banner.err { border: 1px solid rgba(232,115,95,0.45); background: rgba(232,115,95,0.11); color: var(--danger); }',
      '@media (max-width: 480px) { .sd-file-actions .sd-btn { flex: 1 1 100%; } .sd-bar { padding: 10px; } }'
    ].join('\n');
    var st = document.createElement('style');
    st.id = 'soc-drop-styles';
    st.textContent = css;
    document.head.appendChild(st);
  }

  function mount(container, opts) {
    if (!container) return null;
    ensureStyles();
    opts = opts || {};

    var allowTeam = opts.allowTeam !== false;
    var initialRoom = sanitizeRoom(opts.room || (allowTeam ? 'TEAM' : ''));
    var showQr = !allowTeam && !!initialRoom;
    var showTextComposer = false;
    var soundOn = loadSoundPref();
    var textDraft = '';
    var roomInput = initialRoom === 'TEAM' ? '' : initialRoom;
    var noticeText = '';
    var noticeTimer = null;
    var confirmAll = false;
    var lastState = null;
    var lastRoom = initialRoom;
    var initializedList = false;
    var knownPaths = {};
    var freshPaths = {};
    var freshTimer = null;

    function markFresh(pathname) {
      if (!pathname) return;
      freshPaths[pathname] = Date.now() + 2400;
      if (freshTimer) clearTimeout(freshTimer);
      freshTimer = setTimeout(function () {
        var now = Date.now();
        var changed = false;
        Object.keys(freshPaths).forEach(function (k) {
          if (freshPaths[k] <= now) { delete freshPaths[k]; changed = true; }
        });
        if (changed) render();
      }, 2450);
    }

    var hiddenFileInput = document.createElement('input');
    hiddenFileInput.type = 'file';
    hiddenFileInput.multiple = true;
    hiddenFileInput.style.display = 'none';
    var hiddenP2pInput = document.createElement('input');
    hiddenP2pInput.type = 'file';
    hiddenP2pInput.multiple = true;
    hiddenP2pInput.style.display = 'none';

    function flash(msg) {
      noticeText = msg;
      if (noticeTimer) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(function () { noticeText = ''; render(); }, 3800);
      if (typeof opts.onFlash === 'function') opts.onFlash(msg);
      render();
    }

    var session = createSession({
      supabase: opts.supabase || (typeof window !== 'undefined' ? window.supabaseClient : null),
      apiBase: opts.apiBase || '/api/drop',
      room: initialRoom,
      allowTeam: allowTeam,
      name: opts.name,
      email: opts.email,
      role: opts.role,
      onRemoteEvent: function (ev) {
        if (ev.kind === 'uploaded' && ev.fileName) {
          if (soundOn) playArrivalChime();
          flash('📥 มีไฟล์ใหม่เข้าห้อง: ' + ev.fileName);
        } else if (ev.kind === 'finished' && ev.fileName) {
          flash('✓ จบงานและลบไฟล์ ' + ev.fileName + ' ออกจากระบบแล้ว');
        } else if (ev.kind === 'finished-all') {
          flash('✓ ลบไฟล์ทั้งหมดในห้องนี้เรียบร้อยแล้ว');
        }
      },
      onState: function (st) {
        if (st.room !== lastRoom) {
          lastRoom = st.room;
          initializedList = false;
          knownPaths = {};
          freshPaths = {};
        }
        if (Array.isArray(st.files)) {
          if (initializedList) {
            st.files.forEach(function (f) {
              if (f && f.pathname && !knownPaths[f.pathname]) markFresh(f.pathname);
            });
          }
          if (!st.loadingList) {
            initializedList = true;
            var nextKnown = {};
            st.files.forEach(function (f) {
              if (f && f.pathname) nextKnown[f.pathname] = true;
            });
            knownPaths = nextKnown;
          }
        }
        lastState = st;
        render();
      }
    });

    function onGlobalPaste(e) {
      if (!lastState || !channelTopic(lastState.room, allowTeam)) return;
      var t = e.target;
      var inTextField = t && /^(INPUT|TEXTAREA|SELECT)$/i.test(t.tagName) && t.type !== 'file';
      var filesFromClip = e.clipboardData && e.clipboardData.files;
      if (!filesFromClip || !filesFromClip.length) return;
      if (inTextField && String(t.value || '').trim().length > 0) return;
      e.preventDefault();
      var normalized = Array.prototype.slice.call(filesFromClip).map(normalizePastedFile);
      session.uploadFiles(normalized, '', '').then(function (res) {
        if (res && res.error) flash(res.error);
        else flash('📋 วางไฟล์จากคลิปบอร์ดแล้ว — กำลังอัปโหลด');
      });
    }
    if (typeof window !== 'undefined') window.addEventListener('paste', onGlobalPaste);

    hiddenFileInput.addEventListener('change', function () {
      if (hiddenFileInput.files && hiddenFileInput.files.length) {
        session.uploadFiles(hiddenFileInput.files, '', '').then(function (res) {
          if (res && res.error) flash(res.error);
          else if (res && res.p2p) flash('⚡ เปิดแชร์ไฟล์ใหญ่แบบส่งตรง P2P แล้ว — ให้อีกเครื่องกดรับได้เลย (เปิดหน้านี้ค้างไว้)');
        });
      }
      hiddenFileInput.value = '';
    });

    hiddenP2pInput.addEventListener('change', function () {
      if (hiddenP2pInput.files && hiddenP2pInput.files.length) {
        var res = session.shareP2pFiles(hiddenP2pInput.files);
        if (res && res.error) flash(res.error);
        else flash('⚡ เปิดแชร์ไฟล์แบบส่งตรง P2P แล้ว — ให้อีกเครื่องกดรับได้เลย (เปิดหน้านี้ค้างไว้)');
      }
      hiddenP2pInput.value = '';
    });

    function copyToClipboard(text, okMsg) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () { flash(okMsg || '✓ คัดลอกแล้ว'); }).catch(function () {});
      } else {
        try {
          var ta = document.createElement('textarea');
          ta.value = text;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          flash(okMsg || '✓ คัดลอกแล้ว');
        } catch (e) {}
      }
    }

    function renderQrInto(el, url) {
      if (!el || !url || !window.QRCode) return;
      el.innerHTML = '';
      try {
        new window.QRCode(el, {
          text: url,
          width: 126,
          height: 126,
          colorDark: '#0b0e13',
          colorLight: '#ffffff',
          correctLevel: window.QRCode.CorrectLevel.M
        });
      } catch (e) {}
    }

    function render() {
      var st = lastState;
      if (!st) return;

      var activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      var isEditableFocus = !!(activeEl && container.contains(activeEl) && /^(INPUT|TEXTAREA|SELECT)$/i.test(activeEl.tagName));
      var activeKey = isEditableFocus ? activeEl.getAttribute('data-sd') : null;
      var activeSel = activeKey && typeof activeEl.selectionStart === 'number'
        ? { start: activeEl.selectionStart, end: activeEl.selectionEnd } : null;
      var prevScrollX = typeof window !== 'undefined' ? (window.scrollX || window.pageXOffset || 0) : 0;
      var prevScrollY = typeof window !== 'undefined' ? (window.scrollY || window.pageYOffset || 0) : 0;
      var prevHeight = container.offsetHeight || 0;

      var hasValidRoom = !!channelTopic(st.room, allowTeam);
      var dropUrl = !st.isTeamRoom && st.room ? buildDropUrl(window.location.href, st.room) : '';
      var onlineCount = st.peers.length + (st.rtStatus === 'online' ? 1 : 0);
      var roomLabel = st.isTeamRoom ? 'ห้องทีม (Admin Console)' : (st.room ? 'ห้องโค้ด ' + st.room : 'ยังไม่ได้เลือกห้อง');

      var html = '<div class="sd-wrap">';

      /* 1. Compact Header */
      var syncText = hasValidRoom
        ? (st.rtStatus === 'online' ? ('ออนไลน์ ' + onlineCount + ' เครื่อง · ซิงก์ทันที') : ('กำลังเชื่อมต่อ… · รีเฟรชอัตโนมัติ'))
        : 'ใส่โค้ด 6 หลักเพื่อเริ่ม';
      html += '<div class="sd-head">'
        + '<h2 class="sd-title"><span>📦</span><span>ส่งไฟล์ข้ามเครื่อง (SOC Drop)</span></h2>'
        + '<span class="sd-pill ' + (hasValidRoom && st.rtStatus === 'online' ? 'is-on' : '') + '"><span class="sd-dot"></span><span>'
        + escapeHtml(syncText)
        + '</span></span>'
        + '</div>';

      /* 2. Streamlined Room Bar */
      html += '<div class="sd-bar">';
      html += '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">';
      if (allowTeam) {
        html += '<div class="sd-seg">'
          + '<button type="button" class="' + (st.isTeamRoom ? 'active' : '') + '" data-sd="join-team">🏢 ห้องทีม</button>'
          + '<button type="button" class="' + (!st.isTeamRoom ? 'active' : '') + '" data-sd="make-qr">🔢 โค้ด 6 หลัก / QR</button>'
          + '</div>';
      } else {
        html += '<button type="button" class="sd-btn primary" data-sd="make-qr">🔢 สร้างโค้ด 6 หลัก / QR</button>';
      }
      html += '<div style="display:inline-flex;align-items:center;gap:5px;">'
        + '<input type="text" data-sd="room-input" class="sd-input sd-mono" placeholder="โค้ด 6 หลัก" maxlength="16" value="' + escapeHtml(roomInput) + '" style="width:120px;text-transform:uppercase;">'
        + '<button type="button" class="sd-btn" data-sd="join-room">เข้าห้อง</button>'
        + '</div></div>';

      if (hasValidRoom) {
        html += '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:6px;">'
          + '<button type="button" class="sd-btn" data-sd="toggle-text" style="min-height:32px;padding:0 10px;font-size:12px;">💬 ข้อความด่วน</button>'
          + '<button type="button" class="sd-btn" data-sd="toggle-sound" title="เปิด/ปิดเสียงแจ้งเตือนไฟล์เข้า" style="min-height:32px;padding:0 10px;font-size:12px;">' + (soundOn ? '🔔 เสียง' : '🔕 ปิดเสียง') + '</button>'
          + '<button type="button" class="sd-btn" data-sd="refresh" title="รีเฟรชรายการไฟล์" style="min-height:32px;padding:0 10px;font-size:12px;" ' + (st.loadingList ? 'disabled' : '') + '>↻</button>'
          + '</div>';
      }
      html += '</div>';

      /* 3. Private Room 6-digit PIN + QR Card */
      if (showQr && !st.isTeamRoom && st.room) {
        var spacedCode = st.room.length === 6 ? (st.room.slice(0, 3) + ' ' + st.room.slice(3)) : st.room;
        html += '<div class="sd-qr-box">'
          + '<div class="sd-qr-canvas" data-sd="qr-box"></div>'
          + '<div style="flex:1 1 210px;min-width:0;display:flex;flex-direction:column;gap:6px;">'
          + '<div style="font-size:12px;color:var(--muted);">ส่งข้ามเครื่อง/ข้ามเน็ต (ไม่ต้องล็อกอิน) — สแกน QR หรือบอกโค้ดเลขนี้ให้อีกฝั่ง:</div>'
          + '<div class="sd-mono" style="font-size:28px;font-weight:700;letter-spacing:4px;color:var(--accent);line-height:1.1;">' + escapeHtml(spacedCode) + '</div>'
          + '<div class="sd-mono" style="font-size:11px;color:var(--dim);overflow-wrap:anywhere;">' + escapeHtml(dropUrl) + '</div>'
          + '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:3px;">'
          + '<button type="button" class="sd-btn primary" data-sd="copy-code">คัดลอกโค้ดเลข</button>'
          + '<button type="button" class="sd-btn" data-sd="copy-url">คัดลอกลิงก์</button>'
          + '<button type="button" class="sd-btn" data-sd="new-room">สุ่มโค้ดใหม่</button>'
          + '<button type="button" class="sd-btn" data-sd="hide-qr">ซ่อน QR</button>'
          + '</div></div></div>';
      } else if (!st.isTeamRoom && st.room) {
        html += '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 12px;border-radius:10px;background:var(--bg-2);border:1px solid var(--line);font-size:12px;color:var(--muted);">'
          + '<span>กำลังใช้งาน <b class="sd-mono" style="color:var(--accent);">' + escapeHtml(roomLabel) + '</b></span>'
          + '<button type="button" class="sd-btn" data-sd="show-qr" style="min-height:28px;padding:0 9px;font-size:11.5px;">แสดง QR / โค้ดเลข</button>'
          + '</div>';
      }

      if (noticeText) {
        html += '<div class="sd-banner info">' + escapeHtml(noticeText) + '</div>';
      }
      if (st.apiError) {
        html += '<div class="sd-banner err">⚠️ ' + escapeHtml(st.apiError) + '</div>';
      }

      /* 4. Optional Quick Text Composer */
      if (showTextComposer && hasValidRoom) {
        html += '<div class="sd-card" style="border-color:var(--accent-line);">'
          + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">'
          + '<div style="font-weight:600;">💬 ส่งข้อความ / ลิงก์ด่วนเข้าห้องนี้ (ไม่เก็บลงฐานข้อมูล)</div>'
          + '<button type="button" class="sd-btn" data-sd="toggle-text" style="min-height:26px;padding:0 8px;font-size:11px;">ปิด</button>'
          + '</div>'
          + '<div style="display:flex;gap:8px;">'
          + '<input type="text" data-sd="text-input" class="sd-input" value="' + escapeHtml(textDraft) + '" placeholder="พิมพ์ข้อความหรือวางลิงก์…" style="flex:1;min-width:0;">'
          + '<button type="button" class="sd-btn primary" data-sd="send-text">ส่ง</button>'
          + '</div></div>';
      }

      /* 5. Hero Upload Dropzone */
      if (hasValidRoom) {
        var capLabel = st.provider === 'cf-kv' ? 'ฝากคลาวด์ ≤ 24 MB (Cloudflare สำรอง)' : 'ฝากคลาวด์ ≤ 1 GB (Private Blob)';
        html += '<div class="sd-dropzone" data-sd="dropzone" role="button" tabindex="0">'
          + '<div class="sd-dz-icon">☁️</div>'
          + '<div style="font-size:15px;font-weight:700;color:var(--text);">ลากไฟล์มาวาง · คลิกเลือกไฟล์ · หรือกด <span class="sd-mono" style="padding:1px 6px;border-radius:6px;background:var(--panel);border:1px solid var(--line-2);font-size:12.5px;">Ctrl+V</span> วางรูป/ไฟล์ได้ทันที</div>'
          + '<div style="font-size:12px;color:var(--muted);display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:6px;">'
          + '<span class="sd-size-tag">' + escapeHtml(capLabel) + '</span>'
          + (st.p2pSupported ? '<span class="sd-size-tag" style="background:rgba(16,185,129,0.12);color:var(--ok);border-color:rgba(16,185,129,0.35);">⚡ ไฟล์ใหญ่ (1 GB+) ส่งตรง P2P อัตโนมัติ ไม่จำกัดขนาด</span>' : '')
          + '</div>'
          + '<div style="display:flex;flex-wrap:wrap;justify-content:center;gap:8px;margin-top:4px;">'
          + '<button type="button" class="sd-btn primary" data-sd="pick-files" style="min-height:38px;padding:0 18px;">📎 เลือกไฟล์จากเครื่อง</button>'
          + (st.p2pSupported ? '<button type="button" class="sd-btn ok" data-sd="pick-p2p" style="min-height:38px;padding:0 16px;">⚡ ส่งตรง P2P (ไม่จำกัดขนาด)</button>' : '')
          + '</div>'
          + '</div>';
      } else {
        html += '<div class="sd-empty" style="padding:28px 16px;">'
          + '<div style="font-size:26px;margin-bottom:6px;">🔢</div>'
          + '<div style="font-size:14px;font-weight:600;color:var(--text);margin-bottom:4px;">ใส่โค้ด 6 หลัก หรือกด "สร้างโค้ด 6 หลัก / QR" ด้านบน</div>'
          + '<div>เมื่อเข้าห้องเดียวกันแล้ว ส่งไฟล์หากันได้ทันทีไม่ต้องรีเฟรช</div>'
          + '</div>';
      }

      /* 6. Active Upload Progress Queue */
      if (st.uploads.length) {
        html += '<div class="sd-list">';
        st.uploads.forEach(function (u) {
          var fillColor = u.state === 'done' ? 'var(--ok)' : u.state === 'error' || u.state === 'cancelled' ? 'var(--danger)' : 'var(--accent)';
          var speedPart = u.state === 'uploading' && u.speedBps > 0
            ? (' · ' + formatBytes(u.speedBps) + '/s' + (u.etaText ? ' · ' + u.etaText : ''))
            : '';
          var dirIcon = u.direction === 'down' ? '⬇️ ' : (u.isP2p ? '⚡ ' : '⬆️ ');
          html += '<div class="sd-card" data-sd-upload="' + escapeHtml(u.id) + '" data-sd-state="' + escapeHtml(u.state) + '">'
            + '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;">'
            + '<div style="min-width:0;flex:1;">'
            + '<div style="font-weight:600;overflow-wrap:anywhere;">' + dirIcon + escapeHtml(u.name) + '</div>'
            + '<div style="font-size:11.5px;color:var(--muted);margin-top:2px;">' + escapeHtml(u.note) + ' (' + escapeHtml(formatBytes(u.loaded)) + ' / ' + escapeHtml(formatBytes(u.size)) + speedPart + ')</div>'
            + '</div>'
            + '<button type="button" class="sd-btn ' + (u.state === 'uploading' ? 'danger' : '') + '" data-sd="cancel-up" data-id="' + escapeHtml(u.id) + '" style="min-height:30px;padding:0 10px;font-size:11.5px;">' + (u.state === 'uploading' ? 'ยกเลิก' : 'ปิด') + '</button>'
            + '</div>'
            + '<div class="sd-prog-track"><div class="sd-prog-fill" style="width:' + u.percent + '%;background:' + fillColor + ';"></div></div>'
            + '</div>';
        });
        html += '</div>';
      }

      /* 6b. P2P Direct Offers Queue (machine-to-machine, unlimited size) */
      if (hasValidRoom && st.p2pOffers && st.p2pOffers.length) {
        html += '<div class="sd-status-strip" style="border-color:rgba(16,185,129,0.35);background:rgba(16,185,129,0.06);">'
          + '<div class="sd-status-row">'
          + '<span style="font-weight:700;font-size:13.5px;color:var(--ok);">⚡ ส่งตรงเครื่องต่อเครื่อง (P2P · ไม่จำกัดขนาด)</span>'
          + '<span style="font-size:11.5px;color:var(--muted);">' + st.p2pOffers.length + ' ไฟล์ · วิ่งตรงไม่ผ่านเซิร์ฟเวอร์ (เปิดหน้านี้ค้างไว้ระหว่างโอน)</span>'
          + '</div></div>'
          + '<div class="sd-list">';
        st.p2pOffers.forEach(function (o) {
          var ft = fileIconFor(o.name);
          html += '<div class="sd-file-card" data-sd-p2p="' + escapeHtml(o.id) + '" style="border-color:rgba(16,185,129,0.38);">'
            + '<div class="sd-file-top">'
            + '<div class="sd-ftype"><span class="sd-ftype-ico">' + ft.icon + '</span><span class="sd-ftype-tag">P2P</span></div>'
            + '<div class="sd-file-meta">'
            + '<div class="sd-file-name">' + escapeHtml(o.name) + '<span class="sd-new-badge" style="background:rgba(16,185,129,0.16);color:var(--ok);">P2P</span></div>'
            + '<div class="sd-file-sub">'
            + '<span class="sd-size-tag">' + escapeHtml(formatBytes(o.size)) + '</span>'
            + (o.isLocal
              ? '<span>รออีกเครื่องในห้องนี้กดรับ · เปิดหน้านี้ค้างไว้</span>'
              : ('<span>จาก ' + escapeHtml((o.ownerIcon || '💻') + ' ' + (o.ownerName || 'อุปกรณ์อื่น')) + ' · ส่งตรง</span>'))
            + '</div></div></div>'
            + '<div class="sd-file-actions">'
            + (o.isLocal
              ? '<button type="button" class="sd-btn danger" data-sd="p2p-remove" data-p2p-id="' + escapeHtml(o.id) + '">✕ ยกเลิกแชร์</button>'
              : '<button type="button" class="sd-btn ok" data-sd="p2p-recv" data-p2p-id="' + escapeHtml(o.id) + '">⚡ รับไฟล์ตรง (P2P)</button>')
            + '</div></div>';
        });
        html += '</div>';
      }

      /* 7. Waiting Files Queue (Compact status strip + Download / Download+Delete / Finish) */
      if (hasValidRoom) {
        var activeCap = st.maxFileBytes || (st.provider === 'cf-kv' ? 24 * 1024 * 1024 : MAX_FILE_BYTES);
        var largestFile = st.files.reduce(function (m, x) { return Math.max(m, Number(x.size) || 0); }, 0);
        var capPct = largestFile > 0 ? Math.max(4, Math.min(100, Math.round((largestFile / activeCap) * 100))) : 0;
        var capColor = capPct > 90 ? 'var(--danger)' : capPct >= 75 ? 'var(--warn)' : 'var(--accent)';
        var capText = st.files.length
          ? (st.files.length + ' ไฟล์ · รวม ' + formatBytes(st.totalBytes) + ' / สูงสุด ' + formatBytes(activeCap) + ' ต่อไฟล์')
          : ('0 ไฟล์ · สูงสุด ' + formatBytes(activeCap) + ' ต่อไฟล์');

        html += '<div class="sd-status-strip">'
          + '<div class="sd-status-row">'
          + '<div style="display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 10px;min-width:0;">'
          + '<span style="font-weight:600;font-size:13.5px;color:var(--text);">รายการไฟล์ในห้องนี้</span>'
          + '<span class="sd-mono" style="font-size:11.5px;color:var(--muted);">' + escapeHtml(capText) + '</span>'
          + '</div>';
        if (st.files.length > 1) {
          if (confirmAll) {
            html += '<div style="display:inline-flex;gap:6px;align-items:center;">'
              + '<span style="font-size:12px;color:var(--danger);">ลบทุกไฟล์?</span>'
              + '<button type="button" class="sd-btn danger" data-sd="confirm-all" style="min-height:28px;padding:0 10px;font-size:11.5px;">ยืนยันลบทั้งหมด</button>'
              + '<button type="button" class="sd-btn" data-sd="cancel-all" style="min-height:28px;padding:0 9px;font-size:11.5px;">ยกเลิก</button>'
              + '</div>';
          } else {
            html += '<button type="button" class="sd-btn danger" data-sd="ask-all" style="min-height:28px;padding:0 10px;font-size:11.5px;">🧹 ลบทั้งหมด</button>';
          }
        }
        html += '</div>'
          + '<div class="sd-cap-track" title="เทียบกับขนาดไฟล์สูงสุดต่อไฟล์"><div class="sd-cap-fill" style="width:' + capPct + '%;background:' + capColor + ';"></div></div>'
          + '</div>';

        function renderFileCard(f) {
          var ft = fileIconFor(f.name);
          var busy = st.busyPaths[f.pathname];
          var wasDl = !!st.downloadedLocal[f.pathname];
          var isConfirming = st.confirmFinishPath === f.pathname;
          var isNew = !!(freshPaths[f.pathname] && freshPaths[f.pathname] > Date.now());

          var out = '<div class="sd-file-card ' + (wasDl ? 'is-dl ' : '') + (isNew ? 'is-new' : '') + '" data-sd-file="' + escapeHtml(f.pathname) + '">'
            + '<div class="sd-file-top">'
            + '<div class="sd-ftype"><span class="sd-ftype-ico">' + ft.icon + '</span><span class="sd-ftype-tag">' + escapeHtml(ft.tag) + '</span></div>'
            + '<div class="sd-file-meta">'
            + '<div class="sd-file-name">' + escapeHtml(f.name) + (isNew ? '<span class="sd-new-badge">ใหม่</span>' : '') + '</div>'
            + '<div class="sd-file-sub">'
            + '<span class="sd-size-tag">' + escapeHtml(formatBytes(f.size)) + '</span>'
            + '<span>' + escapeHtml(formatTimeAgo(f.uploadedAt)) + '</span>'
            + '<span>· ' + escapeHtml(formatExpiresIn(f.expiresAt)) + '</span>'
            + '</div></div></div>';

          if (wasDl) {
            var dlHref = typeof st.downloadedLocal[f.pathname] === 'string' ? st.downloadedLocal[f.pathname] : '';
            out += '<div style="font-size:12px;color:var(--ok);font-weight:500;">✓ เริ่มดาวน์โหลดแล้ว'
              + (dlHref ? (' · <a href="' + escapeHtml(dlHref) + '" download="' + escapeHtml(f.name) + '" style="color:var(--accent);text-decoration:underline;">โหลดซ้ำ</a>') : '')
              + '</div>';
          }

          if (isConfirming) {
            out += '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:9px 11px;border-radius:10px;border:1px solid rgba(232,115,95,0.45);background:rgba(232,115,95,0.1);">'
              + '<span style="font-size:12.5px;color:var(--danger);font-weight:500;">ยืนยันลบไฟล์นี้ออกจากระบบถาวร?</span>'
              + '<div style="display:flex;gap:6px;">'
              + '<button type="button" class="sd-btn danger" data-sd="finish-confirm" data-path="' + escapeHtml(f.pathname) + '" style="min-height:32px;">ยืนยันลบ</button>'
              + '<button type="button" class="sd-btn" data-sd="finish-cancel" style="min-height:32px;">ยกเลิก</button>'
              + '</div></div>';
          } else {
            out += '<div class="sd-file-actions">'
              + '<button type="button" class="sd-btn primary" data-sd="download" data-path="' + escapeHtml(f.pathname) + '" ' + (busy ? 'disabled' : '') + '>'
              + (busy === 'downloading' ? 'กำลังสร้างลิงก์…' : '↓ ดาวน์โหลด')
              + '</button>'
              + '<button type="button" class="sd-btn ok" data-sd="dl-finish" data-path="' + escapeHtml(f.pathname) + '" ' + (busy ? 'disabled' : '') + '>⚡ โหลดแล้วลบเลย</button>'
              + '<button type="button" class="sd-btn ' + (wasDl ? 'ok' : 'danger') + '" data-sd="finish" data-path="' + escapeHtml(f.pathname) + '" ' + (busy ? 'disabled' : '') + '>'
              + (busy === 'finishing' ? 'กำลังลบ…' : '✓ จบงาน (ลบ)')
              + '</button>'
              + '</div>';
          }
          out += '</div>';
          return out;
        }

        if (st.loadingList && !st.files.length) {
          html += '<div class="sd-empty">กำลังโหลดรายการไฟล์…</div>';
        } else if (!st.files.length) {
          html += '<div class="sd-empty">ยังไม่มีไฟล์ในห้องนี้ · อัปโหลดหรือกด Ctrl+V วางไฟล์ได้เลย</div>';
        } else {
          html += '<div class="sd-list">';
          st.files.forEach(function (f) { html += renderFileCard(f); });
          html += '</div>';
        }
      }

      /* 8. Ephemeral Quick Messages (if any received/sent this session) */
      if (st.messages.length) {
        html += '<div class="sd-card">'
          + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">'
          + '<div style="font-weight:600;">💬 ข้อความด่วนในห้องนี้ (หายทันทีเมื่อปิดหน้า)</div>'
          + '<button type="button" class="sd-btn" data-sd="clear-msgs" style="min-height:26px;padding:0 8px;font-size:11px;">ล้าง</button>'
          + '</div>';
        st.messages.forEach(function (m) {
          html += '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;border-radius:9px;background:var(--panel);border:1px solid var(--line);">'
            + '<div style="min-width:0;flex:1;"><div style="font-size:11px;color:var(--dim);">' + escapeHtml(m.fromIcon + ' ' + m.fromName) + '</div>'
            + '<div style="font-size:13px;overflow-wrap:anywhere;margin-top:2px;">' + escapeHtml(m.text) + '</div></div>'
            + '<button type="button" class="sd-btn" data-sd="copy-msg" data-msg-id="' + escapeHtml(m.id) + '" style="min-height:28px;padding:0 9px;font-size:11px;">คัดลอก</button>'
            + '</div>';
        });
        html += '</div>';
      }

      html += '</div>';

      if (prevHeight > 0) container.style.minHeight = prevHeight + 'px';
      container.innerHTML = html;
      container.style.minHeight = '';
      container.appendChild(hiddenFileInput);
      container.appendChild(hiddenP2pInput);

      var qrEl = container.querySelector('[data-sd="qr-box"]');
      if (qrEl && dropUrl) renderQrInto(qrEl, dropUrl);

      /* Wire DOM Events */
      function byPath(path) {
        return st.files.filter(function (f) { return f.pathname === path; })[0];
      }

      var joinTeamBtn = container.querySelector('[data-sd="join-team"]');
      if (joinTeamBtn) joinTeamBtn.addEventListener('click', function () {
        showQr = false; confirmAll = false; roomInput = ''; session.joinRoom('TEAM');
      });

      var makeQrBtn = container.querySelector('[data-sd="make-qr"]');
      if (makeQrBtn) makeQrBtn.addEventListener('click', function () {
        confirmAll = false;
        if (st.isTeamRoom || !st.room) {
          var code = generateRoomCode(6);
          roomInput = code; showQr = true; session.joinRoom(code);
        } else {
          showQr = !showQr; render();
        }
      });

      var showQrBtn = container.querySelector('[data-sd="show-qr"]');
      if (showQrBtn) showQrBtn.addEventListener('click', function () { showQr = true; render(); });

      var hideQrBtn = container.querySelector('[data-sd="hide-qr"]');
      if (hideQrBtn) hideQrBtn.addEventListener('click', function () { showQr = false; render(); });

      var newRoomBtn = container.querySelector('[data-sd="new-room"]');
      if (newRoomBtn) newRoomBtn.addEventListener('click', function () {
        var code = generateRoomCode(6);
        roomInput = code; showQr = true; confirmAll = false; session.joinRoom(code);
      });

      var copyCodeBtn = container.querySelector('[data-sd="copy-code"]');
      if (copyCodeBtn && st.room) copyCodeBtn.addEventListener('click', function () { copyToClipboard(st.room, '✓ คัดลอกโค้ดเลข ' + st.room + ' แล้ว'); });

      var copyUrlBtn = container.querySelector('[data-sd="copy-url"]');
      if (copyUrlBtn && dropUrl) copyUrlBtn.addEventListener('click', function () { copyToClipboard(dropUrl, '✓ คัดลอกลิงก์ห้องส่งไฟล์แล้ว'); });

      var roomIn = container.querySelector('[data-sd="room-input"]');
      function submitRoom() {
        if (!roomIn) return;
        var code = sanitizeRoom(roomIn.value);
        if (!code || code.length < 4) { flash('กรุณาใส่โค้ดเลขอย่างน้อย 4 ตัว'); return; }
        if (!allowTeam && code === 'TEAM') { flash('ห้องทีมเปิดได้เฉพาะในหน้า Admin Console'); return; }
        roomInput = code; showQr = code !== 'TEAM'; confirmAll = false;
        session.joinRoom(code);
      }
      if (roomIn) {
        roomIn.addEventListener('input', function () { roomInput = roomIn.value; });
        roomIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') submitRoom(); });
      }
      var joinRoomBtn = container.querySelector('[data-sd="join-room"]');
      if (joinRoomBtn) joinRoomBtn.addEventListener('click', submitRoom);

      var toggleSoundBtn = container.querySelector('[data-sd="toggle-sound"]');
      if (toggleSoundBtn) toggleSoundBtn.addEventListener('click', function () {
        soundOn = !soundOn;
        try { localStorage.setItem(SOUND_STORAGE_KEY, soundOn ? '1' : '0'); } catch (e) {}
        if (soundOn) playArrivalChime();
        render();
      });

      var refreshBtn = container.querySelector('[data-sd="refresh"]');
      if (refreshBtn) refreshBtn.addEventListener('click', function () { session.refreshList(false); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="toggle-text"]'), function (b) {
        b.addEventListener('click', function () { showTextComposer = !showTextComposer; render(); });
      });

      var textIn = container.querySelector('[data-sd="text-input"]');
      var sendTextBtn = container.querySelector('[data-sd="send-text"]');
      function doSendText() {
        if (!textIn) return;
        if (session.sendQuickText(textIn.value)) { textDraft = ''; textIn.value = ''; flash('✓ ส่งข้อความด่วนแล้ว'); }
      }
      if (sendTextBtn) sendTextBtn.addEventListener('click', doSendText);
      if (textIn) {
        textIn.addEventListener('input', function () { textDraft = textIn.value; });
        textIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') doSendText(); });
      }

      var dz = container.querySelector('[data-sd="dropzone"]');
      if (dz) {
        dz.addEventListener('click', function () { hiddenFileInput.value = ''; hiddenFileInput.click(); });
        dz.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); hiddenFileInput.value = ''; hiddenFileInput.click(); } });
        dz.addEventListener('dragover', function (e) { e.preventDefault(); dz.classList.add('is-drag'); });
        dz.addEventListener('dragleave', function (e) { if (e.target === dz) dz.classList.remove('is-drag'); });
        dz.addEventListener('drop', function (e) {
          e.preventDefault();
          dz.classList.remove('is-drag');
          if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
            session.uploadFiles(e.dataTransfer.files, '', '').then(function (res) {
              if (res && res.error) flash(res.error);
              else if (res && res.p2p) flash('⚡ เปิดแชร์ไฟล์ใหญ่แบบส่งตรง P2P แล้ว — ให้อีกเครื่องกดรับได้เลย');
            });
          }
        });
      }

      var pickBtn = container.querySelector('[data-sd="pick-files"]');
      if (pickBtn) pickBtn.addEventListener('click', function (e) { e.stopPropagation(); hiddenFileInput.value = ''; hiddenFileInput.click(); });

      var pickP2pBtn = container.querySelector('[data-sd="pick-p2p"]');
      if (pickP2pBtn) pickP2pBtn.addEventListener('click', function (e) { e.stopPropagation(); hiddenP2pInput.value = ''; hiddenP2pInput.click(); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="p2p-remove"]'), function (b) {
        b.addEventListener('click', function () {
          session.removeP2pOffer(b.getAttribute('data-p2p-id'));
          flash('ยกเลิกการแชร์ไฟล์ P2P แล้ว');
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="p2p-recv"]'), function (b) {
        b.addEventListener('click', async function () {
          var oid = b.getAttribute('data-p2p-id');
          var offer = (st.p2pOffers || []).filter(function (x) { return x.id === oid && !x.isLocal; })[0];
          if (!offer) return;
          var writable = null;
          /* Stream straight to disk on Chromium/Edge when available so 1 GB+ files use near-zero RAM */
          if (typeof window !== 'undefined' && typeof window.showSaveFilePicker === 'function') {
            try {
              var handle = await window.showSaveFilePicker({ suggestedName: offer.name || 'file' });
              writable = await handle.createWritable();
            } catch (err) {
              if (err && err.name === 'AbortError') return;
              writable = null;
            }
          }
          var res = await session.requestP2pDownload(offer, writable);
          if (res && res.error) {
            if (writable && typeof writable.abort === 'function') { try { writable.abort().catch(function () {}); } catch (e) {} }
            flash(res.error);
          } else {
            flash('⚡ กำลังเชื่อมต่อตรงเพื่อรับ ' + offer.name + '…');
          }
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="cancel-up"]'), function (b) {
        b.addEventListener('click', function () { session.cancelUpload(b.getAttribute('data-id')); });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="download"]'), function (b) {
        b.addEventListener('click', function () {
          var f = byPath(b.getAttribute('data-path'));
          if (!f) return;
          session.downloadFile(f).then(function (res) {
            if (res && res.error) flash(res.error);
            else flash('⬇️ เริ่มดาวน์โหลด ' + f.name + ' แล้ว');
          });
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="dl-finish"]'), function (b) {
        b.addEventListener('click', function () {
          var f = byPath(b.getAttribute('data-path'));
          if (!f) return;
          session.downloadFile(f).then(function (res) {
            if (res && res.error) { flash(res.error); return; }
            flash('⚡ กำลังดาวน์โหลด ' + f.name + ' — จะลบออกอัตโนมัติใน 1.5 วิ');
            setTimeout(function () {
              session.finishFile(f, true).then(function (finRes) {
                if (finRes && finRes.ok) flash('✓ โหลดและลบ ' + f.name + ' เรียบร้อยแล้ว');
              });
            }, 1500);
          });
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="finish"]'), function (b) {
        b.addEventListener('click', function () {
          var f = byPath(b.getAttribute('data-path'));
          if (!f) return;
          session.finishFile(f, false).then(function (res) {
            if (res && res.error) flash(res.error);
            else if (res && res.ok) flash('✓ จบงานแล้ว — ดีดไฟล์ ' + f.name + ' ออกจากเว็บถาวร');
          });
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="finish-confirm"]'), function (b) {
        b.addEventListener('click', function () {
          var f = byPath(b.getAttribute('data-path'));
          if (!f) return;
          session.finishFile(f, true).then(function (res) {
            if (res && res.error) flash(res.error);
            else if (res && res.ok) flash('✓ จบงานแล้ว — ดีดไฟล์ ' + f.name + ' ออกจากเว็บถาวร');
          });
        });
      });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="finish-cancel"]'), function (b) {
        b.addEventListener('click', function () { session.cancelConfirmFinish(); });
      });

      var askAllBtn = container.querySelector('[data-sd="ask-all"]');
      if (askAllBtn) askAllBtn.addEventListener('click', function () { confirmAll = true; render(); });
      var cancelAllBtn = container.querySelector('[data-sd="cancel-all"]');
      if (cancelAllBtn) cancelAllBtn.addEventListener('click', function () { confirmAll = false; render(); });
      var confirmAllBtn = container.querySelector('[data-sd="confirm-all"]');
      if (confirmAllBtn) confirmAllBtn.addEventListener('click', function () {
        confirmAll = false;
        session.finishAll().then(function (res) {
          if (res && res.error) flash(res.error);
          else if (res && res.ok) flash('✓ จบงานทั้งหมด — ดีดไฟล์ออกจากเว็บเรียบร้อย');
        });
      });

      var clearMsgsBtn = container.querySelector('[data-sd="clear-msgs"]');
      if (clearMsgsBtn) clearMsgsBtn.addEventListener('click', function () { session.clearMessages(); });

      Array.prototype.forEach.call(container.querySelectorAll('[data-sd="copy-msg"]'), function (b) {
        b.addEventListener('click', function () {
          var id = b.getAttribute('data-msg-id');
          var found = st.messages.filter(function (m) { return m.id === id; })[0];
          if (found) copyToClipboard(found.text, '✓ คัดลอกข้อความแล้ว');
        });
      });

      if (activeKey) {
        var restore = container.querySelector('[data-sd="' + activeKey + '"]');
        if (restore && restore.focus) {
          try { restore.focus({ preventScroll: true }); } catch (e) { restore.focus(); }
          if (activeSel && restore.setSelectionRange) {
            try { restore.setSelectionRange(activeSel.start, activeSel.end); } catch (e) {}
          }
        }
      }
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        var nowY = window.scrollY || window.pageYOffset || 0;
        if (Math.abs(nowY - prevScrollY) > 2) window.scrollTo(prevScrollX, prevScrollY);
      }
    }

    session.joinRoom(initialRoom);

    return {
      session: session,
      destroy: function () {
        if (noticeTimer) clearTimeout(noticeTimer);
        if (freshTimer) clearTimeout(freshTimer);
        if (typeof window !== 'undefined') window.removeEventListener('paste', onGlobalPaste);
        session.destroy();
        container.innerHTML = '';
      }
    };
  }

  var api = {
    MAX_FILE_BYTES: MAX_FILE_BYTES,
    PART_SIZE: PART_SIZE,
    sanitizeRoom: sanitizeRoom,
    generateRoomCode: generateRoomCode,
    channelTopic: channelTopic,
    formatBytes: formatBytes,
    formatEta: formatEta,
    formatTimeAgo: formatTimeAgo,
    formatExpiresIn: formatExpiresIn,
    fileIconFor: fileIconFor,
    detectDevice: detectDevice,
    buildDropUrl: buildDropUrl,
    normalizePeers: normalizePeers,
    groupDropFiles: groupDropFiles,
    createSession: createSession,
    mount: mount
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SOCDrop = api;
})(typeof window !== 'undefined' ? window : globalThis);
